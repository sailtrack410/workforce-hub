import { afterEach, expect, it, vi } from 'vitest';
import { cancelDownloadRetry, controlTransfer, isDownloadRetryPending, refreshTransfers, startDownloadRetry, startDriveUpload, transferRecords } from './transfers';
import { uploadEmployeeFile } from '@/composables/useUpload';

vi.mock('@/stores/session', () => ({ useSessionStore: () => ({ user: { userId: 'fixture-user' } }) }));
vi.mock('@/composables/useUpload', () => ({ uploadEmployeeFile: vi.fn() }));

function row(id: string, status: string, direction: 'upload' | 'download' = 'download', extra: Record<string, unknown> = {}) {
  return { id, direction, status, fileName: `${id}.txt`, mimeType: 'text/plain', ownerType: 'PERSONAL_FILE', fileSize: 12, createdAt: 1, ...extra };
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
  for (const id of ['first', 'retry', 'b-first']) cancelDownloadRetry(id);
  vi.mocked(uploadEmployeeFile).mockReset();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it('ReviewL1 下载暂停首次 context 瞬时拒绝：明确失败不派发且不影响上传与锁，恢复后可重试', async () => {
  const scope = 'wh-dl11-l1';
  let rejectNext = false;
  const desktop = stubDesktop({
    cacheContext: vi.fn(async () => {
      if (rejectNext) { rejectNext = false; throw new Error('temporary ipc reject'); }
      return scope;
    }),
    uploads: vi.fn(async () => []),
    downloads: vi.fn(async () => [row('first', 'pending'), row('retry', 'failed')]),
    controlDownload: vi.fn(async () => undefined),
    discardUpload: vi.fn(async () => undefined),
    discardDownload: vi.fn(async () => undefined),
  });
  await refreshTransfers();
  await vi.waitFor(() => expect(transferRecords.value.map(item => [item.id, item.status])).toEqual([['first', 'pending'], ['retry', 'failed']]));

  const upload = pendingUpload();
  const uploading = startDriveUpload({ name: 'upload.txt', type: 'text/plain', size: 12 } as File, null);
  await vi.waitFor(() => expect(transferRecords.value.some(item => item.direction === 'upload' && item.status === 'pending')).toBe(true));
  const uploadRow = transferRecords.value.find(item => item.direction === 'upload')!;
  upload.request.onProgress?.(4);
  await vi.waitFor(() => expect(uploadRow.received).toBe(4));
  const signal = upload.request.signal as AbortSignal;
  expect(startDownloadRetry('retry')).not.toBeNull();
  const first = transferRecords.value.find(item => item.id === 'first')!;
  const before = snapshot();
  expect(before).toHaveLength(3);
  expect(signal.aborted).toBe(false);
  expect(isDownloadRetryPending('retry')).toBe(true);

  try {
    rejectNext = true;
    await expect(controlTransfer(first, 'pause')).rejects.toThrow('下载记录不可用');
    expect(desktop.controlDownload).not.toHaveBeenCalled();
    expect(signal.aborted).toBe(false);
    expect(isDownloadRetryPending('retry')).toBe(true);
    expect(snapshot()).toEqual(before);

    await controlTransfer(first, 'pause');
    expect(desktop.controlDownload).toHaveBeenCalledTimes(1);
    expect(desktop.controlDownload).toHaveBeenCalledWith(scope, 'first', 'pause');
    expect(signal.aborted).toBe(false);
    expect(isDownloadRetryPending('retry')).toBe(true);
    expect(transferRecords.value).toHaveLength(3);
    expect(transferRecords.value.find(item => item.id === 'retry')?.status).toBe('failed');
    expect(transferRecords.value.find(item => item.id === uploadRow.id)).toMatchObject({ status: 'pending', received: 4 });
  } finally {
    upload.resolve({ attachmentRefId: '123' });
    await uploading.catch(() => undefined);
  }
});

it('ReviewL2 上传暂停与取消瞬时拒绝：明确失败不误触发 abort/discard，恢复后正常操作', async () => {
  const scope = 'wh-dl11-l2';
  let rejectNext = false;
  const desktop = stubDesktop({
    cacheContext: vi.fn(async () => {
      if (rejectNext) { rejectNext = false; throw new Error('temporary ipc reject'); }
      return scope;
    }),
    uploads: vi.fn(async () => []),
    downloads: vi.fn(async () => []),
    controlDownload: vi.fn(async () => undefined),
    discardUpload: vi.fn(async () => undefined),
    discardDownload: vi.fn(async () => undefined),
  });
  await refreshTransfers();
  const upload = pendingUpload();
  const uploading = startDriveUpload({ name: 'upload.txt', type: 'text/plain', size: 12 } as File, null);
  await vi.waitFor(() => expect(transferRecords.value[0]?.status).toBe('pending'));
  const uploadRow = transferRecords.value[0]!;
  upload.request.onProgress?.(3);
  await vi.waitFor(() => expect(uploadRow.received).toBe(3));
  const signal = upload.request.signal as AbortSignal;

  rejectNext = true;
  await expect(controlTransfer(uploadRow, 'pause')).rejects.toThrow('登录状态读取失败，请稍后重试');
  expect(signal.aborted).toBe(false);
  expect(uploadRow).toMatchObject({ status: 'pending', received: 3 });
  expect(vi.mocked(uploadEmployeeFile)).toHaveBeenCalledTimes(1);

  await controlTransfer(uploadRow, 'pause');
  await vi.waitFor(() => expect(uploadRow.status).toBe('paused'));
  expect(signal.aborted).toBe(true);
  await uploading.catch(() => undefined);

  rejectNext = true;
  await expect(controlTransfer(uploadRow, 'cancel')).rejects.toThrow('登录状态读取失败，请稍后重试');
  expect(desktop.discardUpload).not.toHaveBeenCalled();
  expect(transferRecords.value.some(item => item.id === uploadRow.id)).toBe(true);

  await controlTransfer(uploadRow, 'cancel');
  expect(desktop.discardUpload).toHaveBeenCalledTimes(1);
  expect(desktop.discardUpload).toHaveBeenCalledWith(scope, uploadRow.id);
  expect(transferRecords.value.some(item => item.id === uploadRow.id)).toBe(false);
});

it('ReviewL3 上传继续与发起上传瞬时拒绝：不误触发 upload/retry，恢复后正常', async () => {
  const scope = 'wh-dl11-l3';
  let rejectNext = false;
  const desktop = stubDesktop({
    cacheContext: vi.fn(async () => {
      if (rejectNext) { rejectNext = false; throw new Error('temporary ipc reject'); }
      return scope;
    }),
    uploads: vi.fn(async () => []),
    downloads: vi.fn(async () => []),
    controlDownload: vi.fn(async () => undefined),
    discardUpload: vi.fn(async () => undefined),
    discardDownload: vi.fn(async () => undefined),
  });
  await refreshTransfers();
  const upload = pendingUpload();
  const uploading = startDriveUpload({ name: 'upload.txt', type: 'text/plain', size: 12 } as File, null);
  await vi.waitFor(() => expect(transferRecords.value[0]?.status).toBe('pending'));
  const uploadRow = transferRecords.value[0]!;
  await controlTransfer(uploadRow, 'pause');
  await vi.waitFor(() => expect(uploadRow.status).toBe('paused'));
  await uploading.catch(() => undefined);

  rejectNext = true;
  await expect(controlTransfer(uploadRow, 'resume')).rejects.toThrow('登录状态读取失败，请稍后重试');
  expect(vi.mocked(uploadEmployeeFile)).toHaveBeenCalledTimes(1);
  expect(uploadRow.status).toBe('paused');

  vi.mocked(uploadEmployeeFile).mockImplementationOnce(async request => { request.onProgress?.(10); return { attachmentRefId: '123' }; });
  await controlTransfer(uploadRow, 'resume');
  expect(vi.mocked(uploadEmployeeFile)).toHaveBeenCalledTimes(2);
  expect(uploadRow).toMatchObject({ status: 'done', received: 12 });

  const beforeCount = transferRecords.value.length;
  rejectNext = true;
  await expect(startDriveUpload({ name: 'new.txt', type: 'text/plain', size: 12 } as File, null)).rejects.toThrow('登录状态读取失败，请稍后重试');
  expect(transferRecords.value).toHaveLength(beforeCount);
  expect(vi.mocked(uploadEmployeeFile)).toHaveBeenCalledTimes(2);

  vi.mocked(uploadEmployeeFile).mockImplementationOnce(async request => { request.onProgress?.(12); return { attachmentRefId: '124' }; });
  await startDriveUpload({ name: 'new.txt', type: 'text/plain', size: 12 } as File, null);
  expect(vi.mocked(uploadEmployeeFile)).toHaveBeenCalledTimes(3);
  expect(transferRecords.value[0]).toMatchObject({ fileName: 'new.txt', status: 'done', received: 12 });
});

it('ReviewL4 无本地文件的上传继续瞬时拒绝不触发 readUpload/retry，恢复后正常', async () => {
  const scope = 'wh-dl11-l4';
  let rejectNext = false;
  const desktop = stubDesktop({
    cacheContext: vi.fn(async () => {
      if (rejectNext) { rejectNext = false; throw new Error('temporary ipc reject'); }
      return scope;
    }),
    uploads: vi.fn(async () => [row('restored', 'paused', 'upload')]),
    downloads: vi.fn(async () => []),
    readUpload: vi.fn(async () => ({ id: 'restored', fileName: 'restored.txt', mimeType: 'text/plain', bytes: [1, 2], ownerType: 'PERSONAL_FILE' })),
    controlDownload: vi.fn(async () => undefined),
    discardUpload: vi.fn(async () => undefined),
    discardDownload: vi.fn(async () => undefined),
  });
  await refreshTransfers();
  const restored = transferRecords.value.find(item => item.id === 'restored')!;
  expect(restored.status).toBe('paused');

  rejectNext = true;
  await expect(controlTransfer(restored, 'resume')).rejects.toThrow('登录状态读取失败，请稍后重试');
  expect(desktop.readUpload).not.toHaveBeenCalled();
  expect(vi.mocked(uploadEmployeeFile)).not.toHaveBeenCalled();
  expect(transferRecords.value.some(item => item.id === 'restored' && item.status === 'paused')).toBe(true);

  vi.stubGlobal('File', class { name: string; constructor(_bytes: unknown, name: string) { this.name = name; } });
  vi.mocked(uploadEmployeeFile).mockImplementationOnce(async request => { request.onProgress?.(12); return { attachmentRefId: '123' }; });
  await controlTransfer(restored, 'resume');
  expect(desktop.readUpload).toHaveBeenCalledWith(scope, 'restored');
  expect(vi.mocked(uploadEmployeeFile)).toHaveBeenCalledTimes(1);
  expect(transferRecords.value.find(item => item.id === 'restored')?.status).toBe('done');
});

it('ReviewL5 明确无绑定仍清理旧任务并在手动下载操作时报下载记录不可用', async () => {
  const scope = 'wh-dl11-l5';
  let context: string | null = scope;
  const desktop = stubDesktop({
    cacheContext: vi.fn(async () => context),
    uploads: vi.fn(async () => []),
    downloads: vi.fn(async () => [row('first', 'pending'), row('retry', 'failed')]),
    controlDownload: vi.fn(async () => undefined),
    discardUpload: vi.fn(async () => undefined),
    discardDownload: vi.fn(async () => undefined),
  });
  await refreshTransfers();
  const upload = pendingUpload();
  const uploading = startDriveUpload({ name: 'upload.txt', type: 'text/plain', size: 12 } as File, null);
  await vi.waitFor(() => expect(transferRecords.value.some(item => item.direction === 'upload' && item.status === 'pending')).toBe(true));
  const signal = upload.request.signal as AbortSignal;
  expect(startDownloadRetry('retry')).not.toBeNull();
  const first = transferRecords.value.find(item => item.id === 'first')!;

  context = null;
  await expect(controlTransfer(first, 'pause')).rejects.toThrow('下载记录不可用');
  expect(signal.aborted).toBe(true);
  expect(isDownloadRetryPending('retry')).toBe(false);
  expect(transferRecords.value).toEqual([]);
  expect(desktop.controlDownload).not.toHaveBeenCalled();

  upload.resolve({ attachmentRefId: '123' });
  await uploading.catch(() => undefined);
});

it('ReviewL6 真实切号仍隔离清理旧任务并在新会话正常手动暂停', async () => {
  const scopeA = 'wh-dl11-l6-a';
  const scopeB = 'wh-dl11-l6-b';
  let context = scopeA;
  const desktop = stubDesktop({
    cacheContext: vi.fn(async () => context),
    uploads: vi.fn(async () => []),
    downloads: vi.fn(async (ctx: string) => ctx === scopeA ? [row('first', 'pending'), row('retry', 'failed')] : [row('b-first', 'pending')]),
    controlDownload: vi.fn(async () => undefined),
    discardUpload: vi.fn(async () => undefined),
    discardDownload: vi.fn(async () => undefined),
  });
  await refreshTransfers();
  const upload = pendingUpload();
  const uploading = startDriveUpload({ name: 'upload.txt', type: 'text/plain', size: 12 } as File, null);
  await vi.waitFor(() => expect(transferRecords.value.some(item => item.direction === 'upload' && item.status === 'pending')).toBe(true));
  const signal = upload.request.signal as AbortSignal;
  expect(startDownloadRetry('retry')).not.toBeNull();

  context = scopeB;
  await refreshTransfers();
  expect(signal.aborted).toBe(true);
  expect(isDownloadRetryPending('retry')).toBe(false);
  expect(transferRecords.value.map(item => [item.id, item.status])).toEqual([['b-first', 'pending']]);
  await controlTransfer(transferRecords.value[0]!, 'pause');
  expect(desktop.controlDownload).toHaveBeenCalledWith(scopeB, 'b-first', 'pause');
  expect(transferRecords.value.map(item => [item.id, item.status])).toEqual([['b-first', 'pending']]);

  upload.resolve({ attachmentRefId: '123' });
  await uploading.catch(() => undefined);
});

it('ReviewL7 无桌面桥网页模式手动上传暂停与取消保持本地行为', async () => {
  vi.stubGlobal('window', {});
  await refreshTransfers();
  const upload = pendingUpload();
  const uploading = startDriveUpload({ name: 'local.txt', type: 'text/plain', size: 12 } as File, null);
  await vi.waitFor(() => expect(transferRecords.value[0]?.status).toBe('pending'));
  const uploadRow = transferRecords.value[0]!;
  upload.request.onProgress?.(5);
  await vi.waitFor(() => expect(uploadRow.received).toBe(5));

  await controlTransfer(uploadRow, 'pause');
  await vi.waitFor(() => expect(uploadRow.status).toBe('paused'));
  expect(upload.request.signal?.aborted).toBe(true);
  await uploading.catch(() => undefined);
  await controlTransfer(uploadRow, 'cancel');
  expect(transferRecords.value).toEqual([]);
  await expect(controlTransfer(row('download-1', 'pending'), 'pause')).rejects.toThrow('下载记录不可用');
});
