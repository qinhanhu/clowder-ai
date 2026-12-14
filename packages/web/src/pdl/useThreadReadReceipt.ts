import { useEffect, useRef } from 'react';
import { useSidebarProjectionStore } from '@/stores/sidebarProjectionStore';
import { apiSessionIdentity } from '@/utils/api-session-identity';
import { notifyHandledMentionRead } from '@/utils/mention-read-receipt';
import { scheduleSidebarBackgroundInvalidation } from '@/utils/sidebar-thread-snapshot';
import type { ChatData } from './chat-models';
import { request } from './owner-api';

type Receipt = { caughtUp: boolean; advanced: boolean; handledMention: boolean };

export function useThreadReadReceipt(threadId: string, messages: ChatData['messages'], demand: number | false) {
  const changed = useRef<() => void>();
  const identity = apiSessionIdentity.getSnapshot();
  useEffect(() => {
    if (!demand || !identity.ownerUserId) return;
    let revision = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const acknowledge = () => {
      timer = undefined;
      if (identity !== apiSessionIdentity.getSnapshot()) return;
      const ticket = ++revision;
      void request<Receipt>(`/api/threads/${encodeURIComponent(threadId)}/read/latest`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      })
        .then((receipt) => {
          if (identity !== apiSessionIdentity.getSnapshot()) return;
          // A late receipt can still prove a committed change after navigation.
          if (ticket !== revision && !receipt.advanced && !receipt.handledMention) return;
          notifyHandledMentionRead(receipt);
          const row = useSidebarProjectionStore.getState().rows.find((row) => row.id === threadId);
          if (
            receipt.caughtUp &&
            receipt.advanced === false &&
            !receipt.handledMention &&
            !row?.unreadCount &&
            !row?.hasUserMention
          )
            return;
          scheduleSidebarBackgroundInvalidation('read_latest');
        })
        .catch((error) => console.debug('[PDL read receipt]', error));
    };
    // Read on entry. Later changes share one short window, never extended by more arrivals.
    changed.current = () => {
      if (!revision) acknowledge();
      else if (timer === undefined) timer = setTimeout(acknowledge, 100);
    };
    return () => {
      ++revision;
      clearTimeout(timer);
      changed.current = undefined;
    };
  }, [threadId, demand, identity]);

  // A streaming response keeps its message id. Any member, including one in the
  // middle of a parallel turn, can finish and advance the server's durable cursor.
  let delivered = 0;
  let settled = 0;
  for (const message of messages) {
    if (message.deliveredAt !== undefined) delivered++;
    if (message.lifecycle?.kind === 'response' && message.lifecycle.status !== 'processing') settled++;
  }
  const latestId = messages.at(-1)?.id;
  useEffect(() => {
    changed.current?.();
  }, [threadId, demand, identity, messages.length, latestId, delivered, settled]);
}
