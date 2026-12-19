import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRenderer, defineComponent, h, nextTick } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { createMemoryHistory, createRouter, RouterView } from 'vue-router';
import ContactsView from './ContactsView.vue';
import MessagesView from './MessagesView.vue';
import { useSessionStore } from '@/stores/session';
import { useImStore } from '@/stores/im';
import { imApi, orgApi, contactsApi } from '@/api';
import type { ImConversationSummaryResponse } from '@/api/types';

vi.mock('vue', async (original) => {
  const actual = await original<typeof import('vue')>();
  const passthrough = actual.defineComponent({
    inheritAttrs: false,
    setup: (_props, { slots }) => () => slots.default?.(),
  });
  return { ...actual, Transition: passthrough, TransitionGroup: passthrough };
});
vi.mock('@/api', () => ({
  imApi: {
    startPrivateConversation: vi.fn(), conversations: vi.fn(), messages: vi.fn(), detail: vi.fn(),
    groupFiles: vi.fn(), sendMessage: vi.fn(), recallMessage: vi.fn(), deleteMessage: vi.fn(),
    updatePreference: vi.fn(), updateReadPosition: vi.fn(), createMessageAttachmentDownloadTicket: vi.fn(),
  },
  orgApi: {
    profile: vi.fn(), manager: vi.fn(), subordinates: vi.fn(), colleagues: vi.fn(), preferences: vi.fn(),
  },
  contactsApi: { listFriends: vi.fn(), updateFriendRemark: vi.fn() },
  agentApi: { list: vi.fn() },
  fileApi: { list: vi.fn(), downloadUrl: vi.fn() },
  authApi: {},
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
  classList: { add: () => void; remove: () => void };
  getBoundingClientRect: () => { top: number; bottom: number; left: number; right: number; width: number; height: number };
  querySelectorAll: () => TestNode[];
  querySelector: () => null;
  scrollIntoView: () => void;
  focus: () => void;
  addEventListener: () => void;
  removeEventListener: () => void;
}

function createTestNode(type: string): TestNode {
  return {
    type, text: '', props: {}, children: [], parent: null, dataset: {}, style: {},
    scrollHeight: 0, scrollTop: 0, clientHeight: 0, scrollLeft: 0, clientWidth: 0,
    classList: { add: () => undefined, remove: () => undefined },
    getBoundingClientRect: () => ({ top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 }),
    querySelectorAll: () => [],
    querySelector: () => null,
    scrollIntoView: () => undefined,
    focus: () => undefined,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  };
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
  for (const child of node.children) {
    result.push(child, ...descendants(child));
  }
  return result;
}

function hasClass(node: TestNode, name: string): boolean {
  const value = node.props.class;
  if (!value) return false;
  if (typeof value === 'string') return value.split(/\s+/).includes(name);
  if (Array.isArray(value)) return value.some((item) => item && hasClass({ ...node, props: { class: item } }, name));
  if (typeof value === 'object') return Boolean(value[name]);
  return false;
}

function elements(node: TestNode): TestNode[] {
  return descendants(node).filter((item) => !item.type.startsWith('#'));
}

function chatTitle(container: TestNode): string {
  const wrap = elements(container).find((item) => hasClass(item, 'im-chat-name'));
  return wrap ? collectText(wrap).trim() : '';
}

function hasMessageInput(container: TestNode): boolean {
  return elements(container).some((item) => item.type === 'textarea'
    && String(item.props.placeholder ?? '').includes('输入消息'));
}

function click(node: TestNode | undefined) {
  if (!node) throw new Error('target not found');
  const handler = node.props.onClick;
  if (typeof handler === 'function') handler({ preventDefault() {}, stopPropagation() {}, target: node, currentTarget: node });
  else if (Array.isArray(handler)) handler.forEach((item) => typeof item === 'function' && item({ preventDefault() {}, stopPropagation() {}, target: node, currentTarget: node }));
}

function findContactSendButton(container: TestNode, name: string): TestNode | undefined {
  const member = elements(container).find((item) => hasClass(item, 'ct-member') && collectText(item).includes(name));
  return member ? descendants(member).find((item) => item.type === 'button' && collectText(item).includes('发消息')) : undefined;
}

function findConversationButton(container: TestNode, title: string): TestNode | undefined {
  return elements(container).find((item) => item.type === 'button' && hasClass(item, 'im-conv') && collectText(item).includes(title));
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

const conv101 = conversation('101', '同事甲');
const conv102 = conversation('102', '同事乙');
const conv103 = conversation('103', '项目群', 'GROUP');
const conv104 = conversation('104', '同事丙');
const convB = conversation('102', '同事乙');

const desktop = { draftActive: '', cacheContext: null as string | null };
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
    replaceMessages: vi.fn(async () => undefined),
    clearMessages: vi.fn(async () => undefined),
    removeMessage: vi.fn(async () => undefined),
    pendingOperations: vi.fn(async () => []),
    listMessages: vi.fn(async () => []),
  };
  vi.stubGlobal('window', {
    localStorage, workforceDesktop,
    setTimeout: vi.fn(() => 1), clearTimeout: vi.fn(),
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
    matchMedia: vi.fn(() => ({ matches: false })),
    location: { protocol: 'http:' },
    innerWidth: 1280, innerHeight: 900,
    open: vi.fn(),
  });
  vi.stubGlobal('localStorage', localStorage);
  vi.stubGlobal('Element', class Element {});
  vi.stubGlobal('Node', class Node {});
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { callback(0); return 1; });
}

async function flushUi(times = 4) {
  for (let i = 0; i < times; i += 1) {
    await Promise.resolve();
    await nextTick();
  }
}

async function settle() {
  await new Promise<void>((resolve) => globalThis.setTimeout(resolve, 20));
  await flushUi();
}

async function mountAt(path: string, prepare?: (session: ReturnType<typeof useSessionStore>, im: ReturnType<typeof useImStore>) => void) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const session = useSessionStore();
  session.user = { userId: 'self', loginName: 'self', displayName: 'Self' };
  session.initialized = true;
  const im = useImStore();
  prepare?.(session, im);
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/contacts', name: 'contacts', component: ContactsView },
      { path: '/messages', name: 'messages', component: MessagesView },
      { path: '/messages/:conversationId', name: 'messages-detail', component: MessagesView },
      { path: '/workbench', name: 'workbench', component: defineComponent({ setup: () => () => h('div', 'workbench') }) },
      { path: '/login', name: 'login', component: defineComponent({ setup: () => () => h('div', 'login') }) },
    ],
  });
  await router.push(path);
  await router.isReady();
  const container = createTestNode('#root');
  const Root = defineComponent({ name: 'TestRoot', setup: () => () => h(RouterView) });
  const app = renderer.createApp(Root);
  app.use(pinia);
  app.use(router);
  app.provide(Symbol.for('v-scx'), { modules: new Set<string>() });
  app.mount(container);
  mountedApps.push(app);
  await flushUi();
  return { app, router, pinia, container, session, im };
}

beforeEach(() => {
  vi.clearAllMocks();
  desktop.draftActive = '';
  desktop.cacheContext = null;
  vi.mocked(orgApi.profile).mockResolvedValue(null as any);
  vi.mocked(orgApi.manager).mockResolvedValue(null as any);
  vi.mocked(orgApi.subordinates).mockResolvedValue([] as any);
  vi.mocked(orgApi.colleagues).mockResolvedValue([
    { userId: '3', realName: '同事丙', primaryDeptName: '研发部', positionName: '工程师' },
    { userId: '2', realName: '同事乙', primaryDeptName: '研发部', positionName: '工程师' },
  ] as any);
  vi.mocked(orgApi.preferences).mockResolvedValue(null as any);
  vi.mocked(contactsApi.listFriends).mockResolvedValue([] as any);
  vi.mocked(imApi.conversations).mockResolvedValue([] as any);
  vi.mocked(imApi.messages).mockResolvedValue([] as any);
  vi.mocked(imApi.detail).mockImplementation(async (id: any) => ({ conversation: conversation(String(id), '会话'), members: [] }) as any);
  vi.mocked(imApi.groupFiles).mockResolvedValue([] as any);
  stubBrowser();
});

afterEach(() => {
  for (const app of mountedApps.splice(0)) app.unmount();
  vi.unstubAllGlobals();
});

describe('私聊路由真实 Vue Router + Pinia 集成', () => {
  it('旧列表迟到不能覆盖新建私聊，路由/选中/列表/标题/输入框保持一致', async () => {
    const oldList = deferred<ImConversationSummaryResponse[]>();
    vi.mocked(imApi.conversations).mockReturnValueOnce(oldList.promise as any);
    vi.mocked(imApi.startPrivateConversation).mockResolvedValue(conv104 as any);
    const { router, container, im } = await mountAt('/messages/101', (_session, store) => {
      store.conversations = [conv101, conv102, conv103];
      store.activeConversationId = '101';
    });
    await vi.waitFor(() => expect(imApi.conversations).toHaveBeenCalledTimes(1));
    await router.push('/contacts');
    await vi.waitFor(() => expect(findContactSendButton(container, '同事丙')).toBeTruthy());
    click(findContactSendButton(container, '同事丙'));
    await vi.waitFor(() => expect(router.currentRoute.value.fullPath).toBe('/messages/104'));
    expect(imApi.startPrivateConversation).toHaveBeenCalledWith('3');
    expect(chatTitle(container)).toBe('同事丙');
    expect(hasMessageInput(container)).toBe(true);

    oldList.resolve([conv101, conv102, conv103]);
    await flushUi();
    expect(router.currentRoute.value.fullPath).toBe('/messages/104');
    expect(im.activeConversationId).toBe('104');
    expect(im.conversations.map((item) => String(item.conversationId))).toContain('104');
    expect(chatTitle(container)).toBe('同事丙');
    expect(hasMessageInput(container)).toBe(true);
    expect(imApi.startPrivateConversation).toHaveBeenCalledTimes(1);
  });

  it('初始化恢复不能抢占明确指定的目标，也不短暂显示旧联系人', async () => {
    const initialList = deferred<ImConversationSummaryResponse[]>();
    const privateC = deferred<ImConversationSummaryResponse>();
    vi.mocked(imApi.conversations).mockReturnValueOnce(initialList.promise as any);
    vi.mocked(imApi.startPrivateConversation).mockReturnValueOnce(privateC.promise as any);
    desktop.draftActive = '101';
    desktop.cacheContext = 'scope';
    const { router, container, im } = await mountAt('/messages', (_session, store) => {
      store.conversations = [];
      store.activeConversationId = '';
    });
    await vi.waitFor(() => expect(imApi.conversations).toHaveBeenCalledTimes(1));

    await router.push({ path: '/messages', query: { targetUserId: '3' } });
    await vi.waitFor(() => expect(imApi.startPrivateConversation).toHaveBeenCalledWith('3'));

    initialList.resolve([conv101]);
    await settle();
    expect(router.currentRoute.value.fullPath).toBe('/messages?targetUserId=3');
    expect(im.activeConversationId).toBe('');
    expect(chatTitle(container)).toBe('');
    expect(hasMessageInput(container)).toBe(false);

    privateC.resolve(conv104);
    await vi.waitFor(() => expect(im.activeConversationId).toBe('104'));
    await flushUi();
    expect(router.currentRoute.value.fullPath).toBe('/messages/104');
    expect(im.conversations.map((item) => String(item.conversationId))).toEqual(['104', '101']);
    expect(chatTitle(container)).toBe('同事丙');
    expect(hasMessageInput(container)).toBe(true);
    expect(imApi.startPrivateConversation).toHaveBeenCalledTimes(1);
  });

  it('初始化等待期间目标失败不能自动跳转到其他会话', async () => {
    const initialList = deferred<ImConversationSummaryResponse[]>();
    vi.mocked(imApi.conversations).mockReturnValueOnce(initialList.promise as any);
    vi.mocked(imApi.startPrivateConversation).mockRejectedValueOnce(new Error('无权限'));
    desktop.draftActive = '101';
    desktop.cacheContext = 'scope';
    const { router, container, im } = await mountAt('/messages', (_session, store) => {
      store.conversations = [];
      store.activeConversationId = '';
    });
    await vi.waitFor(() => expect(imApi.conversations).toHaveBeenCalledTimes(1));
    await router.push({ path: '/messages', query: { targetUserId: '3' } });
    await vi.waitFor(() => expect(imApi.startPrivateConversation).toHaveBeenCalledWith('3'));
    await vi.waitFor(() => expect(router.currentRoute.value.fullPath).toBe('/messages'));

    initialList.resolve([conv101]);
    await settle();
    expect(router.currentRoute.value.fullPath).toBe('/messages');
    expect(im.activeConversationId).toBe('');
    expect(im.conversations.map((item) => String(item.conversationId))).toEqual(['101']);
    expect(chatTitle(container)).toBe('');
    expect(hasMessageInput(container)).toBe(false);
    expect(imApi.startPrivateConversation).toHaveBeenCalledTimes(1);
  });

  it('取消私聊后返回不能重复创建，并回到正常上一页', async () => {
    const pendingC = deferred<ImConversationSummaryResponse>();
    vi.mocked(imApi.startPrivateConversation).mockImplementation((userId: any) => {
      if (String(userId) === '3') return pendingC.promise as any;
      return Promise.resolve(convB) as any;
    });
    const { router, container, im } = await mountAt('/contacts', (_session, store) => {
      store.conversations = [convB];
    });
    await vi.waitFor(() => expect(findContactSendButton(container, '同事丙')).toBeTruthy());
    click(findContactSendButton(container, '同事丙'));
    await vi.waitFor(() => expect(imApi.startPrivateConversation).toHaveBeenCalledWith('3'));
    await vi.waitFor(() => expect(findConversationButton(container, '同事乙')).toBeTruthy());

    click(findConversationButton(container, '同事乙'));
    await vi.waitFor(() => expect(router.currentRoute.value.fullPath).toBe('/messages/102'));
    pendingC.resolve(conv104);
    await flushUi();
    expect(router.currentRoute.value.fullPath).toBe('/messages/102');
    expect(im.activeConversationId).toBe('102');
    expect(chatTitle(container)).toBe('同事乙');
    expect(hasMessageInput(container)).toBe(true);
    expect(imApi.startPrivateConversation).toHaveBeenCalledTimes(1);
    expect(im.conversations.map((item) => String(item.conversationId))).not.toContain('104');

    router.back();
    await vi.waitFor(() => expect(router.currentRoute.value.path).toBe('/contacts'));
    await flushUi();
    expect(router.currentRoute.value.path).toBe('/contacts');
    expect(imApi.startPrivateConversation).toHaveBeenCalledTimes(1);
  });

  it('接口失败后返回通讯录重新点击同一同事能够成功', async () => {
    vi.mocked(imApi.startPrivateConversation).mockRejectedValueOnce(new Error('只能和直属上级、直属下级或同群成员发起私聊'))
      .mockResolvedValueOnce(conv104 as any);
    const { router, container, im } = await mountAt('/contacts');
    await vi.waitFor(() => expect(findContactSendButton(container, '同事丙')).toBeTruthy());
    click(findContactSendButton(container, '同事丙'));
    await vi.waitFor(() => expect(router.currentRoute.value.fullPath).toBe('/messages'));
    await flushUi();
    expect(chatTitle(container)).toBe('');
    expect(hasMessageInput(container)).toBe(false);

    router.back();
    await vi.waitFor(() => expect(router.currentRoute.value.path).toBe('/contacts'));
    await vi.waitFor(() => expect(findContactSendButton(container, '同事丙')).toBeTruthy());
    click(findContactSendButton(container, '同事丙'));
    await vi.waitFor(() => expect(router.currentRoute.value.fullPath).toBe('/messages/104'));
    expect(imApi.startPrivateConversation).toHaveBeenCalledTimes(2);
    expect(vi.mocked(imApi.startPrivateConversation).mock.calls).toEqual([['3'], ['3']]);
    expect(im.activeConversationId).toBe('104');
    expect(chatTitle(container)).toBe('同事丙');
    expect(hasMessageInput(container)).toBe(true);
  });

  it('普通会话之间仍保持正常前进和返回', async () => {
    vi.mocked(imApi.conversations).mockResolvedValue([conv101, convB] as any);
    const { router, container, im } = await mountAt('/messages/101', (_session, store) => {
      store.conversations = [conv101, convB];
      store.activeConversationId = '101';
    });
    await vi.waitFor(() => expect(chatTitle(container)).toBe('同事甲'));
    click(findConversationButton(container, '同事乙'));
    await vi.waitFor(() => expect(router.currentRoute.value.fullPath).toBe('/messages/102'));
    expect(im.activeConversationId).toBe('102');
    expect(chatTitle(container)).toBe('同事乙');
    expect(hasMessageInput(container)).toBe(true);
    router.back();
    await vi.waitFor(() => expect(router.currentRoute.value.fullPath).toBe('/messages/101'));
    expect(im.activeConversationId).toBe('101');
    expect(chatTitle(container)).toBe('同事甲');
    expect(hasMessageInput(container)).toBe(true);
    expect(imApi.startPrivateConversation).not.toHaveBeenCalled();
  });

  it('快速切换多个联系人时以最后一次选择为准', async () => {
    const pending3 = deferred<ImConversationSummaryResponse>();
    const pending4 = deferred<ImConversationSummaryResponse>();
    const conv3 = conversation('conv3', '同事三');
    const conv4 = conversation('conv4', '同事四');
    const conv5 = conversation('conv5', '同事五');
    vi.mocked(imApi.startPrivateConversation).mockImplementation((userId: any) => {
      if (String(userId) === '3') return pending3.promise as any;
      if (String(userId) === '4') return pending4.promise as any;
      return Promise.resolve(conv5) as any;
    });
    const { router, container, im } = await mountAt('/messages?targetUserId=3');
    await vi.waitFor(() => expect(imApi.startPrivateConversation).toHaveBeenCalledWith('3'));
    await router.push({ path: '/messages', query: { targetUserId: '4' } });
    await vi.waitFor(() => expect(imApi.startPrivateConversation).toHaveBeenCalledWith('4'));
    await router.push({ path: '/messages', query: { targetUserId: '5' } });
    await vi.waitFor(() => expect(router.currentRoute.value.fullPath).toBe('/messages/conv5'));
    pending4.resolve(conv4);
    pending3.resolve(conv3);
    await flushUi();
    expect(router.currentRoute.value.fullPath).toBe('/messages/conv5');
    expect(im.activeConversationId).toBe('conv5');
    expect(im.conversations.map((item) => String(item.conversationId))).toEqual(['conv5']);
    expect(chatTitle(container)).toBe('同事五');
    expect(hasMessageInput(container)).toBe(true);
    expect(vi.mocked(imApi.startPrivateConversation).mock.calls).toEqual([['3'], ['4'], ['5']]);
  });
});
