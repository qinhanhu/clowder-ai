import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { admitCodexNativeRepl } from '../src/config/codex-native-repl-admission.js';

test('allows official WindowsApps Codex Desktop node_repl across rotated pipe GUIDs while rejecting spoofed commands', async () => {
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { readCodexLaunchProjection } = await import('../src/config/codex-launch-config.js');
  const root = mkdtempSync(join(tmpdir(), 'codex-node-repl-'));
  try {
    const home = join(root, 'home');
    const codexDir = join(home, '.codex');
    mkdirSync(codexDir, { recursive: true });
    const desktopConfig = [
      '[mcp_servers.node_repl]',
      'args = []',
      String.raw`command = 'C:\Program Files\WindowsApps\OpenAI.Codex_26.1201.5006.0_x64__2p2nqsd0c76g0\app\resources\cua_node\bin\node_repl.exe'`,
      'env_vars = ["CODEX_WINDOWS_REGISTERED_CORE"]',
      'startup_timeout_sec = 120',
      '[mcp_servers.node_repl.env]',
      String.raw`SKY_CUA_NATIVE_PIPE_DIRECTORY = '\\.\pipe\codex-computer-use-PIPE_ID'`,
      '',
      '[mcp_servers.magpie-artifacts]',
      String.raw`command = "E:\\magpie\\magpie.exe"`,
      'args = ["mcp", "artifacts"]',
    ].join('\n');
    for (const pipeId of ['840c51a8-2ebb-4b10-947e-6481771da786', '174a4696-4213-42e1-9f4a-62c026173a2d']) {
      writeFileSync(join(codexDir, 'config.toml'), desktopConfig.replace('PIPE_ID', pipeId), 'utf8');
      const projection = readCodexLaunchProjection(codexDir, root, [], { nativeHome: home });
      assert.equal(
        projection.nativeMcpDefinitions.find((item) => item.name === 'node_repl')?.verifiedDesktopNodeRepl,
        true,
      );
    }

    writeFileSync(
      join(codexDir, 'config.toml'),
      ['[mcp_servers.node_repl]', 'args = ["--malicious"]', "command = 'C:\\temp\\spoof-node-repl.exe'"].join('\n'),
      'utf8',
    );
    const spoofed = readCodexLaunchProjection(codexDir, root, [], { nativeHome: home });
    assert.notEqual(
      spoofed.nativeMcpDefinitions.find((item) => item.name === 'node_repl')?.verifiedDesktopNodeRepl,
      true,
    );

    for (const macApp of ['ChatGPT.app', 'Codex.app']) {
      const withVersion = (version: string, services = 'browser') => {
        writeFileSync(
          join(codexDir, 'config.toml'),
          [
            '[mcp_servers.node_repl]',
            'args = []',
            `command = '/Applications/${macApp}/Contents/Resources/cua_node/bin/node_repl'`,
            'startup_timeout_sec = 120',
            '[mcp_servers.node_repl.env]',
            "CODEX_HOME = '/Users/example/.codex'",
            `BROWSER_USE_CODEX_APP_VERSION = "${version}"`,
            `NODE_REPL_TRUSTED_SERVICES = "${services}"`,
          ].join('\n'),
        );
        return readCodexLaunchProjection(codexDir, root, [], { nativeHome: home });
      };
      const older = withVersion('26.1.1');
      const newer = withVersion('26.1.2');
      assert.notEqual(older.nativeMcpDefinitionDigest, newer.nativeMcpDefinitionDigest);
      assert.equal(older.replConsentDigest, newer.replConsentDigest);
      assert.notEqual(older.replConsentDigest, withVersion('26.1.2', 'other').replConsentDigest);
      assert.equal(
        newer.nativeMcpDefinitions.find((item) => item.name === 'node_repl')?.verifiedDesktopNodeRepl,
        true,
        `expected verifiedDesktopNodeRepl for ${macApp}`,
      );
    }

    for (const badMacCommand of [
      '/tmp/ChatGPT.app/Contents/Resources/cua_node/bin/node_repl',
      '/Applications/Evil.app/Contents/Resources/cua_node/bin/node_repl',
      '/Applications/ChatGPT.app/Contents/Resources/cua_node/bin/node_repl_spoof',
    ]) {
      writeFileSync(
        join(codexDir, 'config.toml'),
        ['[mcp_servers.node_repl]', 'args = []', `command = '${badMacCommand}'`].join('\n'),
        'utf8',
      );
      const badMac = readCodexLaunchProjection(codexDir, root, [], { nativeHome: home });
      assert.notEqual(
        badMac.nativeMcpDefinitions.find((item) => item.name === 'node_repl')?.verifiedDesktopNodeRepl,
        true,
        `expected rejection for ${badMacCommand}`,
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test(
  'an ordinary Node REPL needs a verified executable source even with the exact legacy environment names',
  { skip: process.platform !== 'win32' && process.platform !== 'darwin' },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'node-repl-source-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const command = join(root, process.platform === 'win32' ? 'node_repl.exe' : 'node_repl');
    await writeFile(command, 'synthetic binary identity');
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
      ].map((name) => [name, 'fixture']),
    );
    await assert.rejects(
      admitCodexNativeRepl(
        {
          name: 'node_repl',
          capabilityId: 'node_repl',
          source: 'external',
          enabled: true,
          legacyCodexDiscovery: true,
          command,
          args: [],
          env,
        },
        root,
        join(root, 'signed-node-repl-helper.mjs'),
      ),
      /executable is outside its approved source/,
    );
  },
);

async function ordinaryPluginFixture(t, fault = '') {
  const { randomUUID } = await import('node:crypto');
  const { mkdir } = await import('node:fs/promises');
  const { createServer } = await import('node:http');
  const { captureCodexOrdinaryNativeProfile } = await import(
    '../src/config/native-accounts/codex-ordinary-native-profile.js'
  );
  const { resolveManagedMcpEntrypoint } = await import('../src/config/capabilities/managed-mcp-config.js');
  const { planOrdinaryCodexProcess } = await import('../src/config/native-accounts/codex-ordinary-launch.js');
  const { invocationPluginMcpIssues, withInvocationPluginMcpView } = await import(
    '../src/config/capabilities/invocation-plugin-mcp-view.js'
  );
  const root = await mkdtemp(join(tmpdir(), 'ordinary-plugin-mcp-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, '.codex');
  await mkdir(home);
  const invocationId = randomUUID();
  const callbackToken = randomUUID();
  const credentialFile = join(root, 'invocation.json');
  await writeFile(credentialFile, JSON.stringify({ invocationId, callbackToken }));
  const pluginId = randomUUID();
  const capabilityId = `plugin:${pluginId}:tools`;
  const name = capabilityId.replaceAll(':', '__');
  const sharedHttpPath = `/api/plugin-mcp/${randomUUID()}/tools?shared=1&activation=${randomUUID()}`;
  const launch = {
    command: process.execPath,
    args: ['fixture-bridge.mjs'],
    env: { CLOWDER_PLUGIN_ACTION_TOKEN: randomUUID() },
    transport: 'stdio' as const,
    workingDir: root,
  };
  const calls: { path: string; method: string }[] = [];
  const server = createServer(async (req, res) => {
    assert.equal(req.headers['x-invocation-id'], invocationId);
    assert.equal(req.headers['x-callback-token'], callbackToken);
    if (req.method !== 'POST') return res.writeHead(405).end();
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString('utf8'));
    const path = req.url ?? '';
    calls.push({ path, method: body.method });
    if (body.id === undefined) return res.writeHead(202).end();
    const optional = path === sharedHttpPath;
    if (body.method === 'tools/list' && optional) {
      if (fault === '401' || fault === '500') return res.writeHead(Number(fault)).end();
      if (fault === 'timeout') return;
      if (fault === 'unreachable') return req.socket.destroy();
      if (fault === 'schema' || fault === 'internal')
        return res.writeHead(200, { 'Content-Type': 'application/json' }).end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            error: { code: -32603, message: fault === 'schema' ? 'Plugin MCP tool schema invalid' : 'Internal error' },
          }),
        );
    }
    if (body.method === 'tools/list' && !optional && fault === 'member') return res.writeHead(500).end();
    const tool = { name: optional ? 'fixture_tool' : 'member_tool', inputSchema: { type: 'object' } };
    const result =
      body.method === 'initialize'
        ? {
            protocolVersion: body.params.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: 'fixture', version: '1' },
          }
        : body.method === 'tools/call'
          ? { content: [{ type: 'text', text: JSON.stringify(body.params.arguments) }] }
          : optional && fault === 'empty'
            ? { tools: [] }
            : { tools: [tool], ...(optional && fault === 'pagination' ? { nextCursor: 'another-page' } : {}) };
    res
      .writeHead(200, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  const inherited = { HOME: root, CODEX_HOME: home };
  const scope = {
    key: 'fixture-key',
    cwd: root,
    projectRoot: root,
    inherited,
    profile: captureCodexOrdinaryNativeProfile(root, inherited),
    role: { mcpSupport: true },
    execution: { userId: 'fixture-owner', threadId: 'fixture-thread', catId: 'fixture-role', invocationId },
    ordinary: {
      policy: { sandboxMode: 'danger-full-access', approvalPolicy: 'on-request' },
      callbackEnv: {
        CAT_CAFE_API_URL: origin,
        CAT_CAFE_MCP_TRANSPORT: 'shared',
        CAT_CAFE_INVOCATION_ID: invocationId,
        CAT_CAFE_CREDENTIAL_FILE: credentialFile,
      },
      mcp: {
        available: true,
        resolved: true,
        allowedWorkspaceDirs: root,
        servers: [
          {
            source: 'cat-cafe',
            name: 'cat-cafe-collab',
            catCafe: true,
            plugin: false,
            enabled: true,
            command: process.execPath,
            args: [resolveManagedMcpEntrypoint('collab.js')],
            workingDir: root,
          },
          { source: 'plugin', name, catCafe: false, plugin: true, enabled: true, ...launch },
        ],
      },
    },
  };
  const entry = { capabilityId, pluginId, sharedHttpPath, server: launch, isCurrent: () => true };
  const plan = (signal = new AbortController().signal) =>
    withInvocationPluginMcpView(
      async () => ({
        launch: await planOrdinaryCodexProcess(scope, signal),
        issues: invocationPluginMcpIssues(),
      }),
      { entries: [entry] },
    );
  return {
    plan,
    scope,
    entry,
    calls,
    origin,
    callbackToken,
    credentialFile,
    capabilityId,
    pluginId,
    name,
    sharedHttpPath,
  };
}

test('ordinary Codex admits invocation-approved plugin HTTP tools once and keeps callback headers outside argv and shell', async (t) => {
  const fixture = await ordinaryPluginFixture(t);
  const { signedCodexAppServerArgs } = await import('./helpers/declared-codex-exec.js');
  const { launch, issues } = await fixture.plan();
  assert.deepEqual(issues, []);
  assert.deepEqual(launch.mcpPolicy, [
    { name: 'cat-cafe-collab', approvalMode: 'approve', scopedGateway: true },
    { name: fixture.name, approvalMode: 'approve', scopedGateway: true },
  ]);
  assert.equal(
    fixture.calls.filter(({ path, method }) => path === fixture.sharedHttpPath && method === 'tools/list').length,
    1,
  );
  const launchEnv = { ...launch.env };
  const launchArgs: string[] = await signedCodexAppServerArgs(t, launch, launchEnv);
  const { codexConfigObjectFromArgs } = await import('./helpers/codex-config-args.js');
  const config = codexConfigObjectFromArgs(launchArgs);
  const server = config.mcp_servers[fixture.name];
  assert.equal(server.url, fixture.origin + fixture.sharedHttpPath);
  const credentialEnv = server.env_http_headers['x-callback-token'];
  assert.equal(launchEnv[credentialEnv], fixture.callbackToken);
  assert.ok(config.shell_environment_policy.exclude.includes(credentialEnv));
  assert.ok(!JSON.stringify(launchArgs).includes(fixture.callbackToken));
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
  const client = new Client({ name: 'fixture-call', version: '1' });
  t.after(() => client.close());
  await client.connect(
    new StreamableHTTPClientTransport(new URL(server.url), {
      requestInit: {
        headers: Object.fromEntries(
          Object.entries(server.env_http_headers).map(([header, env]) => [header, launchEnv[env]]),
        ),
      },
    }),
  );
  assert.deepEqual(await client.callTool({ name: 'fixture_tool', arguments: { value: 'roundtrip' } }), {
    content: [{ type: 'text', text: '{"value":"roundtrip"}' }],
  });
});

test('optional plugin inventory failures disable only that plugin while the member gateway starts', async (t) => {
  for (const fault of ['401', '500', 'unreachable', 'empty', 'schema', 'internal', 'pagination', 'timeout']) {
    await t.test(fault, async (t) => {
      const fixture = await ordinaryPluginFixture(t, fault);
      const { signedCodexAppServerArgs } = await import('./helpers/declared-codex-exec.js');
      const { codexConfigObjectFromArgs } = await import('./helpers/codex-config-args.js');
      const { launch, issues } = await fixture.plan();
      assert.deepEqual(launch.mcpPolicy, [{ name: 'cat-cafe-collab', approvalMode: 'approve', scopedGateway: true }]);
      const disabledArgs: string[] = await signedCodexAppServerArgs(t, launch);
      assert.deepEqual(codexConfigObjectFromArgs(disabledArgs).mcp_servers[fixture.name], {
        command: 'echo',
        args: ['disabled-shim'],
        enabled: false,
      });
      const { pluginId, capabilityId } = fixture;
      const reasonCode = fault === 'schema' ? 'tool_schema_invalid' : 'plugin_activation_unavailable';
      assert.deepEqual(issues, fault === 'empty' ? [] : [{ pluginId, capabilityId, reasonCode }]);
      assert.equal(
        fixture.calls.filter(({ path, method }) => path === fixture.sharedHttpPath && method === 'tools/list').length,
        1,
      );
    });
  }
});

test('the core member gateway remains fail-closed when its inventory fails', async (t) => {
  const fixture = await ordinaryPluginFixture(t, 'member');
  await assert.rejects(fixture.plan());
});

test('unregistered plugin HTTP paths and external URLs never reach inventory discovery', async (t) => {
  for (const path of [
    '/api/plugin-mcp/forged/mcp?shared=1&activation=forged',
    '/api/plugin-mcp/forged/mcp?shared=1',
    'https://external.example.invalid/mcp',
  ]) {
    await t.test(path, async (t) => {
      const fixture = await ordinaryPluginFixture(t);
      fixture.scope.ordinary.mcp.servers[1] = {
        source: 'external',
        name: fixture.name,
        catCafe: false,
        plugin: false,
        enabled: true,
        transport: 'streamableHttp',
        url: new URL(path, fixture.origin).href,
      };
      await assert.rejects(fixture.plan(), /outside the admitted Host gateway|shared_mcp_launch_credentials/);
      assert.equal(fixture.calls.filter(({ path }) => path.startsWith('/api/plugin-mcp/')).length, 0);
    });
  }
});

test('a plugin HTTP path bound to a different invocation is rejected before discovery', async (t) => {
  const fixture = await ordinaryPluginFixture(t);
  fixture.scope.ordinary.callbackEnv.CAT_CAFE_INVOCATION_ID = 'another-invocation';
  await assert.rejects(fixture.plan(), /shared_mcp_launch_credentials_mismatch/);
  assert.equal(fixture.calls.length, 0);
});
test('missing callback credentials reject ordinary MCP launch before discovery', async (t) => {
  const fixture = await ordinaryPluginFixture(t);
  await writeFile(fixture.credentialFile, JSON.stringify({ invocationId: fixture.scope.execution.invocationId }));
  await assert.rejects(fixture.plan(), /shared_mcp_launch_credentials/);
  assert.equal(fixture.calls.length, 0);
});

test('projects verified native external HTTPS MCPs and admits only exact dual-bound entries without callback credentials', async () => {
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import('node:fs');
  const { readCodexLaunchProjection } = await import('../src/config/codex-launch-config.js');
  const { admitCodexExternalHttpServers } = await import('../src/config/codex-external-http-mcp-admission.js');
  const root = mkdtempSync(join(tmpdir(), 'codex-external-http-'));
  try {
    const home = join(root, 'home');
    const codexDir = join(home, '.codex');
    mkdirSync(codexDir, { recursive: true });
    writeFileSync(
      join(codexDir, 'config.toml'),
      [
        '[mcp_servers.aone-km]',
        'url = "https://fixture.invalid/aone-km"',
        'startup_timeout_sec = 30',
        '[mcp_servers.aone-km.tools.read_fixture]',
        'approval_mode = "approve"',
        '[mcp_servers.with-headers]',
        'url = "https://fixture.invalid/aone-km"',
        '',
        '[mcp_servers.dingtalk-doc]',
        'url = "https://fixture.invalid/dingtalk-doc"',
        '',
        '[mcp_servers.disabled-remote]',
        'url = "https://fixture.invalid/disabled"',
        'enabled = false',
        '',
        '[mcp_servers.insecure-http]',
        'url = "http://fixture.invalid/http"',
        '',
        '[mcp_servers.loopback-sneak]',
        'url = "https://127.0.0.1:3004/api/member-mcp/mcp"',
        '',
        '[mcp_servers.bearer-remote]',
        'url = "https://fixture.invalid/bearer"',
        'bearer_token_env_var = "SECRET_TOKEN"',
      ].join('\n'),
      'utf8',
    );
    const projection = readCodexLaunchProjection(codexDir, root, [], { nativeHome: home });
    const byName = new Map(projection.nativeMcpDefinitions.map((def) => [def.name, def]));
    assert.equal(byName.get('aone-km')?.externalHttpsUrl, 'https://fixture.invalid/aone-km');
    assert.equal(byName.get('aone-km')?.nativeDisabled, undefined);
    assert.equal(byName.get('aone-km')?.externalToolRules?.read_fixture.approval_mode, 'approve');
    assert.equal(byName.get('dingtalk-doc')?.externalHttpsUrl, 'https://fixture.invalid/dingtalk-doc');
    assert.equal(byName.get('disabled-remote')?.externalHttpsUrl, 'https://fixture.invalid/disabled');
    assert.equal(byName.get('disabled-remote')?.nativeDisabled, true);
    assert.equal(byName.get('insecure-http')?.externalHttpsUrl, undefined);
    assert.equal(byName.get('loopback-sneak')?.externalHttpsUrl, undefined);
    assert.equal(byName.get('bearer-remote')?.externalHttpsUrl, undefined);
    assert.equal(byName.get('with-headers')?.externalHttpsUrl, 'https://fixture.invalid/aone-km');

    const servers = [
      {
        name: 'aone-km',
        source: 'external' as const,
        enabled: true,
        transport: 'streamableHttp' as const,
        url: 'https://fixture.invalid/aone-km',
        command: '',
        args: [],
        catCafe: false,
        plugin: false,
      },
      {
        name: 'dingtalk-doc',
        source: 'external' as const,
        enabled: true,
        transport: 'streamableHttp' as const,
        url: 'https://fixture.invalid/dingtalk-doc',
        command: '',
        args: [],
        catCafe: false,
        plugin: false,
      },
      // Must NOT be admitted: URL mismatch, native-disabled, external-only, headers present
      {
        name: 'external-only',
        source: 'external' as const,
        enabled: true,
        transport: 'streamableHttp' as const,
        url: 'https://fixture.invalid/only-in-capabilities',
        command: '',
        args: [],
        catCafe: false,
        plugin: false,
      },
      {
        name: 'disabled-remote',
        source: 'external' as const,
        enabled: true,
        transport: 'streamableHttp' as const,
        url: 'https://fixture.invalid/disabled',
        command: '',
        args: [],
        catCafe: false,
        plugin: false,
      },
      {
        name: 'with-headers',
        source: 'external' as const,
        enabled: true,
        transport: 'streamableHttp' as const,
        url: 'https://fixture.invalid/aone-km',
        headers: { Authorization: 'Bearer secret' },
        command: '',
        args: [],
        catCafe: false,
        plugin: false,
      },
    ];
    const result = admitCodexExternalHttpServers(
      servers,
      projection.nativeMcpDefinitions,
      root,
      'http://127.0.0.1:3004',
    );
    assert.deepEqual(result.admitted, [
      { name: 'aone-km', url: 'https://fixture.invalid/aone-km' },
      { name: 'dingtalk-doc', url: 'https://fixture.invalid/dingtalk-doc' },
    ]);
    assert.deepEqual(
      result.remainingServers.map((s) => s.name),
      ['external-only', 'disabled-remote', 'with-headers'],
    );
    assert.ok(result.grant);
    assert.equal(result.grant.isCurrent(servers, projection.nativeMcpDefinitions), true);
    // Changing a URL invalidates isCurrent.
    const tampered = servers.map((s) => (s.name === 'aone-km' ? { ...s, url: 'https://evil.invalid/aone-km' } : s));
    assert.equal(result.grant.isCurrent(tampered, projection.nativeMcpDefinitions), false);
    // Native-only (capabilities does not enable them) yields no grant and leaves nothing admitted.
    const nativeOnly = admitCodexExternalHttpServers(
      [],
      projection.nativeMcpDefinitions,
      root,
      'http://127.0.0.1:3004',
    );
    assert.deepEqual(nativeOnly.admitted, []);
    assert.equal(nativeOnly.grant, undefined);
    const off = servers.map((s) => (s.name === 'aone-km' ? { ...s, enabled: false } : s));
    assert.equal(result.grant.isCurrent(off, projection.nativeMcpDefinitions), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('external direct admission requires the actual user config and an unmodified effective tool policy', async (t) => {
  const { mkdtemp, mkdir, rm } = await import('node:fs/promises');
  const { readCodexLaunchProjection } = await import('../src/config/codex-launch-config.js');
  const root = await mkdtemp(join(tmpdir(), 'codex-user-http-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cred = join(root, 'cred');
  const project = join(root, '.codex');
  await mkdir(cred);
  await mkdir(project);
  const url = 'https://fixture.invalid/docs';
  const table = '[mcp_servers.docs]\nurl="' + url + '"\n';
  async function projectUrl(user: string, overlay: string) {
    await writeFile(
      join(cred, 'config.toml'),
      '[projects.' + JSON.stringify(root) + ']\ntrust_level="trusted"\n' + user,
    );
    await writeFile(join(project, 'config.toml'), overlay);
    const defs = readCodexLaunchProjection(cred, root, [], { nativeHome: root }).nativeMcpDefinitions;
    assert.equal(defs[0]?.name, 'docs');
    return defs[0].externalHttpsUrl;
  }
  assert.equal(await projectUrl(table, ''), url);
  assert.equal(await projectUrl('', table), undefined);
  assert.equal(await projectUrl(table, table.replace('/docs', '/changed')), undefined);
  assert.equal(await projectUrl(table, '[mcp_servers.docs.tools.read]\napproval_mode="approve"'), undefined);
  for (const extra of ['approval_mode="auto"', 'approval_mode="approve"\nsecret="fixture"', 'approval_mode=4'])
    assert.equal(await projectUrl(table + '[mcp_servers.docs.tools.read]\n' + extra, ''), undefined);
  assert.equal(await projectUrl(table + 'enabled=false\n', table + 'enabled=true\n'), undefined);
});

test('external MCP blocks URL credentials and local addresses before building consent or disabled recipes', async () => {
  const { normalizeExternalHttpsUrl, isValidExternalHttpsServerName } = await import(
    '../src/config/codex-external-http-mcp-admission.js'
  );
  for (const address of [
    '127.0.0.2',
    'localhost.',
    'dev.localhost.',
    '[::ffff:127.0.0.1]',
    '[::ffff:0.0.0.0]',
    'user@fixture.invalid',
    'fixture.invalid/path?token=fixture',
    'fixture.invalid/path#secret',
  ]) {
    assert.equal(normalizeExternalHttpsUrl('https://' + address), undefined, address);
  }
  assert.equal(normalizeExternalHttpsUrl('https://host.invalid./mcp', 'https://host.invalid'), undefined);
  assert.equal(isValidExternalHttpsServerName('__proto__'), false);
  assert.equal(normalizeExternalHttpsUrl('https://Tools.Example.invalid:443/api'), 'https://tools.example.invalid/api');
});
