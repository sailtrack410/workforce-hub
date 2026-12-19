import { beforeEach, expect, it, vi } from 'vitest';
import { useImageViewerPreview } from './useImageViewerPreview';

const { fetchImage, requestTicket } = vi.hoisted(() => ({ fetchImage: vi.fn(), requestTicket: vi.fn() }));
vi.mock('@/services/imImage', () => ({ fetchImImageUrl: fetchImage, requestImAttachmentUrl: requestTicket }));
const image = { conversationId: '1', messageId: '2', attachmentRefId: '3' };
beforeEach(() => { fetchImage.mockReset(); requestTicket.mockReset(); });

it('预览换票失败可重试，重试仅申请新的预览票', async () => {
  fetchImage.mockRejectedValueOnce(new Error('暂不可用'));
  requestTicket.mockResolvedValueOnce('/ticket/new-preview');
  const viewer = useImageViewerPreview();
  await viewer.loadPreview(image);
  expect(viewer.previewFailed.value).toBe(true);
  expect(viewer.previewUrl.value).toBe('');
  await viewer.loadPreview(image, true);
  expect(viewer.previewFailed.value).toBe(false);
  expect(viewer.previewUrl.value).toBe('/ticket/new-preview');
  expect(fetchImage.mock.calls).toEqual([[image, 'PREVIEW']]);
  expect(requestTicket.mock.calls).toEqual([[image, 'PREVIEW']]);
});

it('显示失败标记可重试，切图不接受上一张预览迟到的结果', async () => {
  const viewer = useImageViewerPreview();
  viewer.rejectPreview();
  expect(viewer.previewFailed.value).toBe(true);
  let complete!: (url: string) => void;
  requestTicket.mockImplementationOnce(() => new Promise<string>((resolve) => { complete = resolve; }));
  const previous = viewer.loadPreview(image, true);
  viewer.resetPreview();
  fetchImage.mockResolvedValueOnce('/ticket/next');
  await viewer.loadPreview({ ...image, attachmentRefId: '4' });
  complete('/ticket/previous');
  await previous;
  expect(viewer.previewUrl.value).toBe('/ticket/next');
  expect(viewer.previewFailed.value).toBe(false);
});
