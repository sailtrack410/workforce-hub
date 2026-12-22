import { afterEach, expect, it, vi } from 'vitest';
import { clearCompletedTransfers, refreshTransfers, transferRecords } from './transfers';

vi.mock('@/stores/session', () => ({ useSessionStore: () => ({ user: { userId: 'fixture-user' } }) }));
vi.mock('@/composables/useUpload', () => ({ uploadEmployeeFile: vi.fn() }));

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
function row(id: string, status: string, direction: 'upload' | 'download' = 'download', extra: Record<string, unknown> = {}) {
  return { id, direction, status, fileName: `${id}.txt`, fileSize: 10, createdAt: 1, ...extra };
}
function stubDesktop(desktop: Record<string, unknown>) {
  vi.stubGlobal('window', { workforceDesktop: desktop });
  return desktop as any;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it('ReviewI1 清除成功后迟到的旧刷新快照不得复活已清项', async () => {
  const scope = 'wh-dl09-i1';
  const oldDone = row('old', 'done');
  let downloadsImpl: () => Promise<any[]> = async () => [oldDone];
  const desktop = stubDesktop({
    cacheContext: async () => scope,
    uploads: async () => [],
    downloads: vi.fn(() => downloadsImpl()),
    discardDownload: vi.fn(async () => undefined),
    discardUpload: vi.fn(async () => undefined),
  });
  await refreshTransfers();
  expect(transferRecords.value.map(item => [item.id, item.status])).toEqual([['old', 'done']]);

  const staleDownloads = deferred<any[]>();
  const entered = deferred<void>();
  downloadsImpl = () => { entered.resolve(); return staleDownloads.promise; };
  const stale = refreshTransfers();
  await entered.promise;
  await clearCompletedTransfers();
  expect(desktop.discardDownload).toHaveBeenCalledWith(scope, 'old');
  expect(transferRecords.value).toEqual([]);

  staleDownloads.resolve([oldDone]);
  await stale;
  expect(transferRecords.value).toEqual([]);

  downloadsImpl = async () => [];
  await refreshTransfers();
  expect(transferRecords.value).toEqual([]);
});

it('ReviewI2 清除期间新完成项不被整批过滤，仅移除本次成功清除对象', async () => {
  const scope = 'wh-dl09-i2';
  let store = [row('old', 'done'), row('new', 'pending')];
  const releaseDiscard = deferred<void>();
  const desktop = stubDesktop({
    cacheContext: async () => scope,
    uploads: async () => [],
    downloads: vi.fn(async () => store),
    discardDownload: vi.fn(async (_context: string, id: string) => {
      if (id === 'old') await releaseDiscard.promise;
      store = store.filter(item => item.id !== id);
    }),
    discardUpload: vi.fn(async () => undefined),
  });
  await refreshTransfers();
  expect(transferRecords.value.map(item => [item.id, item.status])).toEqual([['old', 'done'], ['new', 'pending']]);

  const clearing = clearCompletedTransfers();
  await vi.waitFor(() => expect(desktop.discardDownload).toHaveBeenCalledWith(scope, 'old'));
  store = store.map(item => item.id === 'new' ? { ...item, status: 'done' } : item);
  await refreshTransfers();
  expect(transferRecords.value.map(item => [item.id, item.status])).toEqual([['old', 'done'], ['new', 'done']]);

  releaseDiscard.resolve();
  await clearing;
  expect(store.map(item => [item.id, item.status])).toEqual([['new', 'done']]);
  expect(transferRecords.value.map(item => [item.id, item.status])).toEqual([['new', 'done']]);
});

it('ReviewI3 旧清除跨登录不影响新会话同 ID 记录且不继续用新上下文处理旧任务', async () => {
  const scopeA = 'wh-dl09-i3-a';
  const scopeB = 'wh-dl09-i3-b';
  let context = scopeA;
  const pendingOldDiscard = deferred<void>();
  const downloadsByContext: Record<string, any[]> = {
    [scopeA]: [row('same', 'done'), row('old-other', 'done')],
    [scopeB]: [row('same', 'done', 'download', { fileName: 'b-same.txt' })],
  };
  const desktop = stubDesktop({
    cacheContext: async () => context,
    uploads: async (ctx: string) => ctx === scopeA ? [row('old-upload', 'done', 'upload')] : [],
    downloads: vi.fn(async (ctx: string) => downloadsByContext[ctx] ?? []),
    discardDownload: vi.fn(async (ctx: string, id: string) => {
      if (ctx === scopeA && id === 'same') await pendingOldDiscard.promise;
    }),
    discardUpload: vi.fn(async () => undefined),
  });
  await refreshTransfers();
  const byId = new Map(transferRecords.value.map(item => [item.id, item]));
  transferRecords.value = ['same', 'old-upload', 'old-other'].map(id => byId.get(id)!);
  expect(transferRecords.value.map(item => item.id)).toEqual(['same', 'old-upload', 'old-other']);

  const clearing = clearCompletedTransfers();
  await vi.waitFor(() => expect(desktop.discardDownload).toHaveBeenCalledWith(scopeA, 'same'));
  context = scopeB;
  await refreshTransfers();
  expect(transferRecords.value.map(item => [item.id, item.status, item.fileName])).toEqual([['same', 'done', 'b-same.txt']]);

  pendingOldDiscard.resolve();
  await clearing;
  expect(transferRecords.value.map(item => [item.id, item.status, item.fileName])).toEqual([['same', 'done', 'b-same.txt']]);
  expect(desktop.discardDownload.mock.calls).toEqual([[scopeA, 'same']]);
  expect(desktop.discardUpload).not.toHaveBeenCalled();
});

it('ReviewI4 混合上传下载清除仅移除确认完成对象并保留其他状态', async () => {
  const scope = 'wh-dl09-i4';
  const desktop = stubDesktop({
    cacheContext: async () => scope,
    uploads: async () => [row('up-done', 'done', 'upload'), row('up-paused', 'paused', 'upload')],
    downloads: vi.fn(async () => [
      row('down-done', 'done'),
      row('down-cancelled', 'cancelled'),
      row('down-pending', 'pending'),
      row('down-failed', 'failed', 'download', { error: '中断' }),
    ]),
    discardDownload: vi.fn(async () => undefined),
    discardUpload: vi.fn(async () => undefined),
  });
  await refreshTransfers();
  await clearCompletedTransfers();
  expect(desktop.discardUpload).toHaveBeenCalledWith(scope, 'up-done');
  expect(desktop.discardDownload.mock.calls).toEqual([[scope, 'down-done'], [scope, 'down-cancelled']]);
  expect(transferRecords.value.map(item => [item.id, item.status])).toEqual([
    ['up-paused', 'paused'],
    ['down-pending', 'pending'],
    ['down-failed', 'failed'],
  ]);
});

it('ReviewI5 部分失败保留未成功项且成功项移除，后续刷新和清除正常', async () => {
  const scope = 'wh-dl09-i5';
  let store = [row('a', 'done'), row('b', 'done'), row('pending', 'pending')];
  let failB = true;
  const desktop = stubDesktop({
    cacheContext: async () => scope,
    uploads: async () => [],
    downloads: vi.fn(async () => store),
    discardDownload: vi.fn(async (_ctx: string, id: string) => {
      if (id === 'b' && failB) throw new Error('discard failed');
      store = store.filter(item => item.id !== id);
    }),
    discardUpload: vi.fn(async () => undefined),
  });
  await refreshTransfers();
  await expect(clearCompletedTransfers()).rejects.toThrow('discard failed');
  expect(transferRecords.value.map(item => [item.id, item.status])).toEqual([['b', 'done'], ['pending', 'pending']]);
  expect(store.map(item => [item.id, item.status])).toEqual([['b', 'done'], ['pending', 'pending']]);

  failB = false;
  await refreshTransfers();
  expect(transferRecords.value.map(item => [item.id, item.status])).toEqual([['b', 'done'], ['pending', 'pending']]);

  await clearCompletedTransfers();
  expect(desktop.discardDownload).toHaveBeenCalledWith(scope, 'b');
  expect(transferRecords.value.map(item => [item.id, item.status])).toEqual([['pending', 'pending']]);
  expect(store.map(item => [item.id, item.status])).toEqual([['pending', 'pending']]);
});

it('ReviewI6 旧刷新同时带回已清项与新状态时仅过滤已清项并保留新状态', async () => {
  const scope = 'wh-dl09-i6';
  const oldDone = row('old', 'done');
  const newPending = row('new', 'pending');
  const newDone = row('new', 'done');
  let downloadsImpl: () => Promise<any[]> = async () => [oldDone];
  const desktop = stubDesktop({
    cacheContext: async () => scope,
    uploads: async () => [],
    downloads: vi.fn(() => downloadsImpl()),
    discardDownload: vi.fn(async () => undefined),
    discardUpload: vi.fn(async () => undefined),
  });
  await refreshTransfers();
  const staleDownloads = deferred<any[]>();
  const entered = deferred<void>();
  downloadsImpl = () => { entered.resolve(); return staleDownloads.promise; };
  const stale = refreshTransfers();
  await entered.promise;
  await clearCompletedTransfers();
  expect(desktop.discardDownload).toHaveBeenCalledWith(scope, 'old');
  expect(transferRecords.value).toEqual([]);

  staleDownloads.resolve([oldDone, newPending]);
  await stale;
  expect(transferRecords.value.map(item => [item.id, item.status])).toEqual([['new', 'pending']]);

  downloadsImpl = async () => [newDone];
  await refreshTransfers();
  expect(transferRecords.value.map(item => [item.id, item.status])).toEqual([['new', 'done']]);
});
