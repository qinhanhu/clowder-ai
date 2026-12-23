import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import { freezeExecutionAccountBinding } from '../../../dist/domains/cats/services/agents/invocation/execution-account-binding.js';
import { MessageRuntimeInteractionCardPublisher } from '../../../dist/domains/runtime-interaction/RuntimeInteractionCardPublisher.js';
import { RuntimeInteractionService } from '../../../dist/domains/runtime-interaction/RuntimeInteractionService.js';
import { InMemoryRuntimeInteractionStore } from '../../../dist/domains/runtime-interaction/stores/InMemoryRuntimeInteractionStore.js';
import { prepareWiring } from '../../integration/registered-fixture-cli.js';

const owner = {
  userId: 'fixture-user',
  threadId: 'fixture-thread',
  invocationId: 'fixture-invocation',
  catId: 'gemini',
};
const command = 'git status -sb';

// Match the ACP request, repeated status updates and surprising end_turn observed on a real denial.
const fake = [
  'if (args.includes("--version")) { console.log("AGY 1.5.26"); return; }',
  'assert.deepEqual(args, ["acp"]);',
  'const sessionId = "agy-permission-fixture";',
  'const update = update => send({jsonrpc:"2.0",method:"session/update",params:{sessionId,update}});',
  'const text = text => update({sessionUpdate:"agent_message_chunk",content:{type:"text",text}});',
  'const rawInput = {CommandLine:"git status -sb", WaitMsBeforeAsync:1000, toolSummary:"Check working tree"};',
  'const toolCall = {toolCallId:"tool-1",sessionUpdate:"tool_call",kind:"execute",status:"pending",name:"run_command",title:rawInput.CommandLine,args:rawInput,rawInput};',
  'const options = [{kind:"allow_once",optionId:"allow"},{kind:"reject_once",optionId:"deny"}];',
  'let turn;',
  'for await (const line of require("node:readline").createInterface({input:process.stdin})) {',
  '  const {id,method,result} = JSON.parse(line);',
  '  const reply = result => send({jsonrpc:"2.0",id,result});',
  '  if (method==="initialize") reply({agentCapabilities:{_meta:{antigravity:{systemPrompt:{append:true}}}}});',
  '  if (method==="session/new") reply({sessionId,models:{currentModelId:"fixture-model"}});',
  '  if (method==="session/prompt") {',
  '    turn=id; text("checking"); update({...toolCall,status:"in_progress"}); update(toolCall);',
  '    send({jsonrpc:"2.0",id:"approval",method:"session/request_permission",params:{sessionId,toolCall,options}});',
  '  } else if (id==="approval") {',
  '    const ok=result.outcome.outcome==="selected" && result.outcome.optionId==="allow";',
  '    update({...toolCall,sessionUpdate:"tool_call_update",status:ok?"completed":"failed",rawOutput:ok?"ok":"permission check failed"});',
  '    if (ok) text("checked");',
  '    send({jsonrpc:"2.0",id:turn,result:{stopReason:"end_turn"}});',
  '  }',
  '}',
];

function approvalService(f, decisionId, cards) {
  const publisher = new MessageRuntimeInteractionCardPublisher({
    messageStore: f.messageStore,
    socketManager: { broadcastToRoom: (rooms, event, payload) => cards.push({ rooms, event, payload }) },
  });
  const service = new RuntimeInteractionService({
    hostEpoch: 'test-host',
    store: new InMemoryRuntimeInteractionStore(),
    cardPublisher: {
      prepare: publisher.prepare.bind(publisher),
      isLive: publisher.isLive.bind(publisher),
      async publish(request, cardRef) {
        await publisher.publish(request, cardRef);
        cards.at(-1).request = request;
        await service.respond({
          interactionId: request.interactionId,
          cardRef,
          ownerUserId: owner.userId,
          response: { kind: 'decision', decisionId },
        });
      },
    },
  });
  return service;
}

for (const decision of ['allow_once', 'reject_once', 'cancel', 'no-bridge', 'policy-deny']) {
  test(`AGY ACP command approval and terminal outcome with ${decision}`, { timeout: 25_000 }, async (t) => {
    const f = await prepareWiring(t, ['gemini']);
    const catId = owner.catId;
    const model = 'fixture-model';
    const acp = { command: 'agy', startupArgs: ['acp'], transport: 'stdio' };
    if (decision === 'policy-deny') acp.permissionPolicy = 'deny';
    const agyProfile = {
      homeRoot: join(f.root, 'profiles'),
      enabled: true,
      carrier: 'acp',
      model,
      autoApprove: true,
      trustedWorkspaces: [],
    };
    await writeFile(join(f.root, 'cat-template.json'), JSON.stringify({ breeds: [{ variants: [{ catId, acp }] }] }));
    await f.register(catId, fake, {
      clientId: 'google',
      carrier: 'acp',
      defaultModel: model,
      accountRef: 'gemini',
      configurationSource: 'managed_account',
      agyProfile,
    });
    const binding = freezeExecutionAccountBinding({
      catId,
      catConfig: catRegistry.tryGet(catId).config,
      model,
      workspace: { workingDirectory: f.workspace, workingProjectRoot: f.root, usesDefaultWorkspace: false },
    });
    const cards = [];
    const result = await Array.fromAsync(
      f.service(catId).invoke('start', {
        invocationId: owner.invocationId,
        hostSessionId: 'acp-host-fixture',
        workingDirectory: f.workspace,
        executionAccountProjectRoot: f.root,
        executionAccount: binding.executionAccount,
        executionPreferences: binding.executionPreferences,
        registeredAcpLaunch: binding.registeredAcpLaunch,
        auditContext: owner,
        runtimeInteractionPort: decision === 'no-bridge' ? undefined : approvalService(f, decision, cards),
        beforeProviderLaunch: async (prepared) => assert.ok(prepared.nativeInstructions.length),
        signal: t.signal,
      }),
    );
    assert.equal(result.find((event) => event.type === 'text')?.content, 'checking');
    assert.equal(cards.length, ['no-bridge', 'policy-deny'].includes(decision) ? 0 : 1);
    if (cards.length) {
      const [{ rooms, event, payload, request }] = cards;
      assert.equal(event, 'connector_message');
      assert.ok(rooms.includes(`thread:${owner.threadId}`));
      assert.deepEqual(request.owner, owner);
      assert.equal(payload.message.extra.runtimeInteractionCard.requestKind, 'approval');
      assert.equal(JSON.parse(request.description).args.CommandLine, command);
      assert.equal(JSON.parse(request.description).cwd, f.workspace);
      assert.deepEqual(
        request.decisions.map((item) => item.id),
        ['allow_once', 'reject_once', 'cancel'],
      );
    }
    const allowed = decision === 'allow_once';
    assert.equal(
      result.some((event) => event.content === 'checked'),
      allowed,
    );
    assert.equal(result.at(-1).providerOutcome, allowed ? 'completed' : 'failed');
    if (!allowed) {
      assert.equal(result.at(-1).errorCode, 'native_permission_denied');
      assert.match(result.find((event) => event.type === 'error')?.error, /未获批准/);
    }
  });
}
