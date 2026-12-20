import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { effectScope, nextTick, reactive, type EffectScope } from 'vue';
import MessagesView from './MessagesView.vue';
import { imApi } from '@/api';
import type { ImGroupFileResponse } from '@/api/types';
import { downloadFile } from '@/services/download';

const fixture = vi.hoisted(() => ({
  route: null as any,
  router: { push: vi.fn(async () => undefined), replace: vi.fn(async () => undefined) },
  session: null as any,
  im: null as any,
  toast: null as any,
  show: (...args: any[]) => fixture.toastShow?.(...args),
  toastShow: null as any,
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
vi.mock('@/composables/useToast', () => ({ useToast: () => ({ message: fixture.toast, show: (...args: any[]) => fixture.show(...args) }) }));
vi.mock('@/services/download', () => ({ downloadFile: vi.fn(async () => undefined) }));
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
  fixture.toastShow = vi.fn();
  vi.stubGlobal('window', {});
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

describe('群文件搜索、类型筛选与分批展示（任务点 C）', () => {
  const makeFiles = (count: number) => Array.from({ length: count }, (_, index) => groupFile(
    `900719925474${String(index + 1000)}`,
    `资料-${index + 1}.txt`,
  ));
  const readyView = async (files: ImGroupFileResponse[] = makeFiles(45)) => {
    vi.mocked(imApi.groupFiles).mockResolvedValueOnce(files as any);
    const view = setupView('101');
    await flush();
    return view;
  };

  it('45 条默认展示 20，点击加载更多按 20→40→45 展示，无重复遗漏', async () => {
    const view = await readyView(makeFiles(45));
    view.openGroupFilesDialog();
    expect(view.groupFiles.value).toHaveLength(45);
    expect(view.groupFilesMatched.value).toHaveLength(45);
    expect(view.groupFilesVisible.value).toHaveLength(20);
    expect(view.groupFilesHasMore.value).toBe(true);
    view.loadMoreGroupFiles();
    expect(view.groupFilesVisible.value).toHaveLength(40);
    expect(view.groupFilesHasMore.value).toBe(true);
    view.loadMoreGroupFiles();
    expect(view.groupFilesVisible.value).toHaveLength(45);
    expect(view.groupFilesHasMore.value).toBe(false);
    expect(view.groupFilesVisible.value.map((file: any) => file.displayName)).toEqual(
      Array.from({ length: 45 }, (_, index) => `资料-${index + 1}.txt`),
    );
    expect(new Set(view.groupFilesVisible.value.map((file: any) => file.attachmentRefId)).size).toBe(45);
  });

  it('搜索与类型在完整返回集上过滤，能直接命中第 45 条且不逐键请求接口', async () => {
    const files = [
      ...makeFiles(44),
      groupFile('9007199254749999', '独特的年度报告.PDF', { mimeType: 'application/pdf', fileSize: 0 }),
      groupFile('9007199254741111', '视频演示.MP4', { mimeType: 'video/mp4' }),
      groupFile('9007199254742222', '照片.PNG', { mimeType: 'image/png' }),
    ];
    const view = await readyView(files);
    const callCount = vi.mocked(imApi.groupFiles).mock.calls.length;
    view.groupFilesKeyword.value = '  年度报告  ';
    await nextTick();
    expect(view.groupFilesMatched.value.map((file: any) => file.displayName)).toEqual(['独特的年度报告.PDF']);
    expect(view.groupFilesVisible.value.map((file: any) => file.displayName)).toEqual(['独特的年度报告.PDF']);
    expect(view.groupFilesHasMore.value).toBe(false);
    expect(imApi.groupFiles).toHaveBeenCalledTimes(callCount);

    view.groupFilesKeyword.value = 'mp4';
    await nextTick();
    expect(view.groupFilesMatched.value.map((file: any) => file.displayName)).toEqual(['视频演示.MP4']);
    view.groupFilesKeyword.value = '';
    view.groupFilesType.value = 'image';
    await nextTick();
    expect(view.groupFilesMatched.value.map((file: any) => file.displayName)).toEqual(['照片.PNG']);
    view.groupFilesType.value = 'other';
    await nextTick();
    expect(view.groupFilesMatched.value).toHaveLength(0);
    expect(view.groupFilesVisible.value).toHaveLength(0);
    view.groupFilesType.value = 'doc';
    view.groupFilesKeyword.value = '年度';
    await nextTick();
    expect(view.groupFilesMatched.value.map((file: any) => file.displayName)).toEqual(['独特的年度报告.PDF']);
    expect(imApi.groupFiles).toHaveBeenCalledTimes(callCount);
  });

  it('先过滤后分批，搜索条件变化重置展示上限与滚动，清空条件恢复全部', async () => {
    const files = Array.from({ length: 45 }, (_, index) => groupFile(
      `900719925474${String(index + 1000)}`,
      index < 25 ? `报告-${index + 1}.txt` : `其他-${index + 1}.txt`,
    ));
    const view = await readyView(files);
    view.openGroupFilesDialog();
    view.groupFilesLimit.value = 45;
    const listEl = { scrollTop: 88 };
    view.groupFilesListRef.value = listEl;
    view.groupFilesKeyword.value = '报告';
    await nextTick();
    expect(view.groupFilesMatched.value).toHaveLength(25);
    expect(view.groupFilesVisible.value).toHaveLength(20);
    expect(listEl.scrollTop).toBe(0);
    expect(view.groupFilesLimit.value).toBe(20);
    view.loadMoreGroupFiles();
    expect(view.groupFilesVisible.value).toHaveLength(25);
    expect(view.groupFilesHasMore.value).toBe(false);

    view.groupFilesLimit.value = 40;
    listEl.scrollTop = 120;
    view.groupFilesType.value = 'doc';
    await nextTick();
    expect(view.groupFilesLimit.value).toBe(20);
    expect(listEl.scrollTop).toBe(0);

    view.groupFilesKeyword.value = '不存在';
    await nextTick();
    expect(view.groupFilesMatched.value).toHaveLength(0);
    view.clearGroupFileFilters();
    await nextTick();
    expect(view.groupFilesKeyword.value).toBe('');
    expect(view.groupFilesType.value).toBe('all');
    expect(view.groupFilesLimit.value).toBe(20);
    expect(view.groupFilesMatched.value).toHaveLength(45);
    expect(view.groupFilesVisible.value).toHaveLength(20);
    expect(view.groupFiles.value).toHaveLength(45);
  });

  it('换群与切换账号重置筛选、展示上限和对话框', async () => {
    const view = await readyView(makeFiles(30));
    view.openGroupFilesDialog();
    view.groupFilesKeyword.value = '资料';
    view.groupFilesType.value = 'other';
    view.groupFilesLimit.value = 30;
    fixture.route.params.conversationId = '102';
    vi.mocked(imApi.groupFiles).mockResolvedValueOnce(makeFiles(25) as any);
    await flush();
    expect(view.groupFilesDialogOpen.value).toBe(false);
    expect(view.groupFilesKeyword.value).toBe('');
    expect(view.groupFilesType.value).toBe('all');
    expect(view.groupFilesLimit.value).toBe(20);
    expect(view.groupFilesMatched.value).toHaveLength(25);

    view.openGroupFilesDialog();
    view.groupFilesKeyword.value = '资料-2';
    view.groupFilesType.value = 'doc';
    view.groupFilesLimit.value = 20;
    fixture.session.user = { userId: '2', loginName: 'p1.yi', displayName: '测试乙' };
    vi.mocked(imApi.groupFiles).mockResolvedValueOnce(makeFiles(5) as any);
    await flush();
    expect(view.groupFilesDialogOpen.value).toBe(false);
    expect(view.groupFilesKeyword.value).toBe('');
    expect(view.groupFilesType.value).toBe('all');
    expect(view.groupFilesLimit.value).toBe(20);
    expect(view.groupFiles.value).toHaveLength(5);
  });
});

describe('群文件下载与凭证重试（任务点 D1）', () => {
  const ticket = (no: string) => ({ ticketNo: `IMDL${no}`, downloadUrl: `/api/employee/im/attachments/download/IMDL${no}` });
  const readyFiles = async (rows: ImGroupFileResponse[]) => {
    vi.mocked(imApi.groupFiles).mockResolvedValueOnce(rows as any);
    const view = setupView('101');
    await flush();
    return view;
  };

  it('按当前会话与附件 ID 申请 ATTACHMENT 凭证；同一文件连续点击只发一次，不阻塞其他文件', async () => {
    const firstTicket = deferred<any>();
    vi.mocked(imApi.createGroupFileDownloadTicket)
      .mockReturnValueOnce(firstTicket.promise as any)
      .mockResolvedValueOnce(ticket('B') as any);
    const files = [
      groupFile('9007199254740993', '资料甲.txt', { conversationId: '101' }),
      groupFile('9007199254740995', '资料乙.txt', { conversationId: '101' }),
    ];
    const view = await readyFiles(files);
    view.openGroupFilesDialog();
    const fileA = files[0]!; const fileB = files[1]!;
    const pendingA = view.downloadGroupFile(fileA);
    const duplicateA = view.downloadGroupFile(fileA);
    await flush();
    expect(imApi.createGroupFileDownloadTicket).toHaveBeenCalledTimes(1);
    expect(imApi.createGroupFileDownloadTicket).toHaveBeenCalledWith('101', '9007199254740993', 'ATTACHMENT');
    expect(view.groupFileDownloadState(fileA).phase).toBe('pending');
    expect(view.groupFileDownloadBusy(fileA)).toBe(true);
    // 其他文件不被阻塞
    await view.downloadGroupFile(fileB);
    expect(imApi.createGroupFileDownloadTicket).toHaveBeenCalledTimes(2);
    expect(imApi.createGroupFileDownloadTicket).toHaveBeenLastCalledWith('101', '9007199254740995', 'ATTACHMENT');
    expect(downloadFile).toHaveBeenCalledWith('/api/employee/im/attachments/download/IMDLB');
    expect(view.groupFileDownloadState(fileB).phase).toBe('started');
    expect(view.groupFileDownloadBusy(fileB)).toBe(false);
    firstTicket.resolve(ticket('A'));
    await Promise.all([pendingA, duplicateA]);
    await flush();
    expect(downloadFile).toHaveBeenCalledWith('/api/employee/im/attachments/download/IMDLA');
    expect(downloadFile).toHaveBeenCalledTimes(2);
    expect(view.groupFileDownloadState(fileA).phase).toBe('started');
    expect(imApi.createGroupFileDownloadTicket).toHaveBeenCalledTimes(2);
  });

  it('票据失败和网络失败有明确反馈、保留列表并可申请全新票据重试', async () => {
    const files = [groupFile('9007199254740993', '资料甲.txt')];
    const view = await readyFiles(files);
    view.openGroupFilesDialog();
    const file = files[0]!;

    vi.mocked(imApi.createGroupFileDownloadTicket).mockRejectedValueOnce(new Error('下载链接已过期'));
    await view.downloadGroupFile(file);
    expect(fixture.toastShow).toHaveBeenCalledWith('下载链接已过期');
    expect(view.groupFileDownloadState(file).phase).toBe('failed');
    expect(view.groupFileDownloadState(file).error).toBe('下载链接已过期');
    expect(view.groupFiles.value).toHaveLength(1);

    vi.mocked(imApi.createGroupFileDownloadTicket).mockResolvedValueOnce(ticket('NEW') as any);
    vi.mocked(downloadFile).mockRejectedValueOnce(new Error('网络异常'));
    await view.downloadGroupFile(file);
    expect(fixture.toastShow).toHaveBeenLastCalledWith('网络异常');
    expect(view.groupFileDownloadState(file).phase).toBe('failed');
    expect(view.groupFiles.value).toHaveLength(1);
    expect(imApi.createGroupFileDownloadTicket).toHaveBeenCalledTimes(2);
    expect(imApi.createGroupFileDownloadTicket).toHaveBeenLastCalledWith('101', '9007199254740993', 'ATTACHMENT');

    vi.mocked(imApi.createGroupFileDownloadTicket).mockResolvedValueOnce(ticket('RETRY') as any);
    await view.downloadGroupFile(file);
    expect(downloadFile).toHaveBeenLastCalledWith('/api/employee/im/attachments/download/IMDLRETRY');
    expect(view.groupFileDownloadState(file).phase).toBe('started');
    expect(imApi.createGroupFileDownloadTicket).toHaveBeenCalledTimes(3);
  });

  it('浏览器启动只提示已发起，不宣称落盘完成；切群或切账号后忽略旧响应且不触发下载', async () => {
    const firstTicket = deferred<any>();
    const secondTicket = deferred<any>();
    vi.mocked(imApi.createGroupFileDownloadTicket)
      .mockReturnValueOnce(firstTicket.promise as any)
      .mockReturnValueOnce(secondTicket.promise as any);
    const files = [groupFile('9007199254740993', '资料甲.txt')];
    const view = await readyFiles(files);
    view.openGroupFilesDialog();
    const file = files[0]!;
    const pending = view.downloadGroupFile(file);
    fixture.route.params.conversationId = '102';
    vi.mocked(imApi.groupFiles).mockResolvedValueOnce([] as any);
    await flush();
    firstTicket.resolve(ticket('STALE'));
    await pending;
    await flush();
    expect(downloadFile).not.toHaveBeenCalled();
    expect(view.groupFileDownloads.value).toEqual({});

    // 切回 101 并切换账号期间旧响应也不落地
    fixture.route.params.conversationId = '101';
    vi.mocked(imApi.groupFiles).mockResolvedValueOnce([file] as any);
    await flush();
    const second = view.downloadGroupFile(file);
    fixture.session.user = { userId: '2', loginName: 'p1.yi', displayName: '测试乙' };
    vi.mocked(imApi.groupFiles).mockResolvedValueOnce([file] as any);
    await flush();
    secondTicket.resolve(ticket('STALE2'));
    await second;
    await flush();
    expect(downloadFile).not.toHaveBeenCalled();
    expect(view.groupFileDownloads.value).toEqual({});
  });
});


describe('桌面端下载记录关联与打开所在文件夹（任务点 D2）', () => {
  const file = () => groupFile('9007199254740993', '桌面资料.txt');
  const localTicket = { ticketNo: 'IMDLD1', downloadUrl: '/api/employee/im/attachments/download/IMDLD1' };
  function desktopStub(context = 'ctx-1') {
    const rows: any[] = [];
    const desktop = {
      cacheContext: vi.fn(async () => context),
      downloads: vi.fn(async () => rows.map((row) => ({ ...row }))),
      download: vi.fn(async (_url: string, _metadata?: { attachmentRefId?: string }) => undefined),
      openDownload: vi.fn(async (_context: string, _id: string, _location?: boolean) => undefined),
      rows,
    };
    vi.stubGlobal('window', { workforceDesktop: desktop });
    vi.mocked(downloadFile).mockImplementation(async (url: string, metadata?: { attachmentRefId: string }) => {
      await desktop.download(url, metadata);
    });
    return desktop;
  }
  const openFiles = async (rows: ImGroupFileResponse[], fileRows?: ImGroupFileResponse[]) => {
    vi.mocked(imApi.groupFiles).mockResolvedValueOnce(rows as any);
    const view = setupView('101');
    await flush();
    view.openGroupFilesDialog();
    return view;
  };

  const settleDesktop = async () => { for (let i = 0; i < 6; i += 1) await flush(); };

  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

  it('桌面下载发起后轮询关联新记录：完成前不可定位，完成后用当前上下文与任务 ID 打开文件夹', async () => {
    const desktop = desktopStub();
    vi.mocked(imApi.createGroupFileDownloadTicket).mockResolvedValue(localTicket as any);
    const target = file();
    const view = await openFiles([target]);
    await view.downloadGroupFile(target);
    await flush();
    expect(downloadFile).toHaveBeenCalledWith('/api/employee/im/attachments/download/IMDLD1', { attachmentRefId: '9007199254740993' });
    expect(desktop.download).toHaveBeenCalledWith('/api/employee/im/attachments/download/IMDLD1', { attachmentRefId: '9007199254740993' });
    expect(view.groupFileDownloadState(target).phase).toBe('started');
    expect(view.canOpenGroupFileLocation(target)).toBe(false);
    expect(view.groupFileDownloadBusy(target)).toBe(true);
    expect(fixture.toastShow).toHaveBeenCalledWith('下载已发起');

    // 连续点击不会重复发起（桌面下载进行中）
    await view.downloadGroupFile(target);
    expect(imApi.createGroupFileDownloadTicket).toHaveBeenCalledTimes(1);
    expect(desktop.download).toHaveBeenCalledTimes(1);

    // 新记录刚出现但仍未完成：只关联记录，不能定位
    desktop.rows.push({ id: 'dl-new-1', direction: 'download', attachmentRefId: '9007199254740993', status: 'pending', createdAt: 10, fileName: '桌面资料.txt' });
    await vi.advanceTimersByTimeAsync(900);
    await flush();
    expect(view.groupFileDownloadState(target)).toMatchObject({ phase: 'started', downloadId: 'dl-new-1' });
    expect(view.canOpenGroupFileLocation(target)).toBe(false);
    expect(desktop.openDownload).not.toHaveBeenCalled();

    // 完成后可定位，使用当前上下文与实际任务 ID
    desktop.rows[0].status = 'done';
    await vi.advanceTimersByTimeAsync(900);
    await flush();
    expect(view.groupFileDownloadState(target)).toMatchObject({ phase: 'done', downloadId: 'dl-new-1' });
    expect(view.canOpenGroupFileLocation(target)).toBe(true);
    expect(view.groupFileDownloadBusy(target)).toBe(false);
    await view.openGroupFileFolder(target);
    expect(desktop.openDownload).toHaveBeenCalledWith('ctx-1', 'dl-new-1', true);

    // 文件已移走或删除时提示错误
    desktop.openDownload.mockRejectedValueOnce(new Error('下载文件已移动或删除'));
    await view.openGroupFileFolder(target);
    expect(fixture.toastShow).toHaveBeenLastCalledWith('下载文件已移动或删除');
    view.stopGroupFileDownloadSync();
  });

  it('复用当前账号已有已完成记录；新任务失败有反馈并可重试新票据', async () => {
    const desktop = desktopStub();
    const target = file();
    desktop.rows.push({ id: 'old-done', direction: 'download', attachmentRefId: '9007199254740993', status: 'done', createdAt: 1 });
    vi.mocked(imApi.groupFiles).mockResolvedValueOnce([target] as any);
    const view = setupView('101');
    await settleDesktop();
    expect(view.groupFileDownloadState(target)).toMatchObject({ phase: 'done', downloadId: 'old-done' });
    expect(view.canOpenGroupFileLocation(target)).toBe(true);
    expect(view.groupFileDownloadBusy(target)).toBe(false);

    // 新一轮下载任务失败：明确反馈，不保留旧任务关联，可重试
    vi.mocked(imApi.createGroupFileDownloadTicket)
      .mockResolvedValueOnce({ ticketNo: 'IMDLA', downloadUrl: '/api/employee/im/attachments/download/IMDLA' } as any)
      .mockResolvedValueOnce({ ticketNo: 'IMDLB', downloadUrl: '/api/employee/im/attachments/download/IMDLB' } as any);
    view.openGroupFilesDialog();
    await view.downloadGroupFile(target);
    desktop.rows.push({ id: 'new-failed', direction: 'download', attachmentRefId: '9007199254740993', status: 'failed', createdAt: 20 });
    await vi.advanceTimersByTimeAsync(900);
    await flush();
    expect(view.groupFileDownloadState(target).phase).toBe('failed');
    expect(view.groupFileDownloadState(target).error).toBe('下载失败，请重试');
    expect(view.canOpenGroupFileLocation(target)).toBe(false);
    expect(fixture.toastShow).toHaveBeenCalledWith('下载失败，请重试');
    expect(view.groupFileDownloadBusy(target)).toBe(false);

    await view.downloadGroupFile(target);
    expect(imApi.createGroupFileDownloadTicket).toHaveBeenLastCalledWith('101', '9007199254740993', 'ATTACHMENT');
    expect(desktop.download).toHaveBeenLastCalledWith('/api/employee/im/attachments/download/IMDLB', { attachmentRefId: '9007199254740993' });
    view.stopGroupFileDownloadSync();
  });

  it('切换账号清空下载关联，不能打开原账号下载记录', async () => {
    const desktop = desktopStub();
    const target = file();
    desktop.rows.push({ id: 'ctx1-done', direction: 'download', attachmentRefId: '9007199254740993', status: 'done', createdAt: 1 });
    vi.mocked(imApi.groupFiles).mockResolvedValueOnce([target] as any);
    const view = setupView('101');
    await settleDesktop();
    expect(view.canOpenGroupFileLocation(target)).toBe(true);

    desktop.cacheContext.mockResolvedValue('ctx-2');
    desktop.rows.length = 0;
    desktop.downloads.mockResolvedValueOnce([]);
    fixture.session.user = { userId: '2', loginName: 'p1.yi', displayName: '测试乙' };
    vi.mocked(imApi.groupFiles).mockResolvedValueOnce([target] as any);
    await flush();
    expect(view.groupFileDownloads.value).toEqual({});
    expect(view.canOpenGroupFileLocation(target)).toBe(false);
    await view.openGroupFileFolder(target);
    expect(desktop.openDownload).not.toHaveBeenCalled();
    expect(desktop.downloads).toHaveBeenLastCalledWith('ctx-2');
    view.stopGroupFileDownloadSync();
  });
});
