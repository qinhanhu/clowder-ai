import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import { captureCodexLaunchPolicy } from '../../../src/config/codex-cli.js';
import { codexV2OAuthBindings as receipts } from '../../../src/config/native-accounts/codex-app-server-history-owner.js';
import {
  canRecoverOrdinaryCodexHistory,
  readOrdinaryCodexScope,
} from '../../../src/config/native-accounts/codex-ordinary-launch.js';
import { captureCodexOrdinaryNativeProfile } from '../../../src/config/native-accounts/codex-ordinary-native-profile.js';

const native = '019a643b-2c83-7d82-81fc-b1b6498e2f8a';
const foreign = '019a643b-2c83-7d82-81fc-b1b6498e2f8b';
const identity = 'a'.repeat(64);
const other = 'b'.repeat(64);
const digest = (value: string[]) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const ref = 'plugin:official.agent-codex/codex-app-server';

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'codex-history-')));
  const home = join(root, '.codex');
  const cwd = join(root, 'work');
  await Promise.all([mkdir(cwd), mkdir(join(home, 'auth.json'), { recursive: true })]);
  const previous = process.env.CAT_CAFE_DATA_DIR;
  process.env.CAT_CAFE_DATA_DIR = root;
  t.after(async () => {
    if (previous === undefined) delete process.env.CAT_CAFE_DATA_DIR;
    else process.env.CAT_CAFE_DATA_DIR = previous;
    await rm(root, { recursive: true, force: true });
  });
  t.mock.method(catRegistry, 'tryGet', () => ({
    config: { clientId: 'openai', carrier: 'app_server', configurationSource: 'native_tool', agentProvider: ref },
  }));
  const owner = { userId: 'user', threadId: 'thread', catId: 'fixture-codex', invocationId: 'invocation' };
  const configure = (version: string) =>
    writeFile(
      join(home, 'config.toml'),
      [
        '[mcp_servers.node_repl]',
        'command = "node_repl"',
        '[mcp_servers.node_repl.env]',
        `BROWSER_USE_CODEX_APP_VERSION = "${version}"`,
        `NODE_REPL_TRUSTED_SERVICES = "browser/${version}/service"`,
      ].join('\n'),
    );
  const env = { HOME: root, CODEX_HOME: home, CODEX_SQLITE_HOME: home };
  function context({ project = root, work = cwd, session = 'logical', cat = owner.catId, profileHome = home } = {}) {
    const accountEnv = { ...env, CODEX_HOME: profileHome };
    return {
      action: 'openSession' as const,
      invocationId: owner.invocationId,
      cwd: work,
      accountEnv,
      nativeLaunch: {
        catId: cat,
        durableSessionId: session,
        projectRoot: project,
        workingDirectory: work,
        unsupportedFeatures: false,
        codexOrdinary: {
          profile: captureCodexOrdinaryNativeProfile(work, accountEnv),
          policy: captureCodexLaunchPolicy({}),
        },
      },
    };
  }
  function scope(ctx = context(), overrides = {}) {
    return readOrdinaryCodexScope(ctx, {
      execution: { ...owner, catId: ctx.nativeLaunch.catId, ...overrides },
      async take() {
        return assert.fail('scope lookup must not launch Codex');
      },
    });
  }
  return { configure, scope, context, root, cwd, owner };
}

function open(scope: Awaited<ReturnType<typeof readOrdinaryCodexScope>>, signal: AbortSignal, id?: string) {
  return receipts.open(scope.historyKey, id, { requireAccount: true, signal, legacyScope: scope.key });
}

test('ordinary Codex resumes after a Desktop MCP update without reusing the launch or consent scope', async (t) => {
  const f = await fixture(t);
  await f.configure('v1');
  const frozen = f.context();
  const original = await f.scope(frozen);
  const created = await open(original, t.signal);
  assert.ok(created && (await created.authorizeAccount(identity, t.signal)) && (await created.commit(native)));
  await f.configure('v2');
  await assert.rejects(f.scope(frozen), /scope changed/);
  const current = await f.scope();
  assert.notEqual(current.key, original.key);
  assert.notEqual(current.profile.revision, original.profile.revision);
  const resumed = await open(current, t.signal, native);
  assert.ok(resumed, 'changing the browser MCP version must not orphan the saved native ID');
  assert.ok(await resumed.authorizeAccount(identity, t.signal));
  assert.equal(await resumed.commit(native), true);
  assert.equal(await (await open(current, t.signal, native))?.authorizeAccount(other, t.signal), false);
  assert.equal(await open(current, t.signal, foreign), undefined);
  for (const scope of [
    await f.scope(undefined, { userId: 'other' }),
    await f.scope(undefined, { threadId: 'other' }),
    await f.scope(f.context({ cat: 'other' })),
    await f.scope(f.context({ session: 'other' })),
    await f.scope(f.context({ project: f.cwd })),
    await f.scope(f.context({ work: f.root })),
    await f.scope(f.context({ profileHome: f.cwd })),
  ])
    assert.equal(await open(scope, t.signal, native), undefined);
});

test('an old receipt requires the original OAuth owner and exact native ID before promotion', async (t) => {
  const f = await fixture(t);
  await f.configure('v1');
  const old = await f.scope();
  assert.equal(
    old.key,
    digest([
      'ordinary-codex',
      f.owner.userId,
      f.owner.threadId,
      f.owner.catId,
      'logical',
      f.root,
      f.cwd,
      old.profile.revision,
    ]),
  );
  assert.ok(await receipts.record(old.key, native, digest([old.key, identity])));
  const denied = await open(old, t.signal, native);
  assert.ok(denied);
  assert.equal(await denied.authorizeAccount(other, t.signal), false);
  assert.equal(await denied.commit(native), false);
  assert.equal(await receipts.inspect(old.historyKey, native), undefined);
  const allowed = await open(old, t.signal, native);
  assert.ok(allowed && (await allowed.authorizeAccount(identity, t.signal)));
  assert.equal(await allowed.commit(foreign), false);
  assert.equal(await receipts.inspect(old.historyKey, foreign), undefined);
  assert.ok(await allowed.commit(native));
  assert.ok(await receipts.inspect(old.key, native));
  await f.configure('v2');
  const now = await f.scope();
  const resumed = await open(now, t.signal, native);
  assert.ok(resumed && (await resumed.authorizeAccount(identity, t.signal)));
  assert.equal(
    await canRecoverOrdinaryCodexHistory(
      { ...f.owner, id: 'logical', cliSessionId: native } as Parameters<typeof canRecoverOrdinaryCodexHistory>[0],
      {
        providerOptions: { codexOrdinaryNativeProfile: now.profile },
        implementation: { key: ref },
        projectRoot: f.root,
        workspace: { workingDirectory: f.cwd },
      } as Parameters<typeof canRecoverOrdinaryCodexHistory>[1],
    ),
    false,
    'known history must not be offered for replacement',
  );
});

test('a legacy marker cannot override a different or malformed current receipt', async (t) => {
  const f = await fixture(t);
  const s = await f.scope();
  assert.ok(await receipts.record(s.key, native, digest([s.key, identity])));
  assert.ok(await receipts.record(s.historyKey, native, digest([s.historyKey, other])));
  const current = await open(s, t.signal, native);
  assert.ok(current);
  assert.equal(await current.authorizeAccount(identity, t.signal), false);
  const marker = join(f.root, 'codex-v2-oauth-bindings', digest([s.historyKey, native]));
  await writeFile(marker, 'invalid');
  await assert.rejects(open(s, t.signal, native), /binding.*invalid/i);
  assert.equal(await readFile(marker, 'utf8'), 'invalid');
});
