import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

const data = vi.hoisted(() => ({ apiFetch: vi.fn(), messages: [] }));
vi.mock('@/utils/api-client', () => ({ apiFetch: data.apiFetch }));
vi.mock('../useThreadScopedSelectors', () => ({
  selectThreadMessagesRaw: () => data.messages,
  useThreadLiveness: () => ({ hasActive: false }),
}));

import { useThreadArtifacts } from '../useThreadArtifacts';

it('never exposes the previous scope total, including the render before the new effect starts', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const root = createRoot(host);
  const renders: Array<{ id: string; total: number | null }> = [];
  data.apiFetch.mockResolvedValue(
    Response.json({ artifacts: [], total: 4, complete: true, workLineage: 'resolved', view: 'works' }),
  );
  function Reader({ id }: { id: string }) {
    const result = useThreadArtifacts(id, 'works');
    renders.push({ id, total: result.total });
    return null;
  }
  try {
    await act(async () => root.render(<Reader id="a" />));
    expect(renders.at(-1)).toEqual({ id: 'a', total: 4 });
    data.apiFetch.mockImplementation(() => new Promise<Response>(() => {}));
    await act(async () => root.render(<Reader id="b" />));
    expect(renders.filter((render) => render.id === 'b').every((render) => render.total === null)).toBe(true);
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it('batches activity per thread without delaying access changes or leaking a timer across navigation', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  data.apiFetch
    .mockReset()
    .mockImplementation(async () =>
      Response.json({ artifacts: [], total: 0, complete: true, workLineage: 'resolved', view: 'works' }),
    );
  const root = createRoot(document.createElement('div'));
  function Reader({ id }: { id: string }) {
    useThreadArtifacts(id, 'works');
    return null;
  }
  const changed = (reason?: string, threadId = 'trio') =>
    window.dispatchEvent(
      new CustomEvent('cat-cafe:entrusted-work-projection-invalidated', { detail: { threadId, reason } }),
    );
  try {
    await act(async () => root.render(<Reader id="trio" />));
    data.apiFetch.mockClear();
    await act(async () => {
      changed();
      await vi.advanceTimersByTimeAsync(65);
      changed();
      await vi.advanceTimersByTimeAsync(65);
      changed();
      await vi.advanceTimersByTimeAsync(30);
    });
    expect(data.apiFetch).toHaveBeenCalledTimes(1);
    await act(async () => {
      changed();
      changed('access_revoked');
    });
    expect(data.apiFetch).toHaveBeenCalledTimes(2);
    await act(async () => {
      changed('works_changed');
    });
    expect(data.apiFetch).toHaveBeenCalledTimes(3);
    await act(async () => {
      changed();
      root.render(<Reader id="next" />);
    });
    data.apiFetch.mockClear();
    await act(async () => {
      changed();
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(data.apiFetch).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it('withdraws coverage on failure and does not revive it while a retry is pending', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  data.apiFetch.mockReset();
  data.apiFetch.mockResolvedValue(
    Response.json({ artifacts: [], total: 4, complete: true, workLineage: 'resolved', view: 'works' }),
  );
  const root = createRoot(document.createElement('div'));
  let latest: ReturnType<typeof useThreadArtifacts>;
  function Reader() {
    latest = useThreadArtifacts('a', 'works');
    return null;
  }
  try {
    await act(async () => root.render(<Reader />));
    expect(latest!.total).toBe(4);
    data.apiFetch.mockResolvedValue(new Response('', { status: 503 }));
    await act(async () => {
      void latest!.refetch();
    });
    expect(latest!.error).toBe(true);
    data.apiFetch.mockImplementation(() => new Promise<Response>(() => {}));
    await act(async () => {
      void latest!.refetch();
    });
    expect(latest!.loading).toBe(true);
    expect(latest!.total).toBeNull();
    expect(latest!.complete).toBe(false);
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
