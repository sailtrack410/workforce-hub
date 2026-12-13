import { afterEach, beforeEach, expect, it, vi } from 'vitest';

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  vi.stubGlobal('window', globalThis);
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('轻提示保留三秒再消失', async () => {
  const { useToast } = await import('./useToast');
  const toast = useToast();
  toast.show('已保存');
  vi.advanceTimersByTime(2999);
  expect(toast.message.value).toBe('已保存');
  vi.advanceTimersByTime(1);
  expect(toast.message.value).toBe('');
});

it('悬停暂停，移出后使用剩余时长', async () => {
  const { useToast } = await import('./useToast');
  const toast = useToast();
  toast.show('已保存');
  vi.advanceTimersByTime(1000);
  toast.pause();
  vi.advanceTimersByTime(5000);
  expect(toast.message.value).toBe('已保存');
  toast.resume();
  vi.advanceTimersByTime(1999);
  expect(toast.message.value).toBe('已保存');
  vi.advanceTimersByTime(1);
  expect(toast.message.value).toBe('');
});

it('连续反馈重置时长，旧定时器不会清除新提示', async () => {
  const { useToast } = await import('./useToast');
  const toast = useToast();
  toast.show('第一条');
  vi.advanceTimersByTime(2000);
  toast.show('第二条');
  vi.advanceTimersByTime(2999);
  expect(toast.message.value).toBe('第二条');
  vi.advanceTimersByTime(1);
  expect(toast.message.value).toBe('');
});

it('重复悬停事件不延长停留时间，空提示不恢复计时', async () => {
  const { useToast } = await import('./useToast');
  const toast = useToast();
  toast.resume();
  expect(vi.getTimerCount()).toBe(0);
  toast.show('已保存');
  vi.advanceTimersByTime(1000);
  toast.pause();
  vi.advanceTimersByTime(1000);
  toast.pause();
  toast.resume();
  vi.advanceTimersByTime(1000);
  toast.resume();
  vi.advanceTimersByTime(1000);
  expect(toast.message.value).toBe('');
});
