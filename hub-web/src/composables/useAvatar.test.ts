import { createPinia, setActivePinia } from 'pinia';
import { effectScope, nextTick, ref, type EffectScope } from 'vue';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useSessionStore } from '@/stores/session';
import { useAvatar } from './useAvatar';

const { ticket, media } = vi.hoisted(() => ({ ticket: vi.fn(), media: vi.fn() }));
vi.mock('@/api', () => ({
  fileApi: { createDownloadTicket: ticket, downloadUrl: (id: string) => `/avatar/${id}` },
}));
vi.mock('@/stores/im', () => ({ useImStore: vi.fn() }));

let scope: EffectScope;
beforeEach(() => {
  vi.resetAllMocks();
  setActivePinia(createPinia());
  useSessionStore().user = { userId: '1', loginName: 'a', displayName: '甲' };
  scope = effectScope();
  vi.stubGlobal('window', { workforceDesktop: { cacheContext: async () => 'account', media } });
  ticket.mockImplementation(async id => ({ ticketNo: String(id) }));
  media.mockImplementation(async (_, key, url) => url ? `data:${key}` : null);
});
afterEach(() => {
  scope.stop();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('列表、标题和消息共享同一头像，保留大整数附件 ID', async () => {
  const id = '9007199254740993';
  const images = scope.run(() => [useAvatar(() => id), useAvatar(() => id), useAvatar(() => id)])!;
  await vi.waitFor(() => expect(images.map(image => image.value)).toEqual(Array(3).fill(`data:avatar:${id}`)));
  expect(ticket).toHaveBeenCalledTimes(1);
  expect(ticket).toHaveBeenCalledWith(id, 'INLINE');
  expect(media).toHaveBeenLastCalledWith('account', `avatar:${id}`, `/avatar/${id}`);
});

it('没有头像时不请求，命中桌面缓存时不换票，移除头像恢复默认图标', async () => {
  const id = ref<number | null>(null);
  media.mockResolvedValue('data:cached');
  const image = scope.run(() => useAvatar(() => id.value))!;
  expect(media).not.toHaveBeenCalled();
  id.value = 3;
  await vi.waitFor(() => expect(image.value).toBe('data:cached'));
  expect(ticket).not.toHaveBeenCalled();
  id.value = null;
  await nextTick();
  expect(image.value).toBe('');
});

it('更换头像后忽略迟到的旧图，切换账号后不能复用上个账号的缓存', async () => {
  let finish!: (url: string) => void;
  media.mockReturnValueOnce(new Promise<string>(resolve => { finish = resolve; }));
  const id = ref(3);
  const image = scope.run(() => useAvatar(() => id.value))!;
  await vi.waitFor(() => expect(media).toHaveBeenCalledTimes(1));
  id.value = 4;
  await vi.waitFor(() => expect(image.value).toBe('data:avatar:4'));
  finish('data:old');
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(image.value).toBe('data:avatar:4');
  media.mockResolvedValueOnce('data:second');
  useSessionStore().user = { userId: '2', loginName: 'b', displayName: '乙' };
  await vi.waitFor(() => expect(image.value).toBe('data:second'));
});

it('暂时失败的头像可在再次展示时重新加载', async () => {
  ticket.mockRejectedValueOnce(new Error('offline'));
  const id = ref<number | null>(3);
  const image = scope.run(() => useAvatar(() => id.value))!;
  await vi.waitFor(() => expect(ticket).toHaveBeenCalledTimes(1));
  expect(image.value).toBe('');
  id.value = null;
  await nextTick();
  id.value = 3;
  await vi.waitFor(() => expect(image.value).toBe('data:avatar:3'));
});

it('浏览器只下载一次，最后一个头像卸载后释放临时地址', async () => {
  vi.stubGlobal('window', {});
  const fetchImage = vi.fn(async () => new Response(new Blob(['image'])));
  vi.stubGlobal('fetch', fetchImage);
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:avatar');
  const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  const id = ref<number | null>(3);
  const images = scope.run(() => [useAvatar(() => id.value), useAvatar(() => '3')])!;
  await vi.waitFor(() => expect(images.map(image => image.value)).toEqual(['blob:avatar', 'blob:avatar']));
  expect(fetchImage).toHaveBeenCalledTimes(1);
  id.value = null;
  await nextTick();
  expect(revoke).not.toHaveBeenCalled();
  scope.stop();
  await nextTick();
  expect(revoke).toHaveBeenCalledWith('blob:avatar');
});
