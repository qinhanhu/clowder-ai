import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import { freezeExecutionAccountBinding } from '../../../dist/domains/cats/services/agents/invocation/execution-account-binding.js';
import { prepareWiring } from '../../integration/registered-fixture-cli.js';

test(
  'AGY ACP bundled worker delivers guidance to the active invocation without a new session',
  { timeout: 20_000 },
  async (t) => {
    const f = await prepareWiring(t, ['gemini']);
    const catId = 'gemini';
    const invocationId = 'acp-invocation-fixture';
    const model = 'fixture-model-high';
    const acp = { command: 'agy', startupArgs: ['acp'], transport: 'stdio' };
    const agyProfile = {
      homeRoot: join(f.root, 'profiles'),
      enabled: true,
      carrier: 'acp',
      model,
      trustedWorkspaces: [f.workspace],
    };
    const configurationTemplatePath = join(f.root, 'cat-template.json');
    await writeFile(configurationTemplatePath, JSON.stringify({ breeds: [{ variants: [{ catId, acp }] }] }));
    const fake = [
      'if (args.includes("--version")) { console.log("AGY 1.5.26"); return; }',
      'assert.deepEqual(args, ["acp"]);',
      'const sessionId = "agy-guidance-fixture";',
      'const text = text => send({jsonrpc:"2.0",method:"session/update",params:{sessionId,update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text}}}});',
      'let pending, selected;',
      'for await (const line of require("node:readline").createInterface({input:process.stdin})) {',
      '  const {id,method,params} = JSON.parse(line);',
      '  const reply = result => send({jsonrpc:"2.0",id,result});',
      '  if (method==="initialize") reply({agentInfo:{name:"Antigravity ACP Server",version:"1.5.26"},agentCapabilities:{_meta:{antigravity:{systemPrompt:{append:true}}}}});',
      '  if (method==="session/new") reply({sessionId,',
      '    configOptions:[{id:"model",currentValue:"default",options:[{value:"fixture-model"}]}],',
      '    models:{currentModelId:"default-high",availableModels:[{modelId:"fixture-model-high"}]}});',
      '  if (method==="session/set_model") {',
      '    assert.deepEqual(params,{sessionId,modelId:"fixture-model-high"});',
      '    assert.equal(selected,undefined); selected=params.modelId; reply({});',
      '  }',
      '  if (method==="session/prompt") {',
      '    assert.equal(selected,"fixture-model-high");',
      '    assert.equal(params.sessionId,sessionId);',
      '    if (!pending) {pending=id; text("ready"); continue;}',
      '    assert.deepEqual(params.prompt,[{type:"text",text:"change to blue"}]);',
      '    send({jsonrpc:"2.0",id:pending,result:{stopReason:"end_turn"}});',
      '    await new Promise(r=>setTimeout(r,40)); text("blue"); reply({stopReason:"end_turn"});',
      '  }',
      '}',
    ];
    await f.register(catId, fake, {
      clientId: 'google',
      carrier: 'acp',
      defaultModel: model,
      accountRef: 'gemini',
      configurationSource: 'managed_account',
      agyProfile,
    });
    const catConfig = catRegistry.tryGet(catId).config;
    const binding = freezeExecutionAccountBinding({
      catId,
      catConfig,
      model,
      workspace: { workingDirectory: f.workspace, workingProjectRoot: f.root, usesDefaultWorkspace: false },
    });
    assert.equal(binding.registeredAcpLaunch?.agyProfile.carrier, 'acp');
    let dispatcher;
    let dispatched;
    let completed;
    const result = await Array.fromAsync(
      f.service(catId).invoke('start', {
        invocationId,
        hostSessionId: 'acp-host-fixture',
        workingDirectory: f.workspace,
        executionAccountProjectRoot: f.root,
        executionAccount: binding.executionAccount,
        executionPreferences: binding.executionPreferences,
        registeredAcpLaunch: binding.registeredAcpLaunch,
        auditContext: { invocationId, catId, userId: 'fixture-user', threadId: 'fixture-thread' },
        beforeProviderLaunch: async (prepared) => assert.ok(prepared.nativeInstructions.length),
        signal: t.signal,
        activeRunDispatch: {
          invocationId,
          register(value) {
            dispatcher = value;
            return () => {};
          },
        },
      }),
      (event) => {
        if (event.type === 'text' && event.content === 'ready') {
          assert.equal(dispatcher?.capabilities.steer, true);
          assert.equal(dispatcher.capabilities.inputReadReceipt, false);
          dispatched = dispatcher.dispatch(
            {
              text: 'change to blue',
              deliveryId: 'guide-1',
              messageIds: ['follow-up'],
              onInputCompleted(value) {
                completed = value;
              },
            },
            { expectedInvocationId: invocationId, force: false },
          );
        }
        return event;
      },
    );
    assert.deepEqual(
      result.filter((e) => e.type === 'error').map((e) => e.error),
      [],
    );
    assert.equal((await dispatched)?.accepted, true);
    assert.equal(completed, true);
    assert.deepEqual(
      result.filter((e) => e.type === 'text').map((e) => e.content),
      ['ready', 'blue'],
    );
    assert.equal(result.at(-1).providerOutcome, 'completed');
  },
);
