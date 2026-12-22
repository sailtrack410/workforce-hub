import { afterEach, expect, it, vi } from 'vitest';
import { controlTransfer, refreshTransfers, startDriveUpload, transferRecords } from './transfers';
import { uploadEmployeeFile } from '@/composables/useUpload';

vi.mock('@/stores/session', () => ({ useSessionStore: () => ({ user: { userId: 'fixture-user' } }) }));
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
function stubDesktop(desktop: Record<string, unknown>) {
  vi.stubGlobal('window', { workforceDesktop: desktop });
  return desktop as any;
}
function stubDelayedDesktop(initialContext: string, stores: Record<string, any[]>) {
  let context = initialContext;
  let hold = false;
  const entered = deferred<void>();
  const delayed = deferred<string>();
  const desktop = stubDesktop({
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
  return {
    desktop,
    enterDelayed() { hold = true; return { entered: entered.promise, release: (value: string) => delayed.resolve(value) }; },
    setContext(value: string) { context = value; },
  };
}
const snapshot = () => transferRecords.value.map(item => [item.id, item.status, item.fileName ?? null]);

afterEach(() => {
  vi.mocked(uploadEmployeeFile).mockReset();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it('ReviewM1 延迟首次 context 后切 B 并返回旧 A：startDriveUpload 旧意图失效', async () => {
  const scopeA = 'wh-dl12-m1-a';
  const scopeB = 'wh-dl12-m1-b';
  const stores: Record<string, any[]> = {
    [scopeA]: [row('a-pending', 'pending')],
    [scopeB]: [row('b-pending', 'pending')],
  };
  const env = stubDelayedDesktop(scopeA, stores);
  await refreshTransfers();
  expect(snapshot()).toEqual([['a-pending', 'pending', 'a-pending.txt']]);
  vi.mocked(uploadEmployeeFile).mockResolvedValue({ attachmentRefId: '123' });

  const gate = env.enterDelayed();
  const pending = startDriveUpload({ name: 'held.txt', type: 'text/plain', size: 12 } as File, null);
  await gate.entered;
  env.setContext(scopeB);
  await refreshTransfers();
  expect(snapshot()).toEqual([['b-pending', 'pending', 'b-pending.txt']]);

  gate.release(scopeA);
  await expect(pending).rejects.toThrow('登录状态已变化，请稍后重试');
  expect(vi.mocked(uploadEmployeeFile)).not.toHaveBeenCalled();
  expect(snapshot()).toEqual([['b-pending', 'pending', 'b-pending.txt']]);
  expect(transferRecords.value.some(item => item.fileName === 'held.txt')).toBe(false);
  expect(stores[scopeB].map(item => [item.id, item.status])).toEqual([['b-pending', 'pending']]);
});

it('ReviewM2 延迟首次 context 后切 B 并返回 B：startDriveUpload 旧意图仍失效', async () => {
  const scopeA = 'wh-dl12-m2-a';
  const scopeB = 'wh-dl12-m2-b';
  const stores: Record<string, any[]> = {
    [scopeA]: [row('a-pending', 'pending')],
    [scopeB]: [row('b-pending', 'pending')],
  };
  const env = stubDelayedDesktop(scopeA, stores);
  await refreshTransfers();
  vi.mocked(uploadEmployeeFile).mockResolvedValue({ attachmentRefId: '123' });

  const gate = env.enterDelayed();
  const pending = startDriveUpload({ name: 'held.txt', type: 'text/plain', size: 12 } as File, null);
  await gate.entered;
  env.setContext(scopeB);
  await refreshTransfers();
  expect(snapshot()).toEqual([['b-pending', 'pending', 'b-pending.txt']]);

  gate.release(scopeB);
  await expect(pending).rejects.toThrow('登录状态已变化，请稍后重试');
  expect(vi.mocked(uploadEmployeeFile)).not.toHaveBeenCalled();
  expect(snapshot()).toEqual([['b-pending', 'pending', 'b-pending.txt']]);
  expect(stores[scopeB].map(item => [item.id, item.status])).toEqual([['b-pending', 'pending']]);
});

it('ReviewM3 延迟首次 context 后切 B 并返回 B：controlTransfer(rowA) 不派发控制', async () => {
  const scopeA = 'wh-dl12-m3-a';
  const scopeB = 'wh-dl12-m3-b';
  const stores: Record<string, any[]> = {
    [scopeA]: [row('a-pending', 'pending')],
    [scopeB]: [row('b-pending', 'pending')],
  };
  const env = stubDelayedDesktop(scopeA, stores);
  await refreshTransfers();
  const rowA = transferRecords.value[0]!;

  const gate = env.enterDelayed();
  const pending = controlTransfer(rowA, 'pause');
  await gate.entered;
  env.setContext(scopeB);
  await refreshTransfers();
  expect(snapshot()).toEqual([['b-pending', 'pending', 'b-pending.txt']]);

  gate.release(scopeB);
  await expect(pending).rejects.toThrow('下载记录不可用');
  expect(env.desktop.controlDownload).not.toHaveBeenCalled();
  expect(snapshot()).toEqual([['b-pending', 'pending', 'b-pending.txt']]);
  expect(stores[scopeB].map(item => [item.id, item.status])).toEqual([['b-pending', 'pending']]);
});

it('ReviewM4 同账号重登延迟首次 context 返回新上下文：旧手动意图仍失效', async () => {
  const scopeA1 = 'wh-dl12-m4-a1';
  const scopeA2 = 'wh-dl12-m4-a2';
  const stores: Record<string, any[]> = {
    [scopeA1]: [row('a1-pending', 'pending')],
    [scopeA2]: [row('a2-pending', 'pending')],
  };
  const env = stubDelayedDesktop(scopeA1, stores);
  await refreshTransfers();
  const rowA1 = transferRecords.value[0]!;

  const gate = env.enterDelayed();
  const pending = controlTransfer(rowA1, 'pause');
  await gate.entered;
  env.setContext(scopeA2);
  await refreshTransfers();
  expect(snapshot()).toEqual([['a2-pending', 'pending', 'a2-pending.txt']]);

  gate.release(scopeA2);
  await expect(pending).rejects.toThrow('下载记录不可用');
  expect(env.desktop.controlDownload).not.toHaveBeenCalled();
  expect(snapshot()).toEqual([['a2-pending', 'pending', 'a2-pending.txt']]);
  expect(stores[scopeA2].map(item => [item.id, item.status])).toEqual([['a2-pending', 'pending']]);
});

it('ReviewM5 不切换时正常手动操作保持可用', async () => {
  const scope = 'wh-dl12-m5';
  const stores: Record<string, any[]> = { [scope]: [row('a-pending', 'pending')] };
  const env = stubDelayedDesktop(scope, stores);
  await refreshTransfers();
  const pendingRow = transferRecords.value[0]!;
  vi.mocked(uploadEmployeeFile).mockImplementationOnce(async request => { request.onProgress?.(12); return { attachmentRefId: '123' }; });

  await controlTransfer(pendingRow, 'pause');
  expect(env.desktop.controlDownload).toHaveBeenCalledWith(scope, 'a-pending', 'pause');
  expect(env.desktop.controlDownload).toHaveBeenCalledTimes(1);

  await startDriveUpload({ name: 'normal.txt', type: 'text/plain', size: 12 } as File, null);
  expect(vi.mocked(uploadEmployeeFile)).toHaveBeenCalledTimes(1);
  expect(transferRecords.value.find(item => item.fileName === 'normal.txt')).toMatchObject({ status: 'done', received: 12 });
});

it('ReviewM6 显式无绑定与无桌面桥网页模式保持区别', async () => {
  const scope = 'wh-dl12-m6';
  const stores: Record<string, any[]> = { [scope]: [row('a-pending', 'pending')] };
  const env = stubDelayedDesktop(scope, stores);
  await refreshTransfers();
  // Use a fresh desktop mock whose context resolution explicitly returns null.
  const desktop = stubDesktop({
    cacheContext: vi.fn(async () => null),
    uploads: vi.fn(async () => []),
    downloads: vi.fn(async () => []),
    controlDownload: vi.fn(async () => undefined),
    discardUpload: vi.fn(async () => undefined),
    discardDownload: vi.fn(async () => undefined),
  });
  await refreshTransfers();
  expect(transferRecords.value).toEqual([]);
  vi.mocked(uploadEmployeeFile).mockResolvedValue({ attachmentRefId: '123' });
  await expect(startDriveUpload({ name: 'desktop-null.txt', type: 'text/plain', size: 12 } as File, null)).rejects.toThrow('登录状态已变化，请稍后重试');
  expect(vi.mocked(uploadEmployeeFile)).not.toHaveBeenCalled();
  expect(transferRecords.value).toEqual([]);
  expect(desktop.controlDownload).not.toHaveBeenCalled();

  vi.stubGlobal('window', {});
  await refreshTransfers();
  vi.mocked(uploadEmployeeFile).mockResolvedValueOnce({ attachmentRefId: '124' });
  await startDriveUpload({ name: 'web-local.txt', type: 'text/plain', size: 12 } as File, null);
  expect(vi.mocked(uploadEmployeeFile)).toHaveBeenCalledTimes(1);
  expect(transferRecords.value.find(item => item.fileName === 'web-local.txt')).toMatchObject({ status: 'done' });
});

it('ReviewM7 正常首次进入未绑定账号时首次手动上传可用', async () => {
  vi.resetModules();
  const fresh = await import('./transfers');
  const scope = 'wh-dl12-m7';
  stubDesktop({
    cacheContext: vi.fn(async () => scope),
    uploads: vi.fn(async () => []),
    downloads: vi.fn(async () => []),
    controlDownload: vi.fn(async () => undefined),
    discardUpload: vi.fn(async () => undefined),
    discardDownload: vi.fn(async () => undefined),
  });
  vi.mocked(uploadEmployeeFile).mockImplementationOnce(async request => { request.onProgress?.(12); return { attachmentRefId: '123' }; });
  await fresh.startDriveUpload({ name: 'first.txt', type: 'text/plain', size: 12 } as File, null);
  expect(vi.mocked(uploadEmployeeFile)).toHaveBeenCalledTimes(1);
  expect(fresh.transferRecords.value.find(item => item.fileName === 'first.txt')).toMatchObject({ status: 'done', received: 12 });
});
