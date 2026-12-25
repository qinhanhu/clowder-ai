import { createHash } from 'node:crypto';
import type { McpServerDescriptor } from '@cat-cafe/shared';
import { verifyMacSignedAppProgram } from '../utils/native-cli/macos-signed-program.js';
import { verifyWindowsStoreProgram } from '../utils/native-cli/windows-store-program.js';
import { replConsentEnvironment } from './codex-launch-config.js';

const desktopProgram = {
  packageName: 'OpenAI.Codex',
  familyName: 'OpenAI.Codex_2p2nqsd0c76g0',
  entry: 'app/resources/cua_node/bin/node_repl.exe',
};

const macDesktopProgram = {
  appNames: ['ChatGPT.app', 'Codex.app'],
  bundleIds: ['com.openai.codex'],
  teamId: '2DC432GLL2',
  helperIdentifier: 'node_repl',
  entry: 'Contents/Resources/cua_node/bin/node_repl',
  allowedRoots: ['/Applications'],
} as const;

// The Desktop migration grant must match the worker's macOS recipe before asking for consent.
const macEnvironment = new Set([
  'BROWSER_USE_AVAILABLE_BACKENDS',
  'BROWSER_USE_CODEX_APP_BUILD_FLAVOR',
  'BROWSER_USE_CODEX_APP_VERSION',
  'BROWSER_USE_TINYSKY_ENABLED',
  'CODEX_CLI_PATH',
  'CODEX_HOME',
  'NODE_REPL_INSTRUCTIONS_USE_CASE_BROWSER',
  'NODE_REPL_INSTRUCTIONS_USE_CASE_CHROME',
  'NODE_REPL_INSTRUCTIONS_USE_CASE_COMPUTER_USE',
  'NODE_REPL_NATIVE_PIPE_CONNECT_TIMEOUT_MS',
  'NODE_REPL_NODE_MODULE_DIRS',
  'NODE_REPL_NODE_PATH',
  'NODE_REPL_TRUSTED_CODE_PATHS',
  'NODE_REPL_TRUSTED_SERVICES',
  'NODE_REPL_LAZY_TRUSTED_WORKER',
  'SKY_CUA_SERVICE_PATH',
]);

export async function admitCodexNativeRepl(
  server: McpServerDescriptor & { readonly legacyCodexDiscovery?: true },
  cwd: string,
  helper: string,
) {
  if (
    !server.enabled ||
    server.name !== 'node_repl' ||
    server.capabilityId !== 'node_repl' ||
    server.source !== 'external' ||
    !server.legacyCodexDiscovery ||
    (server.transport !== undefined && server.transport !== 'stdio') ||
    server.url ||
    server.headers ||
    server.resolver ||
    server.args.length !== 0 ||
    server.workingDir !== undefined
  )
    throw new Error('Codex V2: frozen legacy Node REPL launch is outside its exact grant');
  const mac = process.platform === 'darwin';
  const program = mac
    ? await verifyMacSignedAppProgram(server.command, macDesktopProgram)
    : await verifyWindowsStoreProgram(server.command, desktopProgram);
  if (!program)
    throw new Error(
      'Codex V2: legacy Node REPL executable is outside its approved source. Use the registered Codex Desktop installation.',
    );

  const entries = Object.entries(server.env ?? {});
  if (
    mac &&
    (entries.length !== macEnvironment.size ||
      entries.some(([key, value]) => !macEnvironment.has(key) || typeof value !== 'string' || value.includes('\0')))
  )
    throw new Error('Codex V2: legacy Node REPL environment is outside the macOS Desktop grant');
  const variables = entries.map(([name, value]) => [name.toUpperCase(), value] as const);
  const normalized = Object.fromEntries(variables);
  const names = Object.keys(normalized).sort();
  const frozenEnvironment = createHash('sha256')
    .update(JSON.stringify(names.map((name) => [name, normalized[name]])))
    .digest('hex');
  const slots = Object.fromEntries(names.map((name, index) => [name, 'CLOWDER_NATIVE_MCP_SLOT_' + index]));
  const env = Object.fromEntries(names.map((name) => [slots[name], normalized[name]]));
  // A literal "0" or "1" in the credential filter corrupts JSON-RPC ids and the CLI version.
  // Only canonical, non-sensitive scalars in the verified macOS recipe are ordinary settings.
  // Every value, including these scalars, remains covered by frozenEnvironment and isCurrent.
  const secretEnvironment = names.flatMap((name) => {
    const value = normalized[name];
    const flag = name === 'BROWSER_USE_TINYSKY_ENABLED' || name === 'NODE_REPL_LAZY_TRUSTED_WORKER';
    const timeout = name === 'NODE_REPL_NATIVE_PIPE_CONNECT_TIMEOUT_MS';
    if (mac && flag && (value === '0' || value === '1')) return [];
    if (mac && timeout && /^[1-9][0-9]{3,4}$/.test(value) && Number(value) <= 60_000) return [];
    return [slots[name]];
  });
  const { command, binaryDigest } = program;
  const consentEnv = replConsentEnvironment(normalized);
  const signedUpdate =
    mac && 'build' in program && typeof program.build === 'number'
      ? {
          build: program.build,
          policy: createHash('sha256')
            .update(JSON.stringify([macDesktopProgram, command, names.map((name) => [name, consentEnv[name]])]))
            .digest('hex'),
        }
      : undefined;
  const captured = JSON.stringify(server);
  return {
    recipe: { command, cwd, helper, slots },
    signedUpdate,
    env,
    secretEnvironment,
    fingerprint: createHash('sha256')
      .update(
        JSON.stringify([
          binaryDigest,
          mac ? command : command.toLowerCase(),
          mac ? cwd : cwd.toLowerCase(),
          frozenEnvironment,
        ]),
      )
      .digest('hex'),
    binaryDigest,
    async isCurrent(current: typeof server) {
      return JSON.stringify(current) === captured && (await program.isCurrent());
    },
  };
}
