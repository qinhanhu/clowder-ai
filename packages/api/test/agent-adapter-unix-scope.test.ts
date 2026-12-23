import assert from 'node:assert/strict';
import childProcess, { type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createUnixProviderHostScope } from '../src/domains/plugin/declared/agent-adapter/launch/agent-adapter-platform-process.js';
import {
  persistCliExecutionStopEvidence,
  readCliExecutionStopEvidence,
} from '../src/utils/cli-execution-stop-evidence.js';
import { CLI_EXECUTION_OWNER_BINDING_ENV, createCliExecutionOwnerService } from '../src/utils/cli-process-ownership.js';

const execution = {
  executionId: 'audit-parent',
  invocationId: 'audit-turn',
  threadId: 'audit-thread',
  catId: 'audit-cat',
  userId: 'audit-user',
};

test('the scoped Unix supervisor receives the exact owner without replacing the native callback coordinates', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'agent-unix-owner-'));
  const scope = createUnixProviderHostScope({ execution, dataDir });
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const child = Object.assign(new EventEmitter(), { pid: 43921, exitCode: 0, signalCode: null });
  const launch = t.mock.method(childProcess, 'spawn', () => child as unknown as ChildProcess);
  syncBuiltinESMExports();
  t.after(() => {
    launch.mock.restore();
    syncBuiltinESMExports();
  });

  const host = await scope.take();
  host.launch({
    command: 'fixture',
    args: [],
    cwd: dataDir,
    env: { CAT_CAFE_USER_ID: 'existing-callback-user', CAT_CAFE_CALLBACK_TOKEN: 'synthetic-callback' },
  });
  child.emit('exit', 0, null);
  const args: unknown[] = launch.mock.calls[0].arguments;
  const actual = args[2] as { env: NodeJS.ProcessEnv };
  assert.equal(actual.env[CLI_EXECUTION_OWNER_BINDING_ENV], JSON.stringify({ execution, dataDir }));
  assert.equal(actual.env.CAT_CAFE_DATA_DIR, undefined);
  assert.equal(actual.env.CAT_CAFE_USER_ID, 'existing-callback-user');
  assert.equal(actual.env.CAT_CAFE_CALLBACK_TOKEN, 'synthetic-callback');
});

test('Unix scope close never treats a supervisor exit or a sibling receipt as proof of provider cleanup', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'agent-unix-stop-'));
  const scope = createUnixProviderHostScope({ execution, dataDir });
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const child = Object.assign(new EventEmitter(), { pid: 43921, exitCode: null, signalCode: 'SIGKILL' });
  const launch = t.mock.method(childProcess, 'spawn', () => child as unknown as ChildProcess);
  syncBuiltinESMExports();
  t.after(() => {
    launch.mock.restore();
    syncBuiltinESMExports();
  });

  const host = await scope.take();
  assert.equal(scope.hasSupervisedProcess, false, 'an unused host is not a supervised launch');
  host.launch({ command: 'fixture', args: [], cwd: dataDir, env: {} });
  child.emit('exit', null, 'SIGKILL');
  assert.equal(scope.hasSupervisedProcess, true);
  assert.equal(await scope.close(), false, 'supervisor exit is not provider cleanup');

  const recordTreeStopped = (pid: number) => {
    const ownerId = randomUUID();
    persistCliExecutionStopEvidence({
      path: join(dataDir, 'cli-process-owners', `${ownerId}.json`),
      manifest: {
        v: 1,
        ownerId,
        execution,
        createdAt: 1,
        supervisor: { pid, ppid: process.pid, pgid: pid, startedAt: 'Mon Nov 2 00:00:00 2026' },
      },
    });
  };
  recordTreeStopped(child.pid + 1);
  assert.equal(await scope.close(), false, 'a sibling attempt cannot settle this supervisor');
  recordTreeStopped(child.pid);
  assert.equal(await scope.close(), true, 'late exact proof can settle the same scope');
});

test(
  'a second stop while the Unix supervisor is draining must not destroy its tree receipt',
  { timeout: 10_000, skip: process.platform === 'win32' },
  async (t) => {
    const dataDir = await mkdtemp(join(tmpdir(), 'agent-unix-drain-'));
    const scope = createUnixProviderHostScope({ execution, dataDir });
    const host = await scope.take();
    const child = host.launch({
      command: process.execPath,
      args: [
        '-e',
        [
          'process.on("SIGTERM", () => { process.stdout.write("draining"); setTimeout(() => process.exit(0), 500); });',
          'process.stdout.write("ready");',
          'setTimeout(() => process.exit(1), 5000);',
        ].join('\n'),
      ],
      cwd: process.cwd(),
      env: { PATH: process.env.PATH, HOME: dataDir },
    });
    t.after(async () => {
      if (await scope.close()) await rm(dataDir, { recursive: true, force: true });
    });
    const exited = once(child, 'exit');
    assert.ok(child.stdout);
    assert.equal(String((await once(child.stdout, 'data'))[0]), 'ready');
    const draining = once(child.stdout, 'data');
    child.kill('SIGTERM'); // Cancel by owner first, adapter shutdown while the provider is still draining.
    assert.equal(String((await draining)[0]), 'draining');
    const stopped = await scope.close();
    assert.deepEqual(await exited, [0, null]);
    assert.equal(stopped, true);
  },
);

test(
  'an interrupted supervisor can recover its own receipt only after the provider and its detached child exit',
  { timeout: 15_000, skip: process.platform === 'win32' },
  async (t) => {
    const dataDir = await mkdtemp(join(tmpdir(), 'agent-unix-late-exit-'));
    const scope = createUnixProviderHostScope({ execution, dataDir });
    const host = await scope.take();
    const finish = join(dataDir, 'finish');
    const detached = [
      'const fs = require("node:fs");',
      'const finish = process.argv[1];',
      'setInterval(() => {',
      '  if (fs.existsSync(finish)) process.exit(0);',
      '  if (process.ppid !== Number(process.argv[2]) && !fs.existsSync(finish + ".alone")) fs.writeFileSync(finish + ".alone", "");',
      '}, 20);',
      'setTimeout(() => process.exit(1), 10000);',
    ].join('\n');
    const child = host.launch({
      command: process.execPath,
      args: [
        '-e',
        [
          'const fs = require("node:fs");',
          'const args = ["-e", process.argv[2], process.argv[1], String(process.pid)];',
          'require("node:child_process").spawn(process.execPath, args, { detached: true, stdio: "ignore" }).unref();',
          'setInterval(() => { if (fs.existsSync(process.argv[1] + ".root") || fs.existsSync(process.argv[1])) process.exit(0); }, 20);',
          'setTimeout(() => process.exit(1), 10000);',
          'process.stdout.write("ready");',
        ].join('\n'),
        finish,
        detached,
      ],
      cwd: process.cwd(),
      env: { PATH: process.env.PATH, HOME: dataDir },
    });
    t.after(async () => {
      await writeFile(finish, '');
      if (await scope.close()) await rm(dataDir, { recursive: true, force: true });
    });
    const exited = once(child, 'exit');
    assert.ok(child.stdout);
    assert.equal(String((await once(child.stdout, 'data'))[0]), 'ready');
    child.kill('SIGKILL'); // Crash only the test supervisor. Its fixture child exits on the finish marker.
    await exited;
    assert.equal(await scope.close(), false, 'the original provider still owns the session');
    await writeFile(finish + '.root', '');
    for (let i = 0; i < 100 && !existsSync(finish + '.alone'); i++) await delay(25);
    assert.ok(existsSync(finish + '.alone'), 'only the detached process remains');
    assert.equal(await scope.close(), false, 'an owned descendant still holds the session after reparenting');
    assert.equal(readCliExecutionStopEvidence(execution, dataDir, child.pid), undefined);
    await writeFile(finish, '');
    for (let i = 0; i < 8 && !(await scope.close()); i++) await delay(100);
    assert.ok(
      readCliExecutionStopEvidence(execution, dataDir, child.pid),
      'the late empty tree needs exact durable proof',
    );
    assert.equal(await scope.close(), true);
  },
);

test(
  'the supervisor decodes its private owner and does not share it with the native process',
  { timeout: 15_000 },
  async (t) => {
    const dataDir = await mkdtemp(join(tmpdir(), 'agent-unix-native-'));
    const scope = createUnixProviderHostScope({ execution, dataDir });
    t.after(async () => {
      const closed = await scope.close();
      if (closed || process.platform === 'win32') await rm(dataDir, { recursive: true, force: true });
    });
    const host = await scope.take();
    const child = host.launch({
      command: process.execPath,
      args: [
        '-e',
        'process.stdout.write(JSON.stringify([process.env.CAT_CAFE_PROCESS_EXECUTION_OWNER, process.env.CAT_CAFE_DATA_DIR])); process.stdin.resume();',
      ],
      cwd: process.cwd(),
      env: { PATH: process.env.PATH, HOME: dataDir },
    });
    const exited = once(child, 'exit');
    assert.ok(child.stdout);
    assert.ok(child.stdin);
    const output = await Promise.race([
      once(child.stdout, 'data'),
      exited.then(([code]) => assert.fail('supervisor exited before starting its child: ' + code)),
    ]);
    assert.equal(String(output[0]), '[null,null]');
    const owners = createCliExecutionOwnerService({ dataDir });
    if (process.platform !== 'win32') {
      const live = await owners.listLive();
      assert.equal(live.complete, true);
      assert.deepEqual(
        live.owners.map(({ startedAt: _startedAt, ...owner }) => owner),
        [execution],
      );
    }
    child.stdin.end();
    assert.equal((await exited)[0], 0);
    if (process.platform !== 'win32') {
      assert.equal(await scope.close(), true);
      assert.deepEqual((await owners.listLive()).owners, []);
    }
  },
);
