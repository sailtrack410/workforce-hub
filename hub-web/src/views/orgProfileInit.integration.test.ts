import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRenderer, defineComponent, h, nextTick } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { createMemoryHistory, createRouter } from 'vue-router';
import App from '@/App.vue';
import AuthView from './AuthView.vue';
import MessagesView from './MessagesView.vue';
import { useSessionStore } from '@/stores/session';
import { useImStore } from '@/stores/im';
import { imApi, orgApi, contactsApi, authApi, notificationApi } from '@/api';

vi.mock('vue', async (original) => {
  const actual = await original<typeof import('vue')>();
  const passthrough = actual.defineComponent({
    inheritAttrs: false,
    setup: (_props, { slots }) => () => slots.default?.(),
  });
  return { ...actual, Transition: passthrough, TransitionGroup: passthrough };
});
vi.mock('@/composables/useImSocket', () => ({
  useImSocket: () => ({ connect: vi.fn(), close: vi.fn() }),
}));
vi.mock('@/composables/useDesktopNotifications', () => ({
  useDesktopNotifications: () => ({ poll: vi.fn(async () => undefined), stop: vi.fn() }),
}));
vi.mock('@/services/preferences', () => ({
  resolvedTheme: { value: 'light' },
  savePreferences: vi.fn(async () => undefined),
}));
vi.mock('@/api', () => ({
  imApi: {
    startPrivateConversation: vi.fn(), conversations: vi.fn(), messages: vi.fn(), detail: vi.fn(),
    groupFiles: vi.fn(), updatePreference: vi.fn(), updateReadPosition: vi.fn(),
    createMessageAttachmentDownloadTicket: vi.fn(),
  },
  orgApi: {
    profile: vi.fn(), manager: vi.fn(), subordinates: vi.fn(), colleagues: vi.fn(), preferences: vi.fn(),
  },
  contactsApi: { listFriends: vi.fn(), updateFriendRemark: vi.fn() },
  authApi: {
    me: vi.fn(), logout: vi.fn(), login: vi.fn(),
    sendEmailCode: vi.fn(), sendLoginCode: vi.fn(), resetPassword: vi.fn(), bindEmail: vi.fn(), changePassword: vi.fn(),
  },
  notificationApi: { unreadCount: vi.fn(), list: vi.fn() },
  agentApi: { list: vi.fn() },
  fileApi: { list: vi.fn(), downloadUrl: vi.fn() },
}));

interface TestNode {
  type: string; text: string; props: Record<string, any>; children: TestNode[]; parent: TestNode | null;
  dataset: Record<string, string>; style: Record<string, string>;
  scrollHeight: number; scrollTop: number; clientHeight: number; scrollLeft: number; clientWidth: number;
  value?: string; listeners: Record<string, Array<(event: any) => void>>;
  classList: { add: () => void; remove: () => void };
  getBoundingClientRect: () => { top: number; bottom: number; left: number; right: number; width: number; height: number };
  querySelectorAll: () => TestNode[]; querySelector: () => null; scrollIntoView: () => void; focus: () => void;
  getRootNode: () => { activeElement: unknown };
  addEventListener: (type: string, listener: (event: any) => void) => void;
  removeEventListener: (type: string, listener: (event: any) => void) => void;
}
function createTestNode(type: string): TestNode {
  const listeners: Record<string, Array<(event: any) => void>> = {};
  return {
    type, text: '', props: {}, children: [], parent: null, dataset: {}, style: {},
    scrollHeight: 0, scrollTop: 0, clientHeight: 0, scrollLeft: 0, clientWidth: 0, listeners,
    classList: { add: () => undefined, remove: () => undefined },
    getBoundingClientRect: () => ({ top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 }),
    querySelectorAll: () => [], querySelector: () => null, scrollIntoView: () => undefined, focus: () => undefined,
    getRootNode: () => ({ activeElement: null }),
    addEventListener: (eventType, listener) => { (listeners[eventType] ??= []).push(listener); },
    removeEventListener: (eventType, listener) => {
      const list = listeners[eventType]; if (!list) return; const index = list.indexOf(listener); if (index >= 0) list.splice(index, 1);
    },
  };
}
const renderer = createRenderer<TestNode, TestNode>({
  patchProp(el, key, _prev, next) { el.props[key] = next; },
  insert(child, parent, anchor) {
    if (anchor) { const index = parent.children.indexOf(anchor); if (index >= 0) parent.children.splice(index, 0, child); else parent.children.push(child); }
    else parent.children.push(child);
    child.parent = parent;
  },
  remove(child) { if (!child.parent) return; const index = child.parent.children.indexOf(child); if (index >= 0) child.parent.children.splice(index, 1); child.parent = null; },
  createElement: (type) => createTestNode(type),
  createText: (text) => ({ ...createTestNode('#text'), text }),
  createComment: () => createTestNode('#comment'),
  setText(node, text) { node.text = text; },
  setElementText(node, text) { node.children = []; node.text = text; },
  parentNode: (node) => node.parent,
  nextSibling: (node) => { if (!node.parent) return null; const index = node.parent.children.indexOf(node); return index >= 0 ? node.parent.children[index + 1] ?? null : null; },
});
function collectText(node: TestNode): string { let result = node.text; for (const child of node.children) result += collectText(child); return result; }
function descendants(node: TestNode): TestNode[] { const result: TestNode[] = []; for (const child of node.children) result.push(child, ...descendants(child)); return result; }
function elements(node: TestNode): TestNode[] { return descendants(node).filter((item) => !item.type.startsWith('#')); }
function hasClass(node: TestNode, name: string): boolean {
  const value = node.props.class;
  if (!value) return false;
  if (typeof value === 'string') return value.split(/\s+/).includes(name);
  if (Array.isArray(value)) return value.some((item) => item && hasClass({ ...node, props: { class: item } }, name));
  if (typeof value === 'object') return Boolean(value[name]);
  return false;
}
function hasMessageInput(container: TestNode): boolean {
  return elements(container).some((item) => item.type === 'textarea'
    && String(item.props.placeholder ?? '').includes('输入消息'));
}
function deferred<T>() {
  let resolve!: (value: T) => void; let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
const conversationList = () => [
  { conversationId: '101', conversationType: 'PRIVATE', title: '同事甲', unreadCount: 0 },
  { conversationId: '102', conversationType: 'PRIVATE', title: '同事乙', unreadCount: 0 },
];
const userFixture = { userId: '1', loginName: 'fixture', displayName: 'Fixture' };
const profileFixture = { userId: '1', realName: '资料甲', avatarAttachmentRefId: null };
const managerFixture = { userId: '10', realName: '经理甲', primaryDeptName: '研发部', positionName: '经理' };
const subordinateFixture = { userId: '11', realName: '下属甲', primaryDeptName: '研发部', positionName: '工程师' };
const colleagueFixture = { userId: '12', realName: '同事甲', primaryDeptName: '研发部', positionName: '工程师' };

const harness = {
  timers: new Map<number, { callback: () => void; delay: number }>(),
  timerSeq: 0,
};
function stubBrowser() {
  const store = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, String(value)); },
    removeItem: (key: string) => { store.delete(key); },
  };
  harness.timers.clear();
  harness.timerSeq = 0;
  const workforceDesktop = {
    cacheContext: vi.fn(async () => null),
    readDraft: vi.fn(async () => null),
    saveDraft: vi.fn(async () => undefined),
    bindCacheAccount: vi.fn(async () => null),
    logoutCache: vi.fn(async () => undefined),
    dismissNotifications: vi.fn(async () => undefined),
    replaceMessages: vi.fn(async () => undefined),
    clearMessages: vi.fn(async () => undefined),
    removeMessage: vi.fn(async () => undefined),
    pendingOperations: vi.fn(async () => []),
    listMessages: vi.fn(async () => []),
    onNavigate: vi.fn(() => () => undefined),
    checkCacheConnectivity: vi.fn(async () => ({ user: { userId: '1', loginName: 'fixture', displayName: 'Fixture' }, offline: false })),
  };
  vi.stubGlobal('window', {
    localStorage, workforceDesktop,
    setTimeout: vi.fn((callback: () => void, delay = 0) => {
      const id = ++harness.timerSeq;
      harness.timers.set(id, { callback, delay });
      return id;
    }),
    clearTimeout: vi.fn((id: number) => { harness.timers.delete(id); }),
    setInterval: vi.fn(() => 1), clearInterval: vi.fn(),
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
    matchMedia: vi.fn(() => ({ matches: false, addEventListener: vi.fn() })),
    location: { protocol: 'http:' }, innerWidth: 1280, innerHeight: 900, open: vi.fn(),
  });
  vi.stubGlobal('localStorage', localStorage);
  vi.stubGlobal('document', {
    addEventListener: vi.fn(), removeEventListener: vi.fn(), querySelector: vi.fn(() => null),
    body: { dataset: {} }, documentElement: createTestNode('html'),
  });
  vi.stubGlobal('Element', class Element {});
  vi.stubGlobal('Node', class Node {});
  vi.stubGlobal('Document', class Document {});
  vi.stubGlobal('ShadowRoot', class ShadowRoot {});
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { callback(0); return 1; });
}
async function flushUi(times = 8) {
  for (let i = 0; i < times; i += 1) { await Promise.resolve(); await nextTick(); }
}
async function settle() { await new Promise<void>((resolve) => globalThis.setTimeout(resolve, 25)); await flushUi(); }
function runTimer(delay: number) {
  for (const [id, timer] of [...harness.timers]) {
    if (timer.delay !== delay) continue;
    harness.timers.delete(id);
    timer.callback();
  }
}
function queueOrg() {
  const pending = {
    profile: [] as Array<ReturnType<typeof deferred<any>>>,
    manager: [] as Array<ReturnType<typeof deferred<any>>>,
    subordinates: [] as Array<ReturnType<typeof deferred<any>>>,
    colleagues: [] as Array<ReturnType<typeof deferred<any>>>,
    preferences: [] as Array<ReturnType<typeof deferred<any>>>,
  };
  for (const name of Object.keys(pending) as Array<keyof typeof pending>) {
    vi.mocked((orgApi as any)[name]).mockImplementation(() => {
      const item = deferred<any>();
      pending[name].push(item);
      return item.promise;
    });
  }
  return pending;
}
const orgCalls = () => ({
  profile: vi.mocked(orgApi.profile).mock.calls.length,
  manager: vi.mocked(orgApi.manager).mock.calls.length,
  subordinates: vi.mocked(orgApi.subordinates).mock.calls.length,
  colleagues: vi.mocked(orgApi.colleagues).mock.calls.length,
  preferences: vi.mocked(orgApi.preferences).mock.calls.length,
});
function resolveOrg(pending: ReturnType<typeof queueOrg>, profile = profileFixture) {
  pending.profile.at(-1)!.resolve(profile);
  pending.manager.at(-1)!.resolve(managerFixture);
  pending.subordinates.at(-1)!.resolve([subordinateFixture]);
  pending.colleagues.at(-1)!.resolve([colleagueFixture]);
  pending.preferences.at(-1)!.resolve({ displayName: '资料甲昵称' });
}
function mountRouter(path: string) {
  const placeholder = (name: string) => defineComponent({ name, setup: () => () => h('div', name) });
  return createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/login', name: 'login', component: AuthView },
      { path: '/register', name: 'register', component: AuthView },
      { path: '/messages', name: 'messages', component: MessagesView },
      { path: '/messages/:conversationId', name: 'messages-detail', component: MessagesView },
      { path: '/workbench', name: 'workbench', component: placeholder('workbench') },
      { path: '/profile', name: 'profile', component: placeholder('profile') },
      { path: '/settings', name: 'settings', component: placeholder('settings') },
    ],
  });
}
async function mountApp(path: string) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const session = useSessionStore();
  const im = useImStore();
  const router = mountRouter(path);
  await router.push(path); await router.isReady();
  const container = createTestNode('#root');
  const app = renderer.createApp(App);
  app.use(pinia); app.use(router);
  app.provide(Symbol.for('v-scx'), { modules: new Set<string>() });
  app.mount(container);
  mountedApps.push(app);
  await flushUi();
  return { app, router, pinia, container, session, im };
}
const mountedApps: Array<{ unmount: () => void }> = [];
function setInputValue(container: TestNode, placeholder: string, value: string) {
  const input = elements(container).find((item) => item.type === 'input' && String(item.props.placeholder ?? '').includes(placeholder));
  if (!input) throw new Error(`input not found: ${placeholder}`);
  input.value = value;
  const event = { target: input };
  if (typeof input.props.onInput === 'function') input.props.onInput(event);
  for (const listener of input.listeners.input ?? []) listener(event);
  return input;
}
async function clickButton(container: TestNode, text: string) {
  const button = elements(container).find((item) => item.type === 'button' && collectText(item).trim() === text);
  if (!button) throw new Error(`button not found: ${text}`);
  if (typeof button.props.onClick === 'function') button.props.onClick({ preventDefault() {}, stopPropagation() {} });
  else throw new Error(`button click handler missing: ${text}`);
  await flushUi();
}
async function submitLoginForm(container: TestNode) {
  const form = elements(container).find((item) => item.type === 'form' && hasClass(item, 'login-fields'));
  if (!form) throw new Error('login form not found');
  const handler = form.props.onSubmit;
  if (typeof handler === 'function') handler({ preventDefault() {}, stopPropagation() {} });
  else throw new Error('login submit handler missing');
  await flushUi(10);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('IntersectionObserver', undefined);
  stubBrowser();
  vi.mocked(authApi.me).mockRejectedValueOnce(new Error('unauthenticated')).mockResolvedValue(userFixture as any);
  vi.mocked(authApi.login).mockResolvedValue({ userId: '1', loginName: 'fixture', displayName: 'Fixture' } as any);
  vi.mocked(authApi.logout).mockResolvedValue(undefined as any);
  vi.mocked(orgApi.profile).mockResolvedValue(profileFixture as any);
  vi.mocked(orgApi.manager).mockResolvedValue(managerFixture as any);
  vi.mocked(orgApi.subordinates).mockResolvedValue([subordinateFixture] as any);
  vi.mocked(orgApi.colleagues).mockResolvedValue([colleagueFixture] as any);
  vi.mocked(orgApi.preferences).mockResolvedValue({ displayName: '资料甲昵称' } as any);
  vi.mocked(imApi.conversations).mockResolvedValue(conversationList() as any);
  vi.mocked(imApi.messages).mockResolvedValue([] as any);
  vi.mocked(imApi.detail).mockImplementation(async (id: any) => ({ conversation: { conversationId: String(id), conversationType: 'PRIVATE', title: '同事甲', unreadCount: 0 }, members: [] }) as any);
  vi.mocked(imApi.groupFiles).mockResolvedValue([] as any);
  vi.mocked(notificationApi.unreadCount).mockResolvedValue({ unreadCount: 0 } as any);
  vi.mocked(notificationApi.list).mockResolvedValue({ list: [], total: 0 } as any);
  vi.mocked(contactsApi.listFriends).mockResolvedValue([] as any);
});
afterEach(() => {
  for (const app of mountedApps.splice(0)) app.unmount();
  vi.unstubAllGlobals();
});

async function waitLoginForm(container: TestNode) {
  await vi.waitFor(() => {
    expect(elements(container).some((item) => item.type === 'input' && String(item.props.placeholder ?? '').includes('工号或企业邮箱'))).toBe(true);
  });
}
async function submitLogin(container: TestNode) {
  await waitLoginForm(container);
  setInputValue(container, '工号或企业邮箱', 'fixture');
  setInputValue(container, '请输入密码', 'Fixture@2026');
  await submitLoginForm(container);
}

describe('真实登录/首屏视图组织资料初始化去重', () => {
  it('登录首次初始化仍在途时挂载壳和消息页，只共享同一组请求并允许先展示头像资料', async () => {
    const pending = queueOrg();
    const { router, container, session } = await mountApp('/login');
    await submitLogin(container);
    await vi.waitFor(() => expect(orgCalls()).toEqual({ profile: 1, manager: 1, subordinates: 1, colleagues: 1, preferences: 1 }));
    expect([...harness.timers.values()].some((timer) => timer.delay === 280)).toBe(true);

    runTimer(280);
    await vi.waitFor(() => expect(router.currentRoute.value.path.startsWith('/messages')).toBe(true));
    await vi.waitFor(() => expect(imApi.conversations).toHaveBeenCalled());
    await settle();
    expect(hasMessageInput(container)).toBe(true);
    expect(orgCalls()).toEqual({ profile: 1, manager: 1, subordinates: 1, colleagues: 1, preferences: 1 });

    pending.profile[0].resolve(profileFixture);
    await vi.waitFor(() => expect(session.profile?.realName).toBe('资料甲'));
    expect(collectText(container)).toContain('资料甲');
    expect(session.manager).toBeNull();
    expect(orgCalls()).toEqual({ profile: 1, manager: 1, subordinates: 1, colleagues: 1, preferences: 1 });

    pending.manager[0].resolve(managerFixture);
    pending.subordinates[0].resolve([subordinateFixture]);
    pending.colleagues[0].resolve([colleagueFixture]);
    pending.preferences[0].resolve({ displayName: '资料甲昵称' });
    await settle();
    expect(session.manager?.realName).toBe('经理甲');
    expect(session.subordinates[0]?.realName).toBe('下属甲');
    expect(session.colleagues[0]?.realName).toBe('同事甲');
    expect(session.personalization?.displayName).toBe('资料甲昵称');
    expect(orgCalls()).toEqual({ profile: 1, manager: 1, subordinates: 1, colleagues: 1, preferences: 1 });
  });

  it('登录首次初始化先完成，之后挂载壳和消息页仍不重复请求且保留 280ms 跳转', async () => {
    const pending = queueOrg();
    const { router, container, session } = await mountApp('/login');
    await submitLogin(container);
    expect(orgCalls()).toEqual({ profile: 1, manager: 1, subordinates: 1, colleagues: 1, preferences: 1 });
    resolveOrg(pending);
    await vi.waitFor(() => expect(session.personalization?.displayName).toBe('资料甲昵称'));
    expect(session.profile?.realName).toBe('资料甲');
    expect([...harness.timers.values()].some((timer) => timer.delay === 280)).toBe(true);
    expect(router.currentRoute.value.path).toBe('/login');

    runTimer(280);
    await vi.waitFor(() => expect(router.currentRoute.value.path.startsWith('/messages')).toBe(true));
    await vi.waitFor(() => expect(imApi.conversations).toHaveBeenCalled());
    await settle();
    expect(hasMessageInput(container)).toBe(true);
    expect(collectText(container)).toContain('资料甲昵称');
    expect(orgCalls()).toEqual({ profile: 1, manager: 1, subordinates: 1, colleagues: 1, preferences: 1 });
  });

  it('已登录会话首次直达消息页时壳与消息页只共享一组初始化请求', async () => {
    const pending = queueOrg();
    vi.mocked(authApi.me).mockReset().mockResolvedValue(userFixture as any);
    const { container, session } = await mountApp('/messages');
    await vi.waitFor(() => expect(imApi.conversations).toHaveBeenCalled());
    await vi.waitFor(() => expect(orgCalls()).toEqual({ profile: 1, manager: 1, subordinates: 1, colleagues: 1, preferences: 1 }));
    resolveOrg(pending);
    await settle();
    expect(session.profile?.realName).toBe('资料甲');
    expect(session.manager?.realName).toBe('经理甲');
    expect(session.personalization?.displayName).toBe('资料甲昵称');
    expect(hasMessageInput(container)).toBe(true);
    expect(orgCalls()).toEqual({ profile: 1, manager: 1, subordinates: 1, colleagues: 1, preferences: 1 });
  });
});
