import '../helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { pendingProviderStops } from '../../dist/domains/cats/services/agents/invocation/pending-provider-stops.js';
import { InMemoryTurnExecutionStore } from '../../dist/domains/cats/services/stores/memory/InMemoryTurnExecutionStore.js';
import { MessageStore } from '../../dist/domains/cats/services/stores/ports/MessageStore.js';
import { SessionChainStore } from '../../dist/domains/cats/services/stores/ports/SessionChainStore.js';
import { setWindowsJobScope } from '../helpers/windows-provider-invocation-fixture.js';

const { routeSerial } = await import('../../dist/domains/cats/services/agents/routing/route-serial.js');

test(
  'serial cancellation drains final stop evidence before handing the same session to the next turn',
  { timeout: 10000 },
  async () => {
    const turns = new InMemoryTurnExecutionStore();
    const abort = new AbortController();
    let calls = 0;
    let sequence = 0;
    let confirmed = false;
    setWindowsJobScope(({ execution }) => ({
      execution,
      hasSupervisedProcess: true,
      async close() {
        return confirmed;
      },
      clearEvidence() {},
    }));
    const deps = {
      services: {
        codex: {
          windowsProviderHosts: true,
          cancellationMode: 'drain',
          async *invoke() {
            if (++calls === 1) {
              abort.abort('user_cancel');
              yield {
                type: 'done',
                catId: 'codex',
                errorCode: 'cancelled',
                providerOutcome: 'cancelled',
                timestamp: Date.now(),
              };
              return;
            }
            yield { type: 'text', catId: 'codex', content: 'resumed', timestamp: Date.now() };
            yield { type: 'done', catId: 'codex', timestamp: Date.now() };
          },
        },
      },
      invocationDeps: {
        turnExecutionStore: turns,
        registry: {
          create: () => ({ invocationId: 'child-' + ++sequence, callbackToken: 'fixture-token' }),
          verify: () => ({ ok: false }),
        },
        sessionManager: { get: async () => null, getOrCreate: async () => ({}), resolveWorkingDirectory: tmpdir },
        sessionChainStore: new SessionChainStore(),
        threadStore: {
          get: async () => null,
          getParticipantsWithActivity: async () => [],
          consumeMentionRoutingFeedback: async () => null,
          updateParticipantActivity: async () => {},
        },
        apiUrl: 'http://127.0.0.1:0',
      },
      messageStore: new MessageStore(),
      draftStore: { delete: async () => {}, touch: async () => {}, upsert: async () => {} },
      toolEventLog: { append: async () => {}, updateSummary: async () => {} },
      socketManager: { broadcastToRoom() {} },
    };
    const run = (signal, parentInvocationId) =>
      Array.fromAsync(routeSerial(deps, ['codex'], 'question', 'user1', 'same-thread', { signal, parentInvocationId }));
    const first = await run(abort.signal, 'parent-1');
    assert.equal(calls, 1);
    assert.equal(turns.get('child-1').status, 'canceled');
    assert.equal(turns.get('child-1').providerTeardownAt, undefined);
    const pending = first.find((msg) => msg.providerTeardown === 'unconfirmed');
    assert.ok(pending, 'the route must forward the finalizer verdict to Queue after cancellation');
    assert.equal(
      first.some((msg) => msg.type === 'done'),
      false,
    );
    const stop = pendingProviderStops.get(pending);
    assert.equal(stop?.invocationId, 'child-1');
    const next = run(AbortSignal.timeout(8500), 'parent-2');
    confirmed = true;
    const verifiedAt = await stop.confirmation();
    assert.ok(verifiedAt);
    assert.equal(calls, 1, 'a pending proof cannot release the original holder');
    await stop.settle(verifiedAt);
    assert.ok(turns.get('child-1').providerTeardownAt);
    const second = await next;
    assert.equal(calls, 2);
    assert.ok(second.some((msg) => msg.type === 'text' && msg.content === 'resumed'));
    assert.equal(turns.get('child-2').status, 'succeeded');
  },
);
