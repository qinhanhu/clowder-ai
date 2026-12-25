import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { RuntimeInteractionCardRef, RuntimeInteractionRequest } from '@cat-cafe/shared';
import Fastify from 'fastify';
import { requireExternalHttpMcpConsent } from '../src/domains/runtime-interaction/codex-external-http-mcp-consent.js';
import { requireLegacyNodeReplConsent } from '../src/domains/runtime-interaction/codex-node-repl-migration-consent.js';
import { RuntimeInteractionService } from '../src/domains/runtime-interaction/RuntimeInteractionService.js';
import { InMemoryRuntimeInteractionStore } from '../src/domains/runtime-interaction/stores/InMemoryRuntimeInteractionStore.js';
import { runtimeInteractionRoutes } from '../src/routes/runtime-interaction-routes.js';
import { makePrivateAgentTestDirectory } from './helpers/private-agent-test-directory.js';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');

test(
  'the Windows Node REPL admission checks the original executable once and fences changed inputs',
  {
    skip: process.platform !== 'win32',
  },
  async (t) => {
    const root = await realpath(makePrivateAgentTestDirectory('codex-repl-wrapper-'));
    const installed = join(root, 'WindowsApps', 'OpenAI.Codex_1.0.0.0_x64__2p2nqsd0c76g0');
    const program = join(installed, 'app', 'resources', 'cua_node', 'bin', 'node_repl.exe');
    await mkdir(dirname(program), { recursive: true });
    await writeFile(program, 'synthetic executable bytes');
    let storeReads = 0;
    const childProcess = createRequire(import.meta.url)('node:child_process') as typeof import('node:child_process');
    const { execFile } = childProcess;
    childProcess.execFile = Object.assign(
      () => {
        throw new Error('Unexpected direct PowerShell call');
      },
      {
        [promisify.custom]: async () => {
          storeReads++;
          return { stdout: installed, stderr: '' };
        },
      },
    ) as typeof childProcess.execFile;
    syncBuiltinESMExports();
    t.after(async () => {
      childProcess.execFile = execFile;
      syncBuiltinESMExports();
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    });

    const moduleUrl = new URL('../src/config/codex-native-repl-admission.ts', import.meta.url);
    const { admitCodexNativeRepl } = await import(moduleUrl.href);
    const env = Object.fromEntries(
      [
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
        'NODE_REPL_UNTRUSTED_ENV_ALLOWLIST',
        'SKY_CUA_NATIVE_PIPE',
        'SKY_CUA_NATIVE_PIPE_DIRECTORY',
      ].map((name) => [name, 'synthetic']),
    );
    const cwd = await realpath(process.cwd());
    const source = {
      args: [],
      capabilityId: 'node_repl',
      command: program,
      enabled: true,
      env,
      legacyCodexDiscovery: true as const,
      name: 'node_repl',
      source: 'external' as const,
    };
    const helperPath = join(root, 'signed-node-repl-helper.mjs');
    const granted = await admitCodexNativeRepl(source, cwd, helperPath);
    assert.equal(storeReads, 1);
    assert.equal(granted.binaryDigest, sha('synthetic executable bytes'));
    assert.equal(granted.recipe.command, program);
    assert.equal(granted.recipe.helper, helperPath);
    assert.ok(Object.values(granted.recipe.slots).every((slot) => slot.startsWith('CLOWDER_NATIVE_MCP_SLOT_')));
    assert.ok(Object.values(granted.env).every((value) => value === 'synthetic'));
    assert.doesNotMatch(JSON.stringify(granted.recipe), /synthetic/);
    assert.equal(await granted.isCurrent(source), true);
    assert.equal(await granted.isCurrent({ ...source, env: { ...env, NODE_REPL_NODE_PATH: 'changed' } }), false);
    const other = program.replace('_1.0.0.0_', '_2.0.0.0_');
    await mkdir(dirname(other), { recursive: true });
    await writeFile(other, 'synthetic executable bytes');
    assert.equal(await granted.isCurrent({ ...source, command: other }), false);
    const moved = join(root, 'different-physical-bin');
    await rename(dirname(program), moved);
    await symlink(moved, dirname(program), 'junction');
    assert.equal(await granted.isCurrent(source), false);
    assert.equal(storeReads, 1);
  },
);

test(
  'the macOS signed app verification rechecks the application and helper before launch',
  {
    skip: process.platform !== 'darwin',
  },
  async (t) => {
    const root = await realpath(makePrivateAgentTestDirectory('codex-mac-repl-'));
    const appsDir = join(root, 'Applications');
    const appRoot = join(appsDir, 'ChatGPT.app');
    const program = join(appRoot, 'Contents', 'Resources', 'cua_node', 'bin', 'node_repl');
    await mkdir(dirname(program), { recursive: true });
    await writeFile(program, 'synthetic macos node_repl bytes');

    let codesignCalls = 0;
    let build = '48034';
    let mode:
      | 'valid'
      | 'app-verify-fail'
      | 'helper-verify-fail'
      | 'wrong-team'
      | 'wrong-bundle-id'
      | 'wrong-helper-id'
      | 'adhoc'
      | 'unavailable-authority' = 'valid';

    const childProcess = createRequire(import.meta.url)('node:child_process') as typeof import('node:child_process');
    const { execFile } = childProcess;
    childProcess.execFile = Object.assign(
      () => {
        throw new Error('Unexpected direct codesign call');
      },
      {
        [promisify.custom]: async (file: string, args: readonly string[]) => {
          if (file === '/usr/bin/plutil') {
            assert.deepEqual(args, ['-extract', 'CFBundleVersion', 'raw', join(appRoot, 'Contents', 'Info.plist')]);
            return { stdout: build, stderr: '' };
          }
          assert.equal(file, '/usr/bin/codesign');
          codesignCalls++;
          const target = args[args.length - 1];
          if (args[0] === '--verify') {
            if (target === appRoot && mode === 'app-verify-fail') throw new Error('invalid app signature');
            if (target === program && mode === 'helper-verify-fail') throw new Error('invalid helper signature');
            return { stdout: '', stderr: '' };
          }
          const isApp = target === appRoot;
          const teamId = mode === 'wrong-team' && !isApp ? 'BADTEAM999' : '2DC432GLL2';
          const identifier = isApp
            ? mode === 'wrong-bundle-id'
              ? 'com.evil.spoof'
              : 'com.openai.codex'
            : mode === 'wrong-helper-id'
              ? 'evil_helper'
              : 'node_repl';
          const authorityLines =
            mode === 'adhoc'
              ? ['Signature=adhoc']
              : mode === 'unavailable-authority'
                ? ['Authority=(unavailable)']
                : [
                    `Authority=Developer ID Application: OpenAI, L.L.C. (${teamId})`,
                    'Authority=Developer ID Certification Authority',
                    'Authority=Apple Root CA',
                  ];
          const stderr = [
            `Executable=${isApp ? join(appRoot, 'Contents', 'MacOS', 'ChatGPT') : program}`,
            `Identifier=${identifier}`,
            `Format=${isApp ? 'app bundle with Mach-O thin (arm64)' : 'Mach-O thin (arm64)'}`,
            ...authorityLines,
            `TeamIdentifier=${teamId}`,
          ].join('\n');
          return { stdout: '', stderr };
        },
      },
    ) as typeof childProcess.execFile;
    syncBuiltinESMExports();
    t.after(async () => {
      childProcess.execFile = execFile;
      syncBuiltinESMExports();
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    });

    const moduleUrl = new URL('../src/utils/native-cli/macos-signed-program.ts', import.meta.url);
    const { verifyMacSignedAppProgram } = await import(moduleUrl.href);
    const descriptor = {
      appNames: ['ChatGPT.app', 'Codex.app'],
      bundleIds: ['com.openai.codex'],
      teamId: '2DC432GLL2',
      helperIdentifier: 'node_repl',
      entry: 'Contents/Resources/cua_node/bin/node_repl',
      allowedRoots: [appsDir],
    } as const;

    const verified = await verifyMacSignedAppProgram(program, descriptor);
    assert.ok(verified);
    assert.equal(codesignCalls, 4);
    assert.equal(verified.command, program);
    assert.equal(verified.binaryDigest, sha('synthetic macos node_repl bytes'));
    assert.equal(await verified.isCurrent(), true);
    assert.equal(codesignCalls, 8);
    assert.equal(verified.build, 48034);
    build = '48035';
    assert.equal(await verified.isCurrent(), false);
    build = '48034';
    mode = 'app-verify-fail';
    assert.equal(await verified.isCurrent(), false, 'the signature can change without a helper file change');
    mode = 'valid';

    // Tampered binary or symlink swap invalidates isCurrent.
    await writeFile(program, 'tampered bytes');
    assert.equal(await verified.isCurrent(), false);
    await writeFile(program, 'synthetic macos node_repl bytes');

    const movedBin = join(root, 'moved-bin');
    await rename(dirname(program), movedBin);
    await symlink(movedBin, dirname(program));
    assert.equal(await verified.isCurrent(), false);
    assert.equal(await verifyMacSignedAppProgram(program, descriptor), undefined);
    await rm(dirname(program));
    await rename(movedBin, dirname(program));

    // Rejects every signature/identity failure mode.
    for (const badMode of [
      'app-verify-fail',
      'helper-verify-fail',
      'wrong-team',
      'wrong-bundle-id',
      'wrong-helper-id',
      'adhoc',
      'unavailable-authority',
    ] as const) {
      mode = badMode;
      assert.equal(
        await verifyMacSignedAppProgram(program, descriptor),
        undefined,
        `expected rejection for ${badMode}`,
      );
    }

    // Production default allowedRoots (/Applications) rejects paths outside /Applications.
    mode = 'valid';
    const prodDescriptor = {
      appNames: ['ChatGPT.app', 'Codex.app'],
      bundleIds: ['com.openai.codex'],
      teamId: '2DC432GLL2',
      helperIdentifier: 'node_repl',
      entry: 'Contents/Resources/cua_node/bin/node_repl',
    } as const;
    assert.equal(await verifyMacSignedAppProgram(program, prodDescriptor), undefined);
  },
);

test(
  'installed macOS Codex reaches the bundled worker with the exact private Desktop environment',
  {
    skip: process.platform !== 'darwin' || !process.env.CLOWDER_TEST_MAC_NODE_REPL,
  },
  async (t) => {
    const { admitCodexNativeRepl } = await import('../src/config/codex-native-repl-admission.js');
    const { loadCodexFixturePackage } = await import('./helpers/declared-codex-exec.js');
    const { packageRoot } = await loadCodexFixturePackage(t);
    const { projectOrdinaryMcp } = await import(join(packageRoot, 'src/app-server/ordinary-mcp.mjs'));
    const keys = [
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
    ];
    const env = Object.fromEntries(keys.map((key) => [key, 'private-fixture-' + key]));
    const command = process.env.CLOWDER_TEST_MAC_NODE_REPL;
    assert.ok(command);
    const source = {
      args: [],
      capabilityId: 'node_repl',
      command,
      enabled: true,
      env,
      legacyCodexDiscovery: true,
      name: 'node_repl',
      source: 'external',
    } as const;
    const admit = (variables: Record<string, string>) =>
      admitCodexNativeRepl(
        { ...source, env: variables },
        packageRoot,
        join(packageRoot, 'src/app-server/node-repl-helper.mjs'),
      );
    const granted = await admit(env);
    assert.ok(granted.signedUpdate?.build);
    const before = await admit({ ...env, BROWSER_USE_CODEX_APP_VERSION: '26.1.10' });
    const after = await admit({ ...env, BROWSER_USE_CODEX_APP_VERSION: '26.2.20' });
    assert.equal(before.signedUpdate?.policy, after.signedUpdate?.policy);
    assert.notEqual(before.fingerprint, after.fingerprint);
    assert.notEqual((await admit({ ...env, CODEX_HOME: 'other' })).signedUpdate?.policy, granted.signedUpdate.policy);
    assert.equal(await granted.isCurrent(source), true);
    const workerEnv = { ...granted.env };
    const nativeMcp = { legacy: true, definitions: [{ name: 'node_repl', verifiedDesktopNodeRepl: true }] };
    const projected = projectOrdinaryMcp(
      { servers: {}, shellExclusions: [], legacy: granted.recipe, nativeMcp },
      workerEnv,
    );
    const server = projected.mcp_servers.node_repl;
    assert.equal(server.args[1], command);
    assert.deepEqual(server.env_vars, projected.shell_environment_policy.exclude);
    assert.deepEqual(workerEnv, Object.fromEntries(keys.map((key) => [server.args[2] + key, env[key]])));
    assert.doesNotMatch(JSON.stringify(projected), /private-fixture-/);
    const scalarFixture = {
      ...env,
      BROWSER_USE_TINYSKY_ENABLED: '1',
      NODE_REPL_LAZY_TRUSTED_WORKER: '0',
      NODE_REPL_NATIVE_PIPE_CONNECT_TIMEOUT_MS: '9000',
    };
    const tuned = await admit(scalarFixture);
    const protectedValues = tuned.secretEnvironment.map((slot) => tuned.env[slot]);
    assert.equal(protectedValues.length, keys.length - 3);
    assert.ok(protectedValues.includes(env.CODEX_HOME));
    for (const scalar of ['0', '1', '9000']) assert.ok(!protectedValues.includes(scalar));
    assert.deepEqual(Object.values(tuned.env).sort(), Object.values(scalarFixture).sort());
    const changed = { ...scalarFixture, NODE_REPL_LAZY_TRUSTED_WORKER: '1' };
    assert.notEqual((await admit(changed)).fingerprint, tuned.fingerprint);
    assert.equal(await tuned.isCurrent({ ...source, env: changed }), false);
    for (const [key, value] of [
      ['BROWSER_USE_TINYSKY_ENABLED', 'unexpected'],
      ['NODE_REPL_NATIVE_PIPE_CONNECT_TIMEOUT_MS', '60001'],
      ['CODEX_HOME', '1'],
    ]) {
      const input = await admit({ ...scalarFixture, [key]: value });
      assert.ok(input.secretEnvironment.includes(input.recipe.slots[key]));
    }
    const { CODEX_HOME, ...missing } = env;
    for (const invalid of [missing, { ...env, codex_home: CODEX_HOME }, { ...missing, EXTRA: CODEX_HOME }]) {
      await assert.rejects(admit(invalid), /environment/);
    }
  },
);

test('the exact owner card gates legacy Node REPL and rejects a changed frozen value', async (t) => {
  const root = makePrivateAgentTestDirectory('codex-repl-consent-');
  const originalData = process.env.CAT_CAFE_DATA_DIR;
  process.env.CAT_CAFE_DATA_DIR = root;
  const app = Fastify();
  const signal = new AbortController();
  t.after(async () => {
    signal.abort();
    if (originalData === undefined) delete process.env.CAT_CAFE_DATA_DIR;
    else process.env.CAT_CAFE_DATA_DIR = originalData;
    await app.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  let published: { request: RuntimeInteractionRequest; cardRef: RuntimeInteractionCardRef } | undefined;
  let count = 0;
  const service = new RuntimeInteractionService({
    store: new InMemoryRuntimeInteractionStore(),
    hostEpoch: 'host-fixture',
    cardPublisher: {
      prepare: async (request) => ({
        threadId: request.owner.threadId,
        messageId: 'message-' + request.interactionId,
        blockId: 'runtime-interaction:' + request.interactionId,
      }),
      publish: async (request, cardRef) => {
        published = { request, cardRef };
        count++;
      },
      isLive: async () => true,
    },
  });
  await app.register(runtimeInteractionRoutes, { service });
  let current = sha('NODE_REPL_NODE_PATH=owned-original');
  const initial = {
    owner: { userId: 'owner-a', catId: 'codex-fixture', invocationId: 'turn-first', threadId: 'thread-a' },
    projectRoot: root,
    cwd: join(root, 'worktree-a'),
    profileRevision: sha('native-profile'),
    fingerprint: current,
    binaryDigest: sha('native-exe'),
    port: service,
    signal: signal.signal,
    async assertCurrent() {
      assert.equal(current, initial.fingerprint, 'saved legacy description changed');
    },
  };
  const decide = async (choice: 'retain' | 'decline', expectedFingerprint = current) => {
    for (let attempt = 0; attempt < 100 && !published; attempt++) await setTimeout(10);
    assert.ok(published);
    const { request, cardRef } = published;
    published = undefined;
    const path = '/api/runtime-interactions/' + request.interactionId;
    assert.equal(request.kind, 'approval');
    assert.equal(request.provider.method, 'node_repl/migration');
    assert.equal(request.provider.requestId, expectedFingerprint);
    assert.ok(request.description?.includes(initial.binaryDigest));
    assert.ok(request.description?.includes('NODE_REPL_NODE_PATH'));
    assert.ok(!JSON.stringify(request).includes('owned-original'));
    const payload = { cardRef, response: { kind: 'decision', decisionId: choice } };
    assert.equal(
      (await app.inject({ method: 'POST', url: path + '/respond', headers: { 'x-cat-cafe-user': 'owner-b' }, payload }))
        .statusCode,
      404,
    );
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: path + '/respond',
          headers: { 'x-cat-cafe-user': request.owner.userId },
          payload,
        })
      ).statusCode,
      200,
    );
  };
  let authorized = false;
  const allowing = requireLegacyNodeReplConsent(initial).then(() => (authorized = true));
  void allowing.catch(() => {});
  assert.equal(authorized, false);
  assert.deepEqual(await readdir(root), []);
  await decide('retain');
  await allowing;
  await requireLegacyNodeReplConsent({ ...initial, owner: { ...initial.owner, invocationId: 'turn-next' } });
  assert.equal(count, 1);

  current = sha('NODE_REPL_NODE_PATH=changed-after-approval');
  await assert.rejects(requireLegacyNodeReplConsent({ ...initial, fingerprint: current }), /changed or rejected/);
  await assert.rejects(requireLegacyNodeReplConsent(initial), /saved legacy description changed/);
  assert.equal(count, 1);

  current = initial.fingerprint;
  const denial = { ...initial, owner: { ...initial.owner, catId: 'second-role', invocationId: 'deny-turn' } };
  const denied = assert.rejects(requireLegacyNodeReplConsent(denial), /owner rejected/);
  await decide('decline');
  await denied;
  await assert.rejects(requireLegacyNodeReplConsent(denial), /changed or rejected/);
  assert.equal(count, 2);

  const worktreeFingerprint = sha('owned-config-at-worktree-b');
  const differentWorktree = {
    ...initial,
    owner: { ...initial.owner, invocationId: 'turn-worktree-b', threadId: 'thread-b' },
    cwd: join(root, 'worktree-b'),
    fingerprint: worktreeFingerprint,
    async assertCurrent() {},
  };
  let otherAuthorized = false;
  const reviewOtherWorktree = requireLegacyNodeReplConsent(differentWorktree).then(() => (otherAuthorized = true));
  void reviewOtherWorktree.catch(() => {});
  assert.equal(otherAuthorized, false);
  await decide('retain', worktreeFingerprint);
  await reviewOtherWorktree;
  await requireLegacyNodeReplConsent(initial);
  await requireLegacyNodeReplConsent(differentWorktree);
  assert.equal(count, 3);
});

test('signed upgrades preserve an explicit policy grant, never widen old receipts or skip launch checks', async (t) => {
  const root = makePrivateAgentTestDirectory('signed-repl-consent-');
  const prior = process.env.CAT_CAFE_DATA_DIR;
  process.env.CAT_CAFE_DATA_DIR = root;
  t.after(async () => {
    if (prior === undefined) delete process.env.CAT_CAFE_DATA_DIR;
    else process.env.CAT_CAFE_DATA_DIR = prior;
    await rm(root, { recursive: true, force: true });
  });
  let prompts = 0;
  let checks = 0;
  const base = {
    owner: { userId: 'owner', catId: 'codex', invocationId: 'turn', threadId: 'thread' },
    projectRoot: root,
    cwd: root,
    profileRevision: sha('profile'),
    fingerprint: sha('legacy'),
    binaryDigest: sha('helper'),
    signal: t.signal,
    async assertCurrent() {
      checks++;
    },
    port: {
      async request() {
        prompts++;
        return { kind: 'decision', decisionId: 'retain' } as const;
      },
    },
  };
  const signed = (build: number, policy = 'same') => ({
    ...base,
    signedUpdate: { build, policy: sha(policy) },
    fingerprint: sha('launch-' + build + policy),
  });
  const consent = requireLegacyNodeReplConsent;
  await consent(base);
  await consent({ ...signed(1), fingerprint: base.fingerprint });
  assert.equal(prompts, 1);
  await consent(signed(2));
  assert.equal(prompts, 2, 'legacy mismatch requires one explicit grant');
  await consent({ ...signed(3), port: undefined, profileRevision: sha('new desktop version') });
  await consent(signed(3));
  assert.equal(checks, 5);
  assert.equal(prompts, 2);
  await assert.rejects(consent({ ...signed(4), assertCurrent: async () => assert.fail('changed') }), /changed/);
  await consent({ ...signed(3), port: undefined });
  await consent({ ...signed(3), fingerprint: sha('same build, different binary') });
  await consent(signed(2));
  await consent(signed(4, 'different trusted services'));
  await consent({ ...signed(4), cwd: join(root, 'other') });
  assert.equal(prompts, 6);
  const declined = {
    ...signed(5, 'denied'),
    port: { request: async () => ({ kind: 'decision', decisionId: 'decline' }) as const },
  };
  await assert.rejects(consent(declined), /owner rejected/);
  await assert.rejects(consent(signed(6, 'denied')), /changed or rejected/);
  assert.equal(prompts, 6);
});

test('external HTTPS MCP consent card binds owner, URLs, and worktree and rejects tampered or declined sets', async (t) => {
  const root = makePrivateAgentTestDirectory('codex-ext-http-consent-');
  const originalData = process.env.CAT_CAFE_DATA_DIR;
  process.env.CAT_CAFE_DATA_DIR = root;
  const app = Fastify();
  const signal = new AbortController();
  t.after(async () => {
    signal.abort();
    if (originalData === undefined) delete process.env.CAT_CAFE_DATA_DIR;
    else process.env.CAT_CAFE_DATA_DIR = originalData;
    await app.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  let published: { request: RuntimeInteractionRequest; cardRef: RuntimeInteractionCardRef } | undefined;
  let count = 0;
  const service = new RuntimeInteractionService({
    store: new InMemoryRuntimeInteractionStore(),
    hostEpoch: 'host-fixture',
    cardPublisher: {
      prepare: async (request) => ({
        threadId: request.owner.threadId,
        messageId: 'message-' + request.interactionId,
        blockId: 'runtime-interaction:' + request.interactionId,
      }),
      publish: async (request, cardRef) => {
        published = { request, cardRef };
        count++;
      },
      isLive: async () => true,
    },
  });
  await app.register(runtimeInteractionRoutes, { service });
  const servers = [
    { name: 'aone-km', url: 'https://fixture.invalid/aone-km' },
    { name: 'dingtalk-doc', url: 'https://fixture.invalid/dingtalk-doc' },
  ] as const;
  const fpA = sha('aone-km+dingtalk-doc');
  let validNow = true;
  const base = {
    owner: { userId: 'owner-a', catId: 'codex-fixture', invocationId: 'turn-1', threadId: 'thread-a' },
    projectRoot: root,
    cwd: join(root, 'worktree-a'),
    profileRevision: `rev-1:${fpA}`,
    fingerprint: fpA,
    servers,
    port: service,
    signal: signal.signal,
    async assertCurrent() {
      assert.equal(validNow, true, 'external HTTPS MCP configuration changed');
    },
  };
  const decide = async (choice: 'retain' | 'decline', expectedFingerprint: string) => {
    for (let attempt = 0; attempt < 100 && !published; attempt++) await setTimeout(10);
    assert.ok(published);
    const { request, cardRef } = published;
    published = undefined;
    assert.equal(request.kind, 'approval');
    assert.equal(request.provider.method, 'external_http_mcp/direct');
    assert.equal(request.provider.requestId, expectedFingerprint);
    assert.ok(request.description?.includes('https://fixture.invalid/aone-km'));
    assert.ok(request.description?.includes('x-callback-token'));
    const res = await app.inject({
      method: 'POST',
      url: '/api/runtime-interactions/' + request.interactionId + '/respond',
      headers: { 'x-cat-cafe-user': request.owner.userId },
      payload: { cardRef, response: { kind: 'decision', decisionId: choice } },
    });
    assert.equal(res.statusCode, 200);
  };

  const first = requireExternalHttpMcpConsent(base);
  await decide('retain', fpA);
  await first;
  // Reused on next turn without prompting again.
  await requireExternalHttpMcpConsent({ ...base, owner: { ...base.owner, invocationId: 'turn-2' } });
  assert.equal(count, 1);

  // Mid-flight tampering fails closed via assertCurrent.
  validNow = false;
  await assert.rejects(requireExternalHttpMcpConsent(base), /external HTTPS MCP configuration changed/);
  validNow = true;

  // Toggling to a different server set prompts cleanly, and decline is remembered.
  const fpB = sha('aone-km-only');
  const nextSet = {
    ...base,
    owner: { ...base.owner, invocationId: 'turn-3' },
    profileRevision: `rev-1:${fpB}`,
    fingerprint: fpB,
    servers: [servers[0]],
  };
  const declined = assert.rejects(requireExternalHttpMcpConsent(nextSet), /owner rejected/);
  await decide('decline', fpB);
  await declined;
  await assert.rejects(requireExternalHttpMcpConsent(nextSet), /changed or rejected/);
  assert.equal(count, 2);
});
