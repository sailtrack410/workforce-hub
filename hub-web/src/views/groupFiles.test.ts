import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { effectScope, nextTick, reactive, type EffectScope } from 'vue';
import MessagesView from './MessagesView.vue';
import { imApi } from '@/api';
import type { ImGroupFileResponse } from '@/api/types';

const fixture = vi.hoisted(() => ({
  route: null as any,
  router: { push: vi.fn(async () => undefined), replace: vi.fn(async () => undefined) },
  session: null as any,
  im: null as any,
  toast: null as any,
}));

vi.mock('vue', async (original) => ({
  ...await original<typeof import('vue')>(),
  onMounted: vi.fn(),
  onBeforeUnmount: vi.fn(),
  onBeforeRouteLeave: vi.fn(),
  useSSRContext: () => ({ modules: new Set() }),
}));
vi.mock('vue-router', () => ({
  useRoute: () => fixture.route,
  useRouter: () => fixture.router,
  onBeforeRouteLeave: vi.fn(),
}));
vi.mock('@/stores/session', () => ({ useSessionStore: () => fixture.session }));
vi.mock('@/stores/im', async (original) => {
  const actual = await original<typeof import('@/stores/im')>();
  return { ...actual, useImStore: () => fixture.im };
});
vi.mock('@/composables/useToast', () => ({ useToast: () => ({ message: fixture.toast, show: vi.fn() }) }));
vi.mock('@/api', () => ({
  imApi: {
    groupFiles: vi.fn(), conversations: vi.fn(), messages: vi.fn(), detail: vi.fn(),
    startPrivateConversation: vi.fn(), createGroupFileDownloadTicket: vi.fn(),
    attachmentDownloadUrl: (ticketNo: string) => `/api/employee/im/attachments/download/${ticketNo}`,
  },
  orgApi: { profile: vi.fn(), manager: vi.fn(), subordinates: vi.fn(), colleagues: vi.fn(), preferences: vi.fn() },
  contactsApi: { listFriends: vi.fn(), updateFriendRemark: vi.fn() },
  authApi: { me: vi.fn(), logout: vi.fn(), login: vi.fn() },
  notificationApi: { unreadCount: vi.fn(), list: vi.fn() },
  agentApi: { list: vi.fn() },
  fileApi: { list: vi.fn(), createDownloadTicket: vi.fn(), downloadUrl: vi.fn() },
}));

const conversation = (conversationId: string, conversationType: string, title = '测试群') => ({
  conversationId, conversationType, title, unreadCount: 0,
});
const groupFile = (attachmentRefId: string, displayName = `文件-${attachmentRefId}`, extra = {}) => ({
  attachmentRefId, conversationId: '101', displayName, mimeType: 'text/plain', fileSize: 12,
  uploaderId: '1', uploaderName: '测试甲', createdAt: '2026-12-20T10:00:00', canDelete: false, ...extra,
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
const flush = async () => { await Promise.resolve(); await nextTick(); await Promise.resolve(); await nextTick(); };

let scope: EffectScope;
function setupView(pathId = '101') {
  fixture.route = reactive({ params: { conversationId: pathId }, query: {}, fullPath: `/messages/${pathId}` });
  fixture.session = reactive({
    user: { userId: '1', loginName: 'p1.jia', displayName: '测试甲' },
    profile: null, initialized: false, isAuthenticated: true, contacts: [], displayName: '测试甲',
    loadOrgProfile: vi.fn(async () => undefined), logout: vi.fn(), clearLocalSession: vi.fn(),
  });
  fixture.im = reactive({
    conversations: [
      conversation('101', 'GROUP', '测试群A'),
      conversation('102', 'GROUP', '测试群B'),
      conversation('103', 'PRIVATE', '私聊'),
      conversation('104', 'AGENT', 'AI 助手'),
    ],
    messagesByConversation: {}, detailsByConversation: {}, activeConversationId: pathId,
    loadingConversations: {}, loadingHistory: {}, hasMoreMessages: {}, messageErrors: {},
    socketConnected: true, receivedMessage: null, sending: false, conversationsLoaded: false,
    ensureConversationsLoaded: vi.fn(async () => undefined), loadConversations: vi.fn(async () => undefined),
    loadMessages: vi.fn(async () => undefined), loadDetail: vi.fn(async () => undefined),
    loadOlderMessages: vi.fn(async () => undefined), markRead: vi.fn(async () => undefined),
    selectConversation: vi.fn(), upsertConversation: vi.fn(), sendFile: vi.fn(async () => undefined),
    sendText: vi.fn(async () => undefined), resetMessageHistory: vi.fn(async () => undefined),
  });
  scope = effectScope();
  return scope.run(() => (MessagesView as unknown as { setup: Function }).setup({}, { expose: vi.fn() }))!;
}
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(imApi.groupFiles).mockResolvedValue([] as any);
  fixture.toast = reactive({ value: '' });
});
afterEach(() => {
  scope?.stop();
  vi.unstubAllGlobals();
});

describe('群文件加载状态与隔离（任务点 A）', () => {
  it('首屏已在群聊时立即加载且只请求一次；重复调用不发起无必要请求', async () => {
    const pending = deferred<ImGroupFileResponse[]>();
    vi.mocked(imApi.groupFiles).mockReturnValueOnce(pending.promise as any);
    const view = setupView('101');
    await flush();
    expect(imApi.groupFiles).toHaveBeenCalledTimes(1);
    expect(imApi.groupFiles).toHaveBeenCalledWith('101');
    expect(view.groupFilesLoading.value).toBe(true);
    view.loadGroupFiles();
    await flush();
    expect(imApi.groupFiles).toHaveBeenCalledTimes(1);
    pending.resolve([groupFile('9007199254740993', '群资料.txt')]);
    await flush();
    expect(view.groupFiles.value.map((file: any) => file.attachmentRefId)).toEqual(['9007199254740993']);
    expect(view.groupFilesLoading.value).toBe(false);
    expect(view.groupFilesError.value).toBe('');
    expect(view.groupFilesLoaded.value).toBe(true);
  });

  it('私聊、助手和空会话不请求群文件，切换时立即清空旧数据与错误', async () => {
    vi.mocked(imApi.groupFiles).mockResolvedValueOnce([groupFile('11')] as any);
    const view = setupView('101');
    await flush();
    expect(view.groupFiles.value).toHaveLength(1);
    const countAfterGroup = vi.mocked(imApi.groupFiles).mock.calls.length;
    fixture.route.params.conversationId = '103';
    await flush();
    expect(imApi.groupFiles).toHaveBeenCalledTimes(countAfterGroup);
    expect(view.groupFiles.value).toEqual([]);
    expect(view.groupFilesLoading.value).toBe(false);
    expect(view.groupFilesError.value).toBe('');
    expect(view.groupFilesLoaded.value).toBe(false);
    fixture.route.params.conversationId = '104';
    await flush();
    expect(imApi.groupFiles).toHaveBeenCalledTimes(countAfterGroup);
    expect(view.groupFiles.value).toEqual([]);
    const privateView = setupView('103');
    await flush();
    expect(imApi.groupFiles).toHaveBeenCalledTimes(countAfterGroup);
    expect(privateView.groupFiles.value).toEqual([]);
  });

  it('A→B→A 乱序响应只采纳最后一次请求，旧 finally 不覆盖新状态', async () => {
    const firstA = deferred<ImGroupFileResponse[]>();
    const secondB = deferred<ImGroupFileResponse[]>();
    const thirdA = deferred<ImGroupFileResponse[]>();
    vi.mocked(imApi.groupFiles)
      .mockReturnValueOnce(firstA.promise as any)
      .mockReturnValueOnce(secondB.promise as any)
      .mockReturnValueOnce(thirdA.promise as any);
    const view = setupView('101');
    await flush();
    expect(imApi.groupFiles).toHaveBeenLastCalledWith('101');
    fixture.route.params.conversationId = '102';
    await flush();
    expect(imApi.groupFiles).toHaveBeenLastCalledWith('102');
    fixture.route.params.conversationId = '101';
    await flush();
    expect(imApi.groupFiles).toHaveBeenCalledTimes(3);
    expect(view.groupFilesLoading.value).toBe(true);
    firstA.resolve([groupFile('stale-a1', '旧A响应')]);
    await flush();
    expect(view.groupFiles.value).toEqual([]);
    expect(view.groupFilesLoading.value).toBe(true);
    secondB.resolve([groupFile('stale-b', '旧B响应')]);
    await flush();
    expect(view.groupFiles.value).toEqual([]);
    expect(view.groupFilesLoading.value).toBe(true);
    thirdA.resolve([groupFile('fresh-a', '最新A响应')]);
    await flush();
    expect(view.groupFiles.value.map((file: any) => file.attachmentRefId)).toEqual(['fresh-a']);
    expect(view.groupFilesLoading.value).toBe(false);
    expect(view.groupFilesError.value).toBe('');
  });

  it('同群连续重试时旧响应和旧 finally 不能覆盖新请求；失败可重试且保留原列表', async () => {
    const initial = deferred<ImGroupFileResponse[]>();
    vi.mocked(imApi.groupFiles).mockReturnValueOnce(initial.promise as any);
    const view = setupView('101');
    await flush();
    initial.reject(new Error('网络不可用'));
    await flush();
    expect(view.groupFilesError.value).toBe('网络不可用');
    expect(view.groupFilesLoading.value).toBe(false);
    expect(view.groupFilesLoaded.value).toBe(false);

    const firstRetry = deferred<ImGroupFileResponse[]>();
    const secondRetry = deferred<ImGroupFileResponse[]>();
    vi.mocked(imApi.groupFiles)
      .mockReturnValueOnce(firstRetry.promise as any)
      .mockReturnValueOnce(secondRetry.promise as any);
    const retry1 = view.retryGroupFiles();
    await flush();
    expect(view.groupFilesLoading.value).toBe(true);
    expect(view.groupFilesError.value).toBe('');
    const retry2 = view.retryGroupFiles();
    await flush();
    expect(imApi.groupFiles).toHaveBeenCalledTimes(3);
    firstRetry.resolve([groupFile('stale-retry')]);
    await flush();
    expect(view.groupFiles.value).toEqual([]);
    expect(view.groupFilesLoading.value).toBe(true);
    secondRetry.resolve([groupFile('fresh-retry')]);
    await Promise.all([retry1, retry2]);
    await flush();
    expect(view.groupFiles.value.map((file: any) => file.attachmentRefId)).toEqual(['fresh-retry']);
    expect(view.groupFilesLoading.value).toBe(false);
    expect(view.groupFilesError.value).toBe('');
    expect(view.groupFilesLoaded.value).toBe(true);

    // 已有数据后的刷新失败保留旧列表但显示可重试错误
    vi.mocked(imApi.groupFiles).mockRejectedValueOnce(new Error('刷新失败'));
    await view.retryGroupFiles();
    await flush();
    expect(view.groupFiles.value.map((file: any) => file.attachmentRefId)).toEqual(['fresh-retry']);
    expect(view.groupFilesError.value).toBe('刷新失败');
    expect(view.groupFilesLoading.value).toBe(false);

    // 再次重试成功清空错误
    vi.mocked(imApi.groupFiles).mockResolvedValueOnce([groupFile('fresh-retry'), groupFile('after-error')] as any);
    await view.retryGroupFiles();
    await flush();
    expect(view.groupFilesError.value).toBe('');
    expect(view.groupFiles.value.map((file: any) => file.attachmentRefId)).toEqual(['fresh-retry', 'after-error']);
  });

  it('切换账号立即清空旧群数据并拒绝旧账号响应', async () => {
    const firstAccount = deferred<ImGroupFileResponse[]>();
    const secondAccount = deferred<ImGroupFileResponse[]>();
    vi.mocked(imApi.groupFiles)
      .mockReturnValueOnce(firstAccount.promise as any)
      .mockReturnValueOnce(secondAccount.promise as any);
    const view = setupView('101');
    await flush();
    expect(imApi.groupFiles).toHaveBeenCalledTimes(1);
    fixture.session.user = { userId: '2', loginName: 'p1.yi', displayName: '测试乙' };
    await flush();
    expect(imApi.groupFiles).toHaveBeenCalledTimes(2);
    expect(view.groupFiles.value).toEqual([]);
    expect(view.groupFilesError.value).toBe('');
    firstAccount.resolve([groupFile('from-user-1')]);
    await flush();
    expect(view.groupFiles.value).toEqual([]);
    expect(view.groupFilesLoading.value).toBe(true);
    secondAccount.resolve([groupFile('from-user-2')]);
    await flush();
    expect(view.groupFiles.value.map((file: any) => file.attachmentRefId)).toEqual(['from-user-2']);
    expect(view.groupFilesLoading.value).toBe(false);
  });
});
