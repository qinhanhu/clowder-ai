import { approvalDecisionReceiptV1Schema } from '@cat-cafe/shared';
import type { ChatMessage } from '@/stores/chat-types';
import type { QuestionBinding } from './runtime-questions';

function approvalReceipt(threadId: string, message: ChatMessage) {
  if (
    message.from?.kind !== 'system' ||
    message.from.service !== 'approval-hub' ||
    message.source?.connector !== 'approval-hub' ||
    message.extra?.recall
  )
    return;
  const parsed = approvalDecisionReceiptV1Schema.safeParse(message.source.meta?.approvalDecisionReceipt);
  if (parsed.success && parsed.data.producerId === 'F306' && parsed.data.approvalCardRef.threadId === threadId)
    return parsed.data;
}

function responseTurn(message: ChatMessage) {
  if (
    message.type !== 'assistant' ||
    !message.catId ||
    message.extra?.recall ||
    message.extra?.runtimeInteractionCard ||
    message.origin === 'callback'
  )
    return;
  const lifecycle = message.lifecycle;
  const child = message.extra?.stream?.turnInvocationId;
  if (lifecycle?.kind === 'response') {
    if (child && lifecycle.invocationId !== child) return;
    return lifecycle.invocationId;
  }
  if (message.origin === 'stream' || message.isStreaming) return child;
}

// A visible receipt can be the first row in a clipped window, with the card
// just outside it. Read only the binding of a matching, already loaded card.
export function visibleReceiptBindings(threadId: string, visible: ChatMessage[], loaded: ChatMessage[]) {
  const refs = new Map<string, string>();
  for (const row of visible) {
    const receipt = approvalReceipt(threadId, row);
    if (receipt) refs.set(receipt.approvalCardRef.messageId, receipt.canonicalProposalId);
  }
  const ids: string[] = [];
  if (!refs.size) return ids;
  for (const row of loaded) {
    const card = row.extra?.runtimeInteractionCard;
    if (card?.requestKind === 'approval' && !row.extra?.recall && refs.get(row.id) === card.interactionId)
      ids.push(card.interactionId);
  }
  return ids;
}

function boundApproval(threadId: string, message: ChatMessage, questions: Record<string, QuestionBinding>) {
  const card = message.extra?.runtimeInteractionCard;
  if (card?.version !== 1 || card.requestKind !== 'approval' || message.extra?.recall || message.type !== 'assistant')
    return;
  const record = questions[card.interactionId]?.record;
  const ref = record?.cardRef;
  if (
    !record ||
    record.request.kind !== 'approval' ||
    record.request.interactionId !== card.interactionId ||
    ref?.threadId !== threadId ||
    ref.messageId !== message.id ||
    ref.blockId !== card.blockId
  )
    return;
  const owner = record.request.owner;
  if (owner.threadId !== threadId || owner.catId !== message.catId) return;
  return record;
}

/**
 * The stream, its progress and its terminal error share one response ID.
 * Group them with their approval in the view only, never in the store or cursor.
 * The settled card may arrive before the separate durable approval receipt.
 */
export function orderApprovalReplies(
  threadId: string,
  messages: ChatMessage[],
  questions: Record<string, QuestionBinding>,
): ChatMessage[] {
  if (!messages.some((m) => m.extra?.runtimeInteractionCard?.requestKind === 'approval')) return messages;
  const turns = new Map<string, number>();
  const receipts = new Map<string, { index: number; id: string; catId: string }>();
  const key = (catId: string, turn: string) => JSON.stringify([catId, turn]);
  messages.forEach((message, index) => {
    const turn = responseTurn(message);
    if (turn && message.catId) {
      const id = key(message.catId, turn);
      turns.set(id, turns.has(id) ? -1 : index);
    }
    const receipt = approvalReceipt(threadId, message);
    if (receipt)
      receipts.set(receipt.approvalCardRef.messageId, {
        index,
        id: receipt.canonicalProposalId,
        catId: receipt.requesterCatId,
      });
  });

  const moves = new Map<number, number>();
  const receiptAfter = new Map<number, number>();
  messages.forEach((message, index) => {
    const record = boundApproval(threadId, message, questions);
    if (!record) return;
    const { owner, interactionId } = record.request;
    const response = turns.get(key(owner.catId, owner.invocationId));
    if (response === undefined || response < 0) return;
    const receipt = receipts.get(message.id);
    const anchored = receipt?.id === interactionId && receipt.catId === owner.catId;
    if (!anchored && (!record.terminal || record.terminal.status !== record.status)) return;
    // A delayed receipt may arrive after another turn or the next pending
    // card. Keep it with its card instead of pulling an old reply past them.
    if (anchored && receipt.index > index && response < receipt.index) receiptAfter.set(index, receipt.index);
    if (response < index) moves.set(response, index);
  });
  if (!moves.size && !receiptAfter.size) return messages;
  const groupedReceipts = new Set(receiptAfter.values());
  const after = new Map([...moves].map(([source, target]) => [target, messages[source]]));
  const result: ChatMessage[] = [];
  messages.forEach((message, index) => {
    if (moves.has(index) || groupedReceipts.has(index)) return;
    result.push(message);
    const receipt = receiptAfter.get(index);
    if (receipt !== undefined) result.push(messages[receipt]);
    const reply = after.get(index);
    if (reply) result.push(reply);
  });
  return result;
}
