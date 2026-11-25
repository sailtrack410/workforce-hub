import { afterEach, expect, it, vi } from 'vitest';
import { File } from 'node:buffer';
import { fileApi, orgApi } from '@/api';
import { durableRequest } from '@/services/sync';
import { uploadEmployeeFile } from './useUpload';
const { session } = vi.hoisted(() => ({ session: { user: { userId: '123' } } }));
vi.mock('@/api', () => ({ fileApi: { createUploadTicket: vi.fn(), confirmUpload: vi.fn() }, teamTaskApi: { attach: vi.fn() }, orgApi: { updateProfile: vi.fn() } }));
vi.mock('@/services/sync', () => ({ durableRequest: vi.fn() }));
vi.mock('@/stores/session', () => ({ useSessionStore: () => session }));
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });
it('头像附件确认后绑定个人资料，绑定失败保留暂存，重试复用上传标识', async () => {
  const stageUpload = vi.fn().mockResolvedValue(undefined), uploadStatus = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('window', { workforceDesktop: { cacheContext: async () => 'account', stageUpload, uploadStatus } });
  vi.mocked(fileApi.createUploadTicket).mockResolvedValue({ deduplicated: true, attachmentRefId: '9007199254740993' } as never);
  vi.mocked(orgApi.updateProfile).mockRejectedValueOnce(new TypeError('offline')).mockResolvedValueOnce({ avatarAttachmentRefId: '9007199254740993' });
  const file = new File(['avatar-fixture'], 'avatar.png', { type: 'image/png' }) as unknown as globalThis.File;
  await expect(uploadEmployeeFile({ file, ownerType: 'USER_AVATAR' })).rejects.toThrow('offline');
  const id = stageUpload.mock.calls[0][1];
  expect(uploadStatus).toHaveBeenLastCalledWith('account', id, 'failed');
  const result = await uploadEmployeeFile({ file, ownerType: 'USER_AVATAR', transferId: id });
  expect(result.profile?.avatarAttachmentRefId).toBe('9007199254740993');
  expect(orgApi.updateProfile).toHaveBeenCalledWith({ avatarAttachmentRefId: '9007199254740993' });
  expect(vi.mocked(fileApi.createUploadTicket).mock.calls.map(call => call[0].clientRequestId)).toEqual([id, id]);
  expect(uploadStatus).toHaveBeenLastCalledWith('account', id, 'done');
});
it('断网上传先暂存，重试复用同一标识，确认成功后释放暂存', async () => {
  const stageUpload = vi.fn().mockResolvedValue(undefined), uploadStatus = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('window', { workforceDesktop: { cacheContext: async () => 'account', stageUpload, uploadStatus } });
  vi.mocked(fileApi.createUploadTicket).mockRejectedValueOnce(new TypeError('offline')).mockResolvedValue({ deduplicated: true, attachmentRefId: '999' } as never);
  const file = new File(['fixture'], 'a.txt', { type: 'text/plain' }) as unknown as globalThis.File;
  await expect(uploadEmployeeFile({ file, ownerType: 'PERSONAL_FILE' })).rejects.toThrow('offline');
  const id = stageUpload.mock.calls[0][1];
  expect(uploadStatus).toHaveBeenCalledWith('account', id, 'failed');
  await uploadEmployeeFile({ file, ownerType: 'PERSONAL_FILE', transferId: id });
  expect(stageUpload).toHaveBeenCalledTimes(1);
  expect(vi.mocked(fileApi.createUploadTicket).mock.calls.map(call => call[0].clientRequestId)).toEqual([id, id]);
  expect(uploadStatus).toHaveBeenLastCalledWith('account', id, 'done');
});
it('恢复会话上传后使用原标识将文件消息写入持久队列', async () => {
  vi.stubGlobal('window', { workforceDesktop: { cacheContext: async () => 'account', uploadStatus: vi.fn().mockResolvedValue(undefined) } });
  vi.mocked(fileApi.createUploadTicket).mockResolvedValue({ deduplicated: true, attachmentRefId: '999' } as never);
  vi.mocked(durableRequest).mockResolvedValue({ queued: true });
  const file = new File(['fixture'], 'a.txt', { type: 'text/plain' }) as unknown as globalThis.File;
  const result = await uploadEmployeeFile({ file, ownerType: 'IM_MESSAGE_PENDING', transferId: 'original', conversationId: '456' });
  expect(durableRequest).toHaveBeenCalledWith(expect.objectContaining({ id: 'file:original', path: '/api/employee/im/conversations/456/messages', body: { messageType: 'FILE', attachmentRefIds: ['999'], clientMessageId: 'file:original' } }));
  expect(result.message?.status).toBe('PENDING');
  expect(result.message?.attachments?.[0].displayName).toBe('a.txt');
});
it('已暂停上传保留暂存和幂等标识，不申请票据或确认文件', async () => {
  const uploadStatus = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('window', { workforceDesktop: { cacheContext: async () => 'account', uploadStatus } });
  const signal = AbortSignal.abort(new DOMException('暂停', 'AbortError'));
  const file = new File(['fixture'], 'a.txt') as unknown as globalThis.File;
  await expect(uploadEmployeeFile({ file, ownerType: 'PERSONAL_FILE', transferId: 'original', signal })).rejects.toThrow('暂停');
  expect(fileApi.createUploadTicket).not.toHaveBeenCalled(); expect(fileApi.confirmUpload).not.toHaveBeenCalled();
  expect(uploadStatus).toHaveBeenCalledWith('account', 'original', 'paused');
});
it('浏览器上传按实际已发送字节报告进度，完成后确认附件', async () => {
  vi.stubGlobal('window', {});
  const progress = vi.fn();
  vi.mocked(fileApi.createUploadTicket).mockResolvedValue({ uploadTicketId: 'ticket', objectKey: 'key', uploadUrl: 'https://storage.test/upload' } as never);
  vi.mocked(fileApi.confirmUpload).mockResolvedValue({ attachmentRefId: '123' } as never);
  vi.stubGlobal('XMLHttpRequest', class {
    upload: { onprogress?: Function } = {}; status = 200; onload?: Function;
    open() {} setRequestHeader() {}
    send() { this.upload.onprogress?.({ loaded: 3 }); this.onload?.(); }
  });
  const file = new File(['abc'], 'a.txt') as unknown as globalThis.File;
  await uploadEmployeeFile({ file, ownerType: 'PERSONAL_FILE', onProgress: progress });
  expect(progress).toHaveBeenCalledWith(3); expect(fileApi.confirmUpload).toHaveBeenCalledWith(expect.objectContaining({ fileSize: 3 }));
});
