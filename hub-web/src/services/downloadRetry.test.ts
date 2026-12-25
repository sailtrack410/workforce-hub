import { afterEach, expect, it, vi } from 'vitest';
import { beginDownloadRetry, cancelDownloadRetry, isDownloadRetryPending, refreshTransfers } from './transfers';

afterEach(() => {
  cancelDownloadRetry('task-a');
  cancelDownloadRetry('task-b');
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('重试锁按任务独立生效，超时后释放且不阻塞其他任务', () => {
  vi.useFakeTimers(); vi.setSystemTime(1000);
  expect(beginDownloadRetry('task-a')).toBe(true);
  expect(beginDownloadRetry('task-a')).toBe(false);
  expect(beginDownloadRetry('task-b')).toBe(true);
  expect(isDownloadRetryPending('task-a')).toBe(true);
  vi.advanceTimersByTime(15_000);
  expect(isDownloadRetryPending('task-a')).toBe(false);
  expect(isDownloadRetryPending('task-b')).toBe(false);
  expect(beginDownloadRetry('task-a')).toBe(true);
  cancelDownloadRetry('task-a');
  expect(isDownloadRetryPending('task-a')).toBe(false);
});

it('主进程返回接管状态时释放重试锁，切换账号清空全部锁', async () => {
  vi.useFakeTimers(); vi.setSystemTime(1000);
  let context = 'scope-a';
  let rows: any[] = [];
  vi.stubGlobal('window', { workforceDesktop: { cacheContext: async () => context, uploads: async () => [], downloads: async () => rows } });
  await refreshTransfers();
  expect(beginDownloadRetry('task-a')).toBe(true);
  rows = [{ id: 'task-a', direction: 'download', status: 'starting', fileName: 'a.txt', fileSize: 10, createdAt: 1 }];
  await refreshTransfers();
  expect(isDownloadRetryPending('task-a')).toBe(false);
  expect(beginDownloadRetry('task-a')).toBe(true);
  context = 'scope-b';
  await refreshTransfers();
  expect(isDownloadRetryPending('task-a')).toBe(false);
});
