import { apiSessionIdentity } from '../utils/api-session-identity';

export type WorksSourceChange = { reason: 'material' | 'activity' | 'access' };

/** Validate the socket-event boundary once; coordinates are optional even for explicit revocation. */
export function worksSourceInvalidation(event: Event) {
  const raw: unknown = (event as CustomEvent<unknown>).detail;
  const detail = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const ownerUserId = typeof detail.ownerUserId === 'string' ? detail.ownerUserId : undefined;
  const currentOwner = apiSessionIdentity.getSnapshot().ownerUserId;
  if (ownerUserId && currentOwner && ownerUserId !== currentOwner) return null;
  const reason: WorksSourceChange['reason'] =
    detail.reason === 'access_revoked' ? 'access' : detail.reason === 'works_changed' ? 'material' : 'activity';
  return { reason, threadId: typeof detail.threadId === 'string' ? detail.threadId : undefined };
}

/** One subscription per read scope, including when several panels share the same thread store. */
export function subscribeToWorksSource(
  threadId: string | undefined,
  refetch: (change: WorksSourceChange) => void,
  scopeToThread = true,
) {
  let activityTimer: ReturnType<typeof setTimeout> | undefined;
  const changed = (event: Event) => {
    const change = worksSourceInvalidation(event);
    if (!change || (scopeToThread && threadId && change.threadId && change.threadId !== threadId)) return;
    // Parallel member progress often arrives in bursts. Material publications
    // and access changes supersede any delayed activity read for this thread.
    if (scopeToThread && change.reason === 'activity') {
      if (activityTimer === undefined)
        activityTimer = setTimeout(() => {
          activityTimer = undefined;
          refetch(change);
        }, 150);
      return;
    }
    clearTimeout(activityTimer);
    activityTimer = undefined;
    refetch(change);
  };
  window.addEventListener('cat-cafe:entrusted-work-projection-invalidated', changed);
  return () => {
    clearTimeout(activityTimer);
    window.removeEventListener('cat-cafe:entrusted-work-projection-invalidated', changed);
  };
}
