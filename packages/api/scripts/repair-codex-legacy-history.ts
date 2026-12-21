/**
 * Operator-only, one pre-v2 native session at a time. Call with a trusted, prefixed
 * Redis reader and independently pinned session coordinates from the desktop.
 * Omit apply for a dry run. The caller must quiesce the desktop and persist an
 * exclusive backup in beforeWrite. Never reachable from normal launch or HTTP.
 */
import { createHash } from 'node:crypto';
import { type FileHandle, lstat, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import Database from 'better-sqlite3';
import { readCodexAccountIdentity } from '../src/config/codex-account-identity.js';
import { assertOrdinaryCodexPolicies } from '../src/config/codex-managed-support.js';
import {
  isCodexAppServerNativeId,
  codexV2OAuthBindings as receipts,
} from '../src/config/native-accounts/codex-app-server-history-owner.js';
import { ordinaryCodexScopeKeys } from '../src/config/native-accounts/codex-ordinary-launch.js';
import { captureCodexOrdinaryNativeProfile } from '../src/config/native-accounts/codex-ordinary-native-profile.js';
import { parseThreadMetadataJson } from '../src/domains/cats/services/stores/ports/ThreadStore.js';
import { SessionChainKeys as sessions } from '../src/domains/cats/services/stores/redis-keys/session-chain-keys.js';
import { ThreadKeys as threads } from '../src/domains/cats/services/stores/redis-keys/thread-keys.js';
import { readAgentResourceFile } from '../src/domains/plugin/declared/agent-adapter/agent-file-resources.js';
import { resolveCatCafeDataRoot } from '../src/utils/cli-process-ownership.js';

interface Ref {
  threadId: string;
  id: string;
  cliSessionId: string;
}
interface Input {
  redis: {
    get(key: string): Promise<string | null>;
    hmget(key: string, ...fields: string[]): Promise<(string | null)[]>;
  };
  projectRoot: string;
  transcripts: string;
  target: Ref;
  control: Ref;
}
const digest = (x: string[]) => createHash('sha256').update(JSON.stringify(x)).digest('hex');
function check(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Error(`Codex history repair refused: ${reason}`);
}
const segment = /^[a-zA-Z0-9_-]{1,128}$/;
async function host(input: Input, ref: Ref, legacy: boolean) {
  const { threadId, id, cliSessionId } = ref;
  check(segment.test(threadId) && segment.test(id) && isCodexAppServerNativeId(cliSessionId), 'invalid coordinates');
  const { redis } = input;
  const [session, thread, cat, userId, cli, status, created, boundary, workspace, ...unsupported] = await redis.hmget(
    sessions.detail(id),
    'id',
    'threadId',
    'catId',
    'userId',
    'cliSessionId',
    'status',
    'createdAt',
    'hostExecutionBoundary',
    'workingDirectory',
    'nativeSessionBinding',
    'externalImport',
    'chainKey',
    'accountRef',
    'sealedAt',
    'sessionPurpose',
    'scopedInvocation',
  );
  check(
    session === id &&
      thread === threadId &&
      cat === 'codex' &&
      userId &&
      cli === cliSessionId &&
      status === 'active' &&
      unsupported.every((x) => x === null),
    'host session',
  );
  const [tid, owner, cwd, deleted, archived, metadata] = await redis.hmget(
    threads.detail(threadId),
    'id',
    'createdBy',
    'projectPath',
    'deletedAt',
    'archivedAt',
    'threadMetadata',
  );
  if (metadata !== null) {
    const parsed = parseThreadMetadataJson(metadata);
    check(parsed && parsed.storageArchive?.at == null, 'archived or invalid thread');
  }
  check(
    tid === threadId &&
      userId === owner &&
      (deleted === null || deleted === '0') &&
      !archived &&
      cwd &&
      isAbsolute(cwd) &&
      (await realpath(cwd)) === cwd &&
      (!workspace || workspace === cwd),
    'host workspace',
  );
  const [active, owned, reverse, removed] = await Promise.all(
    [
      sessions.active(cat, threadId),
      sessions.activeOwner(userId, cat, threadId),
      sessions.byCli(cli),
      threads.tombstone(threadId),
    ].map((k) => redis.get(k)),
  );
  check(active === id && owned === id && reverse === id && removed === null, 'host indices');
  if (legacy) check(boundary === null, 'already scoped');
  else {
    const b = boundary && parse(boundary);
    check(
      b?.clientId === 'openai' &&
        b.implementationKey === 'plugin:official.agent-codex/codex-app-server' &&
        b.accountRef === null &&
        b.workspaceRoot === cwd &&
        b.projectRoot === cwd,
      'control boundary',
    );
  }
  check(created && Number.isSafeInteger(Number(created)) && Number(created) > 0, 'host creation time');
  return { ...ref, userId, cwd, catId: cat, created: Number(created) };
}
type Host = Awaited<ReturnType<typeof host>>;

function parse(line: string) {
  try {
    return JSON.parse(line);
  } catch {
    throw new Error('Codex history repair refused: invalid evidence');
  }
}

// Read only through the first record needed for proof, with a hard scan limit.
async function* lines(handle: FileHandle, size: number) {
  const buf = Buffer.alloc(Math.min(size, 512 * 1024));
  let offset = 0,
    start = 0;
  while (offset < buf.length) {
    const { bytesRead } = await handle.read(buf, offset, Math.min(buf.length - offset, 8192), offset);
    if (!bytesRead) break;
    offset += bytesRead;
    for (let i = offset - bytesRead; i < offset; i++) {
      if (buf[i] !== 10) continue;
      yield buf.toString('utf8', start, i);
      start = i + 1;
    }
  }
}

async function evidence(root: string, file: string, sessionInit = false) {
  const result = await readAgentResourceFile(root, file, new AbortController().signal, async (handle, size) => {
    const s = await handle.stat();
    check(s.uid === process.getuid?.() && s.nlink === 1 && (s.mode & 0o022) === 0, 'unsafe source');
    for await (const line of lines(handle, size)) {
      if (!sessionInit) return parse(line);
      if (!line.includes('session_init')) continue;
      const frame = parse(line);
      if (frame?.event?.type === 'session_init') return frame;
    }
  });
  check(result, 'missing source');
  return result;
}
async function verifyNative(input: Input, h: Host, legacy: boolean) {
  const { cwd, threadId, id, cliSessionId: cli } = h;
  const profile = captureCodexOrdinaryNativeProfile(cwd, process.env);
  assertOrdinaryCodexPolicies(profile.credentialHome);
  const login = readCodexAccountIdentity(profile.credentialHome);
  check(login, 'current OAuth identity');
  const dbPath = join(profile.sqliteHome, 'state_5.sqlite');
  const stat = await lstat(dbPath);
  check(
    stat.isFile() &&
      stat.nlink === 1 &&
      stat.uid === process.getuid?.() &&
      !(stat.mode & 0o022) &&
      (await realpath(dbPath)) === dbPath,
    'native index location',
  );
  const database = new Database(dbPath, { readonly: true, fileMustExist: true });
  const origin = legacy ? 'cat-cafe' : 'clowder-ai';
  const row = (() => {
    try {
      return database
        .prepare<
          string[],
          { rollout_path: string; created_at_ms: number }
        >(`SELECT rollout_path,created_at_ms FROM threads
    WHERE id=? AND archived=0 AND cwd=? AND model_provider='openai' AND source='vscode'
    AND originator=? AND creator_user_id=? AND creator_account_id=?`)
        .get(cli, cwd, origin, login.userId, login.workspaceId);
    } finally {
      database.close();
    }
  })();
  check(row && typeof row.rollout_path === 'string' && typeof row.created_at_ms === 'number', 'native index');
  const created = row.created_at_ms;
  const path = relative(profile.stateRoot, row.rollout_path);
  check(
    /^sessions\/\d{4}\/\d{2}\/\d{2}\/rollout-[\dT-]+-[a-f0-9-]+\.jsonl$/.test(path) &&
      path.endsWith(`-${cli}.jsonl`) &&
      join(profile.stateRoot, path) === row.rollout_path,
    'native rollout path',
  );
  const first = await evidence(profile.stateRoot, path);
  const m = first.payload;
  check(
    first.type === 'session_meta' &&
      m?.id === cli &&
      m.session_id === cli &&
      m.originator === origin &&
      m.source === 'vscode' &&
      m.cwd === cwd &&
      m.model_provider === 'openai' &&
      m.account_scoped === true &&
      m.creator_user_id === login.userId &&
      m.creator_account_id === login.workspaceId &&
      Math.abs(Date.parse(m.timestamp) - created) < 1000,
    'native metadata',
  );
  const init = await evidence(
    input.transcripts,
    join('threads', threadId, 'codex', 'sessions', id, 'events.live.jsonl'),
    true,
  );
  const event = init?.event;
  check(
    init &&
      init.threadId === threadId &&
      init.sessionId === id &&
      init.catId === 'codex' &&
      init.cliSessionId === cli &&
      event.catId === 'codex' &&
      event.sessionId === cli &&
      event.metadata?.sessionId === cli &&
      event.metadata.provider === (legacy ? 'openai' : 'acp') &&
      h.created <= created &&
      created - h.created < 120000 &&
      Number.isSafeInteger(init.t) &&
      init.t >= created &&
      init.t - created < 120000,
    'host session_init',
  );
  return {
    ...ordinaryCodexScopeKeys(h, id, input.projectRoot, cwd, profile),
    identity: digest([login.userId, login.workspaceId]),
    created,
    cli,
  };
}

type Proof = Awaited<ReturnType<typeof verifyNative>>;
async function authorize(p: Proof) {
  const signal = new AbortController().signal;
  const opened = await receipts.open(p.historyKey, p.cli, { requireAccount: true, signal });
  check(opened && (await opened.authorizeAccount(p.identity, signal)), 'receipt owner');
}
async function verify(input: Input) {
  const { projectRoot, transcripts } = input;
  check(
    (await realpath(projectRoot)) === projectRoot && (await realpath(transcripts)) === transcripts,
    'physical roots',
  );
  const target = await host(input, input.target, true);
  const control = await host(input, input.control, false);
  check(
    target.userId === control.userId &&
      target.cwd === control.cwd &&
      target.threadId !== control.threadId &&
      target.cliSessionId !== control.cliSessionId,
    'independent control',
  );
  const p = await verifyNative(input, target, true);
  const c = await verifyNative(input, control, false);
  const root = join(await realpath(resolveCatCafeDataRoot()), 'codex-v2-oauth-bindings');
  const cutoff = (await lstat(root)).birthtimeMs;
  check(p.identity === c.identity && p.created < c.created && p.created < cutoff, 'pre-v2 provenance');
  const marker = join(root, digest([c.historyKey, c.cli]));
  check((await lstat(marker)).size === 129, 'control receipt');
  await authorize(c);
  check(!(await receipts.inspect(p.key, p.cli)), 'has legacy receipt');
  const existing = await receipts.inspect(p.historyKey, p.cli);
  if (existing) await authorize(p);
  return { ...p, existing: !!existing };
}

export async function repairLegacyCodexHistory(input: Input, apply?: { beforeWrite: () => Promise<void> }) {
  const proof = await verify(input);
  if (proof.existing) return 'already-bound';
  if (!apply) return 'eligible';
  await apply.beforeWrite();
  const current = await verify(input);
  check(
    current.historyKey === proof.historyKey &&
      current.key === proof.key &&
      current.identity === proof.identity &&
      current.cli === proof.cli &&
      !current.existing,
    'state changed',
  );
  check(
    await receipts.record(current.historyKey, current.cli, digest([current.historyKey, current.identity])),
    'exclusive write',
  );
  await authorize(current);
  return 'repaired';
}
