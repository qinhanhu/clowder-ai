import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { pathsEqual } from '../project-path.js';

const CODESIGN_PATH = '/usr/bin/codesign';
const DEFAULT_ALLOWED_ROOTS = ['/Applications'] as const;

export type MacSignedAppProgram = {
  readonly appNames: readonly string[];
  readonly bundleIds: readonly string[];
  readonly teamId: string;
  readonly helperIdentifier: string;
  readonly entry: string;
  readonly allowedRoots?: readonly string[];
};

type CodesignInfo = {
  readonly executable?: string;
  readonly identifier?: string;
  readonly format?: string;
  readonly teamId?: string;
  readonly signature?: string;
  readonly authorities: readonly string[];
};

async function physicalMacAppProgram(command: string, program: MacSignedAppProgram) {
  if (process.platform !== 'darwin' || !isAbsolute(command) || command.includes('\0') || command.includes('\\')) return;
  const suffix = '/' + program.entry.replace(/^\/+/, '');
  if (!command.endsWith(suffix) || command.length <= suffix.length) return;
  const appRoot = command.slice(0, -suffix.length);
  if (!program.appNames.includes(basename(appRoot))) return;
  const allowedRoots = program.allowedRoots ?? DEFAULT_ALLOWED_ROOTS;
  const parentDir = dirname(appRoot);
  if (!allowedRoots.includes(parentDir) || command !== join(parentDir, basename(appRoot), program.entry)) return;

  const resolvedApp = await realpath(appRoot).catch(() => undefined);
  if (resolvedApp !== appRoot) return;
  const appStat = await lstat(resolvedApp, { bigint: true }).catch(() => undefined);
  if (!appStat?.isDirectory()) return;

  const resolvedExec = await realpath(command).catch(() => undefined);
  if (resolvedExec !== command) return;
  const execStat = await lstat(resolvedExec, { bigint: true }).catch(() => undefined);
  if (!execStat?.isFile()) return;
  if (!pathsEqual(join(resolvedApp, program.entry), resolvedExec)) return;

  return { appRoot: resolvedApp, executable: resolvedExec, appStat, execStat };
}

function parseCodesignInfo(output: string): CodesignInfo {
  let executable: string | undefined;
  let identifier: string | undefined;
  let format: string | undefined;
  let teamId: string | undefined;
  let signature: string | undefined;
  const authorities: string[] = [];

  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq);
    const value = line.slice(eq + 1);
    if (key === 'Executable') executable = value;
    else if (key === 'Identifier') identifier = value;
    else if (key === 'Format') format = value;
    else if (key === 'TeamIdentifier') teamId = value;
    else if (key === 'Signature') signature = value;
    else if (key === 'Authority') authorities.push(value);
  }

  return { executable, identifier, format, teamId, signature, authorities };
}

function hasTrustedAuthority(info: CodesignInfo, teamId: string): boolean {
  if (info.signature?.toLowerCase() === 'adhoc') return false;
  if (info.authorities.length < 2) return false;
  if (info.authorities.some((authority) => !authority || authority === '(unavailable)')) return false;
  const leaf = info.authorities[0] ?? '';
  const root = info.authorities[info.authorities.length - 1] ?? '';
  const validLeaf =
    (leaf.startsWith('Developer ID Application:') && leaf.endsWith(`(${teamId})`)) ||
    leaf === 'Apple Mac OS Application Signing';
  return validLeaf && root === 'Apple Root CA';
}

async function runCodesign(args: readonly string[], timeoutMs: number): Promise<string | undefined> {
  const result = await promisify(execFile)(CODESIGN_PATH, [...args], {
    encoding: 'utf8',
    timeout: timeoutMs,
  }).catch(() => undefined);
  if (!result) return undefined;
  return `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
}

// CFBundleVersion belongs to the signed bundle. Never infer upgrade direction from an MCP environment variable.
async function signedBuild(appRoot: string) {
  const plist = join(appRoot, 'Contents', 'Info.plist');
  const result = await promisify(execFile)('/usr/bin/plutil', ['-extract', 'CFBundleVersion', 'raw', plist], {
    encoding: 'utf8',
    timeout: 5000,
  }).catch(() => undefined);
  const value = result?.stdout.trim();
  return value && /^[1-9]\d{0,14}$/.test(value) ? Number(value) : undefined;
}

async function verifiedSnapshot(command: string, program: MacSignedAppProgram) {
  if (
    !/^[A-Z0-9]{10}$/.test(program.teamId) ||
    !program.helperIdentifier ||
    program.appNames.length === 0 ||
    program.bundleIds.length === 0
  )
    return;

  const physical = await physicalMacAppProgram(command, program);
  if (!physical) return;

  const requirement = `-R=anchor apple generic and certificate leaf[subject.OU] = "${program.teamId}"`;
  const appVerify = await runCodesign(['--verify', '--strict', requirement, physical.appRoot], 10_000);
  if (appVerify === undefined) return;
  const helperVerify = await runCodesign(['--verify', '--strict', requirement, physical.executable], 10_000);
  if (helperVerify === undefined) return;

  const appDetailsRaw = await runCodesign(['-dv', '--verbose=4', physical.appRoot], 5_000);
  if (appDetailsRaw === undefined) return;
  const appInfo = parseCodesignInfo(appDetailsRaw);
  if (
    appInfo.teamId !== program.teamId ||
    !appInfo.identifier ||
    !program.bundleIds.includes(appInfo.identifier) ||
    !appInfo.format?.startsWith('app bundle') ||
    !hasTrustedAuthority(appInfo, program.teamId)
  )
    return;

  const helperDetailsRaw = await runCodesign(['-dv', '--verbose=4', physical.executable], 5_000);
  if (helperDetailsRaw === undefined) return;
  const helperInfo = parseCodesignInfo(helperDetailsRaw);
  if (
    helperInfo.teamId !== program.teamId ||
    helperInfo.identifier !== program.helperIdentifier ||
    !helperInfo.executable ||
    !pathsEqual(helperInfo.executable, physical.executable) ||
    !hasTrustedAuthority(helperInfo, program.teamId)
  )
    return;

  const build = await signedBuild(physical.appRoot);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(physical.executable)) hash.update(chunk);
  const after = await physicalMacAppProgram(command, program);
  if (!after) return;
  const { execStat: stamp, appStat: appStamp } = after;
  if (
    stamp.ino !== physical.execStat.ino ||
    stamp.dev !== physical.execStat.dev ||
    stamp.size !== physical.execStat.size ||
    stamp.ctimeNs !== physical.execStat.ctimeNs ||
    stamp.mtimeNs !== physical.execStat.mtimeNs ||
    appStamp.ino !== physical.appStat.ino ||
    appStamp.dev !== physical.appStat.dev
  )
    return;

  return { binaryDigest: hash.digest('hex'), stamp, appStamp, build };
}

export async function verifyMacSignedAppProgram(command: string, program: MacSignedAppProgram) {
  const initial = await verifiedSnapshot(command, program);
  if (!initial) return;
  return {
    command,
    build: initial.build,
    binaryDigest: initial.binaryDigest,
    async isCurrent() {
      // The bundle's signature can change while the helper's stat fields stay identical.
      const current = await verifiedSnapshot(command, program).catch(() => undefined);
      if (!current) return false;
      return (
        initial.build === current.build &&
        initial.binaryDigest === current.binaryDigest &&
        initial.stamp.ino === current.stamp.ino &&
        initial.stamp.dev === current.stamp.dev &&
        initial.appStamp.ino === current.appStamp.ino &&
        initial.appStamp.dev === current.appStamp.dev
      );
    },
  };
}
