import { afterEach, expect, it, vi } from 'vitest';
import { cancelDownloadRetry, isDownloadRetryPending, refreshTransfers, startDownloadRetry, startDriveUpload, transferRecords } from './transfers';
import { uploadEmployeeFile } from '@/composables/useUpload';

vi.mock('@/stores/session', () => ({ useSessionStore: () => ({ user: { userId: 'fixture-user' } }) }));
vi.mock('@/composables/useUpload', () => ({ uploadEmployeeFile: vi.fn() }));

function row(id: string, status: string, direction: 'upload' | 'download' = 'download', extra: Record<string, unknown> = {}) {
  return { id, direction, status, fileName: `${id}.txt`, mimeType: 'text/plain', ownerType: 'PERSONAL_FILE', fileSize: 10, createdAt: 1, ...extra };
}
function stubDesktop(desktop: Record<string, unknown>) {
  vi.stubGlobal('window', { workforceDesktop: desktop });
  return desktop as any;
}
function pendingUpload() {
  let request: any;
  let resolveUpload!: (value: any) => void;
  vi.mocked(uploadEmployeeFile).mockImplementationOnce(req => {
    request = req;
    return new Promise((resolve, reject) => {
      resolveUpload = resolve;
      req.signal?.addEventListener('abort', () => reject(new DOMException('中止', 'AbortError')));
    });
  });
  return {
    get request() { return request; },
    resolve(value: any) { resolveUpload(value); },
  };
}
const snapshot = () => transferRecords.value.map(item => [item.id, item.direction, item.status, item.received ?? null]);

afterEach(() => {
  cancelDownloadRetry('retry');
  vi.mocked(uploadEmployeeFile).mockReset();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it('ReviewK1 同会话轮询 context 瞬时拒绝只跳过本次，不中断上传或释放锁且恢复后保留进度', async () => {
  const scope = 'wh-dl10-k1';
  let rejectInitial = false;
  const desktop = stubDesktop({
    cacheContext: vi.fn(async () => {
      if (rejectInitial) {
        rejectInitial = false;
        throw new Error('temporary ipc reject');
      }
      return scope;
    }),
    uploads: vi.fn(async () => []),
    downloads: vi.fn(async () => [row('retry', 'failed')]),
    discardUpload: vi.fn(async () => undefined),
    discardDownload: vi.fn(async () => undefined),
  });
  await refreshTransfers();
  expect(transferRecords.value.map(item => [item.id, item.status])).toEqual([['retry', 'failed']]);

  const upload = pendingUpload();
  const uploading = startDriveUpload({ name: 'upload.txt', type: 'text/plain', size: 12 } as File, null);
  await vi.waitFor(() => expect(transferRecords.value.some(item => item.direction === 'upload' && item.status === 'pending')).toBe(true));
  const uploadRow = transferRecords.value.find(item => item.direction === 'upload')!;
  upload.request.onProgress?.(4);
  await vi.waitFor(() => expect(uploadRow.received).toBe(4));
  const signal = upload.request.signal as AbortSignal;
  expect(signal.aborted).toBe(false);
  expect(startDownloadRetry('retry')).not.toBeNull();
  expect(isDownloadRetryPending('retry')).toBe(true);
  const before = snapshot();
  const uploadCalls = desktop.uploads.mock.calls.length;
  const downloadCalls = desktop.downloads.mock.calls.length;

  await refreshTransfers();
  expect(signal.aborted).toBe(false);
  expect(isDownloadRetryPending('retry')).toBe(true);
  expect(snapshot()).toEqual(before);
  expect(desktop.uploads).toHaveBeenCalledTimes(uploadCalls + 1);
  expect(desktop.downloads).toHaveBeenCalledTimes(downloadCalls + 1);

  try {
    const failedUploadCalls = desktop.uploads.mock.calls.length;
    const failedDownloadCalls = desktop.downloads.mock.calls.length;
    rejectInitial = true;
    await refreshTransfers();
    expect(desktop.uploads).toHaveBeenCalledTimes(failedUploadCalls);
    expect(desktop.downloads).toHaveBeenCalledTimes(failedDownloadCalls);
    expect(signal.aborted).toBe(false);
    expect(isDownloadRetryPending('retry')).toBe(true);
    expect(snapshot()).toEqual(before);

    upload.request.onProgress?.(8);
    await vi.waitFor(() => expect(uploadRow.received).toBe(8));
    await refreshTransfers();
    expect(desktop.downloads).toHaveBeenCalledTimes(failedDownloadCalls + 1);
    expect(signal.aborted).toBe(false);
    expect(isDownloadRetryPending('retry')).toBe(true);
    expect(transferRecords.value.filter(item => item.id === 'retry').map(item => [item.id, item.status])).toEqual([['retry', 'failed']]);
    expect(transferRecords.value.find(item => item.direction === 'upload')).toMatchObject({ id: uploadRow.id, status: 'pending', received: 8 });
    expect(transferRecords.value).toHaveLength(2);
  } finally {
    upload.resolve({ attachmentRefId: '123' });
    await uploading.catch(() => undefined);
  }
});

it('ReviewK2 主进程明确返回无绑定仍执行原有清理', async () => {
  const scope = 'wh-dl10-k2';
  let context: string | null = scope;
  const desktop = stubDesktop({
    cacheContext: vi.fn(async () => context),
    uploads: vi.fn(async () => []),
    downloads: vi.fn(async () => [row('retry', 'failed')]),
    discardUpload: vi.fn(async () => undefined),
    discardDownload: vi.fn(async () => undefined),
  });
  await refreshTransfers();
  const upload = pendingUpload();
  const uploading = startDriveUpload({ name: 'upload.txt', type: 'text/plain', size: 12 } as File, null);
  await vi.waitFor(() => expect(transferRecords.value.some(item => item.direction === 'upload' && item.status === 'pending')).toBe(true));
  const signal = upload.request.signal as AbortSignal;
  expect(startDownloadRetry('retry')).not.toBeNull();

  context = null;
  await refreshTransfers();
  expect(signal.aborted).toBe(true);
  expect(isDownloadRetryPending('retry')).toBe(false);
  expect(transferRecords.value).toEqual([]);
  expect(desktop.downloads).toHaveBeenCalledTimes(1);

  upload.resolve({ attachmentRefId: '123' });
  await uploading.catch(() => undefined);
});

it('ReviewK3 无桌面桥网页模式不误判为读取失败并保留本地上传', async () => {
  vi.stubGlobal('window', {});
  await refreshTransfers();
  const upload = pendingUpload();
  const uploading = startDriveUpload({ name: 'local.txt', type: 'text/plain', size: 12 } as File, null);
  await vi.waitFor(() => expect(transferRecords.value[0]?.status).toBe('pending'));
  upload.request.onProgress?.(5);
  await vi.waitFor(() => expect(transferRecords.value[0]?.received).toBe(5));

  await refreshTransfers();
  expect(upload.request.signal?.aborted).toBe(false);
  expect(transferRecords.value[0]).toMatchObject({ status: 'pending', received: 5 });

  upload.resolve({ attachmentRefId: '123' });
  await uploading;
  expect(transferRecords.value[0]).toMatchObject({ status: 'done', received: 12 });
});

it('ReviewK4 瞬时拒绝后切换新登录仍清理旧任务并加载新号，正常刷新不受影响', async () => {
  const scopeA = 'wh-dl10-k4-a';
  const scopeB = 'wh-dl10-k4-b';
  let context = scopeA;
  let rejectOnce = false;
  const desktop = stubDesktop({
    cacheContext: vi.fn(async () => {
      if (rejectOnce) {
        rejectOnce = false;
        throw new Error('temporary ipc reject');
      }
      return context;
    }),
    uploads: vi.fn(async () => []),
    downloads: vi.fn(async (ctx: string) => ctx === scopeA ? [row('retry', 'failed')] : [row('b-done', 'done', 'download', { fileName: 'b-done.txt' })]),
    discardUpload: vi.fn(async () => undefined),
    discardDownload: vi.fn(async () => undefined),
  });
  await refreshTransfers();
  const upload = pendingUpload();
  const uploading = startDriveUpload({ name: 'upload.txt', type: 'text/plain', size: 12 } as File, null);
  await vi.waitFor(() => expect(transferRecords.value.some(item => item.direction === 'upload' && item.status === 'pending')).toBe(true));
  const signal = upload.request.signal as AbortSignal;
  expect(startDownloadRetry('retry')).not.toBeNull();
  try {
    rejectOnce = true;
    await refreshTransfers();
    expect(signal.aborted).toBe(false);
    expect(isDownloadRetryPending('retry')).toBe(true);
    expect(transferRecords.value).toHaveLength(2);

    context = scopeB;
    await refreshTransfers();
    expect(desktop.downloads).toHaveBeenLastCalledWith(scopeB);
    expect(signal.aborted).toBe(true);
    expect(isDownloadRetryPending('retry')).toBe(false);
    expect(transferRecords.value.map(item => [item.id, item.status])).toEqual([['b-done', 'done']]);

    await refreshTransfers();
    expect(transferRecords.value.map(item => [item.id, item.status])).toEqual([['b-done', 'done']]);
  } finally {
    upload.resolve({ attachmentRefId: '123' });
    await uploading.catch(() => undefined);
  }
});
