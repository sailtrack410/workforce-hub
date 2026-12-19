import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRenderer, defineComponent, h, nextTick } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { createMemoryHistory, createRouter } from 'vue-router';
import App from '@/App.vue';
import MessagesView from './MessagesView.vue';
import ContactsView from './ContactsView.vue';
import { useSessionStore } from '@/stores/session';
import { useImStore } from '@/stores/im';
import { imApi, orgApi, contactsApi, authApi, notificationApi } from '@/api';
import type { ImConversationSummaryResponse } from '@/api/types';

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
  authApi: { me: vi.fn(), logout: vi.fn(), login: vi.fn() },
  notificationApi: { unreadCount: vi.fn(), list: vi.fn() },
  agentApi: { list: vi.fn() },
  fileApi: { list: vi.fn(), downloadUrl: vi.fn() },
}));

interface TestNode {
  type: string;
  text: string;
  props: Record<string, any>;
  children: TestNode[];
  parent: TestNode | null;
  dataset: Record<string, string>;
  style: Record<string, string>;
  scrollHeight: number;
  scrollTop: number;
  clientHeight: number;
  scrollLeft: number;
  clientWidth: number;
  value?: string;
  listeners: Record<string, Array<(event: any) => void>>;
  classList: { add: () => void; remove: () => void };
  getBoundingClientRect: () => { top: number; bottom: number; left: number; right: number; width: number; height: number };
  querySelectorAll: () => TestNode[];
  querySelector: () => null;
  scrollIntoView: () => void;
  focus: () => void;
  getRootNode: () => { activeElement: unknown };
  addEventListener: (type: string, listener: (event: any) => void) => void;
  removeEventListener: (type: string, listener: (event: any) => void) => void;
}

function createTestNode(type: string): TestNode {
  const listeners: Record<string, Array<(event: any) => void>> = {};
  const node: TestNode = {
    type, text: '', props: {}, children: [], parent: null, dataset: {}, style: {},
    scrollHeight: 0, scrollTop: 0, clientHeight: 0, scrollLeft: 0, clientWidth: 0,
    listeners,
    classList: { add: () => undefined, remove: () => undefined },
    getBoundingClientRect: () => ({ top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 }),
    querySelectorAll: () => [],
    querySelector: () => null,
    scrollIntoView: () => undefined,
    focus: () => undefined,
    getRootNode: () => ({ activeElement: null }),
    addEventListener: (eventType, listener) => {
      (listeners[eventType] ??= []).push(listener);
    },
    removeEventListener: (eventType, listener) => {
      const list = listeners[eventType];
      if (!list) return;
      const index = list.indexOf(listener);
      if (index >= 0) list.splice(index, 1);
    },
  };
  return node;
}

const renderer = createRenderer<TestNode, TestNode>({
  patchProp(el, key, _prev, next) { el.props[key] = next; },
  insert(child, parent, anchor) {
    if (anchor) {
      const index = parent.children.indexOf(anchor);
      if (index >= 0) parent.children.splice(index, 0, child);
      else parent.children.push(child);
    } else parent.children.push(child);
    child.parent = parent;
  },
  remove(child) {
    if (!child.parent) return;
    const index = child.parent.children.indexOf(child);
    if (index >= 0) child.parent.children.splice(index, 1);
    child.parent = null;
  },
  createElement: (type) => createTestNode(type),
  createText: (text) => ({ ...createTestNode('#text'), text }),
  createComment: () => createTestNode('#comment'),
  setText(node, text) { node.text = text; },
  setElementText(node, text) { node.children = []; node.text = text; },
  parentNode: (node) => node.parent,
  nextSibling: (node) => {
    if (!node.parent) return null;
    const index = node.parent.children.indexOf(node);
    return index >= 0 ? node.parent.children[index + 1] ?? null : null;
  },
});

function collectText(node: TestNode): string {
  let result = node.text;
  for (const child of node.children) result += collectText(child);
  return result;
}
function descendants(node: TestNode): TestNode[] {
  const result: TestNode[] = [];
  for (const child of node.children) result.push(child, ...descendants(child));
  return result;
}
function elements(node: TestNode): TestNode[] {
  return descendants(node).filter((item) => !item.type.startsWith('#'));
}
function hasClass(node: TestNode, name: string): boolean {
  const value = node.props.class;
  if (!value) return false;
  if (typeof value === 'string') return value.split(/\s+/).includes(name);
  if (Array.isArray(value)) return value.some((item) => item && hasClass({ ...node, props: { class: item } }, name));
  if (typeof value === 'object') return Boolean(value[name]);
  return false;
}
function chatTitle(container: TestNode): string {
  const wrap = elements(container).find((item) => hasClass(item, 'im-chat-name'));
  return wrap ? collectText(wrap).trim() : '';
}
function hasMessageInput(container: TestNode): boolean {
  return elements(container).some((item) => item.type === 'textarea'
    && String(item.props.placeholder ?? '').includes('输入消息'));
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const conversation = (conversationId: string, title: string, conversationType = 'PRIVATE'): ImConversationSummaryResponse => ({
  conversationId, conversationType, title, unreadCount: 0,
});
// 每次返回独立数组与对象：store 会 unshift/替换传入的会话引用，共享夹具会污染其他用例。
const conversationList = () => [
  conversation('101', '同事甲'), conversation('102', '同事乙'), conversation('103', '项目群', 'GROUP'),
];
const conv104 = () => conversation('104', '同事丙');

const desktop = { draftActive: '', cacheContext: null as string | null, navigate: null as ((path: string) => void) | null };
const mountedApps: Array<{ unmount: () => void }> = [];

function stubBrowser() {
  const store = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, String(value)); },
    removeItem: (key: string) => { store.delete(key); },
  };
  const workforceDesktop = {
    cacheContext: vi.fn(async () => desktop.cacheContext),
    readDraft: vi.fn(async (_context: string, key: string) => key === 'active-conversation' ? desktop.draftActive : null),
    saveDraft: vi.fn(async () => undefined),
    bindCacheAccount: vi.fn(async () => null),
    logoutCache: vi.fn(async () => undefined),
    dismissNotifications: vi.fn(async () => undefined),
    replaceMessages: vi.fn(async () => undefined),
    clearMessages: vi.fn(async () => undefined),
    removeMessage: vi.fn(async () => undefined),
    pendingOperations: vi.fn(async () => []),
    listMessages: vi.fn(async () => []),
    onNavigate: vi.fn((callback: (path: string) => void) => {
      desktop.navigate = callback;
      return () => { if (desktop.navigate === callback) desktop.navigate = null; };
    }),
  };
  vi.stubGlobal('window', {
    localStorage, workforceDesktop,
    setTimeout: vi.fn(() => 1), clearTimeout: vi.fn(),
    setInterval: vi.fn(() => 1), clearInterval: vi.fn(),
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
    matchMedia: vi.fn(() => ({ matches: false, addEventListener: vi.fn() })),
    location: { protocol: 'http:' }, innerWidth: 1280, innerHeight: 900,
    open: vi.fn(),
  });
  vi.stubGlobal('localStorage', localStorage);
  vi.stubGlobal('document', {
    addEventListener: vi.fn(), removeEventListener: vi.fn(), querySelector: vi.fn(() => null),
    body: { dataset: {} },
  });
  vi.stubGlobal('Element', class Element {});
  vi.stubGlobal('Node', class Node {});
  vi.stubGlobal('Document', class Document {});
  vi.stubGlobal('ShadowRoot', class ShadowRoot {});
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { callback(0); return 1; });
}

async function flushUi(times = 6) {
  for (let i = 0; i < times; i += 1) {
    await Promise.resolve();
    await nextTick();
  }
}
async function settle() {
  await new Promise<void>((resolve) => globalThis.setTimeout(resolve, 25));
  await flushUi();
}

type ConversationRequest = { resolve: (value: ImConversationSummaryResponse[]) => void; reject: (reason?: unknown) => void };

function queueConversations(): ConversationRequest[] {
  const requests: ConversationRequest[] = [];
  vi.mocked(imApi.conversations).mockImplementation(() => new Promise((resolve, reject) => {
    requests.push({ resolve, reject });
  }) as any);
  return requests;
}

async function mountApp(path: string, prepare?: (session: ReturnType<typeof useSessionStore>, im: ReturnType<typeof useImStore>) => void) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const session = useSessionStore();
  const im = useImStore();
  prepare?.(session, im);
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/login', name: 'login', component: defineComponent({ setup: () => () => h('div', 'login') }) },
      { path: '/register', name: 'register', component: defineComponent({ setup: () => () => h('div', 'register') }) },
      { path: '/contacts', name: 'contacts', component: ContactsView },
      { path: '/messages', name: 'messages', component: MessagesView },
      { path: '/messages/:conversationId', name: 'messages-detail', component: MessagesView },
      { path: '/notifications', name: 'notifications', component: defineComponent({ setup: () => () => h('div', 'notifications') }) },
      { path: '/workbench', name: 'workbench', component: defineComponent({ setup: () => () => h('div', 'workbench') }) },
      { path: '/profile', name: 'profile', component: defineComponent({ setup: () => () => h('div', 'profile') }) },
      { path: '/settings', name: 'settings', component: defineComponent({ setup: () => () => h('div', 'settings') }) },
    ],
  });
  await router.push(path);
  await router.isReady();
  const container = createTestNode('#root');
  const app = renderer.createApp(App);
  app.use(pinia);
  app.use(router);
  app.provide(Symbol.for('v-scx'), { modules: new Set<string>() });
  app.mount(container);
  mountedApps.push(app);
  await flushUi();
  return { app, router, pinia, container, session, im };
}

async function ensureSecondConversationRequest(requests: ConversationRequest[], im: ReturnType<typeof useImStore>) {
  await settle();
  if (requests.length < 2) {
    void im.loadConversations().catch(() => undefined);
    await vi.waitFor(() => expect(requests.length).toBeGreaterThanOrEqual(2));
  }
}

async function submitGlobalSearch(container: TestNode, keyword: string) {
  const input = elements(container).find((item) => item.type === 'input'
    && String(item.props.placeholder ?? '').includes('搜索同事'));
  if (!input) throw new Error('global search input not found');
  input.value = keyword;
  const event = { target: input, preventDefault() {}, stopPropagation() {} };
  const inputHandler = input.props.onInput;
  if (typeof inputHandler === 'function') inputHandler(event);
  for (const listener of input.listeners.input ?? []) listener(event);
  await nextTick();
  const form = elements(container).find((item) => item.type === 'form' && hasClass(item, 'hw-global-search'));
  if (!form) throw new Error('global search form not found');
  const submit = form.props.onSubmit;
  if (typeof submit === 'function') submit({ preventDefault() {}, stopPropagation() {} });
}

async function clickElement(container: TestNode, find: (item: TestNode) => boolean) {
  const target = elements(container).find((item) => item.type === 'button' && find(item));
  if (!target) throw new Error('button not found');
  const handler = target.props.onClick;
  if (typeof handler !== 'function') throw new Error('button has no click handler');
  handler({ preventDefault() {}, stopPropagation() {} });
  await nextTick();
}

beforeEach(() => {
  vi.clearAllMocks();
  desktop.draftActive = '';
  desktop.cacheContext = null;
  desktop.navigate = null;
  stubBrowser();
  vi.mocked(authApi.me).mockResolvedValue({ userId: '1', loginName: 'fixture', displayName: 'Fixture' } as any);
  vi.mocked(orgApi.profile).mockResolvedValue(null as any);
  vi.mocked(orgApi.manager).mockResolvedValue(null as any);
  vi.mocked(orgApi.subordinates).mockResolvedValue([] as any);
  vi.mocked(orgApi.colleagues).mockResolvedValue([
    { userId: '3', realName: '同事丙', primaryDeptName: '研发部', positionName: '工程师' },
  ] as any);
  vi.mocked(orgApi.preferences).mockResolvedValue(null as any);
  vi.mocked(contactsApi.listFriends).mockResolvedValue([] as any);
  vi.mocked(notificationApi.unreadCount).mockResolvedValue({ unreadCount: 0 } as any);
  vi.mocked(notificationApi.list).mockResolvedValue({ list: [], total: 0 } as any);
  vi.mocked(imApi.conversations).mockImplementation(async () => conversationList() as any);
  vi.mocked(imApi.messages).mockResolvedValue([] as any);
  vi.mocked(imApi.detail).mockImplementation(async (id: any) => ({ conversation: conversation(String(id), '会话'), members: [] }) as any);
  vi.mocked(imApi.groupFiles).mockResolvedValue([] as any);
});

afterEach(() => {
  for (const app of mountedApps.splice(0)) app.unmount();
  vi.unstubAllGlobals();
});

describe('真实 App 冷启动会话列表初始化', () => {
  it('冷启动只发起一次初始化请求并恢复上次会话', async () => {
    desktop.draftActive = '102';
    desktop.cacheContext = 'scope';
    const requests = queueConversations();
    const { router, container, im } = await mountApp('/messages');
    await vi.waitFor(() => expect(requests.length).toBeGreaterThanOrEqual(1));
    await settle();
    const requestCount = requests.length;
    for (const request of requests.splice(0)) request.resolve(conversationList());
    await settle();
    expect(requestCount).toBe(1);
    expect(router.currentRoute.value.fullPath).toBe('/messages/102');
    expect(im.activeConversationId).toBe('102');
    expect(im.conversations.map((item) => String(item.conversationId))).toEqual(['101', '102', '103']);
    expect(chatTitle(container)).toBe('同事乙');
    expect(hasMessageInput(container)).toBe(true);
  });

  it('冷启动两个列表请求按顺序返回仍恢复上次会话', async () => {
    desktop.draftActive = '102';
    desktop.cacheContext = 'scope';
    const requests = queueConversations();
    const { router, container, im } = await mountApp('/messages');
    await vi.waitFor(() => expect(requests.length).toBeGreaterThanOrEqual(1));
    await ensureSecondConversationRequest(requests, im);
    expect(requests).toHaveLength(2);
    requests[0].resolve(conversationList());
    await settle();
    requests[1].resolve(conversationList());
    await settle();
    expect(router.currentRoute.value.fullPath).toBe('/messages/102');
    expect(im.activeConversationId).toBe('102');
    expect(im.conversations.map((item) => String(item.conversationId))).toEqual(['101', '102', '103']);
    expect(chatTitle(container)).toBe('同事乙');
    expect(hasMessageInput(container)).toBe(true);
  });

  it('冷启动两个列表请求逆序返回仍恢复上次会话', async () => {
    desktop.draftActive = '102';
    desktop.cacheContext = 'scope';
    const requests = queueConversations();
    const { router, container, im } = await mountApp('/messages');
    await vi.waitFor(() => expect(requests.length).toBeGreaterThanOrEqual(1));
    await ensureSecondConversationRequest(requests, im);
    expect(requests).toHaveLength(2);
    requests[1].resolve(conversationList());
    await settle();
    requests[0].resolve(conversationList());
    await settle();
    expect(router.currentRoute.value.fullPath).toBe('/messages/102');
    expect(im.activeConversationId).toBe('102');
    expect(im.conversations.map((item) => String(item.conversationId))).toEqual(['101', '102', '103']);
    expect(chatTitle(container)).toBe('同事乙');
    expect(hasMessageInput(container)).toBe(true);
  });

  it('第一个列表请求成功第二个失败仍保留列表并恢复上次会话', async () => {
    desktop.draftActive = '102';
    desktop.cacheContext = 'scope';
    const requests = queueConversations();
    const { router, container, im } = await mountApp('/messages');
    await vi.waitFor(() => expect(requests.length).toBeGreaterThanOrEqual(1));
    await ensureSecondConversationRequest(requests, im);
    expect(requests).toHaveLength(2);
    requests[0].resolve(conversationList());
    await settle();
    requests[1].reject(new Error('network'));
    await settle();
    expect(router.currentRoute.value.fullPath).toBe('/messages/102');
    expect(im.activeConversationId).toBe('102');
    expect(im.conversations.map((item) => String(item.conversationId))).toEqual(['101', '102', '103']);
    expect(chatTitle(container)).toBe('同事乙');
    expect(hasMessageInput(container)).toBe(true);
  });

  it('未记录上次会话时选择首个有效会话', async () => {
    const requests = queueConversations();
    const { router, container, im } = await mountApp('/messages');
    await vi.waitFor(() => expect(requests.length).toBeGreaterThanOrEqual(1));
    await settle();
    for (const request of requests.splice(0)) request.resolve([conversation('101', '同事甲'), conversation('102', '同事乙')]);
    await settle();
    expect(router.currentRoute.value.fullPath).toBe('/messages/101');
    expect(im.activeConversationId).toBe('101');
    expect(chatTitle(container)).toBe('同事甲');
    expect(hasMessageInput(container)).toBe(true);
  });

  it('初始化期间指定私聊目标仍优先打开目标', async () => {
    desktop.draftActive = '101';
    desktop.cacheContext = 'scope';
    const requests = queueConversations();
    const privateC = deferred<ImConversationSummaryResponse>();
    vi.mocked(imApi.startPrivateConversation).mockReturnValue(privateC.promise as any);
    const { router, container, im } = await mountApp('/messages');
    await vi.waitFor(() => expect(requests.length).toBeGreaterThanOrEqual(1));
    await settle();
    await router.push({ path: '/messages', query: { targetUserId: '3' } });
    await vi.waitFor(() => expect(imApi.startPrivateConversation).toHaveBeenCalledWith('3'));
    for (const request of requests.splice(0)) request.resolve(conversationList());
    await settle();
    expect(router.currentRoute.value.fullPath).toBe('/messages?targetUserId=3');
    expect(im.activeConversationId).toBe('');
    expect(chatTitle(container)).toBe('');
    expect(hasMessageInput(container)).toBe(false);
    privateC.resolve(conv104());
    await vi.waitFor(() => expect(router.currentRoute.value.fullPath).toBe('/messages/104'));
    await settle();
    expect(im.activeConversationId).toBe('104');
    expect(im.conversations.map((item) => String(item.conversationId))).toContain('104');
    expect(chatTitle(container)).toBe('同事丙');
    expect(hasMessageInput(container)).toBe(true);
    expect(imApi.startPrivateConversation).toHaveBeenCalledTimes(1);
  });
});

describe('真实 App 首次列表失败后的默认恢复', () => {
  async function failInitialList(draftActive: string) {
    desktop.draftActive = draftActive;
    desktop.cacheContext = 'scope';
    const requests = queueConversations();
    const mounted = await mountApp('/messages');
    await vi.waitFor(() => expect(requests.length).toBeGreaterThanOrEqual(1));
    await settle();
    expect(requests).toHaveLength(1);
    requests[0].reject(new Error('network'));
    await settle();
    expect(mounted.router.currentRoute.value.fullPath).toBe('/messages');
    return { ...mounted, requests };
  }

  it('首次列表失败、WebSocket 补拉成功后恢复上次会话', async () => {
    const { router, container, im, requests } = await failInitialList('102');
    // 与 useImSocket.onopen 相同的真实补拉入口：只触发请求，不改写列表或选中状态。
    void im.syncMessagesAfterReconnect();
    expect(requests).toHaveLength(2);
    requests[1].resolve(conversationList());
    await vi.waitFor(() => expect(router.currentRoute.value.fullPath).toBe('/messages/102'));
    await settle();
    expect(im.activeConversationId).toBe('102');
    expect(chatTitle(container)).toBe('同事乙');
    expect(hasMessageInput(container)).toBe(true);
    expect(imApi.conversations).toHaveBeenCalledTimes(2);
  });

  it('首次列表失败、补拉成功且无记忆会话时打开首个有效会话', async () => {
    const { router, container, im, requests } = await failInitialList('');
    void im.syncMessagesAfterReconnect();
    expect(requests).toHaveLength(2);
    requests[1].resolve(conversationList());
    await vi.waitFor(() => expect(router.currentRoute.value.fullPath).toBe('/messages/101'));
    await settle();
    expect(im.activeConversationId).toBe('101');
    expect(chatTitle(container)).toBe('同事甲');
    expect(hasMessageInput(container)).toBe(true);
    expect(imApi.conversations).toHaveBeenCalledTimes(2);
  });

  it('首次列表失败后用户主动选择联系人，后续列表成功不得抢占', async () => {
    const { router, container, im, requests } = await failInitialList('102');
    const privateC = deferred<ImConversationSummaryResponse>();
    vi.mocked(imApi.startPrivateConversation).mockReturnValue(privateC.promise as any);
    await vi.waitFor(async () => {
      await clickElement(container, (item) => item.props['aria-label'] === '从通讯录发起会话');
      return elements(container).some((item) => hasClass(item, 'im-member-row') && collectText(item).includes('同事丙'));
    });
    await clickElement(container, (item) => hasClass(item, 'im-member-row') && collectText(item).includes('同事丙'));
    await clickElement(container, (item) => hasClass(item, 'hw-btn-primary') && collectText(item).trim() === '创建');
    await vi.waitFor(() => expect(imApi.startPrivateConversation).toHaveBeenCalledWith('3'));

    // 私聊创建仍在进行时补拉成功：用户已主动选择联系人，不得跳回记住的 102。
    void im.syncMessagesAfterReconnect();
    expect(requests).toHaveLength(2);
    requests[1].resolve(conversationList());
    await settle();
    expect(router.currentRoute.value.fullPath).toBe('/messages');
    expect(chatTitle(container)).toBe('');
    expect(hasMessageInput(container)).toBe(false);

    privateC.resolve(conv104());
    await vi.waitFor(() => expect(requests.length).toBe(3));
    // 创建成功后的列表包含新会话，与真实接口一致。
    const listWith104 = () => [conv104(), ...conversationList()];
    requests[2].resolve(listWith104());
    await vi.waitFor(() => expect(router.currentRoute.value.fullPath).toBe('/messages/104'));
    await settle();

    // 创建完成后的再次刷新同样不得重新选中其他会话。
    void im.loadConversations();
    expect(requests).toHaveLength(4);
    requests[3].resolve(listWith104());
    await settle();
    expect(router.currentRoute.value.fullPath).toBe('/messages/104');
    expect(im.activeConversationId).toBe('104');
    expect(chatTitle(container)).toBe('同事丙');
    expect(hasMessageInput(container)).toBe(true);
    expect(imApi.startPrivateConversation).toHaveBeenCalledTimes(1);
  });

  it.each(['成功', '失败'])('先选择丙，初始化请求再%s：补拉后不得打开或标记乙已读', async (outcome) => {
    desktop.draftActive = '102';
    desktop.cacheContext = 'scope';
    const requests = queueConversations();
    const { container, router, im } = await mountApp('/messages');
    const read = vi.spyOn(im, 'markRead');
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    const catchUp = im.syncMessagesAfterReconnect();
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    const privateC = deferred<ImConversationSummaryResponse>();
    vi.mocked(imApi.startPrivateConversation).mockReturnValueOnce(privateC.promise as any);
    await clickElement(container, item => item.props['aria-label'] === '从通讯录发起会话');
    await vi.waitFor(() => expect(elements(container).some(item => hasClass(item, 'im-member-row') && collectText(item).includes('同事丙'))).toBe(true));
    await clickElement(container, item => hasClass(item, 'im-member-row') && collectText(item).includes('同事丙'));
    await clickElement(container, item => hasClass(item, 'hw-btn-primary') && collectText(item).trim() === '创建');
    await vi.waitFor(() => expect(imApi.startPrivateConversation).toHaveBeenCalledWith('3'));

    if (outcome === '失败') requests[0].reject(new Error('network'));
    else requests[0].resolve(conversationList());
    await settle();
    requests[1].resolve(conversationList());
    await catchUp;
    await settle();
    expect.soft(router.currentRoute.value.fullPath).toBe('/messages');
    expect.soft(chatTitle(container)).toBe('');
    expect.soft(read).not.toHaveBeenCalledWith('102');

    privateC.resolve(conv104());
    await vi.waitFor(() => expect(requests).toHaveLength(3));
    requests[2].resolve([conv104(), ...conversationList()]);
    await vi.waitFor(() => expect(router.currentRoute.value.fullPath).toBe('/messages/104'));
    expect(chatTitle(container)).toBe('同事丙');
    expect(hasMessageInput(container)).toBe(true);
    expect(imApi.startPrivateConversation).toHaveBeenCalledTimes(1);
  });

  it('两次请求均失败后再次成功刷新仍能恢复上次会话', async () => {
    const { router, container, im, requests } = await failInitialList('102');
    void im.syncMessagesAfterReconnect();
    expect(requests).toHaveLength(2);
    requests[1].reject(new Error('network'));
    await settle();
    expect(router.currentRoute.value.fullPath).toBe('/messages');
    expect(im.conversations).toHaveLength(0);

    // 后续任意一次成功刷新（如会话级 WebSocket 事件触发的列表刷新）都应完成恢复。
    void im.loadConversations();
    expect(requests).toHaveLength(3);
    requests[2].resolve(conversationList());
    await vi.waitFor(() => expect(router.currentRoute.value.fullPath).toBe('/messages/102'));
    await settle();
    expect(im.activeConversationId).toBe('102');
    expect(chatTitle(container)).toBe('同事乙');
    expect(hasMessageInput(container)).toBe(true);

    // 恢复只补一次：之后的列表刷新不再改动当前会话。
    void im.loadConversations();
    expect(requests).toHaveLength(4);
    requests[3].resolve(conversationList());
    await settle();
    expect(router.currentRoute.value.fullPath).toBe('/messages/102');
    expect(chatTitle(container)).toBe('同事乙');
  });

  it('会话夹具互不共享：创建的会话不会污染其他用例的数据', async () => {
    const first = conversationList();
    const second = conversationList();
    expect(first).not.toBe(second);
    expect(first[1]).not.toBe(second[1]);
    const { im } = await mountApp('/messages/101');
    await vi.waitFor(() => expect(im.conversations).toHaveLength(3));
    im.upsertConversation(conv104());
    expect(im.conversations.map((item) => String(item.conversationId))).toEqual(['104', '101', '102', '103']);
    expect(conversationList().map((item) => String(item.conversationId))).toEqual(['101', '102', '103']);
  });
});

describe('真实 App 临时私聊路由历史清理', () => {
  it('等待私聊期间全局搜索后返回不重复创建', async () => {
    vi.mocked(imApi.conversations).mockImplementation(async () => conversationList() as any);
    const pendingC = deferred<ImConversationSummaryResponse>();
    vi.mocked(imApi.startPrivateConversation)
      .mockReturnValueOnce(pendingC.promise as any)
      .mockResolvedValue(conv104() as any);
    const { router, container } = await mountApp('/messages/101');
    await vi.waitFor(() => expect(chatTitle(container)).toBe('同事甲'));
    await vi.waitFor(() => expect(desktop.navigate).toBeTypeOf('function'));
    await router.push({ path: '/messages', query: { targetUserId: '3' } });
    await vi.waitFor(() => expect(imApi.startPrivateConversation).toHaveBeenCalledWith('3'));
    await settle();
    await submitGlobalSearch(container, 'foo');
    await vi.waitFor(() => expect(router.currentRoute.value.fullPath).toBe('/messages?keyword=foo'));
    pendingC.resolve(conv104());
    await settle();
    expect(router.currentRoute.value.fullPath).toBe('/messages?keyword=foo');
    expect(imApi.startPrivateConversation).toHaveBeenCalledTimes(1);
    router.back();
    await vi.waitFor(() => expect(router.currentRoute.value.fullPath).toBe('/messages/101'));
    await settle();
    expect(chatTitle(container)).toBe('同事甲');
    expect(hasMessageInput(container)).toBe(true);
    expect(imApi.startPrivateConversation).toHaveBeenCalledTimes(1);
  });

  it('等待私聊期间桌面通知跳转后返回不重复创建', async () => {
    vi.mocked(imApi.conversations).mockImplementation(async () => conversationList() as any);
    const pendingC = deferred<ImConversationSummaryResponse>();
    vi.mocked(imApi.startPrivateConversation)
      .mockReturnValueOnce(pendingC.promise as any)
      .mockResolvedValue(conv104() as any);
    const { router, container, im } = await mountApp('/messages/101');
    await vi.waitFor(() => expect(chatTitle(container)).toBe('同事甲'));
    await vi.waitFor(() => expect(desktop.navigate).toBeTypeOf('function'));
    await router.push({ path: '/messages', query: { targetUserId: '3' } });
    await vi.waitFor(() => expect(imApi.startPrivateConversation).toHaveBeenCalledWith('3'));
    await settle();
    desktop.navigate!('/notifications');
    await vi.waitFor(() => expect(router.currentRoute.value.fullPath).toBe('/notifications'));
    pendingC.resolve(conv104());
    await settle();
    expect(router.currentRoute.value.fullPath).toBe('/notifications');
    expect(imApi.startPrivateConversation).toHaveBeenCalledTimes(1);
    router.back();
    await vi.waitFor(() => expect(router.currentRoute.value.fullPath).toBe('/messages/101'));
    await settle();
    expect(im.activeConversationId).toBe('101');
    expect(chatTitle(container)).toBe('同事甲');
    expect(hasMessageInput(container)).toBe(true);
    expect(imApi.startPrivateConversation).toHaveBeenCalledTimes(1);
  });
});
