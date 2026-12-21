import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick, reactive } from 'vue';
import ContactsView from './ContactsView.vue';
import MessagesView from './MessagesView.vue';
import { imApi } from '@/api';

const USER_A = '9007199254740991';
const USER_B = '9007199254740993';
const USER_C = '9007199254740995';

const fixture = vi.hoisted(() => ({
  route: null as any,
  router: { push: vi.fn(), replace: vi.fn() },
  session: {
    user: { userId: '1', displayName: 'self' },
    initialized: true,
    isAuthenticated: true,
    contacts: [] as any[],
    ensureOrgProfile: vi.fn(async () => undefined), loadOrgProfile: vi.fn(async () => undefined),
    displayName: 'self',
  },
  im: null as any,
  showToast: vi.fn(),
}));

vi.mock('vue', async (original) => ({
  ...await original<typeof import('vue')>(),
  onMounted: vi.fn(),
  onBeforeUnmount: vi.fn(),
  useSSRContext: () => ({ modules: new Set() }),
}));
vi.mock('vue-router', () => ({
  useRoute: () => fixture.route,
  useRouter: () => fixture.router,
  onBeforeRouteLeave: vi.fn(),
}));
vi.mock('@/stores/session', () => ({ useSessionStore: () => fixture.session }));
vi.mock('@/composables/useToast', () => ({ useToast: () => ({ show: fixture.showToast }) }));
vi.mock('@/composables/useUpload', () => ({ uploadImAttachment: vi.fn() }));
vi.mock('@/services/download', () => ({ downloadFile: vi.fn() }));
vi.mock('@/services/localData', () => ({ currentContext: vi.fn(async () => null), localStatus: {} }));
vi.mock('@/api', () => ({
  orgApi: { colleagues: vi.fn(), manager: vi.fn(), subordinates: vi.fn() },
  contactsApi: { listFriends: vi.fn(), updateFriendRemark: vi.fn() },
  imApi: { startPrivateConversation: vi.fn(), conversations: vi.fn(), messages: vi.fn(), detail: vi.fn(), groupFiles: vi.fn() },
  agentApi: { list: vi.fn() },
  fileApi: { list: vi.fn() },
}));
vi.mock('@/stores/im', async (original) => {
  const actual = await original<typeof import('@/stores/im')>();
  return { ...actual, useImStore: () => fixture.im };
});

const conversation = (conversationId: string, title: string) => ({
  conversationId,
  conversationType: 'PRIVATE',
  title,
  unreadCount: 0,
});

const convA = conversation('conv-a', '同事甲');
const convBExisting = conversation('conv-b-existing', '同事乙');
const convBNew = conversation('conv-b-new', '同事乙');
const convC = conversation('conv-c', '同事丙');

function makeIm(conversations: any[] = [], activeConversationId = '') {
  const im: any = {
    socketConnected: false,
    receivedMessage: null,
    conversations: [...conversations],
    messagesByConversation: {},
    detailsByConversation: {},
    activeConversationId,
    loadingConversations: {},
    loadingHistory: {},
    hasMoreMessages: {},
    messageErrors: {},
    sending: false,
  };
  im.upsertConversation = vi.fn((next: any) => {
    const index = im.conversations.findIndex((item: any) => String(item.conversationId) === String(next.conversationId));
    if (index >= 0) im.conversations[index] = next;
    else im.conversations.unshift(next);
  });
  im.selectConversation = vi.fn((id: string) => { im.activeConversationId = String(id); });
  im.loadConversations = vi.fn(async () => undefined);
  im.ensureConversationsLoaded = vi.fn(() => im.loadConversations());
  im.loadMessages = vi.fn(async () => undefined);
  im.loadDetail = vi.fn(async () => null);
  im.markRead = vi.fn(async () => undefined);
  return im;
}

const setupContacts = (): any => (ContactsView as unknown as { setup: Function }).setup({}, { expose: vi.fn() });
const setupMessages = (): any => (MessagesView as unknown as { setup: Function }).setup({}, { expose: vi.fn() });
const flush = async () => { await Promise.resolve(); await nextTick(); await Promise.resolve(); };

function mountMessages(options: { targetUserId?: string; conversations?: any[]; activeConversationId?: string } = {}) {
  fixture.route = reactive({
    params: {},
    query: options.targetUserId ? { targetUserId: options.targetUserId } : {},
  });
  fixture.im = makeIm(options.conversations ?? [], options.activeConversationId ?? '');
  return setupMessages();
}

beforeEach(() => {
  vi.clearAllMocks();
  fixture.route = reactive({ params: {}, query: {} });
  fixture.router.push.mockResolvedValue(undefined);
  fixture.router.replace.mockResolvedValue(undefined);
  fixture.im = makeIm();
  fixture.session.user = { userId: '1', displayName: 'self' };
  fixture.session.initialized = true;
  fixture.session.isAuthenticated = true;
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('通讯录发起私聊路由映射', () => {
  it('发消息携带完整目标用户 ID，不再用姓名作为会话搜索关键词', () => {
    const view = setupContacts();
    view.sendMessage({ userId: USER_B, realName: '同事乙' });
    expect(fixture.router.push).toHaveBeenCalledWith({
      path: '/messages',
      query: { targetUserId: USER_B },
    });
    expect(fixture.router.push.mock.calls[0][0].query).not.toHaveProperty('keyword');
  });
});

describe('消息页按目标用户打开私聊', () => {
  it('首次私聊调用 startPrivateConversation，打开新会话而不是恢复上次的同事甲', async () => {
    vi.mocked(imApi.startPrivateConversation).mockResolvedValue(convBNew as any);
    mountMessages({ targetUserId: USER_B, conversations: [convA], activeConversationId: 'conv-a' });
    await vi.waitFor(() => expect(fixture.router.replace).toHaveBeenCalledWith({
      name: 'messages-detail', params: { conversationId: 'conv-b-new' },
    }));
    expect(imApi.startPrivateConversation).toHaveBeenCalledOnce();
    expect(imApi.startPrivateConversation).toHaveBeenCalledWith(USER_B);
    expect(fixture.im.upsertConversation).toHaveBeenCalledWith(convBNew);
    expect(fixture.im.selectConversation).toHaveBeenCalledWith('conv-b-new');
    expect(fixture.im.selectConversation).not.toHaveBeenCalledWith('conv-a');
    expect(fixture.im.activeConversationId).toBe('conv-b-new');
    expect(fixture.im.loadConversations).not.toHaveBeenCalled();
  });

  it('既有会话复用接口返回的会话，不新增重复私聊也不误开同事甲', async () => {
    vi.mocked(imApi.startPrivateConversation).mockResolvedValue(convBExisting as any);
    mountMessages({ targetUserId: USER_B, conversations: [convA, convBExisting], activeConversationId: 'conv-a' });
    await vi.waitFor(() => expect(fixture.router.replace).toHaveBeenCalledWith({
      name: 'messages-detail', params: { conversationId: 'conv-b-existing' },
    }));
    expect(imApi.startPrivateConversation).toHaveBeenCalledWith(USER_B);
    expect(fixture.im.selectConversation).toHaveBeenCalledWith('conv-b-existing');
    expect(fixture.im.selectConversation).not.toHaveBeenCalledWith('conv-a');
    expect(fixture.im.conversations.filter((item: any) => item.conversationId === 'conv-b-existing')).toHaveLength(1);
    expect(fixture.im.conversations).toHaveLength(2);
  });

  it('不同同事依次发起时分别使用各自的用户 ID 打开对应会话', async () => {
    vi.mocked(imApi.startPrivateConversation)
      .mockResolvedValueOnce(convBNew as any)
      .mockResolvedValueOnce(convC as any);
    const view = mountMessages({ targetUserId: USER_B, conversations: [convA], activeConversationId: 'conv-a' });
    await vi.waitFor(() => expect(fixture.im.selectConversation).toHaveBeenCalledWith('conv-b-new'));
    fixture.route.query.targetUserId = USER_C;
    await flush();
    await vi.waitFor(() => expect(fixture.im.selectConversation).toHaveBeenCalledWith('conv-c'));
    expect(vi.mocked(imApi.startPrivateConversation).mock.calls).toEqual([[USER_B], [USER_C]]);
    expect(fixture.router.replace).toHaveBeenLastCalledWith({
      name: 'messages-detail', params: { conversationId: 'conv-c' },
    });
    expect(view).toBeTruthy();
  });

  it('快速切换目标时迟到的旧响应不会覆盖后来打开的会话', async () => {
    let resolveB!: (value: any) => void;
    let resolveC!: (value: any) => void;
    vi.mocked(imApi.startPrivateConversation).mockImplementation((target: any) => {
      if (String(target) === USER_B) return new Promise((resolve) => { resolveB = resolve; }) as any;
      return new Promise((resolve) => { resolveC = resolve; }) as any;
    });
    mountMessages({ targetUserId: USER_B, conversations: [convA], activeConversationId: 'conv-a' });
    await vi.waitFor(() => expect(imApi.startPrivateConversation).toHaveBeenCalledWith(USER_B));
    fixture.route.query.targetUserId = USER_C;
    await flush();
    await vi.waitFor(() => expect(imApi.startPrivateConversation).toHaveBeenCalledWith(USER_C));
    resolveC(convC);
    await vi.waitFor(() => expect(fixture.im.selectConversation).toHaveBeenCalledWith('conv-c'));
    resolveB(convBNew);
    await flush();
    expect(fixture.im.upsertConversation).not.toHaveBeenCalledWith(convBNew);
    expect(fixture.im.selectConversation).not.toHaveBeenCalledWith('conv-b-new');
    expect(fixture.im.activeConversationId).toBe('conv-c');
    expect(fixture.router.replace).toHaveBeenLastCalledWith({
      name: 'messages-detail', params: { conversationId: 'conv-c' },
    });
  });

  it('同一目标重复点击复用进行中的请求，只发起一次创建接口', async () => {
    let resolve!: (value: any) => void;
    vi.mocked(imApi.startPrivateConversation).mockImplementation(() => new Promise((done) => { resolve = done; }) as any);
    const view = mountMessages({ targetUserId: USER_B });
    await vi.waitFor(() => expect(imApi.startPrivateConversation).toHaveBeenCalledOnce());
    const second = view.openPrivateConversation(USER_B);
    const third = view.openPrivateConversation(USER_B);
    resolve(convBNew);
    await Promise.all([second, third]);
    await vi.waitFor(() => expect(fixture.router.replace).toHaveBeenCalledWith({
      name: 'messages-detail', params: { conversationId: 'conv-b-new' },
    }));
    expect(imApi.startPrivateConversation).toHaveBeenCalledOnce();
    expect(fixture.im.selectConversation).toHaveBeenCalledOnce();
    expect(fixture.router.replace).toHaveBeenCalledOnce();
  });

  it('相同目标重复点击在完成前后都不重复创建会话', async () => {
    vi.mocked(imApi.startPrivateConversation).mockResolvedValue(convBExisting as any);
    const view = mountMessages({ targetUserId: USER_B, conversations: [convA, convBExisting], activeConversationId: 'conv-a' });
    await vi.waitFor(() => expect(fixture.router.replace).toHaveBeenCalledWith({
      name: 'messages-detail', params: { conversationId: 'conv-b-existing' },
    }));
    await view.openPrivateConversation(USER_B);
    vi.mocked(imApi.startPrivateConversation).mockResolvedValue(convBExisting as any);
    await view.openPrivateConversation(USER_B);
    await flush();
    expect(vi.mocked(imApi.startPrivateConversation).mock.calls).toEqual([[USER_B], [USER_B], [USER_B]]);
    expect(fixture.im.conversations.filter((item: any) => item.conversationId === 'conv-b-existing')).toHaveLength(1);
    expect(fixture.im.activeConversationId).toBe('conv-b-existing');
  });

  it('超长字符串用户 ID 从通讯录到创建接口保持完整字符串', async () => {
    const longId = '90071992547409931234567890123456789012345678901234567890';
    const contacts = setupContacts();
    contacts.sendMessage({ userId: longId, realName: '超长ID同事' });
    expect(fixture.router.push).toHaveBeenCalledWith({
      path: '/messages', query: { targetUserId: longId },
    });
    vi.mocked(imApi.startPrivateConversation).mockResolvedValue(convBNew as any);
    mountMessages({ targetUserId: longId });
    await vi.waitFor(() => expect(fixture.router.replace).toHaveBeenCalledWith({
      name: 'messages-detail', params: { conversationId: 'conv-b-new' },
    }));
    expect(imApi.startPrivateConversation).toHaveBeenCalledWith(longId);
    expect(fixture.router.push.mock.calls[0][0].query.targetUserId).toBe(longId);
  });

  it('初始化等待期间指定目标时禁止默认恢复抢占', async () => {
    let finishList!: (conversations: any[]) => void;
    let finishPrivate!: (value: any) => void;
    vi.mocked(imApi.startPrivateConversation).mockImplementationOnce(() => new Promise((resolve) => { finishPrivate = resolve; }) as any);
    fixture.route = reactive({ params: {}, query: {} });
    fixture.im = makeIm([], '');
    fixture.im.loadConversations = vi.fn(() => new Promise<void>((resolve) => {
      finishList = (items) => { fixture.im.conversations = items; resolve(); };
    }));
    setupMessages();
    fixture.route.query.targetUserId = USER_C;
    await flush();
    expect(imApi.startPrivateConversation).toHaveBeenCalledWith(USER_C);
    finishList([convA]);
    await flush();
    expect(fixture.im.selectConversation).not.toHaveBeenCalledWith('conv-a');
    expect(fixture.router.replace).not.toHaveBeenCalledWith({
      name: 'messages-detail', params: { conversationId: 'conv-a' },
    });
    finishPrivate(convC);
    await vi.waitFor(() => expect(fixture.router.replace).toHaveBeenCalledWith({
      name: 'messages-detail', params: { conversationId: 'conv-c' },
    }));
    expect(fixture.im.selectConversation).toHaveBeenCalledWith('conv-c');
  });

  it('账号切换后旧私聊响应不写入新账号', async () => {
    let finish!: (value: any) => void;
    vi.mocked(imApi.startPrivateConversation).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }) as any);
    mountMessages({ targetUserId: USER_C });
    await vi.waitFor(() => expect(imApi.startPrivateConversation).toHaveBeenCalledWith(USER_C));
    fixture.session.user = { userId: '2', displayName: 'other' };
    finish(convC);
    await flush();
    expect(fixture.im.upsertConversation).not.toHaveBeenCalled();
    expect(fixture.im.selectConversation).not.toHaveBeenCalled();
    expect(fixture.router.replace).not.toHaveBeenCalled();
  });

  it('创建接口失败时提示错误、不误选旧会话，并可重试成功', async () => {
    vi.mocked(imApi.startPrivateConversation).mockRejectedValueOnce(new Error('只能和直属上级、直属下级或同群成员发起私聊'));
    const view = mountMessages({ targetUserId: USER_B, conversations: [convA], activeConversationId: 'conv-a' });
    await vi.waitFor(() => expect(fixture.showToast).toHaveBeenCalledWith('只能和直属上级、直属下级或同群成员发起私聊'));
    expect(fixture.im.selectConversation).not.toHaveBeenCalled();
    expect(fixture.im.upsertConversation).not.toHaveBeenCalled();
    expect(fixture.router.replace).toHaveBeenCalledWith({ name: 'messages' });
    await flush();
    vi.mocked(imApi.startPrivateConversation).mockResolvedValueOnce(convBNew as any);
    await view.openPrivateConversation(USER_B);
    await vi.waitFor(() => expect(fixture.router.replace).toHaveBeenCalledWith({
      name: 'messages-detail', params: { conversationId: 'conv-b-new' },
    }));
    expect(fixture.im.activeConversationId).toBe('conv-b-new');
  });

  it('无目标参数时保持原有会话恢复逻辑，不触发私聊创建接口', async () => {
    mountMessages({ conversations: [convA, convBExisting], activeConversationId: 'conv-b-existing' });
    await vi.waitFor(() => expect(fixture.router.replace).toHaveBeenCalledWith({
      name: 'messages-detail', params: { conversationId: 'conv-b-existing' },
    }));
    expect(imApi.startPrivateConversation).not.toHaveBeenCalled();
    expect(fixture.im.selectConversation).toHaveBeenCalledWith('conv-b-existing');
  });
});
