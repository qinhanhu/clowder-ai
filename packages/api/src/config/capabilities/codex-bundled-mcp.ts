import { existsSync, realpathSync } from 'node:fs';
import { posix } from 'node:path';
import type { CapabilityEntry } from '@cat-cafe/shared';
import { isExecutableFile, windowsExecutableExtensions } from '../../utils/cli-resolve.js';
import { resolveEnvReferences } from '../../utils/env-references.js';
import {
  isAbsoluteMcpPath,
  isPathLikeMcpCommand,
  resolveMcpArgs,
  resolveMcpCommand,
  resolveMcpWorkingDir,
} from './mcp-launch-paths.js';

const CHATGPT_BUNDLED_NODE_REPL_PATH_PATTERNS = [
  // macOS ChatGPT / Codex desktop app bundle
  /(?:^|\/)(?:ChatGPT|Codex)[^/]*\.app\/Contents\/Resources\/cua_node\/bin\/node_repl$/i,
  // Windows / Linux ChatGPT / Codex desktop resources directory
  /(?:^|\/)(?:OpenAI\.(?:ChatGPT|Codex)[^/]*|ChatGPT|Codex)(?:\/app)?\/resources\/cua_node\/bin\/node_repl(?:\.exe)?$/i,
  // Codex home bundled runtime
  /(?:^|\/)\.codex\/(?:[^/]+\/)*cua_node\/bin\/node_repl(?:\.exe)?$/i,
] as const;
const WINDOWS_DRIVE_PREFIX_PATTERN = /^[A-Za-z]:[\\/]/;
const ENV_ASSIGNMENT_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*=/;
const ENV_CLEAR_FLAGS = new Set(['-', '-i', '--ignore-environment']);
const ENV_NO_ARG_FLAGS = new Set(['-0', '-v', '--null', '--debug']);
const ENV_FLAGS_WITH_VALUE = new Set(['-u', '--unset', '-C', '--chdir', '-P', '-a', '--argv0']);
const ENV_DOUBLE_QUOTE_ESCAPES: Readonly<Record<string, string>> = {
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
  v: '\v',
  _: ' ',
  '"': '"',
  "'": "'",
  '\\': '\\',
  $: '$',
  '#': '#',
};

export interface BundledNodeReplMatchOptions {
  /** Base root used for resolving relative workingDir/command/args (same as MCP launch). */
  projectRoot?: string;
}

interface EnvExecutionState {
  workingDir?: string;
  /** Explicit `-P <altpath>` search path (takes precedence over PATH per `man env`). */
  altPath?: string;
  /** Explicit PATH override: `undefined` = inherit process.env.PATH, `null` = cleared via `-i`/`-u PATH`. */
  envPath?: string | null;
}

function isPathEnvironmentKey(key: string): boolean {
  return key === 'PATH' || (process.platform === 'win32' && key.toUpperCase() === 'PATH');
}

function readConfiguredPathEnv(record: Record<string, unknown>): string | undefined {
  const env = record.env;
  if (!env || typeof env !== 'object' || Array.isArray(env)) return undefined;
  for (const [key, value] of Object.entries(env as Record<string, unknown>)) {
    if (isPathEnvironmentKey(key) && typeof value === 'string') {
      return resolveEnvReferences({ PATH: value }).PATH;
    }
  }
  return undefined;
}

function normalizePosixPath(value: string): string {
  return posix.normalize(value.trim().replace(/\\/g, '/'));
}

function isEnvCommand(token: string): boolean {
  const normalized = normalizePosixPath(token);
  const base = posix.basename(normalized).toLowerCase();
  return base === 'env' || base === 'env.exe';
}

function decodeDoubleQuoteEscape(nextChar: string): string {
  return ENV_DOUBLE_QUOTE_ESCAPES[nextChar] ?? nextChar;
}

function consumeSingleQuotedChar(
  value: string,
  index: number,
): { char: string; nextIndex: number; closeQuote: boolean } {
  const ch = value[index];
  if (ch === "'") return { char: '', nextIndex: index + 1, closeQuote: true };
  if (ch === '\\' && index + 1 < value.length && (value[index + 1] === "'" || value[index + 1] === '\\')) {
    return { char: value[index + 1], nextIndex: index + 2, closeQuote: false };
  }
  return { char: ch, nextIndex: index + 1, closeQuote: false };
}

function consumeDoubleQuotedChar(
  value: string,
  index: number,
): { char: string; nextIndex: number; closeQuote: boolean } {
  const ch = value[index];
  if (ch === '"') return { char: '', nextIndex: index + 1, closeQuote: true };
  if (ch === '\\' && index + 1 < value.length) {
    return { char: decodeDoubleQuoteEscape(value[index + 1]), nextIndex: index + 2, closeQuote: false };
  }
  return { char: ch, nextIndex: index + 1, closeQuote: false };
}

type UnquotedSplitAction =
  | { kind: 'stop' }
  | { kind: 'separator'; nextIndex: number }
  | { kind: 'quote'; quote: "'" | '"'; nextIndex: number }
  | { kind: 'char'; char: string; nextIndex: number };

function consumeUnquotedChar(value: string, index: number, hasToken: boolean): UnquotedSplitAction {
  const ch = value[index];
  if (ch === ' ' || ch === '\t') return { kind: 'separator', nextIndex: index + 1 };
  if (ch === '#' && !hasToken) return { kind: 'stop' };
  if (ch === "'" || ch === '"') return { kind: 'quote', quote: ch, nextIndex: index + 1 };
  if (ch === '\\' && index + 1 < value.length) {
    const next = value[index + 1];
    if (next === 'c') return { kind: 'stop' };
    if (next === '_') return { kind: 'separator', nextIndex: index + 2 };
    return { kind: 'char', char: decodeDoubleQuoteEscape(next), nextIndex: index + 2 };
  }
  return { kind: 'char', char: ch, nextIndex: index + 1 };
}

/**
 * Split an `env -S` string using POSIX/BSD/GNU `env -S` quoting and escape rules
 * so quoted executable paths (e.g. `env -S 'FOO=1 "/Applications/ChatGPT.app/.../node_repl"'`)
 * resolve to the same argv tokens that `env` executes.
 */
function splitEnvString(value: string): string[] | null {
  const tokens: string[] = [];
  let current = '';
  let hasToken = false;
  let quote: "'" | '"' | null = null;
  let i = 0;

  const flush = () => {
    if (!hasToken) return;
    tokens.push(current);
    current = '';
    hasToken = false;
  };

  while (i < value.length) {
    if (quote !== null) {
      const step = quote === "'" ? consumeSingleQuotedChar(value, i) : consumeDoubleQuotedChar(value, i);
      i = step.nextIndex;
      if (step.closeQuote) quote = null;
      else current += step.char;
      continue;
    }

    const action = consumeUnquotedChar(value, i, hasToken);
    if (action.kind === 'stop') break;
    i = action.nextIndex;
    if (action.kind === 'separator') {
      flush();
    } else if (action.kind === 'quote') {
      quote = action.quote;
      hasToken = true;
    } else {
      current += action.char;
      hasToken = true;
    }
  }

  if (quote !== null) return null;
  flush();
  return tokens;
}

function joinWorkingDir(currentWorkingDir: string | undefined, nextWorkingDir: string): string {
  const trimmedNext = nextWorkingDir.trim();
  if (!currentWorkingDir || isAbsoluteMcpPath(trimmedNext)) return trimmedNext;
  return posix.normalize(posix.join(normalizePosixPath(currentWorkingDir), normalizePosixPath(trimmedNext)));
}

type EnvFlagStep =
  | { kind: 'advance'; nextIndex: number; state: EnvExecutionState }
  | { kind: 'replace'; tokens: string[]; state: EnvExecutionState }
  | { kind: 'end_flags'; nextIndex: number }
  | { kind: 'command'; executable: string }
  | { kind: 'invalid' }
  | { kind: 'not_flag' };

function extractInlineFlagValue(token: string, longPrefix: string, shortPrefix: string): string | null {
  if (token.startsWith(longPrefix)) return token.slice(longPrefix.length);
  if (token.startsWith(shortPrefix) && token.length > shortPrefix.length) return token.slice(shortPrefix.length);
  return null;
}

function applyEnvValueOption(state: EnvExecutionState, flag: string, value: string): EnvExecutionState {
  if (flag === '-C' || flag === '--chdir') {
    return { ...state, workingDir: joinWorkingDir(state.workingDir, value) };
  }
  if (flag === '-P') {
    return { ...state, altPath: value };
  }
  if ((flag === '-u' || flag === '--unset') && isPathEnvironmentKey(value)) {
    return { ...state, envPath: null };
  }
  return state;
}

function parseEnvSplitFlag(tokens: readonly string[], index: number, state: EnvExecutionState): EnvFlagStep | null {
  const token = tokens[index];
  if (token === '-S' || token === '--split-string') {
    const splitArg = tokens[index + 1];
    if (splitArg === undefined) return { kind: 'invalid' };
    const splitTokens = splitEnvString(splitArg);
    if (!splitTokens) return { kind: 'invalid' };
    return { kind: 'replace', tokens: [...splitTokens, ...tokens.slice(index + 2)], state };
  }
  const inlineSplit = extractInlineFlagValue(token, '--split-string=', '-S');
  if (inlineSplit === null) return null;
  const splitTokens = splitEnvString(inlineSplit);
  if (!splitTokens) return { kind: 'invalid' };
  return { kind: 'replace', tokens: [...splitTokens, ...tokens.slice(index + 1)], state };
}

function parseInlineEnvValueFlag(token: string, index: number, state: EnvExecutionState): EnvFlagStep | null {
  const inlineChdir = extractInlineFlagValue(token, '--chdir=', '-C');
  if (inlineChdir !== null) {
    return { kind: 'advance', nextIndex: index + 1, state: applyEnvValueOption(state, '-C', inlineChdir) };
  }
  if (token.startsWith('-P') && token.length > 2) {
    return { kind: 'advance', nextIndex: index + 1, state: applyEnvValueOption(state, '-P', token.slice(2)) };
  }
  const inlineUnset = extractInlineFlagValue(token, '--unset=', '-u');
  if (inlineUnset !== null) {
    return { kind: 'advance', nextIndex: index + 1, state: applyEnvValueOption(state, '-u', inlineUnset) };
  }
  if (token.startsWith('--argv0=') || (token.startsWith('-a') && token.length > 2)) {
    return { kind: 'advance', nextIndex: index + 1, state };
  }
  return null;
}

function parseEnvValueFlag(tokens: readonly string[], index: number, state: EnvExecutionState): EnvFlagStep | null {
  const token = tokens[index];
  if (ENV_FLAGS_WITH_VALUE.has(token)) {
    const flagValue = tokens[index + 1];
    if (flagValue === undefined) return { kind: 'invalid' };
    return { kind: 'advance', nextIndex: index + 2, state: applyEnvValueOption(state, token, flagValue) };
  }
  return parseInlineEnvValueFlag(token, index, state);
}

function parseEnvFlag(tokens: readonly string[], index: number, state: EnvExecutionState): EnvFlagStep {
  const token = tokens[index];
  if (token === '--') return { kind: 'end_flags', nextIndex: index + 1 };
  if (ENV_CLEAR_FLAGS.has(token)) return { kind: 'advance', nextIndex: index + 1, state: { ...state, envPath: null } };
  if (ENV_NO_ARG_FLAGS.has(token)) return { kind: 'advance', nextIndex: index + 1, state };
  const splitStep = parseEnvSplitFlag(tokens, index, state);
  if (splitStep) return splitStep;
  const valueStep = parseEnvValueFlag(tokens, index, state);
  if (valueStep) return valueStep;
  return token.startsWith('-') ? { kind: 'command', executable: token } : { kind: 'not_flag' };
}

function applyEnvAssignment(state: EnvExecutionState, token: string): EnvExecutionState {
  const eqAt = token.indexOf('=');
  if (eqAt <= 0) return state;
  if (isPathEnvironmentKey(token.slice(0, eqAt))) {
    return { ...state, envPath: token.slice(eqAt + 1) };
  }
  return state;
}

function peelSingleEnvLayer(
  initialTokens: readonly string[],
  initialState: EnvExecutionState,
): { tokens: string[]; state: EnvExecutionState } | null {
  let tokens = [...initialTokens];
  let state: EnvExecutionState = { ...initialState, altPath: undefined };
  let i = 1;

  while (i < tokens.length) {
    const step = parseEnvFlag(tokens, i, state);
    if (step.kind === 'invalid') return null;
    if (step.kind === 'command') return { tokens: [step.executable], state };
    if (step.kind === 'end_flags') {
      i = step.nextIndex;
      break;
    }
    if (step.kind === 'not_flag') break;
    state = step.state;
    if (step.kind === 'replace') {
      tokens = step.tokens;
      i = 0;
      continue;
    }
    i = step.nextIndex;
  }

  while (i < tokens.length && ENV_ASSIGNMENT_PATTERN.test(tokens[i])) {
    state = applyEnvAssignment(state, tokens[i]);
    i++;
  }
  return i < tokens.length ? { tokens: tokens.slice(i), state } : null;
}

function resolveExecutedBinary(
  argv: readonly string[],
  initialState: EnvExecutionState,
): { executable: string; state: EnvExecutionState } | null {
  let tokens = argv.map((token) => token.trim()).filter(Boolean);
  let state: EnvExecutionState = {
    workingDir: initialState.workingDir?.trim() || undefined,
    envPath: initialState.envPath,
  };

  for (let depth = 0; depth < 8 && tokens.length > 0; depth++) {
    if (!isEnvCommand(tokens[0])) {
      return { executable: tokens[0], state };
    }
    const next = peelSingleEnvLayer(tokens, state);
    if (!next) return null;
    tokens = next.tokens;
    state = next.state;
  }

  return tokens.length > 0 ? { executable: tokens[0], state } : null;
}

function extractLaunchArgv(
  entry: Record<string, unknown>,
  workingDir: string | undefined,
  projectRoot: string | undefined,
): string[] | null {
  if (typeof entry.command === 'string') {
    const rawCommand = entry.command.trim();
    if (!rawCommand) return null;
    const rawArgs = Array.isArray(entry.args)
      ? entry.args.filter((value): value is string => typeof value === 'string')
      : [];
    if (!projectRoot) return [rawCommand, ...rawArgs];
    return [
      resolveMcpCommand(rawCommand, workingDir, projectRoot),
      ...resolveMcpArgs(rawArgs, workingDir, projectRoot),
    ];
  }
  if (Array.isArray(entry.command)) {
    if (entry.command.length === 0 || typeof entry.command[0] !== 'string') return null;
    const rawTokens = entry.command.filter((value): value is string => typeof value === 'string');
    const rawCommand = rawTokens[0].trim();
    if (!rawCommand) return null;
    const rawArgs = rawTokens.slice(1);
    if (!projectRoot) return [rawCommand, ...rawArgs];
    return [
      resolveMcpCommand(rawCommand, workingDir, projectRoot),
      ...resolveMcpArgs(rawArgs, workingDir, projectRoot),
    ];
  }
  return null;
}

function expandWithRealpath(normalizedPath: string): string[] {
  const candidates = [normalizedPath];
  if (existsSync(normalizedPath)) {
    try {
      const canonical = normalizePosixPath(realpathSync(normalizedPath));
      if (canonical !== normalizedPath) candidates.push(canonical);
    } catch {
      /* best-effort symlink check */
    }
  }
  return candidates;
}

function splitSearchPath(searchPath: string): string[] {
  const delimiter = searchPath.includes(';') || WINDOWS_DRIVE_PREFIX_PATTERN.test(searchPath.trim()) ? ';' : ':';
  return searchPath.split(delimiter);
}

function resolveSearchDir(rawDir: string, baseDir: string | undefined): string {
  const trimmed = rawDir.trim();
  if (!trimmed || trimmed === '.') return baseDir ? normalizePosixPath(baseDir) : '.';
  if (isAbsoluteMcpPath(trimmed)) return normalizePosixPath(trimmed);
  if (baseDir) return posix.normalize(posix.join(normalizePosixPath(baseDir), normalizePosixPath(trimmed)));
  return normalizePosixPath(trimmed);
}

function resolveBareCommandCandidates(
  command: string,
  state: EnvExecutionState,
  projectRoot: string | undefined,
): string[] {
  const hasExplicitSearchPath = state.altPath !== undefined || typeof state.envPath === 'string';
  const searchPath = state.altPath ?? (state.envPath === undefined ? (process.env.PATH ?? '') : (state.envPath ?? ''));
  if (!searchPath) return [];

  const baseDir = state.workingDir ?? projectRoot;
  const extensions = process.platform === 'win32' && !posix.extname(command) ? windowsExecutableExtensions() : [''];
  const syntheticCandidates: string[] = [];
  for (const rawDir of splitSearchPath(searchPath)) {
    const dir = resolveSearchDir(rawDir, baseDir);
    for (const extension of extensions) {
      const candidate = posix.join(dir, `${command}${extension}`);
      if (isExecutableFile(candidate)) return expandWithRealpath(candidate);
      if (hasExplicitSearchPath) syntheticCandidates.push(candidate);
    }
  }
  return syntheticCandidates;
}

function resolveExecutedCandidatePaths(
  rawExecutable: string,
  state: EnvExecutionState,
  projectRoot: string | undefined,
): string[] {
  const trimmedExe = rawExecutable.trim();
  if (!trimmedExe) return [];
  if (!isPathLikeMcpCommand(trimmedExe)) {
    return resolveBareCommandCandidates(trimmedExe, state, projectRoot);
  }

  const baseDir = state.workingDir ?? projectRoot;
  let resolved = projectRoot ? resolveMcpCommand(trimmedExe, state.workingDir, projectRoot) : trimmedExe;
  // Check path-likeness on the raw token BEFORE posix.normalize strips leading `./`
  // so `{ command: './node_repl', workingDir: '.../cua_node/bin' }` resolves accurately
  // even when the binary does not exist on the current host OS.
  if (baseDir && isPathLikeMcpCommand(resolved) && !isAbsoluteMcpPath(resolved)) {
    resolved = posix.normalize(posix.join(normalizePosixPath(baseDir), normalizePosixPath(resolved)));
  } else {
    resolved = normalizePosixPath(resolved);
  }
  return expandWithRealpath(resolved);
}

function matchesBundledNodeReplPath(normalizedPath: string): boolean {
  return CHATGPT_BUNDLED_NODE_REPL_PATH_PATTERNS.some((pattern) => pattern.test(normalizedPath));
}

/**
 * Match a configured command that launches ChatGPT/Codex's bundled CUA `node_repl`.
 * The caller determines whether its configuration uses the command. Resolve the
 * executable using MCP path rules and `env` options before matching its install path.
 */
export function isCodexBundledNodeReplConfigEntry(entry: unknown, options?: BundledNodeReplMatchOptions): boolean {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  const record = entry as Record<string, unknown>;
  const rawWorkingDir =
    typeof record.workingDir === 'string' ? record.workingDir : typeof record.cwd === 'string' ? record.cwd : undefined;
  const workingDir = options?.projectRoot
    ? resolveMcpWorkingDir(rawWorkingDir, options.projectRoot)
    : rawWorkingDir?.trim() || undefined;
  const argv = extractLaunchArgv(record, workingDir, options?.projectRoot);
  if (!argv) return false;

  const resolved = resolveExecutedBinary(argv, { workingDir, envPath: readConfiguredPathEnv(record) });
  if (!resolved) return false;

  const candidatePaths = resolveExecutedCandidatePaths(resolved.executable, resolved.state, options?.projectRoot);
  return candidatePaths.some(matchesBundledNodeReplPath);
}

/**
 * ChatGPT's bundled `cua_node/bin/node_repl` belongs exclusively to Codex
 * (`openai`). Other clients cannot negotiate the Desktop-only protocol.
 */
export function isMcpCommandCompatibleWithProvider(
  entry: unknown,
  provider: string | undefined,
  options?: BundledNodeReplMatchOptions,
): boolean {
  return provider?.trim().toLowerCase() === 'openai' || !isCodexBundledNodeReplConfigEntry(entry, options);
}

/** Capability launchers select the Pencil resolver or streamable HTTP before stdio. */
export function isCapabilityMcpCompatibleWithProvider(
  server: CapabilityEntry['mcpServer'],
  provider: string | undefined,
  options?: BundledNodeReplMatchOptions,
): boolean {
  if (!server || server.resolver === 'pencil' || (server.transport === 'streamableHttp' && server.url)) return true;
  return isMcpCommandCompatibleWithProvider(server, provider, options);
}
