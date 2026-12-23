import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { invokeSingleCat } from '../../../dist/domains/cats/services/agents/invocation/invoke-single-cat.js';
import { ContextEpochOwner } from '../../../dist/domains/cats/services/session/context/ContextEpochOwner.js';
import { SessionManager } from '../../../dist/domains/cats/services/session/SessionManager.js';
import { SessionSealer } from '../../../dist/domains/cats/services/session/SessionSealer.js';
import { TranscriptWriter } from '../../../dist/domains/cats/services/session/TranscriptWriter.js';
import { InMemoryContextEpochStore } from '../../../dist/domains/cats/services/stores/ports/ContextEpochStore.js';
import { SessionChainStore } from '../../../dist/domains/cats/services/stores/ports/SessionChainStore.js';
import { ThreadStore } from '../../../dist/domains/cats/services/stores/ports/ThreadStore.js';
import { prepareWiring } from '../../integration/registered-fixture-cli.js';

for (const legacy of [false, true]) {
  test(
    `first AGY ACP turn seals only the CLI session and delivers once (${legacy ? 'plugin marker' : 'stored binding'})`,
    { timeout: 30_000 },
    async (t) => {
      const f = await prepareWiring(t, ['gemini']);
      const catId = 'gemini';
      const model = 'fixture-model';
      const acp = { command: 'agy', startupArgs: ['acp'], transport: 'stdio' };
      const agyProfile = {
        homeRoot: join(f.root, 'profiles'),
        enabled: true,
        carrier: 'acp',
        model,
        trustedWorkspaces: [f.workspace],
      };
      const template = JSON.parse(await readFile(new URL('../../../../../cat-template.json', import.meta.url), 'utf8'));
      const breed = template.breeds.find((b) => b.catId === catId);
      Object.assign(breed.variants[0], { acp, carrier: 'acp', defaultModel: model });
      await writeFile(join(f.root, 'cat-template.json'), JSON.stringify(template));
      const readReceipt = await f.register(
        catId,
        [
          'if (args.includes("--version")) { console.log("AGY 1.5.26"); return; }',
          'assert.deepEqual(args, ["acp"]);',
          'const sessionId = "acp-new";',
          'for await (const line of require("node:readline").createInterface({input:process.stdin})) {',
          '  const {id,method,params} = JSON.parse(line);',
          '  const reply = result => send({jsonrpc:"2.0",id,result});',
          '  if (method==="initialize") reply({agentInfo:{name:"Antigravity ACP Server",version:"1.5.26"},agentCapabilities:{_meta:{antigravity:{systemPrompt:{append:true}}}}});',
          '  if (method==="session/new") reply({sessionId,models:{currentModelId:"fixture-model"}});',
          '  if (method==="session/prompt") {',
          '    assert.equal(params.sessionId,sessionId);',
          '    await fs.writeFile(receipt, JSON.stringify(params.prompt),{flag:"wx"});',
          '    send({jsonrpc:"2.0",method:"session/update",params:{sessionId,update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"delivered"}}}});',
          '    reply({stopReason:"end_turn"});',
          '  }',
          '}',
        ],
        {
          clientId: 'google',
          carrier: 'acp',
          defaultModel: model,
          accountRef: 'gemini',
          configurationSource: 'managed_account',
          agyProfile,
        },
      );
      const userId = 'fixture-user';
      const threadStore = new ThreadStore();
      const threadId = threadStore.create(userId, 'Migrated thread', f.workspace).id;
      const owner = { userId, threadId, catId };
      const sessionChainStore = new SessionChainStore();
      const transcriptWriter = new TranscriptWriter({ dataDir: join(f.root, 'transcripts') });
      const sessionSealer = new SessionSealer(sessionChainStore, transcriptWriter, threadStore);
      const sessionManager = new SessionManager();
      const old = sessionChainStore.create({ ...owner, cliSessionId: 'old-cli' });
      const nativeSessionBinding = {
        v: 1,
        carrier: 'agy_stream_json',
        cliSessionId: 'old-cli',
        profileHome: join(agyProfile.homeRoot, catId),
        model,
        workspaceRoot: f.workspace,
        l0Hash: 'fixture',
        agentName: 'cat-cafe-gemini',
        permissionMode: 'request-review',
      };
      if (legacy) {
        const scope = join(f.root, 'data', 'agy-adapter', 'a'.repeat(64));
        await mkdir(join(scope, 'profiles', catId), { recursive: true, mode: 0o700 });
        await mkdir(join(scope, 'bindings'), { mode: 0o700 });
        const key = createHash('sha256').update(old.cliSessionId).digest('hex');
        await writeFile(join(scope, 'bindings', key), 'b'.repeat(64), { mode: 0o600 });
      } else sessionChainStore.update(old.id, { nativeSessionBinding });
      await sessionManager.store(userId, catId, threadId, old.cliSessionId);
      const contextEpochOwner = new ContextEpochOwner(new InMemoryContextEpochStore());
      let failBeforeDelivery = legacy;
      const run = () =>
        Array.fromAsync(
          invokeSingleCat(
            {
              registry: f.registry,
              sessionChainStore,
              sessionSealer,
              sessionManager,
              threadStore,
              transcriptWriter,
              apiUrl: f.origin,
              contextEpochOwner,
            },
            {
              ...owner,
              service: f.service(catId),
              prompt: 'new instruction',
              isLastCat: true,
              signal: t.signal,
              ...(legacy
                ? {
                    contextPromptFactory: async ({ replaySealedHistory }) => {
                      if (failBeforeDelivery) throw new Error('fixture: interrupted before provider input');
                      return {
                        prompt: replaySealedHistory ? 'prior history + new instruction' : 'new instruction',
                        promptMessageIds: [],
                        deltaSize: 'small',
                      };
                    },
                  }
                : { rebuildPromptAfterSessionSeal: async () => 'prior history + new instruction' }),
            },
          ),
        );
      if (legacy) {
        const interrupted = await run();
        assert.ok(interrupted.some((e) => e.error?.includes('interrupted before provider input')));
        assert.equal(sessionChainStore.get(old.id).status, 'sealed');
        assert.equal(sessionChainStore.getActive(catId, threadId, userId).cliSessionId, undefined);
        failBeforeDelivery = false;
      }
      const events = await run();
      assert.deepEqual(
        events.filter((e) => e.type === 'error').map((e) => e.error),
        [],
      );
      assert.ok(events.some((e) => e.type === 'text' && e.content === 'delivered'));
      assert.match(JSON.stringify(await readReceipt()), /prior history \+ new instruction/);
      assert.equal(sessionChainStore.get(old.id).status, 'sealed');
      assert.deepEqual(sessionChainStore.get(old.id).nativeSessionBinding, legacy ? undefined : nativeSessionBinding);
      const active = sessionChainStore.getActive(catId, threadId, userId);
      assert.equal(sessionChainStore.getChain(catId, threadId, userId).length, 2);
      assert.equal(sessionChainStore.get(old.id).sealReason, 'agy_carrier_changed');
      assert.equal(active.cliSessionId, 'acp-new');
      assert.equal(active.hostExecutionBoundary.carrier, 'agy_acp');
      assert.equal(active.nativeSessionBinding, undefined);
      assert.equal(await sessionManager.get(userId, catId, threadId), 'acp-new');
    },
  );
}
