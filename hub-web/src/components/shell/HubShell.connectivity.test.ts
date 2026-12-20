import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import HubShell from './HubShell.vue';
import { localStatus } from '@/services/localData';
import { http } from '@/api/http';
import type { CurrentUserResponse } from '@/api/types';

const fixture = vi.hoisted(() => {
  const session = {
    user: null as CurrentUserResponse | null, initialized: true, isAuthenticated: true,
    ensureOrgProfile: vi.fn(async () => undefined), loadOrgProfile: vi.fn(async () => undefined), clearLocalSession: vi.fn(),
  };
  return {
    session, mounted: [] as Array<() => Promise<void>>, cleanups: [] as Array<() => void>,
    replace: vi.fn(async () => undefined), sync: vi.fn(async () => undefined), check: vi.fn(),
  };
});

vi.mock('vue', async (original) => ({
  ...await original<typeof import('vue')>(),
  onMounted: (callback: () => Promise<void>) => fixture.mounted.push(callback),
  onBeforeUnmount: (callback: () => void) => fixture.cleanups.push(callback),
  useSSRContext: () => ({ modules: new Set() }),
}));
vi.mock('vue-router', () => ({
  useRoute: () => ({ path: '/messages' }), useRouter: () => ({ replace: fixture.replace }),
}));
vi.mock('@/stores/session', () => ({ useSessionStore: () => fixture.session }));
vi.mock('@/stores/im', () => ({ useImStore: () => ({ conversations: [], loadConversations: async () => undefined, ensureConversationsLoaded: async () => undefined }) }));
vi.mock('@/composables/useToast', () => ({ useToast: () => ({ message: '', show: () => undefined }) }));
vi.mock('@/composables/useImSocket', () => ({ useImSocket: () => ({ connect() {}, close() {} }) }));
vi.mock('@/composables/useDesktopNotifications', () => ({
  useDesktopNotifications: () => ({ poll: async () => undefined, stop() {} }),
}));
vi.mock('@/services/preferences', () => ({ resolvedTheme: { value: 'light' }, savePreferences: async () => undefined }));
vi.mock('@/services/sync', () => ({ syncPending: fixture.sync }));
vi.mock('@/api', () => ({ notificationApi: { unreadCount: async () => ({ unreadCount: 0 }) } }));

const user = { userId: '1', loginName: 'fixture', displayName: 'Fixture' };

beforeEach(() => {
  fixture.session.user = { ...user };
  fixture.check.mockReset();
  fixture.sync.mockClear();
  fixture.replace.mockClear();
  fixture.session.clearLocalSession.mockClear();
  Object.assign(localStatus, { offline: false, suspended: false });
  vi.stubGlobal('window', Object.assign(new EventTarget(), {
    workforceDesktop: { checkCacheConnectivity: fixture.check, onNavigate: () => () => undefined },
    location: { protocol: 'http:' },
    setInterval: () => 1, clearInterval: () => undefined,
  }));
  vi.stubGlobal('document', new EventTarget());
});
afterEach(() => {
  for (const cleanup of fixture.cleanups.splice(0)) cleanup();
  fixture.mounted.length = 0;
  vi.unstubAllGlobals();
});
async function mountShell() {
  (HubShell as unknown as { setup(props: object, context: object): void }).setup({}, { expose() {} });
  for (const mounted of fixture.mounted.splice(0)) await mounted();
}

it('生产壳离线启动后收到 online 事件，先核验同账号再同步', async () => {
  localStatus.offline = true;
  fixture.check.mockResolvedValue({ user, offline: true });
  await mountShell();
  await vi.waitFor(() => expect(fixture.check).toHaveBeenCalledWith('1', 'fixture', true, false));
  expect(fixture.sync).not.toHaveBeenCalled();
  let finish!: (result: { user: typeof user; offline: boolean }) => void;
  fixture.check.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));

  window.dispatchEvent(new Event('online'));
  expect(fixture.check).toHaveBeenLastCalledWith('1', 'fixture', false, true);
  expect(fixture.sync).not.toHaveBeenCalled();
  finish({ user, offline: false });

  await vi.waitFor(() => expect(fixture.sync).toHaveBeenCalledOnce());
  expect(localStatus.offline).toBe(false);
  expect(fixture.session.clearLocalSession).not.toHaveBeenCalled();
});

it('生产壳业务 503 与恢复 200 触发双向核验，公开成功本身不授权', async () => {
  fixture.check.mockResolvedValue({ user, offline: false });
  await mountShell();
  await vi.waitFor(() => expect(fixture.sync).toHaveBeenCalledOnce());
  fixture.check.mockResolvedValue({ user, offline: true });
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 503 })));
  await expect(http.get('/api/employee/notifications/unread-count', undefined, { cache: false })).rejects.toThrow();
  await vi.waitFor(() => expect(fixture.check).toHaveBeenLastCalledWith('1', 'fixture', true, false));
  expect(localStatus.offline).toBe(true);

  vi.stubGlobal('fetch', vi.fn(async () => new Response('{"code":0,"data":null}')));
  await http.get('/api/public/fixture');
  await vi.waitFor(() => expect(fixture.check).toHaveBeenLastCalledWith('1', 'fixture', false, false));
  expect(fixture.sync).toHaveBeenCalledTimes(1);
  expect(localStatus.offline).toBe(true);

  fixture.check.mockResolvedValue({ user, offline: false });
  await http.get('/api/employee/notifications/unread-count', undefined, { cache: false });
  await vi.waitFor(() => expect(fixture.sync).toHaveBeenCalledTimes(2));
  expect(localStatus.offline).toBe(false);
});

it('生产壳过时的 401 结果不清理已切换的渲染身份', async () => {
  let finish!: (result: null) => void;
  fixture.check.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
  await mountShell();
  fixture.session.user = { userId: '2', loginName: 'new', displayName: 'New' };
  finish(null);

  await Promise.resolve();
  expect(fixture.session.clearLocalSession).not.toHaveBeenCalled();
  expect(fixture.replace).not.toHaveBeenCalled();
});
