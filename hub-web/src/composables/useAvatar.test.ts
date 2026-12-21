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
  await vi.waitFor(() => expect(images.map(image => image.value)).toEqual(Array(3).fill(`data:avatar:${id}:THUMB`)));
  expect(ticket).toHaveBeenCalledTimes(1);
  expect(ticket).toHaveBeenCalledWith(id, 'INLINE', 'THUMB');
  expect(media).toHaveBeenLastCalledWith('account', `avatar:${id}:THUMB`, `/avatar/${id}`, true);
});

it('没有头像时不请求，命中桌面缓存时不换票，移除头像恢复默认图标', async () => {
  const id = ref<number | null>(null);
  media.mockResolvedValue('data:cached');
  const image = scope.run(() => useAvatar(() => id.value))!;
  expect(media).not.toHaveBeenCalled();
  id.value = 3;
  await vi.waitFor(() => expect(image.value).toBe('data:cached'));
  expect(media.mock.calls).toEqual([['account', 'avatar:3:THUMB']]);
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
  await vi.waitFor(() => expect(image.value).toBe('data:avatar:4:THUMB'));
  finish('data:old');
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(image.value).toBe('data:avatar:4:THUMB');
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
  await vi.waitFor(() => expect(image.value).toBe('data:avatar:3:THUMB'));
});

it('旧版同账号的头像缓存仍能离线显示，不重新换票', async () => {
  media.mockImplementation(async (_, key) => key === 'avatar:3' ? 'data:legacy' : null);
  const image = scope.run(() => useAvatar(() => 3))!;
  await vi.waitFor(() => expect(image.value).toBe('data:legacy'));
  expect(media.mock.calls).toEqual([['account', 'avatar:3:THUMB'], ['account', 'avatar:3']]);
  expect(ticket).not.toHaveBeenCalled();
});

it('桌面缩略图下载 404 时多个使用方共享一次原图回退，两张票据及缓存键相互独立', async () => {
  ticket.mockResolvedValueOnce({ ticketNo: 'thumb' }).mockResolvedValueOnce({ ticketNo: 'original' });
  media.mockImplementation(async (_, key, url, reportMissing) => {
    if (!url) return null;
    if (url === '/avatar/thumb') return reportMissing ? 404 : null;
    return 'data:' + key;
  });
  const images = scope.run(() => [useAvatar(() => 3), useAvatar(() => '3')])!;
  await vi.waitFor(() => expect(images.map(i => i.value)).toEqual(['data:avatar:3', 'data:avatar:3']));
  expect(ticket.mock.calls).toEqual([[3, 'INLINE', 'THUMB'], [3, 'INLINE']]);
  expect(media.mock.calls.filter(call => call[2])).toEqual([
    ['account', 'avatar:3:THUMB', '/avatar/thumb', true],
    ['account', 'avatar:3', '/avatar/original'],
  ]);
});

it('桌面下载返回空值或申请票据失败不降级', async () => {
  media.mockResolvedValue(null);
  const id = ref(3);
  const image = scope.run(() => useAvatar(() => id.value))!;
  await vi.waitFor(() => expect(media.mock.calls.some(call => call[2])).toBe(true));
  ticket.mockRejectedValueOnce({ status: 404 });
  id.value = 4;
  await vi.waitFor(() => expect(ticket).toHaveBeenCalledTimes(2));
  expect(ticket.mock.calls).toEqual([[3, 'INLINE', 'THUMB'], [4, 'INLINE', 'THUMB']]);
  expect(image.value).toBe('');
});

it.each(['换账号', '卸载'])('%s 后旧缩略图迟到的 404 不再为旧头像换票', async (action) => {
  let finish!: () => void;
  media.mockImplementation(async (_, key, url, reportMissing) => {
    if (!url) return null;
    if (!key.startsWith('avatar:3')) return 'data:new';
    await new Promise<void>(resolve => { finish = resolve; });
    return reportMissing ? 404 : null;
  });
  const id = ref(3);
  const image = scope.run(() => useAvatar(() => id.value))!;
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
  if (action === '换账号') {
    useSessionStore().user = { userId: '2', loginName: 'b', displayName: '乙' };
    id.value = 4;
    await vi.waitFor(() => expect(image.value).toBe('data:new'));
  } else scope.stop();
  finish();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(ticket.mock.calls.filter(call => call[0] === 3)).toEqual([[3, 'INLINE', 'THUMB']]);
  if (action === '换账号') expect(image.value).toBe('data:new');
});

it('浏览器下载 404 只使用一张新票回退，原图也缺失时停止', async () => {
  vi.stubGlobal('window', {});
  ticket.mockResolvedValueOnce({ ticketNo: 'thumb' }).mockResolvedValueOnce({ ticketNo: 'original' });
  const download = vi.fn(async () => new Response(null, { status: 404 }));
  vi.stubGlobal('fetch', download);
  const avatar = scope.run(() => useAvatar(() => 3))!;
  await vi.waitFor(() => expect(download).toHaveBeenCalledTimes(2));
  expect(download).toHaveBeenNthCalledWith(1, '/avatar/thumb', { credentials: 'same-origin' });
  expect(download).toHaveBeenNthCalledWith(2, '/avatar/original', { credentials: 'same-origin' });
  expect(ticket.mock.calls).toEqual([[3, 'INLINE', 'THUMB'], [3, 'INLINE']]);
  expect(avatar.value).toBe('');
});

it.each([401, 403, 410, 503])('浏览器遇到 %i 不回退原图', async status => {
  vi.stubGlobal('window', {});
  const download = vi.fn(async () => new Response(null, { status }));
  vi.stubGlobal('fetch', download);
  const avatar = scope.run(() => useAvatar(() => 3))!;
  await vi.waitFor(() => expect(download).toHaveBeenCalledTimes(1));
  expect(ticket.mock.calls).toEqual([[3, 'INLINE', 'THUMB']]);
  expect(avatar.value).toBe('');
});

it.each([200, 404])('浏览器缩略图返回 %i 时共享下载结果，最后一个头像卸载后释放临时地址', async status => {
  vi.stubGlobal('window', {});
  ticket.mockResolvedValueOnce({ ticketNo: 'thumb' }).mockResolvedValueOnce({ ticketNo: 'original' });
  const fetchImage = vi.fn(async () => new Response(new Blob(['image'])));
  if (status === 404) fetchImage.mockResolvedValueOnce(new Response(null, { status }));
  vi.stubGlobal('fetch', fetchImage);
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:avatar');
  const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  const id = ref<number | null>(3);
  const images = scope.run(() => [useAvatar(() => id.value), useAvatar(() => '3')])!;
  await vi.waitFor(() => expect(images.map(image => image.value)).toEqual(['blob:avatar', 'blob:avatar']));
  const calls = status === 404 ? [[3, 'INLINE', 'THUMB'], [3, 'INLINE']] : [[3, 'INLINE', 'THUMB']];
  expect(ticket.mock.calls).toEqual(calls);
  expect(fetchImage).toHaveBeenCalledTimes(calls.length);
  if (status === 404) expect(fetchImage).toHaveBeenLastCalledWith('/avatar/original', { credentials: 'same-origin' });
  expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
  id.value = null;
  await nextTick();
  expect(revoke).not.toHaveBeenCalled();
  scope.stop();
  await nextTick();
  expect(revoke).toHaveBeenCalledTimes(1);
  expect(revoke).toHaveBeenCalledWith('blob:avatar');
});
