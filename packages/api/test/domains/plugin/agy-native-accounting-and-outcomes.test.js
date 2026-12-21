import assert from 'node:assert/strict';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import { decideAgyNativeHookPayload } from '../../../../../scripts/agy-native-effect-guard.mjs';
import { agyOAuthFile, prepareAgyAccount } from '../../../dist/config/agy-account.js';
import { writeCatalogAccount } from '../../../dist/config/catalog-accounts.js';
import { freezeExecutionAccountBinding } from '../../../dist/domains/cats/services/agents/invocation/execution-account-binding.js';
import { evaluateVoidHold } from '../../../dist/domains/cats/services/agents/routing/void-hold-detect.js';
import { prepareWiring } from '../../integration/registered-fixture-cli.js';

test('unknown native operations are refused by the pre-effect hook, before any post-hoc projection', () => {
  const verdict = decideAgyNativeHookPayload({
    toolCall: { name: 'future_unqualified_tool', args: {} },
    workspacePaths: ['/tmp'],
  });
  assert.equal(verdict.decision, 'deny');
  assert.match(verdict.reason, /unknown|unqualified|unsupported/i);
});

async function prepareAccountCli(t, lines) {
  const fixture = await prepareWiring(t, ['gemini']);
  const accountRef = 'agy-11111111-1111-4111-8111-111111111111';
  const agy = prepareAgyAccount(fixture.root, accountRef);
  await writeFile(
    agyOAuthFile(agy.credentialHome),
    JSON.stringify({
      auth_method: 'consumer',
      id_token_email: 'fixture@example.invalid',
      token: { access_token: 'synthetic', refresh_token: 'synthetic-first', expiry: '2099-01-01T00:00:00Z' },
    }),
    { mode: 0o600 },
  );
  writeCatalogAccount(fixture.root, accountRef, {
    clientId: 'google',
    authType: 'oauth',
    displayName: 'Fixture AGY',
    agy,
  });
  const model = 'gemini-4-argon-high';
  await fixture.register(
    'gemini',
    ['if (args.includes("--version")) { console.log("AGY 1.0.0"); return; }', ...lines],
    {
      clientId: 'google',
      defaultModel: model,
      configurationSource: 'managed_account',
      accountRef,
      agyProfile: { enabled: true, carrier: 'native', model, trustedWorkspaces: [fixture.workspace] },
    },
  );
  const binding = freezeExecutionAccountBinding({
    catId: 'gemini',
    catConfig: catRegistry.tryGet('gemini')?.config,
    model,
    workspace: { workingDirectory: fixture.workspace, workingProjectRoot: fixture.root, usesDefaultWorkspace: false },
  });
  assert.equal(binding.executionAccount?.accountRef, accountRef);
  assert.ok(binding.resolvedAccount?.agy);
  return (id, observe, options = {}) =>
    Array.fromAsync(
      fixture.service('gemini').invoke('fixture', {
        hostSessionId: `fixture-session-${id}`,
        invocationId: `fixture-turn-${id}`,
        workingDirectory: fixture.workspace,
        executionAccountProjectRoot: fixture.root,
        executionAccount: binding.executionAccount,
        executionPreferences: binding.executionPreferences,
        nativeFileAccount: binding.resolvedAccount.agy,
        beforeProviderLaunch: async (prepared) => assert.ok(prepared.nativeInstructions.length),
        ...options,
        signal: t.signal,
      }),
      async (message) => {
        if (observe) await observe(message, join(fixture.root, 'agy-receipt.json'));
        return message;
      },
    );
}

test('managed AGY CLI reads only this turn’s verified image and records the same prompt', async (t) => {
  const uploadDir = await mkdtemp(join(tmpdir(), 'agy-image-upload-'));
  t.after(() => rm(uploadDir, { recursive: true, force: true }));
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
  await writeFile(join(uploadDir, 'selected.png'), Buffer.from(png, 'base64'));
  await writeFile(join(uploadDir, 'other.png'), 'not selected');
  let recorded;
  const invoke = await prepareAccountCli(t, [
    'const conversation_id = "agy-image-fixture";',
    'send({ event: "init", conversation_id, init: { agent: arg("--agent"), cwd: process.cwd(), model: arg("--model"), permission_mode: "request-review" } });',
    'const frame = JSON.parse(Buffer.concat(await Array.fromAsync(process.stdin)).toString("utf8"));',
    'const prompt = frame.message.content[0].text;',
    'assert.ok(prompt.startsWith("fixture") && prompt.includes("read_file"));',
    'const roots = args.flatMap((v,i) => v === "--add-dir" ? [args[i+1]] : []);',
    'const root = roots.find(dir => prompt.includes(JSON.stringify(join(dir,"0.png"))));',
    'assert.ok(root);',
    'assert.deepEqual(await fs.readdir(root), ["0.png"]);',
    `assert.equal((await fs.readFile(join(root,"0.png"))).toString("base64"), ${JSON.stringify(png)});`,
    `assert.ok(!roots.includes(${JSON.stringify(uploadDir)}));`,
    'assert.ok(!roots.includes(require("node:path").dirname(root)));',
    'send({ event: "result", result: { conversation_id, status: "SUCCESS", response: prompt } });',
  ]);
  const messages = await invoke('image', undefined, {
    uploadDir,
    contentBlocks: [
      { type: 'text', text: 'fixture' },
      { type: 'image', url: '/uploads/selected.png' },
    ],
    beforeProviderLaunch: async (prepared) => {
      recorded = prepared.message.body;
    },
  });
  assert.deepEqual(
    messages.filter((m) => m.type === 'error').map((m) => m.error),
    [],
  );
  assert.equal(messages.at(-1).providerOutcome, 'completed');
  assert.match(recorded, /read_file/);
  assert.equal(messages.find((m) => m.type === 'text').content, recorded);
  assert.ok((await stat(join(uploadDir, 'selected.png'))).isFile());
});

test('managed AGY delivers public deltas and MCP progress before the CLI can send its result', async (t) => {
  // The CLI cannot finish until the registered Host service sees all four events.
  // A terminal replay would give the same transcript but cannot open this gate.
  const invoke = await prepareAccountCli(t, [
    'const conversation_id = "streaming-fixture";',
    'send({ event: "init", conversation_id, init: { agent: arg("--agent"), cwd: process.cwd(), model: arg("--model"), permission_mode: "request-review" } });',
    'await Array.fromAsync(process.stdin);',
    'const step = (step_index, step_type, state, extra) => send({ event: "step_update", step_update: { conversation_id, step_index, step_type, state, ...extra } });',
    'step(0, "user_input", "DONE", { text_delta: "never display" });',
    'step(1, "agent_response", "ACTIVE", { text_delta: "正在" });',
    'step(1, "agent_response", "DONE", { text_delta: "检查" });',
    'const tool_name = "call_mcp_tool";',
    'step(2, "tool", "ACTIVE", { tool_name });',
    'step(2, "tool", "ACTIVE", { tool_name, tool_info: { parameters: { ServerName: "cat-cafe-collab", ToolName: "cat_cafe_list_threads", Arguments: { limit: 1 } } } });',
    'for (let i = 0; i < 2; i++) step(2, "tool", "DONE", { tool_name, tool_info: { output: "listed" } });',
    'const deadline = Date.now() + 3000;',
    'while (!(await fs.stat(receipt).catch(() => false)) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 15));',
    'const received = await fs.stat(receipt).catch(() => false);',
    'send({ event: "result", result: { conversation_id, status: "SUCCESS", response: received ? "检查完毕" : "late replay" } });',
  ]);
  const progress = [];
  const messages = await invoke('streaming', async (message, receipt) => {
    if (['text', 'tool_use', 'tool_result'].includes(message.type)) progress.push(message);
    if (progress.length === 4 && message.type === 'tool_result') await writeFile(receipt, 'true');
  });
  assert.equal(messages.at(-1).providerOutcome, 'completed');
  assert.equal(progress.at(-1)?.content, '检查完毕', 'progress was buffered until after the CLI result');
  assert.deepEqual(
    progress.map((m) => m.type),
    ['text', 'text', 'tool_use', 'tool_result', 'text'],
  );
  assert.deepEqual(
    progress.slice(0, 2).map((m) => m.content),
    ['正在', '检查'],
  );
  assert.equal(progress[2].toolName, 'mcp:cat-cafe-collab/cat_cafe_list_threads');
  assert.deepEqual(progress[2].toolInput, { limit: 1 });
  assert.equal(progress[3].toolUseId, progress[2].toolUseId);
  assert.equal(progress[3].content, 'listed');
  assert.equal(progress[4].textMode, 'replace');
});

test(
  'managed CLI profiles can both launch before either sends init',
  { skip: process.platform === 'win32' },
  async (t) => {
    const invoke = await prepareAccountCli(t, [
      'const id = require("node:crypto").randomUUID();',
      'await fs.mkdir(receipt, { recursive: true });',
      'await fs.writeFile(join(receipt, id), "started");',
      'const deadline = Date.now() + 5000;',
      'while ((await fs.readdir(receipt)).length < 2) {',
      '  assert.ok(Date.now() < deadline, "other launch blocked before init");',
      '  await new Promise(resolve => setTimeout(resolve, 20));',
      '}',
      'send({ event: "init", conversation_id: id, init: { agent: arg("--agent"), cwd: process.cwd(), model: arg("--model"), permission_mode: "request-review" } });',
      'await Array.fromAsync(process.stdin);',
      'send({ event: "result", result: { conversation_id: id, status: "SUCCESS", response: "ok" } });',
    ]);
    for (const messages of await Promise.all([invoke('one'), invoke('two')])) {
      assert.deepEqual(
        messages.filter(({ type }) => type === 'error').map(({ error }) => error),
        [],
      );
      assert.equal(messages.at(-1).providerOutcome, 'completed');
    }
  },
);

test('the bundled AGY Worker preserves canonical MCP identity through Host custody', async (t) => {
  const nativeSessionId = 'agy-accounting-fixture';
  const argumentsValue = { reason: 'fixture download' };
  const reply = '我已持球等待下载完成。';
  const toolStep = (state, toolInfo) => ({
    event: 'step_update',
    step_update: {
      conversation_id: nativeSessionId,
      step_index: 1,
      step_type: 'tool',
      tool_name: 'call_mcp_tool',
      state,
      tool_info: toolInfo,
    },
  });
  const frames = [
    toolStep('ACTIVE', {
      parameters: { ServerName: 'cat-cafe-collab', ToolName: 'cat_cafe_hold_ball', Arguments: argumentsValue },
    }),
    toolStep('DONE', { output: '{"held":true}' }),
    toolStep('DONE', { output: '{"held":true}' }),
    { event: 'result', result: { conversation_id: nativeSessionId, status: 'SUCCESS', response: reply } },
  ];
  const invoke = await prepareAccountCli(t, [
    `send({ event: "init", conversation_id: ${JSON.stringify(nativeSessionId)}, init: { agent: arg("--agent"), cwd: process.cwd(), model: arg("--model"), permission_mode: "request-review" } });`,
    'await Array.fromAsync(process.stdin);',
    `for (const frame of ${JSON.stringify(frames)}) send(frame);`,
  ]);
  const messages = await invoke('accounting');
  assert.deepEqual(
    messages.filter(({ type }) => type === 'error').map(({ error }) => error),
    [],
  );
  const [call] = messages.filter(({ type }) => type === 'tool_use');
  const results = messages.filter(({ type }) => type === 'tool_result');
  assert.ok(call, 'expected an MCP call from the admitted native CLI');
  assert.equal(call.toolName, 'mcp:cat-cafe-collab/cat_cafe_hold_ball');
  assert.deepEqual(call.toolInput, argumentsValue);
  assert.equal(results.length, 1);
  assert.equal(results[0].toolUseId, call.toolUseId);
  assert.equal(results[0].toolResultStatus, 'ok');
  assert.equal(results[0].content, '{"held":true}');
  assert.equal(messages.find(({ type }) => type === 'text').content, reply);
  assert.equal(messages.at(-1).providerOutcome, 'completed');
  assert.equal(
    evaluateVoidHold({
      text: reply,
      toolNames: [call.toolName],
      lineStartMentions: [],
      structuredTargetCats: [],
    }).shouldEmit,
    false,
  );
});
