import { beforeEach, expect, it, vi } from 'vitest';
import { fetchImImageUrl } from './imImage';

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
