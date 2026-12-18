import { imApi } from '@/api';
import type { EntityId, ImageVariant } from '@/api/types';
import { localMedia } from '@/services/media';

export interface ImImageRef {
  conversationId: EntityId;
  messageId: EntityId;
  attachmentRefId: EntityId;
}

export function imImageCacheKey(ref: ImImageRef, variant?: ImageVariant) {
  const base = `im:${ref.conversationId}:${ref.messageId}:${String(ref.attachmentRefId)}`;
  return variant && variant !== 'ORIGINAL' ? `${base}:${variant}` : base;
}

export async function requestImAttachmentUrl(ref: ImImageRef, variant?: ImageVariant) {
  const ticket = await imApi.createMessageAttachmentDownloadTicket(
    ref.conversationId, ref.messageId, ref.attachmentRefId, 'INLINE', variant);
  return ticket.downloadUrl || ticket.url || imApi.attachmentDownloadUrl(ticket.ticketNo);
}

export async function fetchImImageUrl(ref: ImImageRef, variant?: ImageVariant) {
  const key = imImageCacheKey(ref, variant);
  const cached = await localMedia(key).catch(() => null);
  if (cached) return cached;
  const remote = await requestImAttachmentUrl(ref, variant);
  // 原图和视频直接交给浏览器，避免经过桌面媒体缓存的大小限制。
  if (!variant || variant === 'ORIGINAL') return remote;
  const loaded = await localMedia(key, remote).catch(() => null);
  // 桌面缓存尝试可能已用掉单次票据，不能把同一地址交给图片元素。
  return loaded || requestImAttachmentUrl(ref, variant);
}
