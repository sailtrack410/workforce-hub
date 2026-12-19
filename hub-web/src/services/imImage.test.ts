import { beforeEach, expect, it, vi } from 'vitest';
import { fetchImImageUrl, imImageCacheKey, prefetchMessageImageThumbs } from './imImage';

const { ticket, media } = vi.hoisted(() => ({ ticket: vi.fn(), media: vi.fn() }));
vi.mock('@/api', () => ({
  imApi: {
    createMessageAttachmentDownloadTicket: ticket,
    attachmentDownloadUrl: (ticketNo: string) => `/ticket/${ticketNo}`,
  },
}));
vi.mock('@/services/media', () => ({ localMedia: media }));

const image = { conversationId: '1', messageId: '2', attachmentRefId: '3' };
beforeEach(() => { ticket.mockReset(); media.mockReset(); });

it('原图不经过大小受限的媒体缓存，也不重复使用票据', async () => {
  media.mockResolvedValue(null);
  ticket.mockResolvedValueOnce({ ticketNo: 'A' }).mockResolvedValueOnce({ ticketNo: 'B' });
  expect(await fetchImImageUrl(image, 'ORIGINAL')).toBe('/ticket/A');
  expect(await fetchImImageUrl(image, 'ORIGINAL')).toBe('/ticket/B');
  expect(media.mock.calls).toEqual([['im:1:2:3'], ['im:1:2:3']]);
});

it('缩略图缓存下载失败后换新票据再回退', async () => {
  media.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
  ticket.mockResolvedValueOnce({ ticketNo: 'A' }).mockResolvedValueOnce({ ticketNo: 'B' });
  expect(await fetchImImageUrl(image, 'THUMB')).toBe('/ticket/B');
  expect(media).toHaveBeenLastCalledWith('im:1:2:3:THUMB', '/ticket/A');
  expect(ticket).toHaveBeenCalledTimes(2);
});

it('预览图命中独立缓存时不用换票', async () => {
  media.mockResolvedValueOnce('data:image/png;base64,AAA');
  expect(await fetchImImageUrl(image, 'PREVIEW')).toBe('data:image/png;base64,AAA');
  expect(media).toHaveBeenCalledWith('im:1:2:3:PREVIEW');
  expect(ticket).not.toHaveBeenCalled();
});

it('缓存键按档位区分，原图沿用旧键', () => {
  expect(imImageCacheKey(image, 'THUMB')).toBe('im:1:2:3:THUMB');
  expect(imImageCacheKey(image, 'PREVIEW')).toBe('im:1:2:3:PREVIEW');
  expect(imImageCacheKey(image, 'ORIGINAL')).toBe('im:1:2:3');
  expect(imImageCacheKey(image)).toBe('im:1:2:3');
});

it('命中本机缓存时不再换票', async () => {
  media.mockResolvedValueOnce('data:image/png;base64,AAA');
  await expect(fetchImImageUrl(image, 'THUMB')).resolves.toBe('data:image/png;base64,AAA');
  expect(media).toHaveBeenCalledWith('im:1:2:3:THUMB');
  expect(ticket).not.toHaveBeenCalled();
});

it('未命中缓存时按档位换票并写入本机缓存，下载失败时回退地址', async () => {
  media.mockResolvedValueOnce(null).mockResolvedValueOnce('data:image/png;base64,BBB');
  ticket.mockResolvedValueOnce({ ticketNo: 'DL1', downloadUrl: '/ticket/DL1' });
  await expect(fetchImImageUrl(image, 'PREVIEW')).resolves.toBe('data:image/png;base64,BBB');
  expect(ticket).toHaveBeenCalledWith('1', '2', '3', 'INLINE', 'PREVIEW');
  expect(media).toHaveBeenLastCalledWith('im:1:2:3:PREVIEW', '/ticket/DL1');

  media.mockReset().mockResolvedValueOnce(null).mockResolvedValueOnce(null);
  ticket.mockResolvedValueOnce({ ticketNo: 'DL2' });
  await expect(fetchImImageUrl(image, 'ORIGINAL')).resolves.toBe('/ticket/DL2');
  expect(ticket).toHaveBeenLastCalledWith('1', '2', '3', 'INLINE', 'ORIGINAL');
});

it('收到图片消息时只预取图片缩略图，忽略非图片附件', async () => {
  media.mockResolvedValueOnce(null).mockResolvedValueOnce('data:image/png;base64,AAA');
  ticket.mockResolvedValue({ ticketNo: 'DL3' });
  prefetchMessageImageThumbs({
    conversationId: '1', messageId: '2',
    attachments: [
      { attachmentRefId: '3', mimeType: 'image/png' },
      { attachmentRefId: '4', mimeType: 'application/pdf' },
    ],
  });
  await vi.waitFor(() => expect(ticket).toHaveBeenCalled());
  expect(ticket).toHaveBeenCalledTimes(1);
  expect(ticket).toHaveBeenCalledWith('1', '2', '3', 'INLINE', 'THUMB');
});
