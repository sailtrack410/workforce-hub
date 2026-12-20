import { ref, watch } from 'vue';
import { fileApi } from '@/api';
import type { CurrentUserResponse, EntityId } from '@/api/types';
import { currentContext } from '@/services/localData';
import { useSessionStore } from '@/stores/session';

// 同一账号下，列表、标题和多条消息共享一次加载。最后一处卸载后释放浏览器图片。
const avatars = new WeakMap<CurrentUserResponse, Map<string, { url: Promise<string>; users: number }>>();

async function loadAvatar(id: EntityId, user: CurrentUserResponse) {
  const session = useSessionStore();
  const context = await currentContext();
  const desktop = window.workforceDesktop;
  const key = `avatar:${id}`;
  if (desktop && context) {
    const cached = await desktop.media(context, key);
    if (cached) return cached;
  }
  if (session.user !== user) return '';
  const ticket = await fileApi.createDownloadTicket(id, 'INLINE');
  if (session.user !== user) return '';
  const url = fileApi.downloadUrl(ticket.ticketNo);
  if (desktop && context) return await desktop.media(context, key, url) || '';

  // 下载地址只能使用一次，浏览器端共享下载后的图片。
  const response = await fetch(url, { credentials: 'same-origin' });
  return response.ok ? URL.createObjectURL(await response.blob()) : '';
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
      entry = { url: loadAvatar(id, user).catch(() => ''), users: 0 };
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
