import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { agyOAuthFile } from '../../../dist/config/agy-account.js';
import { acquireNativeProcessLease } from '../../../dist/domains/plugin/declared/agent-adapter/native-profile-lease/acquire.js';

const layout = {
  runDirectory: '.cat-cafe-native-runs',
  runMarker: { prefix: '--gemini_dir=', path: '.gemini' },
  orphanCredentialDirectory: ['.gemini', 'config', 'cat-cafe-credentials'],
};

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'native-account-'));
  const leases = [];
  t.after(async () => {
    for (const lease of leases) await lease.close();
    rmSync(root, { recursive: true, force: true });
  });
  const accountHome = join(root, 'account');
  mkdirSync(join(accountHome, '.gemini', 'antigravity-cli'), { recursive: true, mode: 0o700 });
  const login = (remainingMs) =>
    writeFileSync(
      agyOAuthFile(accountHome),
      JSON.stringify({
        auth_method: 'consumer',
        token: {
          access_token: 'fixture',
          refresh_token: 'fixture-refresh',
          expiry: new Date(Date.now() + remainingMs),
        },
      }),
      { mode: 0o600 },
    );
  function options(id) {
    const home = join(root, id);
    const runHome = join(home, layout.runDirectory, 'run-test');
    mkdirSync(runHome, { recursive: true });
    return { home, runHome, accountHome, invocationId: id, layout, fileAccount: true };
  }
  async function start(id, signal = AbortSignal.timeout(3000), conversationId) {
    const lease = await acquireNativeProcessLease({ ...options(id), signal, conversationId });
    leases.push(lease);
    return lease;
  }
  return { start, login, options };
}

const posix = { skip: process.platform === 'win32' };

test('two independent profiles sharing a fresh login launch before either verified init', posix, async (t) => {
  const { start, login } = fixture(t);
  login(3_600_000);
  const first = await start('first');
  const second = await start('second');
  await assert.rejects(start('first', AbortSignal.timeout(100)), { name: 'AbortError' });
  await first.bindConversation('a');
  await assert.rejects(start('first', AbortSignal.timeout(100), 'a'), { name: 'AbortError' });
  login(60_000);
  await assert.rejects(start('near', AbortSignal.timeout(100)), { name: 'AbortError' });
  await second.bindConversation('b');
  const near = await start('near');
  await assert.rejects(start('other', AbortSignal.timeout(100)), { name: 'AbortError' });
  await near.close();
});

test('waiting launches recheck the refreshed login only after the exclusive owner binds', posix, async (t) => {
  const { start, login } = fixture(t);
  login(-1000);
  const refreshing = await start('writer');
  let entered = false;
  const pending = start('second').then((lease) => {
    entered = true;
    return lease;
  });
  await delay(50);
  login(3_600_000);
  await delay(300);
  assert.equal(entered, false);
  await refreshing.bindConversation('a');
  const next = await pending;
  const third = await start('third');
  await third.close();
  await next.close();
});

test('an absent file login cannot admit a native CLI', posix, async (t) => {
  const { start } = fixture(t);
  await assert.rejects(start('missing'), /login unavailable/);
});

test('a crashed process does not release its live peer or block a later refresh', posix, async (t) => {
  const { start, login, options } = fixture(t);
  login(3_600_000);
  const moduleUrl = new URL(
    '../../../dist/domains/plugin/declared/agent-adapter/native-profile-lease/acquire.js',
    import.meta.url,
  );
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { acquireNativeProcessLease } from '${moduleUrl.href}';
     await acquireNativeProcessLease({ ...JSON.parse(process.argv[1]), signal: new AbortController().signal });
     process.send('ready');
     process.on('disconnect', () => process.exit(0));`,
      JSON.stringify(options('child')),
    ],
    { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] },
  );
  t.after(() => {
    if (child.connected) child.disconnect();
  });
  const exited = once(child, 'exit');
  const [ready] = await Promise.race([once(child, 'message'), exited]);
  assert.equal(ready, 'ready');
  const peer = await start('parent');
  child.disconnect();
  await exited;
  login(-1000);
  await assert.rejects(start('writer', AbortSignal.timeout(400)), (err) =>
    ['AbortError', 'TimeoutError'].includes(err.name),
  );
  await peer.close();
  await start('writer');
});
