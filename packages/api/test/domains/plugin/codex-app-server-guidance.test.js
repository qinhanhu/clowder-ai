import assert from 'node:assert/strict';
import { test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import { createCodexAppServerTransport } from '../../../dist/config/native-accounts/codex-app-server-session.js';
import { AgentRegistry } from '../../../dist/domains/cats/services/agents/registry/AgentRegistry.js';
import { AgentRouter } from '../../../dist/domains/cats/services/agents/routing/AgentRouter.js';
import { RegisteredSessionAgentService } from '../../../dist/domains/cats/services/agents/session-contract/registered-session-agent-service.js';
import { resolveRuntimeMemberSessionRef } from '../../../dist/domains/plugin/declared/agent-adapter-official-clients.js';
import { resolveQueueAuthorIntentByCatId } from '../../../dist/routes/message-disposition-admission.js';
import { bundledAgentRegistry } from '../../helpers/bundled-agent-registry.js';

async function memberFixture(t, carrier = 'app_server') {
  const catId = 'codex';
  const config = {
    id: catId,
    clientId: 'openai',
    carrier,
    configurationSource: 'native_tool',
    defaultModel: 'gpt-6.3-astra',
  };
  const ref = resolveRuntimeMemberSessionRef(config);
  const lifetime = new AbortController();
  catRegistry.reset();
  catRegistry.register(catId, config);
  t.after(() => {
    lifetime.abort();
    catRegistry.reset();
  });
  const registry = bundledAgentRegistry({
    ref,
    pluginInstanceId: 'codex-guidance',
    lifetime: lifetime.signal,
    shipped: true,
    resolveTransport: createCodexAppServerTransport(),
    async invoke(_, action) {
      assert.fail(`Guidance admission must not start a worker: ${action}`);
    },
  });
  const member = new RegisteredSessionAgentService({
    catId,
    ref,
    registry,
    metadata: { provider: 'acp', model: config.defaultModel },
  });
  await member.prepare();
  const agentRegistry = new AgentRegistry();
  agentRegistry.register(catId, member);
  const router = new AgentRouter({ agentRegistry, messageStore: {} });
  function admit(userId = 'owner') {
    return resolveQueueAuthorIntentByCatId({
      requested: 'continue_current',
      threadId: 'test',
      userId,
      targetCats: [catId],
      invocationTracker: { has: () => true, getUserId: () => 'owner', getExecutionId: () => 'active-codex' },
      resolveCarrierCapability: (id) => router.freshnessCarrierCapability(id),
    })[catId];
  }
  return { member, admit, lifetime };
}

test('Codex App Server binds guidance to the active owner turn before and after invocation pinning', async (t) => {
  const { member, admit, lifetime } = await memberFixture(t);
  const intent = admit();
  assert.equal(intent.boundParentInvocationId, 'active-codex', intent.fallbackReason);
  assert.deepEqual(intent.carrierCapability, {
    provider: 'openai_codex',
    carrier: 'codex_app_server',
    deliverySemantics: 'exact_active_turn',
    activeInvocationGuidance: 'supported',
  });
  const pinned = member.forInvocation();
  assert.deepEqual(pinned.freshnessCarrierCapability(), intent.carrierCapability);
  assert.equal(pinned.freshnessCarrierCapability({ liveCompanion: true }).activeInvocationGuidance, 'unsupported');
  assert.equal(admit('different-user').fallbackReason, 'no_active_parent');
  lifetime.abort();
  assert.equal(admit().fallbackReason, 'carrier_capability_undeclared');
});

test('Codex exec JSON never inherits App Server guidance', async (t) => {
  const { admit } = await memberFixture(t, 'cli');
  assert.equal(admit().boundParentInvocationId, undefined);
  assert.equal(admit().fallbackReason, 'carrier_capability_undeclared');
});
