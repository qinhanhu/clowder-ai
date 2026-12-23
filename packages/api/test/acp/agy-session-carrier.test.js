import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  changedAgyCarrier,
  managedAgyCarrier,
} from '../../dist/domains/cats/services/agents/invocation/agy-session-carrier.js';

const key = 'plugin:official.agent-agy/agy';
const profile = { enabled: true, carrier: 'acp', model: 'fixture-model' };
const member = { clientId: 'google', carrier: 'acp', agyProfile: profile };
const binding = { catConfig: member, implementation: { key }, registeredAcpLaunch: { agyProfile: profile } };
const cli = {
  catConfig: { ...member, carrier: 'cli', agyProfile: { ...profile, carrier: 'native' } },
  implementation: { key },
};
const record = { id: 'old', catId: 'role', status: 'active', cliSessionId: 'native-id' };
const cliBinding = { v: 1, carrier: 'agy_stream_json', cliSessionId: record.cliSessionId };
const boundary = { v: 1, clientId: 'google', implementationKey: key, carrier: 'agy_acp' };

test('only a frozen official Google AGY launch selects a managed transport', () => {
  assert.equal(managedAgyCarrier(binding), 'agy_acp');
  assert.equal(managedAgyCarrier(cli), 'agy_stream_json');
  for (const candidate of [
    { ...binding, implementation: { key: 'plugin:third-party/agy' } },
    { ...binding, catConfig: { ...member, clientId: 'openai' } },
    { ...binding, registeredAcpLaunch: undefined },
    { ...binding, catConfig: { ...member, agyProfile: { ...profile, enabled: false } } },
    { ...cli, registeredAcpLaunch: binding.registeredAcpLaunch },
  ])
    assert.equal(managedAgyCarrier(candidate), undefined);
});

test('a transport switch works in either direction without replacing exact or unrelated bindings', async (t) => {
  const check = (overrides, target = 'agy_acp') =>
    changedAgyCarrier(
      { ...record, nativeSessionBinding: cliBinding, ...overrides },
      target,
      target === 'agy_acp' ? binding : cli,
      t.signal,
    );
  assert.equal(await check({}), true);
  assert.equal(await check({}, 'agy_stream_json'), false);
  assert.equal(
    await check({ nativeSessionBinding: undefined, hostExecutionBoundary: boundary }, 'agy_stream_json'),
    true,
  );
  assert.equal(await check({ nativeSessionBinding: { ...cliBinding, carrier: 'agy_acp' } }, 'agy_stream_json'), true);
  for (const data of [
    { externalImport: { cliSessionId: record.cliSessionId } },
    { sessionPurpose: 'watcher' },
    { scopedInvocation: {} },
    { status: 'sealed' },
    { status: 'sealing' },
    { cliSessionId: undefined },
    { cliSessionId: 'different-id' },
    { nativeSessionBinding: { ...cliBinding, carrier: 'agy_acp' } },
    { hostExecutionBoundary: boundary },
    {
      nativeSessionBinding: undefined,
      hostExecutionBoundary: { ...boundary, carrier: 'agy_stream_json', implementationKey: 'plugin:unknown/agy' },
    },
  ])
    assert.equal(await check(data), false);
});

test('an unmarked AGY session requires unique private role evidence and refuses links, conflicts and other roles', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agy-marker-')));
  const previous = process.env.CAT_CAFE_DATA_DIR;
  process.env.CAT_CAFE_DATA_DIR = root;
  t.after(() => {
    if (previous === undefined) delete process.env.CAT_CAFE_DATA_DIR;
    else process.env.CAT_CAFE_DATA_DIR = previous;
  });
  const homeRoot = join(root, 'profiles');
  const current = { ...binding, catConfig: { ...member, agyProfile: { ...profile, homeRoot } } };
  const check = (overrides = {}) => changedAgyCarrier({ ...record, ...overrides }, 'agy_acp', current, t.signal);
  const digest = (id) => createHash('sha256').update(id).digest('hex');
  const marker = async (name) => {
    const scope = join(root, 'agy-adapter', digest(name));
    await mkdir(join(scope, 'profiles', record.catId), { recursive: true, mode: 0o700 });
    await mkdir(join(scope, 'bindings'), { mode: 0o700 });
    const file = join(scope, 'bindings', digest(record.cliSessionId));
    await writeFile(file, digest('fixture'), { mode: 0o600 });
    return file;
  };
  assert.equal(await check(), false);
  const file = await marker('one');
  assert.equal(await check(), true);
  assert.equal(await check({ catId: 'another-member' }), false);
  if (process.platform !== 'win32') {
    await symlink(file, join(file, '..', digest('linked-id')));
    assert.equal(await check({ cliSessionId: 'linked-id' }), false);
  }
  await marker('two');
  assert.equal(await check(), false);
  const acp = join(homeRoot, record.catId, 'acp');
  await mkdir(join(acp, 'bindings'), { recursive: true, mode: 0o700 });
  await writeFile(
    join(acp, 'bindings', digest(record.cliSessionId)),
    JSON.stringify({ v: 1, profileHome: acp, carrier: 'agy_acp', cliSessionId: record.cliSessionId }),
  );
  assert.equal(await check(), false);
  assert.equal(await changedAgyCarrier(record, 'agy_stream_json', current, t.signal), false);
});
