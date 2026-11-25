// hub-web 上传工具：申请票据 → PUT 对象存储 → 确认上传
import { fileApi, teamTaskApi, orgApi } from '@/api';
import { currentContext } from '@/services/localData';
import type { EntityId, ImMessageResponse, OrgUserDetailResponse } from '@/api/types';
import { durableRequest } from '@/services/sync';
import { useSessionStore } from '@/stores/session';

async function sha256Hex(file: File): Promise<string> {
  const buffer = await file.arrayBuffer();
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function putObject(ticket: Awaited<ReturnType<typeof fileApi.createUploadTicket>>, file: File, signal?: AbortSignal, onProgress?: (bytes: number) => void): Promise<void> {
  const headers: Record<string, string> = { ...(ticket.headers ?? {}) };
  if (!headers['Content-Type'] && !headers['content-type']) {
    headers['Content-Type'] = file.type || 'application/octet-stream';
  }
  let response: Response;
  if (onProgress && (/^https?:\/\//i.test(ticket.uploadUrl!) || !window.workforceDesktop)) {
    await new Promise<void>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      const remote = /^https?:\/\//i.test(ticket.uploadUrl!);
      xhr.open('PUT', remote ? ticket.uploadUrl! : '/__employee-local-upload');
      if (!remote) { xhr.withCredentials = true; xhr.setRequestHeader('X-Upload-Path', ticket.uploadUrl!); }
      for (const [key, value] of Object.entries(headers)) xhr.setRequestHeader(key, value);
      const abort = () => xhr.abort();
      xhr.upload.onprogress = event => onProgress(event.loaded);
      const finish = (error?: Error) => { signal?.removeEventListener('abort', abort); error ? reject(error) : resolve(); };
      xhr.onload = () => finish(xhr.status >= 200 && xhr.status < 300 ? undefined : new Error('文件上传失败'));
      xhr.onerror = () => finish(new Error('网络连接中断'));
      xhr.onabort = () => finish(new DOMException('上传已暂停', 'AbortError'));
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) { finish(signal.reason); return; }
      xhr.send(file);
    });
    return;
  } else if (/^https?:\/\//i.test(ticket.uploadUrl!)) {
    response = await fetch(ticket.uploadUrl!, { method: 'PUT', headers, body: file, signal });
  } else {
    if (window.workforceDesktop) {
      // LOCAL 文件由 Electron 写入票据指定目录，再由服务端确认大小与哈希。
      await window.workforceDesktop.writeLocalUpload(ticket.uploadUrl!, Array.from(new Uint8Array(await file.arrayBuffer())));
      response = Response.json({ ok: true });
    } else {
      response = await fetch('/__employee-local-upload', {
        method: 'PUT',
        credentials: 'include',
        headers: { ...headers, 'X-Upload-Path': ticket.uploadUrl! },
        body: file,
      });
    }
  }
  if (!response.ok) {
    throw new Error(await response.text().catch(() => '') || '文件上传失败');
  }
  onProgress?.(file.size);
}

// 通用员工端上传（云空间/IM 共用流程）
export async function uploadEmployeeFile(request: {
  file: File;
  ownerType: string;
  ownerId?: EntityId | null;
  folderId?: EntityId | null;
  transferId?: string;
  taskId?: string;
  conversationId?: string;
  stage?: boolean;
  signal?: AbortSignal;
  onProgress?: (bytes: number) => void;
}): Promise<{ attachmentRefId: EntityId; message?: ImMessageResponse; profile?: OrgUserDetailResponse }> {
  const context = await currentContext();
  const user = useSessionStore().user;
  const transferId = request.transferId || crypto.randomUUID();
  if (context && (!request.transferId || request.stage)) {
    await window.workforceDesktop!.stageUpload(context, transferId, [...new Uint8Array(await request.file.arrayBuffer())], {
      id: transferId, fileName: request.file.name, mimeType: request.file.type, fileSize: request.file.size,
      ownerType: request.ownerType, ownerId: request.ownerId, folderId: request.folderId, taskId: request.taskId, conversationId: request.conversationId,
    });
  }
  try {
    request.signal?.throwIfAborted();
    const result = await performUpload(request, transferId);
    if (useSessionStore().user !== user || await currentContext() !== context) throw new Error('登录状态已变化');
    const profile = request.ownerType === 'USER_AVATAR' ? await orgApi.updateProfile({ avatarAttachmentRefId: result.attachmentRefId }) : undefined;
    if (request.taskId) await teamTaskApi.attach(request.taskId, result.attachmentRefId);
    let message: ImMessageResponse | undefined;
    if (request.conversationId) {
      const snapshot: ImMessageResponse = { messageId: `local-file-${transferId}`, conversationId: request.conversationId, seqNo: Date.now(), senderId: useSessionStore().user?.userId, senderType: 'USER', messageType: 'FILE', status: 'PENDING', sentAt: new Date().toISOString(), attachments: [{ attachmentRefId: result.attachmentRefId, displayName: request.file.name, fileSize: request.file.size, mimeType: request.file.type }] };
      const sent = await durableRequest<ImMessageResponse>({ id: `file:${transferId}`, method: 'POST', path: `/api/employee/im/conversations/${request.conversationId}/messages`, body: { messageType: 'FILE', attachmentRefIds: [result.attachmentRefId], clientMessageId: `file:${transferId}` }, snapshot });
      message = sent.queued ? snapshot : sent.value;
    }
    if (context) await window.workforceDesktop!.uploadStatus(context, transferId, 'done');
    return { ...result, message, profile };
  } catch (error) {
    if (context) await window.workforceDesktop!.uploadStatus(context, transferId, request.signal?.aborted ? 'paused' : 'failed').catch(() => undefined);
    throw error;
  }
}
async function performUpload(request: { file: File; ownerType: string; ownerId?: EntityId | null; folderId?: EntityId | null; signal?: AbortSignal; onProgress?: (bytes: number) => void }, clientRequestId: string): Promise<{ attachmentRefId: EntityId }> {
  const { file, ownerType, ownerId = null, folderId = null } = request;
  const contentSha256 = await sha256Hex(file);
  request.signal?.throwIfAborted();
  const ticket = await fileApi.createUploadTicket({
    ownerType,
    ownerId,
    folderId,
    fileName: file.name,
    mimeType: file.type || 'application/octet-stream',
    fileSize: file.size,
    contentSha256,
    clientRequestId,
  });

  request.signal?.throwIfAborted();

  // 秒传命中
  if (ticket.deduplicated && ticket.attachmentRefId) {
    return { attachmentRefId: ticket.attachmentRefId };
  }
  if (!ticket.uploadTicketId || !ticket.objectKey || !ticket.uploadUrl) {
    throw new Error('上传地址不可用');
  }

  await putObject(ticket, file, request.signal, request.onProgress);
  request.signal?.throwIfAborted();

  const confirmed = await fileApi.confirmUpload({
    uploadTicketId: ticket.uploadTicketId,
    objectKey: ticket.objectKey,
    contentSha256,
    fileSize: file.size,
    ownerType,
    ownerId,
    displayName: file.name,
  });
  return { attachmentRefId: confirmed.attachmentRefId };
}

export async function uploadImAttachment(file: File, conversationId?: string): Promise<{ attachmentRefId: EntityId; message?: ImMessageResponse }> {
  return uploadEmployeeFile({ file, ownerType: 'IM_MESSAGE_PENDING', conversationId });
}
