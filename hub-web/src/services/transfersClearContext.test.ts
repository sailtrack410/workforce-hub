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
  return { id, direction, status, fileName: `${id}.txt`, mimeType: 'text/plain', ownerType: 'PERSONAL_FILE', fileSize: 10, createdAt: 1, ...extra };
}
function stubDesktop(desktop: Record<string, unknown>) {
  vi.stubGlobal('window', { workforceDesktop: desktop });
  return desktop as any;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it('ReviewJ1 首次 context 延迟且切到 B 后返回旧 A：零丢弃且 B 列表与存储不变', async () => {
  const scopeA = 'wh-dl09r1-j1-a';
  const scopeB = 'wh-dl09r1-j1-b';
  let context = scopeA;
  const stores: Record<string, any[]> = {
    [scopeA]: [row('old', 'done'), row('late', 'pending')],
    [scopeB]: [row('b-record', 'done', 'download', { fileName: 'B-record.txt' })],
  };
  const entered = deferred<void>();
  const delayedContext = deferred<string>();
  let holdClearContext = false;
  const desktop = stubDesktop({
    cacheContext: vi.fn(async () => {
      if (holdClearContext) {
        holdClearContext = false;
        entered.resolve();
        return delayedContext.promise;
      }
      return context;
    }),
    uploads: async () => [],
    downloads: vi.fn(async (ctx: string) => stores[ctx] ?? []),
    discardDownload: vi.fn(async (ctx: string, id: string) => {
      stores[ctx] = (stores[ctx] ?? []).filter(item => item.id !== id);
    }),
    discardUpload: vi.fn(async () => undefined),
  });
  await refreshTransfers();
  expect(transferRecords.value.map(item => [item.id, item.status])).toEqual([['old', 'done'], ['late', 'pending']]);

  holdClearContext = true;
  const clearing = clearCompletedTransfers();
  await entered.promise;
  context = scopeB;
  await refreshTransfers();
  expect(transferRecords.value.map(item => [item.id, item.status, item.fileName])).toEqual([['b-record', 'done', 'B-record.txt']]);

  delayedContext.resolve(scopeA);
  await clearing;
  expect(desktop.discardDownload).not.toHaveBeenCalled();
  expect(desktop.discardUpload).not.toHaveBeenCalled();
  expect(transferRecords.value.map(item => [item.id, item.status, item.fileName])).toEqual([['b-record', 'done', 'B-record.txt']]);
  expect(stores[scopeB].map(item => [item.id, item.status])).toEqual([['b-record', 'done']]);
  expect(stores[scopeA].map(item => item.id)).toEqual(['old', 'late']);
});

it('ReviewJ2 首次 context 延迟且切到 B 后返回 B：不得对 B 记录发起丢弃', async () => {
  const scopeA = 'wh-dl09r1-j2-a';
  const scopeB = 'wh-dl09r1-j2-b';
  let context = scopeA;
  const stores: Record<string, any[]> = {
    [scopeA]: [row('old', 'done'), row('late', 'pending')],
    [scopeB]: [row('b-record', 'done', 'download', { fileName: 'B-record.txt' })],
  };
  const entered = deferred<void>();
  const delayedContext = deferred<string>();
  let holdClearContext = false;
  const desktop = stubDesktop({
    cacheContext: vi.fn(async () => {
      if (holdClearContext) {
        holdClearContext = false;
        entered.resolve();
        return delayedContext.promise;
      }
      return context;
    }),
    uploads: async () => [],
    downloads: vi.fn(async (ctx: string) => stores[ctx] ?? []),
    discardDownload: vi.fn(async (ctx: string, id: string) => {
      stores[ctx] = (stores[ctx] ?? []).filter(item => item.id !== id);
    }),
    discardUpload: vi.fn(async () => undefined),
  });
  await refreshTransfers();
  holdClearContext = true;
  const clearing = clearCompletedTransfers();
  await entered.promise;
  context = scopeB;
  await refreshTransfers();
  expect(transferRecords.value.map(item => [item.id, item.status, item.fileName])).toEqual([['b-record', 'done', 'B-record.txt']]);

  delayedContext.resolve(scopeB);
  await clearing;
  expect(desktop.discardDownload).not.toHaveBeenCalled();
  expect(desktop.discardUpload).not.toHaveBeenCalled();
  expect(transferRecords.value.map(item => [item.id, item.status, item.fileName])).toEqual([['b-record', 'done', 'B-record.txt']]);
  expect(stores[scopeB].map(item => [item.id, item.status])).toEqual([['b-record', 'done']]);
});

it('ReviewJ3 同会话首次 context 延迟期间 late 完成：仅清除点击时 old，保留 late', async () => {
  const scope = 'wh-dl09r1-j3';
  const store = [row('old', 'done'), row('late', 'pending')];
  const entered = deferred<void>();
  const delayedContext = deferred<string>();
  let holdClearContext = false;
  const desktop = stubDesktop({
    cacheContext: vi.fn(async () => {
      if (holdClearContext) {
        holdClearContext = false;
        entered.resolve();
        return delayedContext.promise;
      }
      return scope;
    }),
    uploads: async () => [],
    downloads: vi.fn(async () => store),
    discardDownload: vi.fn(async (_ctx: string, id: string) => {
      const index = store.findIndex(item => item.id === id);
      if (index >= 0) store.splice(index, 1);
    }),
    discardUpload: vi.fn(async () => undefined),
  });
  await refreshTransfers();
  expect(transferRecords.value.map(item => [item.id, item.status])).toEqual([['old', 'done'], ['late', 'pending']]);

  holdClearContext = true;
  const clearing = clearCompletedTransfers();
  await entered.promise;
  const late = store.find(item => item.id === 'late');
  if (late) late.status = 'done';
  await refreshTransfers();
  expect(transferRecords.value.map(item => [item.id, item.status])).toEqual([['old', 'done'], ['late', 'done']]);

  delayedContext.resolve(scope);
  await clearing;
  expect(desktop.discardDownload.mock.calls).toEqual([[scope, 'old']]);
  expect(desktop.discardUpload).not.toHaveBeenCalled();
  expect(store.map(item => [item.id, item.status])).toEqual([['late', 'done']]);
  expect(transferRecords.value.map(item => [item.id, item.status])).toEqual([['late', 'done']]);
});

it('ReviewJ4 无桌面桥的网页本地清除保留正常行为', async () => {
  vi.stubGlobal('window', {});
  await refreshTransfers();
  transferRecords.value = [row('web-old', 'done', 'upload'), row('web-late', 'pending', 'upload')];
  await clearCompletedTransfers();
  expect(transferRecords.value.map(item => [item.id, item.status])).toEqual([['web-late', 'pending']]);
});

it('ReviewJ5 桌面上下文失败或返回空不得当作网页本地模式清除记录', async () => {
  const scope = 'wh-dl09r1-j5';
  const store = [row('old', 'done')];
  let mode: 'ok' | 'reject' | 'null' = 'ok';
  const desktop = stubDesktop({
    cacheContext: vi.fn(async () => {
      if (mode === 'reject') throw new Error('context failed');
      if (mode === 'null') return null;
      return scope;
    }),
    uploads: async () => [],
    downloads: vi.fn(async () => store),
    discardDownload: vi.fn(async () => undefined),
    discardUpload: vi.fn(async () => undefined),
  });
  await refreshTransfers();
  expect(transferRecords.value.map(item => [item.id, item.status])).toEqual([['old', 'done']]);

  mode = 'reject';
  await clearCompletedTransfers();
  expect(desktop.discardDownload).not.toHaveBeenCalled();
  expect(transferRecords.value.map(item => [item.id, item.status])).toEqual([['old', 'done']]);

  mode = 'null';
  await clearCompletedTransfers();
  expect(desktop.discardDownload).not.toHaveBeenCalled();
  expect(transferRecords.value.map(item => [item.id, item.status])).toEqual([['old', 'done']]);
});
