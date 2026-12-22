import { afterEach, expect, it, vi } from 'vitest';
import { cancelDownloadRetry, isDownloadRetryPending, refreshTransfers, startDownloadRetry, startDriveUpload, transferRecords } from './transfers';
import { uploadEmployeeFile } from '@/composables/useUpload';

vi.mock('@/composables/useUpload', () => ({ uploadEmployeeFile: vi.fn() }));
vi.mock('@/stores/session', () => ({ useSessionStore: () => ({ user: { userId: 'fixture-user' } }) }));

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function row(id: string, status: string) {
  return { id, direction: 'download', status, fileName: `${id}.txt`, fileSize: 10, createdAt: 1 };
}

function installDesktop(
  cacheContext: () => Promise<string | null>,
  downloads: (context: string) => Promise<any[]>,
  uploads: (context: string) => Promise<any[]> = async () => [],
) {
  const desktop = { cacheContext, uploads, downloads };
  vi.stubGlobal('window', { workforceDesktop: desktop });
  return desktop;
}

afterEach(() => {
  cancelDownloadRetry('x');
  vi.mocked(uploadEmployeeFile).mockReset();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it('ReviewH1 同会话 A/B 乱序：B 的 failed 与手动重试锁不被迟到旧 starting 覆盖', async () => {
  const scope = 'wh-dl07-h1';
  const pendingA = deferred<any[]>();
  const enteredA = deferred<void>();
  let calls = 0;
  installDesktop(async () => scope, async () => {
    calls++;
    if (calls === 1) { enteredA.resolve(); return pendingA.promise; }
    return [row('x', 'failed')];
  });
  const first = refreshTransfers();
  await enteredA.promise;
  await refreshTransfers();
  expect(transferRecords.value.map(item => [item.id, item.status])).toEqual([['x', 'failed']]);
  expect(startDownloadRetry('x')).not.toBeNull();
  expect(isDownloadRetryPending('x')).toBe(true);
  pendingA.resolve([row('x', 'starting')]);
  await first;
  expect(transferRecords.value.map(item => [item.id, item.status])).toEqual([['x', 'failed']]);
  expect(isDownloadRetryPending('x')).toBe(true);
});

it('ReviewH2 无 B 时请求发出后才创建的新重试锁不被旧刷新释放', async () => {
  const scope = 'wh-dl07-h2';
  const pendingA = deferred<any[]>();
  const enteredA = deferred<void>();
  let calls = 0;
  installDesktop(async () => scope, async () => {
    calls++;
    if (calls === 1) return [row('x', 'failed')];
    if (calls === 2) { enteredA.resolve(); return pendingA.promise; }
    return [];
  });
  await refreshTransfers();
  const stale = refreshTransfers();
  await enteredA.promise;
  expect(startDownloadRetry('x')).not.toBeNull();
  pendingA.resolve([row('x', 'starting')]);
  await stale;
  expect(isDownloadRetryPending('x')).toBe(true);
  expect(startDownloadRetry('x')).toBeNull();
});

it('ReviewH3 同 ID 新旧重试归属：旧 owner 刷新不解除新锁，新 owner 刷新可接管', async () => {
  const scope = 'wh-dl07-h3';
  const pendingA = deferred<any[]>();
  const enteredA = deferred<void>();
  let calls = 0;
  installDesktop(async () => scope, async () => {
    calls++;
    if (calls === 1) return [row('x', 'failed')];
    if (calls === 2) { enteredA.resolve(); return pendingA.promise; }
    return [row('x', 'starting')];
  });
  await refreshTransfers();
  const oldToken = startDownloadRetry('x');
  expect(oldToken).not.toBeNull();
  const stale = refreshTransfers();
  await enteredA.promise;
  cancelDownloadRetry('x', oldToken!);
  const newToken = startDownloadRetry('x');
  expect(newToken).not.toBeNull();
  expect(newToken).not.toBe(oldToken);
  pendingA.resolve([row('x', 'starting')]);
  await stale;
  expect(isDownloadRetryPending('x')).toBe(true);
  await refreshTransfers();
  expect(transferRecords.value.find(item => item.id === 'x')?.status).toBe('starting');
  expect(isDownloadRetryPending('x')).toBe(false);
});

it.each(['starting', 'pending', 'done'] as const)('ReviewH4 最新有效 %s 快照可释放并接管重试锁', async status => {
  const scope = `wh-dl07-h4-${status}`;
  let calls = 0;
  installDesktop(async () => scope, async () => {
    calls++;
    return calls === 1 ? [row('x', 'failed')] : [row('x', status)];
  });
  await refreshTransfers();
  expect(startDownloadRetry('x')).not.toBeNull();
  await refreshTransfers();
  expect(transferRecords.value.find(item => item.id === 'x')?.status).toBe(status);
  expect(isDownloadRetryPending('x')).toBe(false);
});

it('ReviewH5 旧 failed 不覆盖 done', async () => {
  const scope = 'wh-dl07-h5';
  const pendingA = deferred<any[]>();
  const enteredA = deferred<void>();
  let calls = 0;
  installDesktop(async () => scope, async () => {
    calls++;
    if (calls === 1) { enteredA.resolve(); return pendingA.promise; }
    return [row('x', 'done')];
  });
  const stale = refreshTransfers();
  await enteredA.promise;
  await refreshTransfers();
  expect(transferRecords.value.find(item => item.id === 'x')?.status).toBe('done');
  pendingA.resolve([row('x', 'failed')]);
  await stale;
  expect(transferRecords.value.find(item => item.id === 'x')?.status).toBe('done');
});

it('ReviewH6 失败刷新不记为已应用快照，较早成功后仍可应用', async () => {
  const scope = 'wh-dl07-h6';
  const pendingA = deferred<any[]>();
  const enteredA = deferred<void>();
  let calls = 0;
  installDesktop(async () => scope, async () => {
    calls++;
    if (calls === 1) { enteredA.resolve(); return pendingA.promise; }
    throw new Error('下载列表失败');
  });
  const first = refreshTransfers();
  await enteredA.promise;
  const failed = refreshTransfers();
  await expect(failed).rejects.toThrow('下载列表失败');
  pendingA.resolve([row('x', 'done')]);
  await first;
  expect(transferRecords.value.find(item => item.id === 'x')?.status).toBe('done');
});

it('ReviewH7 连续轮询不饿死：B 已发起时 A 先返回仍应用，随后 B 接管', async () => {
  const scope = 'wh-dl07-h7';
  const pendingA = deferred<any[]>();
  const pendingB = deferred<any[]>();
  const enteredA = deferred<void>();
  const enteredB = deferred<void>();
  let calls = 0;
  installDesktop(async () => scope, async () => {
    calls++;
    if (calls === 1) { enteredA.resolve(); return pendingA.promise; }
    if (calls === 2) { enteredB.resolve(); return pendingB.promise; }
    return [];
  });
  const first = refreshTransfers();
  await enteredA.promise;
  const second = refreshTransfers();
  await enteredB.promise;
  pendingA.resolve([row('x', 'starting')]);
  await first;
  expect(transferRecords.value.find(item => item.id === 'x')?.status).toBe('starting');
  pendingB.resolve([row('x', 'done')]);
  await second;
  expect(transferRecords.value.find(item => item.id === 'x')?.status).toBe('done');
});

it('ReviewH8 跨登录旧响应不覆盖新登录资料和新重试锁', async () => {
  let context = 'wh-dl07-h8-a';
  const pendingA = deferred<any[]>();
  const enteredA = deferred<void>();
  installDesktop(async () => context, async ctx => {
    if (ctx === 'wh-dl07-h8-a') { enteredA.resolve(); return pendingA.promise; }
    return [row('x', 'failed')];
  });
  const stale = refreshTransfers();
  await enteredA.promise;
  context = 'wh-dl07-h8-b';
  await refreshTransfers();
  expect(transferRecords.value.map(item => [item.id, item.status])).toEqual([['x', 'failed']]);
  expect(startDownloadRetry('x')).not.toBeNull();
  pendingA.resolve([row('x', 'starting')]);
  await stale;
  expect(transferRecords.value.map(item => [item.id, item.status])).toEqual([['x', 'failed']]);
  expect(isDownloadRetryPending('x')).toBe(true);
});

it('ReviewH9a 初始 context 延迟返回旧登录不清新资料', async () => {
  const delayedContext = deferred<string>();
  let firstContext = true;
  const scopeB = 'wh-dl07-h9a-b';
  installDesktop(
    () => {
      if (firstContext) { firstContext = false; return delayedContext.promise; }
      return Promise.resolve(scopeB);
    },
    async ctx => ctx === scopeB ? [row('x', 'failed')] : [row('x', 'starting')],
  );
  const stale = refreshTransfers();
  await refreshTransfers();
  expect(transferRecords.value.map(item => [item.id, item.status])).toEqual([['x', 'failed']]);
  expect(startDownloadRetry('x')).not.toBeNull();
  delayedContext.resolve('wh-dl07-h9a-a');
  await stale;
  expect(transferRecords.value.map(item => [item.id, item.status])).toEqual([['x', 'failed']]);
  expect(isDownloadRetryPending('x')).toBe(true);
});

it('ReviewH9b 刷新后校验 context 延迟返回旧登录不清新资料', async () => {
  const delayedRevalidation = deferred<string>();
  const pendingA = deferred<any[]>();
  const enteredA = deferred<void>();
  const revalidationEntered = deferred<void>();
  let context = 'wh-dl07-h9b-a';
  let holdRevalidation = false;
  installDesktop(
    () => {
      if (holdRevalidation) {
        holdRevalidation = false;
        revalidationEntered.resolve();
        return delayedRevalidation.promise;
      }
      return Promise.resolve(context);
    },
    async ctx => {
      if (ctx === 'wh-dl07-h9b-a') { enteredA.resolve(); return pendingA.promise; }
      return [row('x', 'failed')];
    },
  );
  const stale = refreshTransfers();
  await enteredA.promise;
  holdRevalidation = true;
  pendingA.resolve([row('x', 'starting')]);
  await revalidationEntered.promise;
  context = 'wh-dl07-h9b-b';
  await refreshTransfers();
  expect(transferRecords.value.map(item => [item.id, item.status])).toEqual([['x', 'failed']]);
  expect(startDownloadRetry('x')).not.toBeNull();
  delayedRevalidation.resolve('wh-dl07-h9b-a');
  await stale;
  expect(transferRecords.value.map(item => [item.id, item.status])).toEqual([['x', 'failed']]);
  expect(isDownloadRetryPending('x')).toBe(true);
});

it('ReviewH10 刷新保留上传中本地上传进度且不重复', async () => {
  const scope = 'wh-dl07-h10';
  let request: any;
  const upload = deferred<any>();
  vi.mocked(uploadEmployeeFile).mockImplementationOnce(async req => { request = req; return upload.promise; });
  const desktop = installDesktop(async () => scope, async () => [], async () => []);
  const uploading = startDriveUpload({ name: 'progress.txt', type: 'text/plain', size: 12 } as File, null);
  await vi.waitFor(() => expect(transferRecords.value[0]?.status).toBe('pending'));
  const local = transferRecords.value[0];
  request.onProgress?.(5);
  await vi.waitFor(() => expect(local.received).toBe(5));
  desktop.uploads = async () => [{ id: local.id, fileName: local.fileName, mimeType: local.mimeType, fileSize: local.fileSize, ownerType: local.ownerType, status: 'pending', createdAt: local.createdAt, direction: 'upload' }];
  await refreshTransfers();
  expect(transferRecords.value.filter(item => item.direction === 'upload')).toHaveLength(1);
  expect(transferRecords.value[0]).toMatchObject({ id: local.id, status: 'pending', received: 5 });
  upload.resolve({ attachmentRefId: '123' });
  await uploading;
  expect(transferRecords.value.find(item => item.id === local.id)).toMatchObject({ status: 'done', received: 12 });
});
