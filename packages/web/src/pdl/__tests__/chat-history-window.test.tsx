import { afterEach, expect, it, vi } from 'vitest';
import { useChatHistoryWindow } from '../useChatHistoryWindow';
import { act, cleanup, renderHook } from './hook-host';

afterEach(cleanup);

function last(count: number) {
  return Array.from({ length: count }, (_, i) => 150 - count + i);
}

it('reveals cached rows first and exposes one more slice immediately after the server succeeds on retry', async () => {
  const history = { messages: last(50), loadEarlier: vi.fn(async () => false) };
  const { result, rerender } = renderHook(() => useChatHistoryWindow('a', history, false));
  expect(result.current.viewportMessages).toEqual(last(10));
  for (const size of [30, 50]) {
    expect(await act(result.current.loadEarlier)).toBe(true);
    expect(result.current.viewportMessages).toEqual(last(size));
  }
  expect(history.loadEarlier).not.toHaveBeenCalled();
  expect(result.current.clipped).toBe(false);
  expect(await act(result.current.loadEarlier)).toBe(false);
  expect(result.current.viewportMessages).toEqual(last(50));
  history.loadEarlier.mockImplementation(async () => {
    history.messages = last(100);
    return true;
  });
  expect(await act(result.current.loadEarlier)).toBe(true);
  await act(rerender);
  expect(result.current.viewportMessages).toEqual(last(70));
  expect(result.current.clipped).toBe(true);
  expect(await act(result.current.loadEarlier)).toBe(true);
  expect(result.current.viewportMessages).toEqual(last(90));
  expect(history.loadEarlier).toHaveBeenCalledTimes(2);
  // Only ten cached rows remain. Don't carry unused capacity across the next page boundary.
  await act(result.current.loadEarlier);
  expect(result.current.viewportMessages).toEqual(last(100));
  history.loadEarlier.mockImplementation(async () => {
    history.messages = last(150);
    return true;
  });
  await act(result.current.loadEarlier);
  await act(rerender);
  expect(result.current.viewportMessages).toEqual(last(120));
  expect(history.loadEarlier).toHaveBeenCalledTimes(3);
});

it('keeps export unbounded and delegates every read to the server', async () => {
  const history = { messages: last(100), loadEarlier: vi.fn(async () => true) };
  const { result } = renderHook(() => useChatHistoryWindow('a', history, true));
  expect(result.current.viewportMessages).toBe(history.messages);
  expect(result.current.clipped).toBe(false);
  expect(await act(result.current.loadEarlier)).toBe(true);
  expect(history.loadEarlier).toHaveBeenCalledTimes(1);
});

it('ignores a delayed page from another thread while the new reader browses local rows', async () => {
  let thread = 'a';
  let finish!: (value: boolean) => void;
  const history = {
    messages: last(10),
    loadEarlier: () =>
      new Promise<boolean>((resolve) => {
        finish = resolve;
      }),
  };
  const { result, rerender } = renderHook(() => useChatHistoryWindow(thread, history, false));
  const pending = result.current.loadEarlier();
  thread = 'b';
  history.messages = last(100);
  await act(rerender);
  await act(result.current.loadEarlier);
  expect(result.current.viewportMessages).toEqual(last(30));
  expect(
    await act(async () => {
      finish(true);
      return pending;
    }),
  ).toBe(false);
  expect(result.current.viewportMessages).toEqual(last(30));
});

it('does not let a prior visit advance the same thread after navigating away and back', async () => {
  let thread = 'a';
  let finish!: (value: boolean) => void;
  const history = {
    messages: last(10),
    loadEarlier: () =>
      new Promise<boolean>((resolve) => {
        finish = resolve;
      }),
  };
  const { result, rerender } = renderHook(() => useChatHistoryWindow(thread, history, false));
  const pending = result.current.loadEarlier();
  thread = 'b';
  await act(rerender);
  thread = 'a';
  history.messages = last(50);
  await act(rerender);
  await act(async () => {
    finish(true);
    await pending;
  });
  expect(result.current.viewportMessages).toEqual(last(10));
});
