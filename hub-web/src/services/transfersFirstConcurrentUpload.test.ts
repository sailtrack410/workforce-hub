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
  store.user = { userId: 1001, loginName: 'fixture', displayName: 'Fixture' } as any;
  const transfers = await import('./transfers');
  return { store, transfers };
}
function stubDesktop(desktop: Record<string, unknown>) {
  vi.stubGlobal('window', { workforceDesktop: desktop });
  return desktop as any;
}
afterEach(() => {
  vi.mocked(uploadEmployeeFile).mockReset();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it('ReviewP1 同一登录首次并发上传且上下文逆序返回：两份均成功无误报', async () => {
  const { transfers } = await loadFresh();
  const stable = 'wh-dl13-p1-stable';
  const firstEntered = deferred<void>();
  const firstContext = deferred<string>();
  let firstCall = true;
  stubDesktop({
    cacheContext: vi.fn(async () => {
      if (firstCall) { firstCall = false; firstEntered.resolve(); return firstContext.promise; }
      return stable;
    }),
    uploads: vi.fn(async () => []),
    downloads: vi.fn(async () => []),
    controlDownload: vi.fn(async () => undefined),
    discardUpload: vi.fn(async () => undefined),
    discardDownload: vi.fn(async () => undefined),
  });
  const uploaded: string[] = [];
  vi.mocked(uploadEmployeeFile).mockImplementation(async request => {
    uploaded.push(request.file.name);
    return { attachmentRefId: '123' };
  });

  const first = transfers.startDriveUpload({ name: 'first.txt', type: 'text/plain', size: 12 } as File, null);
  await firstEntered.promise;
  expect(transfers.transferRecords.value).toEqual([]);
  const second = transfers.startDriveUpload({ name: 'second.txt', type: 'text/plain', size: 12 } as File, null);
  await expect(second).resolves.toEqual({ attachmentRefId: '123' });
  expect(uploaded).toEqual(['second.txt']);

  firstContext.resolve(stable);
  await expect(first).resolves.toEqual({ attachmentRefId: '123' });
  expect(uploaded).toEqual(['second.txt', 'first.txt']);
  expect(transfers.transferRecords.value.map(item => [item.fileName, item.direction, item.status]).sort()).toEqual([
    ['first.txt', 'upload', 'done'],
    ['second.txt', 'upload', 'done'],
  ]);
  expect(transfers.transferRecords.value).toHaveLength(2);
});

it('ReviewP2 首次轮询抢先完成同上下文绑定后首次上传正常', async () => {
  const { transfers } = await loadFresh();
  const stable = 'wh-dl13-p2-stable';
  const entered = deferred<void>();
  const firstContext = deferred<string>();
  let firstCall = true;
  stubDesktop({
    cacheContext: vi.fn(async () => {
      if (firstCall) { firstCall = false; entered.resolve(); return firstContext.promise; }
      return stable;
    }),
    uploads: vi.fn(async () => []),
    downloads: vi.fn(async () => []),
    controlDownload: vi.fn(async () => undefined),
    discardUpload: vi.fn(async () => undefined),
    discardDownload: vi.fn(async () => undefined),
  });
  vi.mocked(uploadEmployeeFile).mockResolvedValue({ attachmentRefId: '123' });

  const first = transfers.startDriveUpload({ name: 'first.txt', type: 'text/plain', size: 12 } as File, null);
  await entered.promise;
  await transfers.refreshTransfers();
  expect(transfers.transferRecords.value).toEqual([]);
  firstContext.resolve(stable);
  await expect(first).resolves.toEqual({ attachmentRefId: '123' });
  expect(vi.mocked(uploadEmployeeFile)).toHaveBeenCalledTimes(1);
  expect(transfers.transferRecords.value.map(item => [item.fileName, item.status])).toEqual([['first.txt', 'done']]);
});

it('ReviewP3 同一登录首次并发上传顺序返回对照：两份均成功', async () => {
  const { transfers } = await loadFresh();
  const stable = 'wh-dl13-p3-stable';
  const firstEntered = deferred<void>();
  const secondEntered = deferred<void>();
  const firstContext = deferred<string>();
  const secondContext = deferred<string>();
  let calls = 0;
  stubDesktop({
    cacheContext: vi.fn(async () => {
      calls++;
      if (calls === 1) { firstEntered.resolve(); return firstContext.promise; }
      if (calls === 2) { secondEntered.resolve(); return secondContext.promise; }
      return stable;
    }),
    uploads: vi.fn(async () => []),
    downloads: vi.fn(async () => []),
    controlDownload: vi.fn(async () => undefined),
    discardUpload: vi.fn(async () => undefined),
    discardDownload: vi.fn(async () => undefined),
  });
  const uploaded: string[] = [];
  vi.mocked(uploadEmployeeFile).mockImplementation(async request => { uploaded.push(request.file.name); return { attachmentRefId: '123' }; });

  const first = transfers.startDriveUpload({ name: 'first.txt', type: 'text/plain', size: 12 } as File, null);
  await firstEntered.promise;
  const second = transfers.startDriveUpload({ name: 'second.txt', type: 'text/plain', size: 12 } as File, null);
  await secondEntered.promise;
  firstContext.resolve(stable);
  await expect(first).resolves.toEqual({ attachmentRefId: '123' });
  secondContext.resolve(stable);
  await expect(second).resolves.toEqual({ attachmentRefId: '123' });
  expect(uploaded).toEqual(['first.txt', 'second.txt']);
  expect(transfers.transferRecords.value.map(item => [item.fileName, item.status]).sort()).toEqual([
    ['first.txt', 'done'],
    ['second.txt', 'done'],
  ]);
});

it('ReviewP4 真实 Pinia 同账号重登无刷新仍阻断旧上传意图且新会话正常', async () => {
  const { store, transfers } = await loadFresh();
  const scopeA = 'wh-dl13-p4-a';
  const scopeB = 'wh-dl13-p4-b';
  let context = scopeA;
  let hold = false;
  const entered = deferred<void>();
  const delayed = deferred<string>();
  const stores: Record<string, any[]> = {
    [scopeA]: [row('a-pending', 'pending')],
    [scopeB]: [row('b-pending', 'pending')],
  };
  stubDesktop({
    cacheContext: vi.fn(async () => {
      if (hold) { hold = false; entered.resolve(); return delayed.promise; }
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
  vi.mocked(uploadEmployeeFile).mockResolvedValue({ attachmentRefId: '123' });

  hold = true;
  const pending = transfers.startDriveUpload({ name: 'held.txt', type: 'text/plain', size: 12 } as File, null);
  await entered.promise;
  store.user = { userId: 1001, loginName: 'fixture', displayName: 'Fixture' };
  context = scopeB;
  delayed.resolve(scopeB);
  await expect(pending).rejects.toThrow('登录状态已变化，请稍后重试');
  expect(vi.mocked(uploadEmployeeFile)).not.toHaveBeenCalled();
  expect(transfers.transferRecords.value.some(item => item.fileName === 'held.txt')).toBe(false);

  await transfers.refreshTransfers();
  expect(transfers.transferRecords.value.map(item => [item.id, item.status])).toEqual([['b-pending', 'pending']]);
  vi.mocked(uploadEmployeeFile).mockResolvedValueOnce({ attachmentRefId: '124' });
  await transfers.startDriveUpload({ name: 'b-upload.txt', type: 'text/plain', size: 12 } as File, null);
  expect(vi.mocked(uploadEmployeeFile)).toHaveBeenCalledTimes(1);
  expect(transfers.transferRecords.value.find(item => item.fileName === 'b-upload.txt')).toMatchObject({ status: 'done', received: 12 });
});
