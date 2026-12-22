import { afterEach, expect, it, vi } from 'vitest';
import { uploadEmployeeFile } from '@/composables/useUpload';

vi.mock('@/composables/useUpload', () => ({ uploadEmployeeFile: vi.fn() }));

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
function row(id: string, status: string, direction: 'upload' | 'download' = 'download', extra: Record<string, unknown> = {}) {
  return { id, direction, status, fileName: `${id}.txt`, mimeType: 'text/plain', ownerType: 'PERSONAL_FILE', fileSize: 12, createdAt: 1, ...extra };
}
async function loadFresh() {
  vi.resetModules();
  const { createPinia, setActivePinia } = await import('pinia');
  setActivePinia(createPinia());
  const { useSessionStore } = await import('@/stores/session');
  const store = useSessionStore();
  store.user = { userId: 1001, loginName: 'user-a', displayName: 'User A' };
  const transfers = await import('./transfers');
  return { store, transfers };
}
function stubDesktop(desktop: Record<string, unknown>) {
  vi.stubGlobal('window', { workforceDesktop: desktop });
  return desktop as any;
}
const userB = { userId: 1002, loginName: 'user-b', displayName: 'User B' };
const userA2 = { userId: 1001, loginName: 'user-a', displayName: 'User A' };

afterEach(() => {
  vi.mocked(uploadEmployeeFile).mockReset();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it('ReviewQ1 新登录 B 未刷新且保留 A 绑定时，首次并发上传逆序返回两份均成功', async () => {
  const { store, transfers } = await loadFresh();
  const scopeA = 'wh-dl13r1-q1-a';
  const scopeB = 'wh-dl13r1-q1-b';
  let context = scopeA;
  const stores: Record<string, any[]> = {
    [scopeA]: [row('a-pending', 'pending')],
    [scopeB]: [row('b-pending', 'pending')],
  };
  let holdFirst = false;
  const entered = deferred<void>();
  const firstContext = deferred<string>();
  stubDesktop({
    cacheContext: vi.fn(async () => {
      if (holdFirst) { holdFirst = false; entered.resolve(); return firstContext.promise; }
      return context;
    }),
    uploads: vi.fn(async () => []),
    downloads: vi.fn(async (ctx: string) => stores[ctx] ?? []),
    controlDownload: vi.fn(async () => undefined),
    discardUpload: vi.fn(async () => undefined),
    discardDownload: vi.fn(async () => undefined),
  });
  await transfers.refreshTransfers();
  expect(transfers.transferRecords.value.map(item => [item.id, item.status])).toEqual([['a-pending', 'pending']]);

  store.user = userB;
  context = scopeB;
  const uploaded: string[] = [];
  vi.mocked(uploadEmployeeFile).mockImplementation(async request => { uploaded.push(request.file.name); return { attachmentRefId: '123' }; });
  holdFirst = true;
  const first = transfers.startDriveUpload({ name: 'first.txt', type: 'text/plain', size: 12 } as File, null);
  await entered.promise;
  const second = transfers.startDriveUpload({ name: 'second.txt', type: 'text/plain', size: 12 } as File, null);
  await expect(second).resolves.toEqual({ attachmentRefId: '123' });
  expect(uploaded).toEqual(['second.txt']);

  firstContext.resolve(scopeB);
  await expect(first).resolves.toEqual({ attachmentRefId: '123' });
  expect(uploaded).toEqual(['second.txt', 'first.txt']);
  expect(transfers.transferRecords.value.map(item => [item.fileName, item.direction, item.status]).sort()).toEqual([
    ['first.txt', 'upload', 'done'],
    ['second.txt', 'upload', 'done'],
  ]);
  expect(transfers.transferRecords.value.some(item => item.id === 'a-pending')).toBe(false);
});

it('ReviewQ2 新登录 B 首轮刷新抢先完成绑定后首次上传正常', async () => {
  const { store, transfers } = await loadFresh();
  const scopeA = 'wh-dl13r1-q2-a';
  const scopeB = 'wh-dl13r1-q2-b';
  let context = scopeA;
  const stores: Record<string, any[]> = {
    [scopeA]: [row('a-pending', 'pending')],
    [scopeB]: [row('b-pending', 'pending')],
  };
  let holdFirst = false;
  const entered = deferred<void>();
  const firstContext = deferred<string>();
  stubDesktop({
    cacheContext: vi.fn(async () => {
      if (holdFirst) { holdFirst = false; entered.resolve(); return firstContext.promise; }
      return context;
    }),
    uploads: vi.fn(async () => []),
    downloads: vi.fn(async (ctx: string) => stores[ctx] ?? []),
    controlDownload: vi.fn(async () => undefined),
    discardUpload: vi.fn(async () => undefined),
    discardDownload: vi.fn(async () => undefined),
  });
  await transfers.refreshTransfers();
  store.user = userB;
  context = scopeB;
  vi.mocked(uploadEmployeeFile).mockResolvedValue({ attachmentRefId: '123' });

  holdFirst = true;
  const first = transfers.startDriveUpload({ name: 'first.txt', type: 'text/plain', size: 12 } as File, null);
  await entered.promise;
  await transfers.refreshTransfers();
  expect(transfers.transferRecords.value.map(item => [item.id, item.status])).toEqual([['b-pending', 'pending']]);

  firstContext.resolve(scopeB);
  await expect(first).resolves.toEqual({ attachmentRefId: '123' });
  expect(vi.mocked(uploadEmployeeFile)).toHaveBeenCalledTimes(1);
  expect(transfers.transferRecords.value.filter(item => item.direction === 'upload').map(item => [item.fileName, item.status])).toEqual([['first.txt', 'done']]);
  expect(transfers.transferRecords.value.find(item => item.id === 'b-pending')).toMatchObject({ status: 'pending' });
  expect(transfers.transferRecords.value.some(item => item.id === 'a-pending')).toBe(false);
});

it('ReviewQ3 同账号完成重登后新并发上传正常', async () => {
  const { store, transfers } = await loadFresh();
  const scopeA = 'wh-dl13r1-q3-a';
  const scopeB = 'wh-dl13r1-q3-b';
  let context = scopeA;
  const stores: Record<string, any[]> = {
    [scopeA]: [row('a-pending', 'pending')],
    [scopeB]: [row('b-pending', 'pending')],
  };
  let holdNext = false;
  const entered = deferred<void>();
  const delayed = deferred<string>();
  stubDesktop({
    cacheContext: vi.fn(async () => {
      if (holdNext) { holdNext = false; entered.resolve(); return delayed.promise; }
      return context;
    }),
    uploads: vi.fn(async () => []),
    downloads: vi.fn(async (ctx: string) => stores[ctx] ?? []),
    controlDownload: vi.fn(async () => undefined),
    discardUpload: vi.fn(async () => undefined),
    discardDownload: vi.fn(async () => undefined),
  });
  await transfers.refreshTransfers();
  store.user = userA2;
  context = scopeB;
  await transfers.refreshTransfers();
  expect(transfers.transferRecords.value.map(item => [item.id, item.status])).toEqual([['b-pending', 'pending']]);

  const uploaded: string[] = [];
  vi.mocked(uploadEmployeeFile).mockImplementation(async request => { uploaded.push(request.file.name); return { attachmentRefId: '123' }; });
  holdNext = true;
  const first = transfers.startDriveUpload({ name: 'first.txt', type: 'text/plain', size: 12 } as File, null);
  await entered.promise;
  const second = transfers.startDriveUpload({ name: 'second.txt', type: 'text/plain', size: 12 } as File, null);
  await expect(second).resolves.toEqual({ attachmentRefId: '123' });
  delayed.resolve(scopeB);
  await expect(first).resolves.toEqual({ attachmentRefId: '123' });
  expect(uploaded.sort()).toEqual(['first.txt', 'second.txt']);
  expect(transfers.transferRecords.value.filter(item => item.direction === 'upload').map(item => [item.fileName, item.status]).sort()).toEqual([
    ['first.txt', 'done'],
    ['second.txt', 'done'],
  ]);
});

it('ReviewQ4 操作发起后才换号并刷新：旧上传意图仍阻断且新会话正常', async () => {
  const { store, transfers } = await loadFresh();
  const scopeA = 'wh-dl13r1-q4-a';
  const scopeB = 'wh-dl13r1-q4-b';
  let context = scopeA;
  const stores: Record<string, any[]> = {
    [scopeA]: [row('a-pending', 'pending')],
    [scopeB]: [row('b-pending', 'pending')],
  };
  let holdNext = false;
  const entered = deferred<void>();
  const delayed = deferred<string>();
  stubDesktop({
    cacheContext: vi.fn(async () => {
      if (holdNext) { holdNext = false; entered.resolve(); return delayed.promise; }
      return context;
    }),
    uploads: vi.fn(async () => []),
    downloads: vi.fn(async (ctx: string) => stores[ctx] ?? []),
    controlDownload: vi.fn(async () => undefined),
    discardUpload: vi.fn(async () => undefined),
    discardDownload: vi.fn(async () => undefined),
  });
  await transfers.refreshTransfers();
  vi.mocked(uploadEmployeeFile).mockResolvedValue({ attachmentRefId: '123' });

  holdNext = true;
  const pending = transfers.startDriveUpload({ name: 'held.txt', type: 'text/plain', size: 12 } as File, null);
  await entered.promise;
  store.user = userB;
  context = scopeB;
  await transfers.refreshTransfers();
  expect(transfers.transferRecords.value.map(item => [item.id, item.status])).toEqual([['b-pending', 'pending']]);
  delayed.resolve(scopeB);
  await expect(pending).rejects.toThrow('登录状态已变化，请稍后重试');
  expect(vi.mocked(uploadEmployeeFile)).not.toHaveBeenCalled();
  expect(transfers.transferRecords.value.some(item => item.id === 'a-pending' || item.fileName === 'held.txt')).toBe(false);

  vi.mocked(uploadEmployeeFile).mockResolvedValueOnce({ attachmentRefId: '124' });
  await transfers.startDriveUpload({ name: 'b-upload.txt', type: 'text/plain', size: 12 } as File, null);
  expect(vi.mocked(uploadEmployeeFile)).toHaveBeenCalledTimes(1);
  expect(transfers.transferRecords.value.find(item => item.fileName === 'b-upload.txt')).toMatchObject({ status: 'done', received: 12 });
});
