import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { RuntimeInteractionOwner } from '@cat-cafe/shared';
import { areWin32DirectoriesAclPrivate, hardenWin32PrivateDirectoryAcl } from '../../config/win32-fs-security.js';
import { resolveCatCafeDataRoot } from '../../utils/cli-process-ownership.js';
import { pathsEqual } from '../../utils/project-path.js';
import type { RuntimeInteractionPort } from './ports/RuntimeInteractionPort.js';

const pending = new Set<string>();

export async function requireStoredNativeConsent(input: {
  directory: string;
  owner: RuntimeInteractionOwner;
  projectRoot: string;
  cwd: string;
  profileRevision: string;
  fingerprint: string;
  signedUpdate?: { policy: string; build: number };
  prompt: Pick<
    Extract<Parameters<RuntimeInteractionPort['request']>[0], { kind: 'approval' }>,
    'provider' | 'title' | 'description' | 'decisions'
  >;
  port?: Pick<RuntimeInteractionPort, 'request'>;
  signal: AbortSignal;
  assertCurrent(): Promise<void>;
}): Promise<void> {
  const { directory, owner, projectRoot, cwd, profileRevision, fingerprint, prompt, port, signal, assertCurrent } =
    input;
  const dataRoot = await realpath(resolveCatCafeDataRoot());
  const root = join(dataRoot, directory);
  const update = input.signedUpdate;
  const scope = (revision: string) =>
    createHash('sha256')
      .update(JSON.stringify([owner.userId, owner.catId, projectRoot, cwd, revision]))
      .digest('hex');
  const legacyPath = join(root, scope(profileRevision));
  const path = update ? join(root, scope('signed-desktop-v1:' + update.policy)) : legacyPath;
  const inspect = async (target = path) => {
    const directory = await lstat(root).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    });
    if (!directory) return;
    if (!directory.isDirectory() || !pathsEqual(await realpath(root), root) || !areWin32DirectoriesAclPrivate([root]))
      throw new Error('Native consent storage is unsafe');
    const file = await lstat(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    });
    if (!file) return;
    if (!file.isFile() || file.size > (target === legacyPath ? 75 : 90) || !pathsEqual(await realpath(target), target))
      throw new Error('Native consent record is unsafe');
    return readFile(target, 'utf8');
  };
  const suffix = update ? update.build + ':' + fingerprint : fingerprint;
  const accepted = 'accepted:' + suffix;
  signal.throwIfAborted();
  const existing = await inspect();
  if (update) {
    const legacy = await inspect(legacyPath);
    if (legacy !== undefined && !/^accepted:[a-f0-9]{64}$/.test(legacy))
      throw new Error('The frozen native configuration was changed or rejected');
    // A legacy receipt proves only one exact launch. Never silently broaden it to future versions.
    if (existing === undefined && legacy === 'accepted:' + fingerprint) {
      await assertCurrent();
      signal.throwIfAborted();
      return;
    }
  }
  if (existing === accepted) {
    await assertCurrent();
    signal.throwIfAborted();
    return;
  }
  const previous = update && existing?.match(/^accepted:([1-9]\d{0,14}):[a-f0-9]{64}$/);
  if (existing !== undefined && !previous) throw new Error('The frozen native configuration was changed or rejected');
  const upgrade = update && previous && update.build > Number(previous[1]);
  const askOwner = async () => {
    if (!port) throw new Error('The owner must confirm retaining the native configuration');
    const decision = await port.request(
      {
        version: 1,
        interactionId: randomUUID(),
        owner,
        ...prompt,
        createdAt: Date.now(),
        kind: 'approval',
      },
      { signal },
    );
    if (decision.kind !== 'decision' || !['retain', 'decline'].includes(decision.decisionId))
      throw new Error('The owner decision is unavailable');
    return decision.decisionId === 'retain';
  };
  if (pending.has(path)) throw new Error('The owner must confirm retaining the native configuration');
  pending.add(path);
  try {
    signal.throwIfAborted();
    const retain = upgrade || (await askOwner());
    signal.throwIfAborted();
    await assertCurrent();
    signal.throwIfAborted();

    const created = await mkdir(root, { recursive: true, mode: 0o700 });
    if (created) hardenWin32PrivateDirectoryAcl(root);
    const latest = await inspect();
    if (latest !== existing) {
      if (latest === accepted && retain) return;
      throw new Error('The frozen native configuration was changed or rejected');
    }
    const record = retain ? accepted : 'declined:' + suffix;
    const destination = previous ? path + '.' + randomUUID() : path;
    await writeFile(destination, record, { mode: 0o600, flag: 'wx' });
    if (previous) await rename(destination, path);
    if (!retain) throw new Error('The owner rejected retaining the native configuration');
  } finally {
    pending.delete(path);
  }
}
