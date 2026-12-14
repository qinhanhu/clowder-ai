import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { useChatHistory } from '@/hooks/useChatHistory';

export function useChatHistoryWindow<T>(
  threadId: string,
  {
    messages,
    loadEarlier: fetchEarlier,
  }: { messages: T[]; loadEarlier: ReturnType<typeof useChatHistory>['loadEarlier'] },
  unbounded: boolean,
) {
  const reader = useMemo(() => ({ threadId, unbounded }), [threadId, unbounded]);
  const active = useRef<typeof reader | null>(null);
  useLayoutEffect(() => {
    active.current = reader;
    return () => {
      active.current = null;
    };
  }, [reader]);
  const [messageWindow, setMessageWindow] = useState<{ reader: typeof reader; count: number }>();
  const windowSize = messageWindow?.reader === reader ? messageWindow.count : 10;
  const clipped = !unbounded && messages.length > windowSize;
  const viewportMessages = useMemo(
    () => (clipped ? messages.slice(-windowSize) : messages),
    [clipped, messages, windowSize],
  );
  const visibleCount = viewportMessages.length;
  const loadEarlier = useCallback(async () => {
    if (active.current !== reader) return false;
    if (unbounded) return fetchEarlier();
    // Cached rows and freshly fetched rows both need to enter the visible slice.
    // A failed read must leave the same boundary available for an explicit retry.
    if (!clipped && ((await fetchEarlier()) !== true || active.current !== reader)) return false;
    setMessageWindow({ reader, count: visibleCount + 20 });
    return true;
  }, [clipped, fetchEarlier, reader, unbounded, visibleCount]);
  return { viewportMessages, clipped, loadEarlier };
}
