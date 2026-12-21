import { ref, watch } from 'vue';
import { fileApi } from '@/api';
import type { CurrentUserResponse, EntityId } from '@/api/types';
import { currentContext } from '@/services/localData';
import { useSessionStore } from '@/stores/session';

// 同一账号下，列表、标题和多条消息共享一次加载。最后一处卸载后释放浏览器图片。
const avatars = new WeakMap<CurrentUserResponse, Map<string, { url: Promise<string>; users: number }>>();

async function loadAvatar(id: EntityId, isCurrent: () => boolean) {
  const context = await currentContext();
  const desktop = window.workforceDesktop;
  const key = `avatar:${id}`;
  const thumbKey = `${key}:THUMB`;
  if (desktop && context) {
    // 保留旧版原图缓存的离线可用性，和新缩略图分开存放。
    const cached = await desktop.media(context, thumbKey) || await desktop.media(context, key);
    if (cached) return cached;
  }

  // 历史头像可能还没有派生图；只有下载缩略图时的 404 才换新票回退一次。
  for (const thumb of [true, false]) {
    if (!isCurrent()) return '';
    const ticket = thumb
      ? await fileApi.createDownloadTicket(id, 'INLINE', 'THUMB')
      : await fileApi.createDownloadTicket(id, 'INLINE');
    if (!isCurrent()) return '';
    const url = fileApi.downloadUrl(ticket.ticketNo);
    if (desktop && context) {
      if (!thumb) return await desktop.media(context, key, url) || '';
      const result = await desktop.media(context, thumbKey, url, true);
      if (result === 404) continue;
      return result || '';
    }

    // 下载地址只能使用一次，浏览器端共享下载后的图片。
    const response = await fetch(url, { credentials: 'same-origin' });
    if (thumb && response.status === 404) continue;
    return response.ok ? URL.createObjectURL(await response.blob()) : '';
  }
  return '';
}

export function useAvatar(attachmentId: () => EntityId | null | undefined) {
  const session = useSessionStore();
  const image = ref('');
  watch([() => session.user, attachmentId], ([user, id], _, onCleanup) => {
    image.value = '';
    if (!user || !id) return;
    const key = String(id);
    let cache = avatars.get(user);
    if (!cache) {
      cache = new Map();
      avatars.set(user, cache);
    }
    let entry = cache.get(key);
    if (!entry) {
      const isCurrent = () => session.user === user && cache.get(key) === entry;
      entry = { url: loadAvatar(id, isCurrent).catch(() => ''), users: 0 };
      cache.set(key, entry);
    }
    entry.users++;
    let active = true;
    void entry.url.then(url => {
      if (active) image.value = url;
      if (!url && cache.get(key) === entry) cache.delete(key);
    });
    onCleanup(() => {
      active = false;
      if (--entry.users) return;
      if (cache.get(key) === entry) cache.delete(key);
      void entry.url.then(url => { if (url.startsWith('blob:')) URL.revokeObjectURL(url); });
    });
  }, { immediate: true });
  return image;
}
