import { expect, it, vi, afterEach } from 'vitest';
import { retryUpload, startDriveUpload, transferRecords, controlTransfer, refreshTransfers } from './transfers';
import { uploadEmployeeFile } from '@/composables/useUpload';
vi.mock('@/composables/useUpload', () => ({ uploadEmployeeFile: vi.fn().mockResolvedValue({ attachmentRefId: '123' }) }));
vi.mock('@/stores/session', () => ({ useSessionStore: () => ({ user: { userId: 'user' } }) }));
afterEach(() => vi.unstubAllGlobals());
it('恢复上传复用原幂等标识、文件正文和关联任务', async () => {
  vi.stubGlobal('File', class { name: string; constructor(_bytes: unknown, name: string) { this.name = name; } });
  vi.stubGlobal('window', { workforceDesktop: { cacheContext: async () => 'scope', readUpload: async () => ({ id: 'upload1', fileName: 'a.txt', mimeType: 'text/plain', bytes: [1, 2], ownerType: 'PERSONAL_FILE', taskId: '99' }) } });
  await retryUpload('upload1');
  expect(uploadEmployeeFile).toHaveBeenCalledWith(expect.objectContaining({ transferId: 'upload1', taskId: '99', file: expect.objectContaining({ name: 'a.txt' }) }));
});
it('暂停上传后复用同一标识重试，进度来自上传事件', async () => {
  vi.stubGlobal('window', {}); await refreshTransfers();
  vi.mocked(uploadEmployeeFile).mockImplementationOnce(async request => new Promise((_resolve, reject) => request.signal!.addEventListener('abort', () => reject(new DOMException('暂停', 'AbortError')))));
  const file = { name: 'a.txt', type: 'text/plain', size: 12 } as File;
  const pending = startDriveUpload(file, '9007199254740993');
  await vi.waitFor(() => expect(transferRecords.value[0]?.status).toBe('pending'));
  const row = transferRecords.value[0]; const id = row.id;
  await controlTransfer(row, 'pause'); await pending; expect(row.status).toBe('paused');
  vi.mocked(uploadEmployeeFile).mockImplementationOnce(async request => { request.onProgress?.(12); return { attachmentRefId: '123' }; });
  await controlTransfer(row, 'resume');
  expect(row.status).toBe('done'); expect(row.received).toBe(12);
  expect(uploadEmployeeFile).toHaveBeenLastCalledWith(expect.objectContaining({ transferId: id, folderId: '9007199254740993', stage: true }));
});
it('轮询不能移除尚在本机暂存的上传，取消后不残留记录', async () => {
  vi.stubGlobal('window', { workforceDesktop: { cacheContext: async () => 'scope-new', uploads: async () => [], downloads: async () => [], discardUpload: vi.fn().mockResolvedValue(undefined) } });
  await refreshTransfers();
  vi.mocked(uploadEmployeeFile).mockImplementationOnce(async request => new Promise((_resolve, reject) => request.signal!.addEventListener('abort', () => reject(new DOMException('取消', 'AbortError')))));
  const pending = startDriveUpload({ name: 'b.txt', type: 'text/plain', size: 10 } as File, null);
  await vi.waitFor(() => expect(transferRecords.value).toHaveLength(1));
  await refreshTransfers(); const row = transferRecords.value[0]; expect(row.fileName).toBe('b.txt');
  await controlTransfer(row, 'cancel'); await pending; expect(transferRecords.value).toHaveLength(0);
  expect(window.workforceDesktop!.discardUpload).toHaveBeenCalledWith('scope-new', row.id);
});
