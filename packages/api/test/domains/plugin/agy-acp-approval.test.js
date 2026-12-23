import assert from 'node:assert/strict';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import { resolveBuiltinCatCafeServer } from '../../../dist/config/capabilities/agent-mcp/acp-mcp-resolver.js';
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
function fake(operation, target, parallel) {
  return [
    'if (args.includes("--version")) { console.log("AGY 1.5.26"); return; }',
    'assert.deepEqual(args, ["acp"]);',
    'const sessionId = "agy-permission-fixture";',
    'const update = update => send({jsonrpc:"2.0",method:"session/update",params:{sessionId,update}});',
    'const text = text => update({sessionUpdate:"agent_message_chunk",content:{type:"text",text}});',
    `const name = ${JSON.stringify(operation)};`,
    `const file = ${JSON.stringify(target)};`,
    'const Path = file === "skill" ? join(process.env.GEMINI_HOME, "config", "skills", "receive-review", "SKILL.md") : file;',
    'const search = {list_dir:"DirectoryPath",grep_search:"SearchPath",find_by_name:"SearchDirectory"}[name];',
    'const kind = ["run_command","call_mcp_tool"].includes(name) ? "execute" : search ? "search" : name === "read_file" ? "read" : "edit";',
    'const rawInput = name === "call_mcp_tool" ? {ServerName:"cat-cafe-collab", ToolName:"cat_cafe_set_thread_metadata", Arguments:{title:"fixture"}} :',
    '  kind === "execute" ? {CommandLine:"git status -sb", WaitMsBeforeAsync:1000, toolSummary:"Check working tree"} :',
    '  search ? {[search]: require("node:path").dirname(Path)} :',
    '  name === "edit_file" ? { Path, Replacement:"after", Target:"before" } : name === "write_file" ? {Path,Content:"after"} : {Path};',
    'const toolCall = {toolCallId:"tool-1",sessionUpdate:"tool_call",kind,status:"pending",name,title:rawInput.CommandLine ?? "File "+Path,args:rawInput,rawInput};',
    'const options = [{kind:"allow_once",optionId:"allow"},{kind:"reject_once",optionId:"deny"}];',
    'const calls = new Map([["approval",toolCall]]);',
    ...(parallel
      ? [
          'const next = {Path: Path+".second"};',
          'calls.set("other",{...toolCall,toolCallId:"tool-2",title:"File "+next.Path,args:next,rawInput:next});',
        ]
      : []),
    'let turn;',
    'for await (const line of require("node:readline").createInterface({input:process.stdin})) {',
    '  const {id,method,result} = JSON.parse(line);',
    '  const reply = result => send({jsonrpc:"2.0",id,result});',
    '  if (method==="initialize") reply({agentCapabilities:{_meta:{antigravity:{systemPrompt:{append:true}}}}});',
    '  if (method==="session/new") reply({sessionId,models:{currentModelId:"fixture-model"}});',
    '  if (method==="session/prompt") {',
    '    if (file === "skill") assert.equal(await fs.readFile(Path,"utf8"), "fixture");',
    '    turn=id; text("checking");',
    '    for (const [requestId,call] of calls) {',
    '      update({...call,status:"in_progress"}); update(call);',
    '      send({jsonrpc:"2.0",id:requestId,method:"session/request_permission",params:{sessionId,toolCall:call,options}});',
    '    }',
    '  } else if (calls.has(id)) {',
    '    const call = calls.get(id); calls.delete(id);',
    '    const ok=result.outcome.outcome==="selected" && result.outcome.optionId==="allow";',
    '    update({...call,sessionUpdate:"tool_call_update",status:ok?"completed":"failed",rawOutput:ok?"ok":"permission check failed"});',
    '    if (calls.size) continue;',
    '    if (ok) text("checked");',
    '    send({jsonrpc:"2.0",id:turn,result:{stopReason:"end_turn"}});',
    '  }',
    '}',
  ];
}

function mcpOptions(location, f) {
  const name = 'cat-cafe-collab';
  const servers = [];
  if (location === 'managed' || location === 'duplicate') servers.push(resolveBuiltinCatCafeServer(f.root, name));
  if (location === 'external' || location === 'duplicate') {
    servers.push({ name, command: process.execPath, args: ['fixture.js'], env: [] });
  }
  return {
    frozenAcpMcpServers: servers,
    callbackEnv: {
      CAT_CAFE_API_URL: f.origin,
      CAT_CAFE_THREAD_ID: owner.threadId,
      CAT_CAFE_CAT_ID: owner.catId,
      CAT_CAFE_USER_ID: owner.userId,
      CAT_CAFE_MCP_TRANSPORT: 'stdio',
      CAT_CAFE_INVOCATION_ID: owner.invocationId,
      CAT_CAFE_CALLBACK_TOKEN: 'synthetic-fixture',
    },
  };
}

function approvalService(f, decisionId, cards) {
  if (decisionId === 'unavailable') {
    return {
      async request() {
        throw new Error('fixture offline');
      },
    };
  }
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
        const card = cards.find(
          ({ payload }) => payload.message.extra.runtimeInteractionCard.interactionId === request.interactionId,
        );
        card.request = request;
        let choice = decisionId;
        if (decisionId === 'changed') {
          await writeFile(join(f.workspace, 'sample.txt'), 'changed during approval');
          choice = 'allow_once';
        }
        if (decisionId === 'parallel') {
          // The Host accepts only one live provider card per invocation.
          // Keep the first pending while the peer sends its second request.
          if (request.provider.requestId === 'tool-1') await new Promise((resolve) => setTimeout(resolve, 125));
          choice = request.provider.requestId === 'tool-1' ? 'allow_once' : 'reject_once';
        }
        await service.respond({
          interactionId: request.interactionId,
          cardRef,
          ownerUserId: owner.userId,
          response: { kind: 'decision', decisionId: choice },
        });
      },
    },
  });
  return service;
}

function assertParallelDecisions(cards, result) {
  assert.equal(cards.length, 2);
  assert.deepEqual(
    cards.map((card) => card.request.provider.requestId),
    ['tool-1', 'tool-2'],
  );
  assert.equal(new Set(cards.map((card) => card.request.interactionId)).size, 2);
  const outcomes = new Map(
    result.filter((e) => e.type === 'tool_result').map((e) => [e.toolUseId, e.toolResultStatus]),
  );
  assert.equal(outcomes.get('tool-1'), 'ok');
  assert.equal(outcomes.get('tool-2'), 'error');
  assert.equal(result.at(-1).errorCode, 'native_permission_denied');
}

function assertApprovalCard(cards, f, operation, location, file) {
  const [{ rooms, event, payload, request }] = cards;
  assert.equal(event, 'connector_message');
  assert.ok(rooms.includes(`thread:${owner.threadId}`));
  assert.deepEqual(request.owner, owner);
  assert.equal(payload.message.extra.runtimeInteractionCard.requestKind, 'approval');
  const { args } = JSON.parse(request.description);
  assert.ok(request.title.endsWith(operation));
  if (operation === 'run_command') assert.equal(args.CommandLine, command);
  else if (operation === 'call_mcp_tool') {
    assert.deepEqual(args, {
      ServerName: 'cat-cafe-collab',
      ToolName: 'cat_cafe_set_thread_metadata',
      Arguments: { title: 'fixture' },
    });
  } else if (location === 'skill') {
    assert.ok(args.Path.endsWith(join('receive-review', 'SKILL.md')));
    assert.equal(args.resolvedPath, join(f.root, 'published-skill', 'SKILL.md'));
  } else assert.equal(args.Path, file);
  if (operation === 'edit_file') assert.equal(args.Replacement, 'after');
  assert.equal(JSON.parse(request.description).cwd, f.workspace);
  assert.deepEqual(
    request.decisions.map((item) => item.id),
    ['allow_once', 'reject_once', 'cancel'],
  );
}

function assertOutcome(result, cards, decision, f, operation, location, file) {
  assert.equal(
    result.find((event) => event.type === 'text')?.content,
    'checking',
    result.find((e) => e.type === 'error')?.error,
  );
  if (decision === 'parallel') return assertParallelDecisions(cards, result);
  if (decision === 'auto') {
    assert.equal(cards.length, 0);
    assert.equal(
      result.find((e) => e.type === 'tool_result')?.toolResultStatus,
      'ok',
      result.find((e) => e.type === 'error')?.error,
    );
    assert.equal(result.at(-1).providerOutcome, 'completed');
    return;
  }
  const blocked = ['no-bridge', 'policy-deny', 'blocked'].includes(decision);
  const error = result.find((event) => event.type === 'error')?.error;
  assert.equal(cards.length, blocked || decision === 'unavailable' ? 0 : 1, error);
  if (cards.length) assertApprovalCard(cards, f, operation, location, file);
  const allowed = decision === 'allow_once';
  assert.equal(
    result.some((event) => event.content === 'checked'),
    allowed,
  );
  assert.equal(result.at(-1).providerOutcome, allowed ? 'completed' : 'failed');
  if (!allowed) {
    assert.equal(result.at(-1).errorCode, 'native_permission_denied');
    const expected = { unavailable: /未能取得/, changed: /文件或路径已变化/ };
    assert.match(error, expected[decision] ?? (blocked ? /未发起审批/ : /未获批准/));
  }
}

for (const [operation, location, decision, mode] of [
  ['run_command', 'workspace', 'auto'],
  ['call_mcp_tool', 'managed', 'auto'],
  ['call_mcp_tool', 'external', 'auto'],
  ['call_mcp_tool', 'external', 'auto', 'without-bridge'],
  ['call_mcp_tool', 'external', 'policy-deny'],
  ['call_mcp_tool', 'external', 'reject_once', 'workspace-only'],
  ['call_mcp_tool', 'external', 'reject_once', 'frozen-ask'],
  ['call_mcp_tool', 'managed', 'allow_once'],
  ['call_mcp_tool', 'external', 'allow_once'],
  ['call_mcp_tool', 'external', 'reject_once'],
  ['call_mcp_tool', 'unissued', 'blocked'],
  ['call_mcp_tool', 'duplicate', 'blocked'],
  ...['allow_once', 'reject_once', 'cancel', 'no-bridge', 'policy-deny'].map((decision) => [
    'run_command',
    'workspace',
    decision,
  ]),
  ...['read_file', 'edit_file', 'write_file', 'list_dir', 'grep_search', 'find_by_name'].map((tool) => [
    tool,
    'workspace',
    'auto',
  ]),
  ['read_file', 'skill', 'auto'],
  ['write_file', 'workspace', 'auto', 'without-bridge'],
  ['write_file', 'workspace', 'reject_once', 'workspace-only'],
  ['write_file', 'workspace', 'reject_once', 'frozen-ask'],
  ['write_file', 'outside', 'blocked'],
  ['read_file', 'skill', 'allow_once'],
  ['read_file', 'skill', 'reject_once'],
  ['read_file', 'workspace', 'allow_once'],
  ['read_file', 'workspace', 'parallel'],
  ['edit_file', 'workspace', 'allow_once'],
  ['write_file', 'workspace', 'reject_once'],
  ['write_file', 'workspace', 'allow_once'],
  ['edit_file', 'workspace', 'changed'],
  ['read_file', 'workspace', 'unavailable'],
  ['edit_file', 'skill', 'blocked'],
  ['read_file', 'outside', 'blocked'],
  ['edit_file', 'workspace', 'policy-deny'],
  ['read_file', 'skill', 'no-bridge'],
]) {
  test(
    `AGY ACP ${operation} ${location} approval and terminal outcome with ${decision}${mode ? ` (${mode})` : ''}`,
    { timeout: 25_000 },
    async (t) => {
      const f = await prepareWiring(t, ['gemini']);
      const catId = owner.catId;
      const model = 'fixture-model';
      const acp = { command: 'agy', startupArgs: ['acp'], transport: 'stdio' };
      if (decision === 'policy-deny') acp.permissionPolicy = 'deny';
      // Negative scope and policy cases must still block under full trust, even without an explicit ask.
      const ask = !mode && !['auto', 'blocked', 'policy-deny'].includes(decision);
      const agyProfile = {
        homeRoot: join(f.root, 'profiles'),
        enabled: true,
        carrier: 'acp',
        model,
        autoApprove: mode !== 'workspace-only',
        trustedWorkspaces: mode === 'workspace-only' ? [f.workspace] : [],
      };
      await writeFile(join(f.root, 'cat-template.json'), JSON.stringify({ breeds: [{ variants: [{ catId, acp }] }] }));
      const file = join(location === 'workspace' ? f.workspace : f.root, 'sample.txt');
      if (location === 'skill') {
        const source = join(f.root, 'published-skill');
        const mount = join(f.workspace, '.gemini', 'skills');
        await mkdir(source);
        await writeFile(join(source, 'SKILL.md'), 'fixture');
        await mkdir(mount, { recursive: true });
        await symlink(source, join(mount, 'receive-review'), process.platform === 'win32' ? 'junction' : 'dir');
      } else await writeFile(file, 'before');
      if (decision === 'parallel') await writeFile(`${file}.second`, 'second');
      await f.register(catId, fake(operation, location === 'skill' ? 'skill' : file, decision === 'parallel'), {
        clientId: 'google',
        carrier: 'acp',
        defaultModel: model,
        accountRef: 'gemini',
        configurationSource: 'managed_account',
        agyProfile,
        executionApproval: ask ? 'ask_user' : undefined,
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
          executionPreferences:
            mode === 'frozen-ask'
              ? { ...binding.executionPreferences, workspaceWriteApproval: 'ask_user' }
              : binding.executionPreferences,
          registeredAcpLaunch: binding.registeredAcpLaunch,
          ...(operation === 'call_mcp_tool' && mcpOptions(location, f)),
          auditContext: owner,
          runtimeInteractionPort:
            decision === 'no-bridge' || mode === 'without-bridge' ? undefined : approvalService(f, decision, cards),
          beforeProviderLaunch: async (prepared) => assert.ok(prepared.nativeInstructions.length),
          signal: t.signal,
        }),
      );
      assertOutcome(result, cards, decision, f, operation, location, file);
    },
  );
}
