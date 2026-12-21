import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import Database from 'better-sqlite3';
import { repairLegacyCodexHistory } from '../../../scripts/repair-codex-legacy-history.js';
import { codexV2OAuthBindings as receipts } from '../../../src/config/native-accounts/codex-app-server-history-owner.js';
import { ordinaryCodexScopeKeys } from '../../../src/config/native-accounts/codex-ordinary-launch.js';
import { captureCodexOrdinaryNativeProfile } from '../../../src/config/native-accounts/codex-ordinary-native-profile.js';

const digest = (x: string[]) => createHash('sha256').update(JSON.stringify(x)).digest('hex');
const identity = digest(['native-user', 'workspace']);
const wrong = digest(['other-user', 'workspace']);

async function fixture(t: TestContext, controlIdentity = identity) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'legacy-codex-')));
  const home = join(root, 'home');
  const cwd = join(root, 'work');
  const dbPath = join(home, 'state_5.sqlite');
  const before = { ...process.env };
  Object.assign(process.env, { CODEX_HOME: home, CODEX_SQLITE_HOME: home, CAT_CAFE_DATA_DIR: root });
  t.after(() => {
    for (const k of ['CODEX_HOME', 'CODEX_SQLITE_HOME', 'CAT_CAFE_DATA_DIR']) {
      if (before[k] === undefined) delete process.env[k];
      else process.env[k] = before[k];
    }
  });
  await mkdir(join(home, 'sessions', '2026', '01', '01'), { recursive: true });
  await mkdir(cwd);
  const claims = Buffer.from(
    JSON.stringify({
      'https://api.openai.com/auth': { chatgpt_user_id: 'native-user', chatgpt_account_id: 'workspace' },
    }),
  ).toString('base64url');
  await writeFile(
    join(home, 'auth.json'),
    JSON.stringify({ tokens: { id_token: `fixture.${claims}.fixture`, account_id: 'workspace' } }),
  );
  const db = new Database(dbPath);
  t.after(() => db.close());
  db.exec(
    'CREATE TABLE threads (id TEXT PRIMARY KEY,rollout_path TEXT,created_at_ms INTEGER,source TEXT,model_provider TEXT,cwd TEXT,originator TEXT,archived INTEGER,creator_user_id TEXT,creator_account_id TEXT)',
  );
  const indices = new Map<string, string>();
  const hashes = new Map<string, Record<string, string>>();
  const redis = {
    get: async (key: string) => indices.get(key) ?? null,
    hmget: async (key: string, ...fields: string[]) => fields.map((f) => hashes.get(key)?.[f] ?? null),
  };
  const profile = captureCodexOrdinaryNativeProfile(cwd, process.env);
  async function add(legacy: boolean) {
    const threadId = `thread_${randomUUID().replaceAll('-', '')}`;
    const id = randomUUID();
    const cliSessionId = randomUUID();
    const userId = 'host-owner';
    const time = Date.parse(legacy ? '2026-01-01T01:00:00Z' : '2026-01-01T02:00:00Z');
    const originator = legacy ? 'cat-cafe' : 'clowder-ai';
    const host: Record<string, string> = {
      id,
      threadId,
      cliSessionId,
      userId,
      catId: 'codex',
      status: 'active',
      createdAt: String(time - 400),
    };
    if (!legacy)
      host.hostExecutionBoundary = JSON.stringify({
        clientId: 'openai',
        implementationKey: 'plugin:official.agent-codex/codex-app-server',
        accountRef: null,
        workspaceRoot: cwd,
        projectRoot: cwd,
      });
    hashes.set(`session:${id}`, host);
    hashes.set(`thread:${threadId}`, { id: threadId, createdBy: userId, projectPath: cwd });
    for (const key of [
      `session-cli:${cliSessionId}`,
      `session-active:codex:${threadId}`,
      `session-active:codex:${threadId}:owner:${userId}`,
    ])
      indices.set(key, id);
    const dir = join(root, 'threads', threadId, 'codex', 'sessions', id);
    await mkdir(dir, { recursive: true });
    const transcript = join(dir, 'events.live.jsonl');
    await writeFile(
      transcript,
      `${JSON.stringify({
        threadId,
        catId: 'codex',
        sessionId: id,
        cliSessionId,
        t: time + 10,
        event: {
          type: 'session_init',
          catId: 'codex',
          sessionId: cliSessionId,
          metadata: { sessionId: cliSessionId, provider: legacy ? 'openai' : 'acp' },
        },
      })}\n`,
    );
    const rollout = join(home, 'sessions', '2026', '01', '01', `rollout-2026-01-01T01-00-00-${cliSessionId}.jsonl`);
    const meta = {
      id: cliSessionId,
      session_id: cliSessionId,
      account_scoped: true,
      creator_user_id: 'native-user',
      creator_account_id: 'workspace',
      model_provider: 'openai',
      cwd,
      originator,
      source: 'vscode',
      timestamp: new Date(time).toISOString(),
    };
    await writeFile(rollout, `${JSON.stringify({ type: 'session_meta', payload: meta })}\n`);
    db.prepare('INSERT INTO threads VALUES (?,?,?,?,?,?,?,?,?,?)').run(
      cliSessionId,
      rollout,
      time,
      'vscode',
      'openai',
      cwd,
      originator,
      0,
      'native-user',
      'workspace',
    );
    const scope = ordinaryCodexScopeKeys({ threadId, catId: 'codex', userId }, id, root, cwd, profile);
    if (!legacy)
      assert.ok(await receipts.record(scope.historyKey, cliSessionId, digest([scope.historyKey, controlIdentity])));
    return { ref: { threadId, id, cliSessionId }, host, rollout, transcript, meta, scope };
  }
  const target = await add(true),
    control = await add(false);
  const input = { redis, projectRoot: root, transcripts: root, target: target.ref, control: control.ref };
  const open = () =>
    receipts.open(target.scope.historyKey, target.ref.cliSessionId, {
      requireAccount: true,
      signal: t.signal,
      legacyScope: target.scope.key,
    });
  const repair = () => repairLegacyCodexHistory(input, { beforeWrite: async () => {} });
  return { input, target, control, db, open, repair, indices, hashes };
}

test('an independently verified pre-v2 session keeps its original UUID and checks the OAuth owner on resume', async (t) => {
  const f = await fixture(t);
  assert.equal(await f.open(), undefined);
  assert.equal(await repairLegacyCodexHistory(f.input), 'eligible');
  assert.equal(await f.open(), undefined);
  assert.equal(await f.repair(), 'repaired');
  const resumed = await f.open();
  assert.ok(resumed && (await resumed.authorizeAccount(identity, t.signal)));
  assert.ok(await resumed.commit(f.target.ref.cliSessionId));
  assert.equal(await resumed.commit(f.control.ref.cliSessionId), false);
  assert.equal(await (await f.open())?.authorizeAccount(wrong, t.signal), false);
  assert.equal(await f.repair(), 'already-bound');
});

test('no repair with foreign, ambiguous, unscoped or stale evidence', async (t) => {
  const f = await fixture(t),
    { target, control, indices, db } = f;
  const reject = async () => {
    await assert.rejects(f.repair());
    assert.equal(await f.open(), undefined);
  };
  const id = target.ref.id,
    cli = target.ref.cliSessionId;
  for (const k of [
    `session-cli:${cli}`,
    `session-active:codex:${target.ref.threadId}`,
    `session-active:codex:${target.ref.threadId}:owner:host-owner`,
  ]) {
    indices.set(k, control.ref.id);
    await reject();
    indices.set(k, id);
  }
  for (const [field, value] of Object.entries({
    userId: 'foreign',
    cliSessionId: control.ref.cliSessionId,
    status: 'sealed',
    chainKey: 'other',
    sessionPurpose: 'watcher',
    scopedInvocation: '{}',
    externalImport: '{}',
    nativeSessionBinding: '{}',
    hostExecutionBoundary: '{}',
    workingDirectory: '/other',
  })) {
    const prior = target.host[field];
    target.host[field] = value;
    await reject();
    if (prior === undefined) delete target.host[field];
    else target.host[field] = prior;
  }
  const thread = f.hashes.get(`thread:${target.ref.threadId}`);
  assert.ok(thread);
  thread.createdBy = 'other';
  await reject();
  thread.createdBy = 'host-owner';
  thread.threadMetadata = JSON.stringify({ v: 1, storageArchive: { at: 500, operationId: 'fixture' } });
  await reject();
  thread.threadMetadata = JSON.stringify({ v: 1, storageArchive: { at: null, operationId: 'fixture' } });
  assert.equal(await repairLegacyCodexHistory(f.input), 'eligible');
  thread.threadMetadata = '{';
  await reject();
  delete thread.threadMetadata;
  thread.deletedAt = '500';
  await reject();
  thread.deletedAt = '0';
  assert.equal(await repairLegacyCodexHistory(f.input), 'eligible');
  delete thread.deletedAt;
  const original = thread.projectPath;
  thread.projectPath = f.input.projectRoot;
  await reject();
  thread.projectPath = original;
  for (const [field, value] of [
    ['creator_account_id', 'other'],
    ['creator_user_id', 'other'],
    ['archived', 1],
    ['originator', 'clowder-ai'],
    ['cwd', f.input.projectRoot],
    ['rollout_path', control.rollout],
  ] as const) {
    const old = db
      .prepare<[string], { old: string | number }>(`SELECT ${field} AS old FROM threads WHERE id=?`)
      .get(cli);
    assert.ok(old);
    db.prepare(`UPDATE threads SET ${field}=? WHERE id=?`).run(value, cli);
    await reject();
    db.prepare(`UPDATE threads SET ${field}=? WHERE id=?`).run(old.old, cli);
  }
  for (const patch of [
    { account_scoped: false },
    { creator_account_id: 'other' },
    { creator_user_id: 'other' },
    { session_id: control.ref.cliSessionId },
    { originator: 'other' },
    { cwd: f.input.projectRoot },
    { timestamp: 'invalid' },
  ]) {
    await writeFile(
      target.rollout,
      `${JSON.stringify({ type: 'session_meta', payload: { ...target.meta, ...patch } })}\n`,
    );
    await reject();
  }
  await writeFile(target.rollout, `${JSON.stringify({ type: 'session_meta', payload: target.meta })}\n`);
  await assert.rejects(repairLegacyCodexHistory({ ...f.input, control: target.ref }, { beforeWrite: async () => {} }));
  await assert.rejects(
    repairLegacyCodexHistory(f.input, {
      beforeWrite: async () => {
        throw new Error('backup unavailable');
      },
    }),
    /backup unavailable/,
  );
  await assert.rejects(
    repairLegacyCodexHistory(f.input, {
      beforeWrite: async () => {
        indices.delete(`session-cli:${cli}`);
      },
    }),
    /indices/,
  );
  assert.equal(await f.open(), undefined);
  indices.set(`session-cli:${cli}`, id);
  await writeFile(target.transcript, `${JSON.stringify({ cliSessionId: cli, event: { type: 'error' } })}\n`);
  await reject();
});

test('a link to a different native rollout cannot prove access', async (t) => {
  const f = await fixture(t);
  const linked = f.target.rollout.replace('T01-00-00-', 'T02-00-00-');
  await symlink(f.target.rollout, linked);
  f.db.prepare('UPDATE threads SET rollout_path=? WHERE id=?').run(linked, f.target.ref.cliSessionId);
  await assert.rejects(f.repair(), /missing source/);
  assert.equal(await f.open(), undefined);
});

test('a conflicting target or control receipt cannot be overwritten', async (t) => {
  const f = await fixture(t, wrong);
  await assert.rejects(f.repair(), /receipt owner/);
  assert.equal(await f.open(), undefined);
  const g = await fixture(t);
  const { historyKey } = g.target.scope;
  assert.ok(await receipts.record(historyKey, g.target.ref.cliSessionId, digest([historyKey, wrong])));
  await assert.rejects(g.repair(), /receipt owner/);
  assert.equal(await (await g.open())?.authorizeAccount(identity, t.signal), false);
  assert.equal(await (await g.open())?.authorizeAccount(wrong, t.signal), true);
});
