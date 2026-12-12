'use client';

import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { guessAndRenderCardType } from '@/pdl/message-cards';
import { useChatStore } from '../stores/chatStore';
import { apiSessionIdentity } from '../utils/api-session-identity';
import { threadArtifactsEntry } from './thread-artifacts-store';
import { selectThreadMessagesRaw, useThreadLiveness } from './useThreadScopedSelectors';
import { subscribeToWorksSource, type WorksSourceChange } from './works-source-invalidation';

export { type WorksSourceChange, worksSourceInvalidation } from './works-source-invalidation';

/** Thread readers may revalidate on completion; global catalogues distinguish material from ordinary activity. */
export function useWorksSourceRefresh(
  threadId: string | undefined,
  enabled: boolean,
  refetch: (change: WorksSourceChange) => void,
  scopeToThread = true,
) {
  useWorksMessageRefresh(threadId, enabled, refetch);
  useEffect(() => {
    if (enabled) return subscribeToWorksSource(threadId, refetch, scopeToThread);
  }, [enabled, threadId, refetch, scopeToThread]);
}

function useWorksMessageRefresh(
  threadId: string | undefined,
  enabled: boolean,
  refetch: (change: WorksSourceChange) => void,
) {
  const messages = useChatStore((state) => selectThreadMessagesRaw(state, enabled ? (threadId ?? null) : null));
  const { hasActive } = useThreadLiveness(enabled ? (threadId ?? null) : null);
  const materialKey = useMemo(
    () =>
      JSON.stringify(
        messages
          .flatMap((message) => {
            const works = guessAndRenderCardType(message, threadId ?? '').flatMap((card) =>
                card.type === 'work' ? [card.blockId] : [],
              ),
              blocks = message.extra?.rich?.blocks?.filter(
                (block) =>
                  ['media_gallery', 'file', 'diff', 'audio', 'html_widget'].includes(block.kind) ||
                  works.includes(block.id),
              );
            const content = message.contentBlocks?.filter((block) => block.type === 'image' || block.type === 'file');
            return blocks?.length || content?.length ? [[message.id, blocks, content]] : [];
          })
          .sort((left, right) => String(left[0]).localeCompare(String(right[0]))),
      ),
    [messages],
  );
  const previous = useRef({ threadId, materialKey, enabled, hasActive });
  useEffect(() => {
    const before = previous.current;
    previous.current = { threadId, materialKey, enabled, hasActive };
    if (
      enabled &&
      before.enabled &&
      before.threadId === threadId &&
      (before.materialKey !== materialKey || (before.hasActive && !hasActive))
    )
      refetch({ reason: before.materialKey !== materialKey ? 'material' : 'activity' });
  }, [enabled, materialKey, threadId, refetch, hasActive]);
}

export function useThreadArtifacts(threadId: string | undefined, view?: 'works', active: boolean | number = true) {
  const scopeThreadId = view === 'works' && threadId === 'default' ? undefined : threadId;
  const identity = useSyncExternalStore(
    apiSessionIdentity.subscribe,
    apiSessionIdentity.getSnapshot,
    apiSessionIdentity.getSnapshot,
  );
  const key = JSON.stringify([identity.ownerUserId, identity.generation, scopeThreadId, view]);
  const entry = useMemo(() => threadArtifactsEntry(key, scopeThreadId, view), [key, scopeThreadId, view]);
  const subscribe = useCallback((listener: () => void) => entry.subscribe(listener, Boolean(active)), [entry, active]);
  const snapshot = useSyncExternalStore(subscribe, entry.getSnapshot, entry.getSnapshot);
  const refetch = useCallback(() => {
    if (active) entry.refetch();
  }, [active, entry]);
  useWorksMessageRefresh(scopeThreadId, Boolean(active) && view === 'works', refetch);
  return { ...snapshot, loading: Boolean(active) && snapshot.loading, refetch };
}
