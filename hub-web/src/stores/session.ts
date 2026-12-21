// hub-web 会话与组织档案 store
import { defineStore } from 'pinia';
import { authApi, orgApi } from '@/api';
import type { CurrentUserResponse, EntityId, OrgUserDetailResponse, OrgUserSummaryResponse } from '@/api/types';
import { ApiError } from '@/api/http';
import { localStatus } from '@/services/localData';
import { useImStore } from '@/stores/im';

// 只限制旧缓存的重复校验；不新增定时器，由已有在线核验或页面入口触发。
const ORG_PROFILE_RECHECK_MS = 60_000;

// 视图层统一的联系人形态（选择器/提及/副标题使用）
export interface ContactView {
  id: string;
  userId: EntityId;
  name: string;
  originalName?: string;
  remarkName?: string | null;
  role?: string | null;
  department?: string | null;
  relation?: string | null;
  avatarAttachmentRefId?: EntityId | null;
  avatarUrl?: string;
}

export const useSessionStore = defineStore('hw-session', {
  state: () => ({
    user: null as CurrentUserResponse | null,
    profile: null as OrgUserDetailResponse | null,
    manager: null as OrgUserSummaryResponse | null,
    subordinates: [] as OrgUserSummaryResponse[],
    colleagues: [] as OrgUserSummaryResponse[],
    initialized: false,
    personalization: null as { displayName?: string } | null,
    orgProfileReady: false,
    orgProfilePromise: null as Promise<void> | null,
    orgProfileSeq: 0,
    orgProfileUserId: '',
    orgProfileFromCache: false,
    orgProfileRetryAfter: 0,
  }),
  getters: {
    isAuthenticated: (state) => state.user !== null,
    displayName: (state) => state.personalization?.displayName?.trim() || state.profile?.realName || state.user?.displayName || '',
    contacts(state): ContactView[] {
      const map = new Map<string, ContactView>();
      const push = (u: OrgUserSummaryResponse, relation: string) => {
        const key = String(u.userId);
        if (map.has(key)) return;
        map.set(key, {
          id: key,
          userId: u.userId,
          name: u.realName,
          originalName: u.realName,
          remarkName: null,
          role: u.positionName,
          department: u.primaryDeptName,
          relation,
          avatarAttachmentRefId: u.avatarAttachmentRefId,
        });
      };
      if (state.manager) push(state.manager, '领导');
      for (const u of state.subordinates) push(u, '下属');
      for (const u of state.colleagues) push(u, '同事');
      return [...map.values()];
    },
  },
  actions: {
    async loadCurrentUser() {
      try {
        this.user = await authApi.me();
        const account = await window.workforceDesktop?.bindCacheAccount?.();
        if (account && !account.offline && String(account.user.userId) === String(this.user.userId)) this.user = account.user;
        else if (account) await window.workforceDesktop?.logoutCache?.();
      } catch (error) {
        if (error instanceof TypeError || error instanceof ApiError && (error.status ?? 0) >= 500) {
          const cached = await window.workforceDesktop?.bindCacheAccount?.().catch(() => null);
          this.user = cached?.user ?? null; localStatus.offline = Boolean(cached?.offline);
        } else {
          this.user = null;
          await window.workforceDesktop?.logoutCache?.().catch(() => undefined);
        }
      } finally {
        this.initialized = true;
      }
    },
    async login(loginName: string, password: string, verification: { emailCode?: string; bindEmail?: string } = {}) {
      localStatus.suspended = true;
      try {
      const result = await authApi.login(loginName, password, verification);
      if (result.requiresEmailCode || result.requiresEmailBinding) return result;
      this.user = await authApi.me().catch(() => result);
      const account = await window.workforceDesktop?.bindCacheAccount?.();
      if (account && !account.offline && String(account.user.userId) === String(this.user.userId)) this.user = account.user;
      else if (account) await window.workforceDesktop?.logoutCache?.();
      this.profile = null;
      this.personalization = null;
      this.manager = null; this.subordinates = []; this.colleagues = [];
      this.orgProfileReady = false;
      this.orgProfilePromise = null;
      this.orgProfileUserId = '';
      this.orgProfileFromCache = false;
      this.orgProfileRetryAfter = 0;
      this.orgProfileSeq += 1;
      this.initialized = true;
      return result;
      } finally { localStatus.suspended = false; }
    },
    async logout() {
      localStatus.suspended = true;
      await authApi.logout().catch(() => undefined);
      await window.workforceDesktop?.logoutCache?.().catch(() => undefined);
      this.clearLocalSession();
    },
    clearLocalSession() {
      localStatus.suspended = true;
      useImStore().$reset();
      this.user = null;
      this.profile = null;
      this.personalization = null;
      this.manager = null; this.subordinates = []; this.colleagues = [];
      this.orgProfileReady = false;
      this.orgProfilePromise = null;
      this.orgProfileUserId = '';
      this.orgProfileFromCache = false;
      this.orgProfileRetryAfter = 0;
      this.orgProfileSeq += 1;
      Object.assign(localStatus, { offline: false, cachedAt: 0, pending: 0, conflicts: 0, error: '' });
    },
    ensureOrgProfile(reconnected = false) {
      if (!this.user) return Promise.resolve();
      const userId = String(this.user.userId);
      if (this.orgProfileReady && this.orgProfileUserId === userId) return Promise.resolve();
      if (this.orgProfilePromise && this.orgProfileUserId === userId) return this.orgProfilePromise;
      // 离线/局部缓存只供当前展示，不冒充已校验的在线资料；每次确认恢复联网可立即重验一次。
      if (this.orgProfileFromCache && this.orgProfileUserId === userId) {
        if (localStatus.offline || (!reconnected && Date.now() < this.orgProfileRetryAfter)) return Promise.resolve();
        this.orgProfileRetryAfter = Date.now() + ORG_PROFILE_RECHECK_MS;
      }
      return this.loadOrgProfile();
    },
    loadOrgProfile() {
      if (!this.user) return Promise.resolve();
      const user = this.user;
      const previous = this.profile;
      const previousManager = this.manager;
      const previousSubordinates = this.subordinates;
      const previousColleagues = this.colleagues;
      const previousPersonalization = this.personalization;
      const run = ++this.orgProfileSeq;
      const userId = String(user.userId);
      this.orgProfileReady = false;
      this.orgProfileFromCache = false;
      this.orgProfileUserId = userId;
      let failed = false;
      const cachedSources = { manager: false, subordinates: false, colleagues: false, preferences: false, profile: false };
      const trackSource = (name: keyof typeof cachedSources) => (cached: boolean) => { if (cached) cachedSources[name] = true; };
      const task = (async () => {
        const [manager, subordinates, colleagues, personalization] = await Promise.all([
          orgApi.manager(trackSource('manager')).catch(() => { failed = true; return null; }),
          orgApi.subordinates(trackSource('subordinates')).catch(() => { failed = true; return []; }),
          orgApi.colleagues(trackSource('colleagues')).catch(() => { failed = true; return []; }),
          orgApi.preferences(trackSource('preferences')).catch(() => { failed = true; return null; }),
          orgApi.profile(trackSource('profile')).then(profile => {
            // 头像独立于通讯录加载，较早的请求不能覆盖刚保存的资料。
            if (this.user === user && this.orgProfileSeq === run && this.profile === previous) this.profile = profile;
          }).catch(() => { failed = true; }),
        ]);
        if (this.user !== user || this.orgProfileSeq !== run) return;
        if (this.manager === previousManager) this.manager = manager;
        if (this.subordinates === previousSubordinates) this.subordinates = subordinates;
        if (this.colleagues === previousColleagues) this.colleagues = colleagues;
        if (this.personalization === previousPersonalization) this.personalization = personalization;
        const hasCacheFallback = Object.values(cachedSources).some(Boolean) || localStatus.offline;
        if (!failed) {
          this.orgProfileFromCache = hasCacheFallback;
          this.orgProfileReady = !hasCacheFallback;
          if (!hasCacheFallback) this.orgProfileRetryAfter = 0;
        } else if (hasCacheFallback) {
          this.orgProfileFromCache = true;
        }
      })();
      const promise = task.finally(() => {
        if (this.orgProfilePromise === promise) this.orgProfilePromise = null;
      });
      this.orgProfilePromise = promise;
      return promise;
    },
  },
});
