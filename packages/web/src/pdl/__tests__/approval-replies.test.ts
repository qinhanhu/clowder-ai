import type { RuntimeInteractionRecord } from '@cat-cafe/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage } from '@/stores/chat-types';
import { orderApprovalReplies, visibleReceiptBindings } from '../approval-replies';
import type { QuestionBinding } from '../runtime-questions';
import { useChatHistoryWindow } from '../useChatHistoryWindow';
import { act, cleanup, renderHook } from './hook-host';

afterEach(cleanup);
const thread = 't';
function reply(id: string, turn = id, catId = 'cat'): ChatMessage {
  return {
    id,
    catId,
    type: 'assistant',
    timestamp: 1,
    content: '准备执行',
    extra: { stream: { invocationId: 'parent', turnInvocationId: turn } },
    lifecycle: {
      kind: 'response',
      targetId: catId,
      orderKey: id,
      invocationId: turn,
      startedAt: 1,
      status: 'processing',
      inputEntryIds: [],
      inputMessageIds: [],
    },
  };
}
function round(id: string, invocationId: string, status: 'answered' | 'pending' | 'declined' = 'answered') {
  const blockId = `runtime-interaction:${id}`;
  const card: ChatMessage = {
    id: `card-${id}`,
    type: 'assistant',
    catId: 'cat',
    timestamp: 2,
    content: '确认操作',
    extra: { runtimeInteractionCard: { version: 1, interactionId: id, blockId, requestKind: 'approval' } },
  };
  const provider = { providerId: 'agy-native', method: 'session/request_permission', requestId: id };
  const terminal =
    status === 'pending'
      ? undefined
      : {
          status,
          settledAt: 3,
          reasonCode: status === 'answered' ? ('answered' as const) : ('user_rejected' as const),
        };
  const record: RuntimeInteractionRecord = {
    request: {
      version: 1,
      kind: 'approval',
      interactionId: id,
      owner: { userId: 'me', threadId: thread, catId: 'cat', invocationId },
      provider,
      title: '确认操作',
      createdAt: 2,
      decisions: [{ id: 'yes', outcome: 'accept', label: '允许' }],
    },
    cardRef: { threadId: thread, messageId: card.id, blockId },
    source: { kind: 'provider_request', provider },
    returnBinding: { kind: 'provider_waiter' },
    hostEpoch: 'e',
    revision: 1,
    status,
    updatedAt: 3,
    terminal,
  };
  const receipt: ChatMessage = {
    id: `receipt-${id}`,
    timestamp: 3,
    type: 'connector',
    content: '审批结果',
    from: { kind: 'system', service: 'approval-hub' },
    source: {
      connector: 'approval-hub',
      label: '审批',
      icon: '',
      meta: {
        approvalDecisionReceipt: {
          v: 1,
          kind: 'approval_decision_receipt',
          producerId: 'F306',
          canonicalProposalId: id,
          resolution: status === 'declined' ? 'rejected' : 'accepted',
          approvalCardRef: { threadId: thread, messageId: card.id },
          requesterCatId: 'cat',
          decidedAt: 3,
          decidedBy: 'me',
        },
      },
    },
  };
  const binding: QuestionBinding = { record, current: true, refresh: vi.fn() };
  return { card, receipt, binding, record };
}
const ids = (messages: ChatMessage[]) => messages.map((m) => m.id);
describe('runtime approval reply order', () => {
  it('keeps a pending response in place, follows the resolved card live and its receipt after hydration', () => {
    const m = reply('r'),
      a = round('a', 'r'),
      p = round('a', 'r', 'pending');
    const original = [m, a.card];
    expect(orderApprovalReplies(thread, original, { a: p.binding })).toBe(original);
    expect(orderApprovalReplies(thread, original, { a: a.binding })).toEqual([a.card, m]);
    const history = [...original, a.receipt];
    const shown = orderApprovalReplies(thread, history, { a: a.binding });
    expect(shown).toEqual([a.card, a.receipt, m]);
    expect(shown[2]).toBe(m);
    expect(orderApprovalReplies(thread, shown, { a: a.binding })).toBe(shown);
    expect(history).toEqual([m, a.card, a.receipt]);
  });
  it('moves only the bound response once after multiple decisions, before a pending card, never a parallel cat or later input', () => {
    const other = reply('also'),
      sameTurnOtherCat = reply('else', 'r', 'other'),
      m = reply('r');
    const a = round('a', 'r'),
      b = round('b', 'r', 'declined'),
      c = round('c', 'r', 'pending');
    const q = { a: a.binding, b: b.binding, c: c.binding };
    const input: ChatMessage = { id: 'later', type: 'user', content: '新的问题', timestamp: 5 };
    const original = [m, other, a.card, a.receipt, sameTurnOtherCat, b.card, b.receipt, c.card, input];
    expect(ids(orderApprovalReplies(thread, original, q))).toEqual([
      'also',
      'card-a',
      'receipt-a',
      'else',
      'card-b',
      'receipt-b',
      'r',
      'card-c',
      'later',
    ]);
  });
  it('keeps a late receipt with its own decision instead of moving an old response across newer work', () => {
    const m = reply('r'),
      a = round('a', 'r'),
      b = round('b', 'r', 'pending');
    const input: ChatMessage = { id: 'next', type: 'user', content: '继续', timestamp: 8 };
    const next = reply('later');
    const q = { a: a.binding, b: b.binding };
    const rows = [m, a.card, b.card, input, next, a.receipt];
    expect(orderApprovalReplies(thread, rows, q)).toEqual([a.card, a.receipt, m, b.card, input, next]);
  });
  it('matches a streaming child by its own turn only and preserves the content of a failed response', () => {
    const a = round('a', 'r'),
      q = { a: a.binding };
    const live: ChatMessage = { ...reply('s', 'r'), lifecycle: undefined, origin: 'stream', isStreaming: true };
    const failed = reply('r');
    if (failed.lifecycle?.kind !== 'response') throw Error();
    failed.lifecycle = { ...failed.lifecycle, status: 'failed', reason: 'native_permission_denied', completedAt: 4 };
    failed.content = '已执行\n\n本轮未完成';
    for (const m of [live, failed]) expect(orderApprovalReplies(thread, [m, a.card, a.receipt], q).at(-1)).toBe(m);
    const parentOnly = { ...live, extra: { stream: { invocationId: 'r' } } };
    const rows = [parentOnly, a.card, a.receipt];
    expect(orderApprovalReplies(thread, rows, q)).toBe(rows);
  });
  it('does not infer links from adjacency, text, another thread, a different card reference or an ambiguous turn', () => {
    const a = round('a', 'r'),
      m = reply('r'),
      rows = [m, a.card, a.receipt];
    const q = { a: a.binding };
    expect(orderApprovalReplies('other', rows, q)).toBe(rows);
    expect(orderApprovalReplies(thread, rows, {})).toBe(rows);
    if (!a.record.cardRef) throw Error();
    for (const ref of [{ threadId: 'other' }, { blockId: 'other' }, { messageId: 'other' }]) {
      const record = { ...a.record, cardRef: { ...a.record.cardRef, ...ref } };
      expect(orderApprovalReplies(thread, rows, { a: { ...a.binding, record } })).toBe(rows);
    }
    const ambiguous = [m, reply('dup', 'r'), a.card, a.receipt];
    expect(orderApprovalReplies(thread, ambiguous, q)).toBe(ambiguous);
    const fake = { ...a.receipt, from: { kind: 'system' as const, service: 'other' } };
    expect(orderApprovalReplies(thread, [m, a.card, fake], q)).toEqual([a.card, m, fake]);
  });
  it('finds the successful reply on refresh even when only its receipt is inside the window', () => {
    const a = round('a', 'r'),
      m = reply('r');
    if (m.lifecycle?.kind !== 'response') throw Error();
    m.lifecycle = { ...m.lifecycle, status: 'completed', completedAt: 4 };
    m.content = '审批后已执行成功';
    const tail = Array.from({ length: 9 }, (_, i) => reply(`later${i}`));
    const rows = [m, a.card, a.receipt, ...tail];
    expect(visibleReceiptBindings(thread, rows.slice(-10), rows)).toEqual(['a']);
    expect(visibleReceiptBindings(thread, rows.slice(-10), [m, a.receipt])).toEqual([]);
    expect(visibleReceiptBindings('other', rows.slice(-10), rows)).toEqual([]);
    expect(orderApprovalReplies(thread, rows, { a: a.binding }).slice(-10)).toEqual([m, ...tail]);
  });
  it('does not move a callback or a recalled response even with the same turn', () => {
    const a = round('a', 'r'),
      m = reply('r');
    for (const other of [
      { ...m, origin: 'callback' as const },
      { ...m, extra: { recall: { recalledAt: 3, version: 1 as const, exposure: 'seen' as const } } },
    ]) {
      const rows = [other, a.card, a.receipt];
      expect(orderApprovalReplies(thread, rows, { a: a.binding })).toBe(rows);
    }
  });
  it('places the continued reply in the visible slice before clipping and keeps it unique after loading older messages', async () => {
    const a = round('a', 'r'),
      other = Array.from({ length: 12 }, (_, i) => reply(`m${i}`)),
      m = reply('r');
    const timeline = [m, ...other, a.card, a.receipt];
    let questions: Record<string, QuestionBinding> = {};
    const { result, rerender } = renderHook(() =>
      useChatHistoryWindow(
        thread,
        { messages: orderApprovalReplies(thread, timeline, questions), loadEarlier: vi.fn() },
        false,
      ),
    );
    expect(result.current.viewportMessages).not.toContain(m);
    questions = { a: a.binding };
    await act(rerender);
    expect(result.current.viewportMessages.slice(-3)).toEqual([a.card, a.receipt, m]);
    await act(result.current.loadEarlier);
    expect(result.current.viewportMessages).toEqual([...other, a.card, a.receipt, m]);
  });
});
