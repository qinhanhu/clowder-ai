import { createHash } from 'node:crypto';
import { lstat, opendir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import type { SessionRecord } from '@cat-cafe/shared';
import { resolveAgyProfileHome } from '../../../../../config/native-accounts/agy-profile-home.js';
import { resolveCatCafeDataRoot } from '../../../../../utils/cli-process-ownership.js';
import { readAgentResourceFile } from '../../../../plugin/declared/agent-adapter/agent-file-resources.js';
import { isPrivateDirectorySecure } from '../../../../plugin/declared/agent-adapter/launch/agent-adapter-platform-process.js';
import {
  agyAdapterRef,
  matchesRuntimeOfficialAgentProvider,
} from '../../../../plugin/declared/agent-adapter-official-clients.js';
import { isHomeSession } from '../../session/session-scope.js';
import type { FrozenExecutionBinding } from './execution-account-binding.js';

type AgyCarrier = NonNullable<SessionRecord['nativeSessionBinding']>['carrier'];

/** Use the frozen launch, including on a hot switch where the plugin key did not change. */
export function managedAgyCarrier(binding: FrozenExecutionBinding): AgyCarrier | undefined {
  const member = binding.catConfig;
  if (member?.clientId !== 'google' || !matchesRuntimeOfficialAgentProvider(binding.implementation?.key, agyAdapterRef))
    return;
  const profile = member.agyProfile;
  if (!profile?.enabled) return;
  if (member.carrier === 'cli' && profile.carrier === 'native' && !binding.registeredAcpLaunch)
    return 'agy_stream_json';
  if (member.carrier === 'acp' && binding.registeredAcpLaunch?.agyProfile?.carrier === 'acp') return 'agy_acp';
}

// Old bundled CLI sessions only wrote a digest marker in the private role profile's sibling
// directory. It tells us which transport created this exact ID, never that we may resume it.
async function priorPluginCarrier(
  record: SessionRecord,
  binding: FrozenExecutionBinding,
  target: AgyCarrier,
  signal: AbortSignal,
): Promise<AgyCarrier | undefined> {
  const { catId, cliSessionId } = record;
  if (!cliSessionId || !/^[a-zA-Z0-9_-]{1,200}$/.test(cliSessionId) || !/^[\w-]+$/.test(catId)) return;
  const digest = createHash('sha256').update(cliSessionId).digest('hex');
  const home = resolveAgyProfileHome(catId, binding.catConfig?.agyProfile, true);
  if (!home) return;
  const acp = join(home, 'acp');
  const file = join(acp, 'bindings', digest);
  const present = await lstat(file).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'ENOENT') throw err;
    return undefined;
  });
  // A marker for the selected transport (even an unreadable one) must go to
  // the adapter for its normal exact-resume checks. Never rotate on failure.
  if (target === 'agy_acp' ? present : !present) return;
  if (present) {
    if (!present.isFile() || !isPrivateDirectorySecure([acp])) return;
    const valid = await readAgentResourceFile(acp, join('bindings', digest), signal, async (handle, size) => {
      if (size > 16384) return false;
      const saved = JSON.parse(await handle.readFile('utf8'));
      return (
        saved?.v === 1 &&
        saved.carrier === 'agy_acp' &&
        saved.cliSessionId === cliSessionId &&
        saved.profileHome === acp
      );
    });
    if (!valid) return;
  }
  const dataRoot = await realpath(resolveCatCafeDataRoot());
  const root = join(dataRoot, 'agy-adapter');
  const rootEntry = await lstat(root).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'ENOENT') throw err;
    return undefined;
  });
  if (!rootEntry) return present ? 'agy_acp' : undefined;
  if (!isPrivateDirectorySecure([root])) return;
  let match = false;
  for await (const entry of await opendir(root)) {
    signal.throwIfAborted();
    if (!entry.isDirectory() || !/^[a-f0-9]{64}$/.test(entry.name)) continue;
    const scope = join(root, entry.name);
    const found = await readAgentResourceFile(
      root,
      join(entry.name, 'bindings', digest),
      signal,
      async (handle, size) => size === 64 && /^[a-f0-9]{64}$/.test(await handle.readFile('utf8')),
    );
    if (!found) continue;
    if (
      present ||
      match ||
      !isPrivateDirectorySecure([
        scope,
        join(scope, 'profiles'),
        join(scope, 'profiles', catId),
        join(scope, 'bindings'),
      ])
    )
      return;
    match = true;
  }
  return present ? 'agy_acp' : match ? 'agy_stream_json' : undefined;
}

/** A failed resume alone is never a reason to abandon the current session. */
export async function changedAgyCarrier(
  record: SessionRecord,
  target: AgyCarrier,
  binding: FrozenExecutionBinding,
  signal: AbortSignal,
): Promise<boolean> {
  if (!isHomeSession(record) || !record.cliSessionId || record.externalImport || record.status !== 'active')
    return false;
  const native = record.nativeSessionBinding;
  const saved = record.hostExecutionBoundary;
  if (native && (native.v !== 1 || native.cliSessionId !== record.cliSessionId)) return false;
  if (
    saved &&
    (saved.v !== 1 ||
      saved.clientId !== 'google' ||
      !matchesRuntimeOfficialAgentProvider(saved.implementationKey, agyAdapterRef))
  )
    return false;
  if (native && saved && native.carrier !== saved.carrier) return false;
  let prior = native?.carrier ?? saved?.carrier;
  if (!native && !saved) {
    try {
      prior = await priorPluginCarrier(record, binding, target, signal);
    } catch {
      signal.throwIfAborted();
      return false;
    }
  }
  return (prior === 'agy_stream_json' || prior === 'agy_acp') && prior !== target;
}
