import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agyAcpMemberPreparation } from '../../src/domains/cats/services/agents/session-contract/agy-acp-role-instructions.js';

test('saved AGY ACP advertises guidance only while its registered adapter admits input', () => {
  let available = false;
  const member = agyAcpMemberPreparation('agy-acp-test', () => available);
  const read = member.nativePreparation.freshnessCarrierCapability;
  assert.equal(read().activeInvocationGuidance, 'unsupported');
  available = true;
  assert.deepEqual(read(), {
    provider: 'google',
    carrier: 'agy_acp',
    deliverySemantics: 'exact_active_turn',
    activeInvocationGuidance: 'supported',
  });
  available = false;
  assert.equal(read().deliverySemantics, 'unsupported');
});
