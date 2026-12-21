import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { effectScope, nextTick, reactive, type EffectScope } from 'vue';
import MessagesView from './MessagesView.vue';
import { imApi } from '@/api';
import { ApiError } from '@/api/http';
import type { ImGroupFileResponse } from '@/api/types';
import { downloadFile } from '@/services/download';

const fixture = vi.hoisted(() => ({
  route: null as any,
  router: { push: vi.fn(async () => undefined), replace: vi.fn(async () => undefined) },
  session: null as any,
  im: null as any,
  toast: null as any,
  beforeUnmount: null as any,
  show: (...args: any[]) => fixture.toastShow?.(...args),
  toastShow: null as any,
}));

vi.mock('vue', async (original) => ({
  ...await original<typeof import('vue')>(),
  onMounted: vi.fn(),
  onBeforeUnmount: vi.fn((hook: () => void) => { fixture.beforeUnmount = hook; }),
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
    createMessageAttachmentDownloadTicket: vi.fn(),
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
    ensureOrgProfile: vi.fn(async () => undefined), loadOrgProfile: vi.fn(async () => undefined), logout: vi.fn(), clearLocalSession: vi.fn(),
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
  fixture.beforeUnmount = null;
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

  it('群列表明确 403 时清空旧列表、弹窗与下载关联，释放预览并使过时回调失效', async () => {
    const image = groupFile('9007199254740993', '照片.png', { mimeType: 'image/png' });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Blob(['png'], { type: 'image/png' }), { status: 200, headers: { 'Content-Type': 'image/png' } })));
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:perm-lost');
    const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const pendingTicket = deferred<any>();
    vi.mocked(imApi.createGroupFileDownloadTicket)
      .mockResolvedValueOnce({ ticketNo: 'IMDLINLINE', downloadUrl: '/api/employee/im/attachments/download/IMDLINLINE' } as any)
      .mockReturnValueOnce(pendingTicket.promise as any);
    vi.mocked(imApi.groupFiles).mockResolvedValueOnce([image] as any);
    const view = setupView('101');
    await flush();
    view.openGroupFilesDialog();
    await view.openGroupFilePreview(image);
    await flush();
    expect(view.groupFilePreview.value?.url).toBe('blob:perm-lost');
    const pendingDownload = view.downloadGroupFile(image);
    expect(view.groupFileDownloadBusy(image)).toBe(true);

    vi.mocked(imApi.groupFiles).mockRejectedValueOnce(new ApiError('无权访问该群聊', { status: 403, code: 100403 }));
    await view.refreshGroupFiles();
    await flush();
    expect(view.groupFilesError.value).toBe('无权访问该群聊');
    expect(view.groupFiles.value).toHaveLength(0);
    expect(view.groupFilesVisible.value).toHaveLength(0);
    expect(view.groupFilesDialogOpen.value).toBe(false);
    expect(view.groupFilesLoaded.value).toBe(false);
    expect(view.groupFilePreview.value).toBeNull();
    expect(revokeUrl).toHaveBeenCalledWith('blob:perm-lost');
    expect(view.groupFileDownloads.value).toEqual({});
    pendingTicket.resolve({ ticketNo: 'IMDLLATE', downloadUrl: '/api/employee/im/attachments/download/IMDLLATE' });
    await pendingDownload;
    await flush();
    expect(downloadFile).not.toHaveBeenCalled();
    expect(view.groupFileDownloads.value).toEqual({});
    expect(fixture.toastShow).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it('临时网络故障刷新失败保留旧列表、弹窗与重试入口', async () => {
    vi.mocked(imApi.groupFiles).mockResolvedValueOnce([groupFile('11', '资料.txt')] as any);
    const view = setupView('101');
    await flush();
    view.openGroupFilesDialog();
    vi.mocked(imApi.groupFiles).mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await view.refreshGroupFiles();
    await flush();
    expect(view.groupFilesError.value).toBe('Failed to fetch');
    expect(view.groupFilesVisible.value).toHaveLength(1);
    expect(view.groupFilesDialogOpen.value).toBe(true);
    expect(view.groupFilesLoaded.value).toBe(true);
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

  it('A→B→A 返回原群后，旧票据成功晚到不影响新一次下载操作', async () => {
    const file = groupFile('9007199254740993', '资料甲.txt');
    const oldTicket = deferred<any>();
    vi.mocked(imApi.createGroupFileDownloadTicket)
      .mockReturnValueOnce(oldTicket.promise as any)
      .mockResolvedValueOnce(ticket('NEW') as any);
    const view = await readyFiles([file]);
    const oldOperation = view.downloadGroupFile(file);
    fixture.route.params.conversationId = '102';
    vi.mocked(imApi.groupFiles).mockResolvedValueOnce([] as any);
    await flush();
    fixture.route.params.conversationId = '101';
    vi.mocked(imApi.groupFiles).mockResolvedValueOnce([file] as any);
    await flush();
    await view.downloadGroupFile(file);
    await flush();
    oldTicket.resolve(ticket('OLD'));
    await oldOperation;
    await flush();
    expect(downloadFile).toHaveBeenCalledTimes(1);
    expect(downloadFile).toHaveBeenCalledWith('/api/employee/im/attachments/download/IMDLNEW');
    expect(view.groupFileDownloadState(file).phase).toBe('started');
  });

  it('A→B→A 返回原群后，旧票据失败晚到不覆盖新操作状态与提示', async () => {
    const file = groupFile('9007199254740993', '资料甲.txt');
    const oldTicket = deferred<any>();
    vi.mocked(imApi.createGroupFileDownloadTicket)
      .mockReturnValueOnce(oldTicket.promise as any)
      .mockResolvedValueOnce(ticket('NEW2') as any);
    const view = await readyFiles([file]);
    const oldOperation = view.downloadGroupFile(file);
    fixture.route.params.conversationId = '102';
    vi.mocked(imApi.groupFiles).mockResolvedValueOnce([] as any);
    await flush();
    fixture.route.params.conversationId = '101';
    vi.mocked(imApi.groupFiles).mockResolvedValueOnce([file] as any);
    await flush();
    await view.downloadGroupFile(file);
    await flush();
    const toastCalls = fixture.toastShow.mock.calls.length;
    oldTicket.reject(new Error('旧票据过期'));
    await oldOperation;
    await flush();
    expect(view.groupFileDownloadState(file).phase).toBe('started');
    expect(downloadFile).toHaveBeenCalledTimes(1);
    expect(fixture.toastShow.mock.calls.length).toBe(toastCalls);
  });

  it('组件卸载后迟到的票据响应不再发起下载或改写状态', async () => {
    const file = groupFile('9007199254740993', '资料甲.txt');
    const pendingTicket = deferred<any>();
    vi.mocked(imApi.createGroupFileDownloadTicket).mockReturnValueOnce(pendingTicket.promise as any);
    const view = await readyFiles([file]);
    const operation = view.downloadGroupFile(file);
    expect(fixture.beforeUnmount).toBeTypeOf('function');
    fixture.beforeUnmount();
    pendingTicket.resolve(ticket('UNMOUNT'));
    await operation;
    await flush();
    expect(downloadFile).not.toHaveBeenCalled();
    expect(view.groupFileDownloadState(file)?.phase).toBe('pending');
    expect(fixture.toastShow).not.toHaveBeenCalled();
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
      readDraft: vi.fn(async () => null),
      saveDraft: vi.fn(async () => undefined),
      listMessages: vi.fn(async () => []),
      replaceMessages: vi.fn(async () => undefined),
      clearMessages: vi.fn(async () => undefined),
      removeMessage: vi.fn(async () => undefined),
      pendingOperations: vi.fn(async () => []),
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

  it('下载发起后始终查不到新记录时按等待上限失败，停止轮询并可重新发起', async () => {
    const desktop = desktopStub();
    const target = file();
    vi.mocked(imApi.createGroupFileDownloadTicket).mockResolvedValue(localTicket as any);
    const view = await openFiles([target]);
    await view.downloadGroupFile(target);
    await flush();
    expect(view.groupFileDownloadBusy(target)).toBe(true);
    const callsAfterStart = desktop.downloads.mock.calls.length;
    await vi.advanceTimersByTimeAsync(120000);
    await flush();
    expect(view.groupFileDownloadState(target)).toMatchObject({ phase: 'failed', error: '下载任务未创建，请重试' });
    expect(view.groupFileDownloadBusy(target)).toBe(false);
    const callsAfterTimeout = desktop.downloads.mock.calls.length;
    expect(callsAfterTimeout - callsAfterStart).toBeLessThan(40);
    await vi.advanceTimersByTimeAsync(120000);
    expect(desktop.downloads.mock.calls.length).toBe(callsAfterTimeout);
    expect(fixture.toastShow).toHaveBeenCalledWith('下载任务未创建，请重试');

    await view.downloadGroupFile(target);
    await flush();
    expect(imApi.createGroupFileDownloadTicket).toHaveBeenCalledTimes(2);
    expect(desktop.download).toHaveBeenCalledTimes(2);
    expect(view.groupFileDownloadState(target).phase).toBe('started');
    view.stopGroupFileDownloadSync();
  });

  it('已创建任务长时间进行中或暂停时不被误杀；任务消失后失败并停止轮询', async () => {
    const desktop = desktopStub();
    const target = file();
    vi.mocked(imApi.createGroupFileDownloadTicket).mockResolvedValue(localTicket as any);
    const view = await openFiles([target]);
    await view.downloadGroupFile(target);
    await flush();
    desktop.rows.push({ id: 'dl-big', direction: 'download', attachmentRefId: '9007199254740993', status: 'pending', createdAt: 10, fileName: '桌面资料.txt' });
    await vi.advanceTimersByTimeAsync(900);
    await flush();
    expect(view.groupFileDownloadState(target)).toMatchObject({ phase: 'started', downloadId: 'dl-big' });
    await vi.advanceTimersByTimeAsync(120000);
    await flush();
    expect(view.groupFileDownloadState(target).phase).toBe('started');
    expect(view.groupFileDownloadBusy(target)).toBe(true);
    expect(imApi.createGroupFileDownloadTicket).toHaveBeenCalledTimes(1);
    expect(desktop.download).toHaveBeenCalledTimes(1);
    desktop.rows[0].status = 'paused';
    await vi.advanceTimersByTimeAsync(60000);
    await flush();
    expect(view.groupFileDownloadState(target).phase).toBe('started');
    expect(view.groupFileDownloadBusy(target)).toBe(true);

    desktop.rows.length = 0;
    await vi.advanceTimersByTimeAsync(900);
    await flush();
    expect(view.groupFileDownloadState(target)).toMatchObject({ phase: 'failed', error: '下载任务不存在，请重试' });
    expect(view.groupFileDownloadBusy(target)).toBe(false);
    const callsStopped = desktop.downloads.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10000);
    expect(desktop.downloads.mock.calls.length).toBe(callsStopped);
    view.stopGroupFileDownloadSync();
  });

  it('桌面下载记录连续查询异常时退出等待并允许重试', async () => {
    const desktop = desktopStub();
    const target = file();
    vi.mocked(imApi.createGroupFileDownloadTicket).mockResolvedValue(localTicket as any);
    const view = await openFiles([target]);
    await settleDesktop();
    desktop.downloads.mockClear();
    desktop.downloads.mockResolvedValueOnce([]).mockRejectedValue(new Error('IPC 失败'));
    await view.downloadGroupFile(target);
    await flush();
    await vi.advanceTimersByTimeAsync(5000);
    await flush();
    expect(view.groupFileDownloadState(target)).toMatchObject({ phase: 'failed', error: '下载状态查询失败，请重试' });
    expect(view.groupFileDownloadBusy(target)).toBe(false);
    const callsStopped = desktop.downloads.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10000);
    expect(desktop.downloads.mock.calls.length).toBe(callsStopped);

    desktop.downloads.mockResolvedValue([]);
    await view.downloadGroupFile(target);
    await flush();
    expect(view.groupFileDownloadState(target).phase).toBe('started');
    expect(desktop.download).toHaveBeenCalledTimes(2);
    view.stopGroupFileDownloadSync();
  });

  it('切换账号后上一轮询的迟到数据不能写进同附件的新任务', async () => {
    const desktop = desktopStub('ctx-1');
    const target = file();
    const late = deferred<any[]>();
    vi.mocked(imApi.createGroupFileDownloadTicket).mockResolvedValue(localTicket as any);
    const view = await openFiles([target]);
    await settleDesktop();
    desktop.downloads.mockResolvedValueOnce([]).mockReturnValueOnce(late.promise);
    await view.downloadGroupFile(target);
    await settleDesktop();
    expect(view.groupFileDownloadBusy(target)).toBe(true);

    desktop.cacheContext.mockResolvedValue('ctx-2');
    vi.mocked(imApi.groupFiles).mockResolvedValueOnce([target] as any);
    fixture.session.user = { userId: '2', loginName: 'p1.yi', displayName: '测试乙' };
    await settleDesktop();
    await view.downloadGroupFile(target);
    await settleDesktop();
    expect(view.groupFileDownloadBusy(target)).toBe(true);
    expect(desktop.download).toHaveBeenCalledTimes(2);

    late.resolve([{ id: 'first-done', direction: 'download', attachmentRefId: target.attachmentRefId, status: 'done', createdAt: Date.now() }]);
    await settleDesktop();
    expect(view.groupFileDownloadState(target).phase).toBe('started');
    expect(view.canOpenGroupFileLocation(target)).toBe(false);
    desktop.rows.push({ id: 'second-done', direction: 'download', attachmentRefId: target.attachmentRefId, status: 'done', createdAt: Date.now() });
    await vi.advanceTimersByTimeAsync(1800);
    await settleDesktop();
    expect(view.groupFileDownloadState(target)).toMatchObject({ phase: 'done', downloadId: 'second-done' });
    view.stopGroupFileDownloadSync();
  });

  it('切群后旧群迟到的查询结果不写入新群同一附件任务', async () => {
    const desktop = desktopStub();
    const target = file();
    const targetB = groupFile('9007199254740993', '桌面资料.txt', { conversationId: '102' });
    const late = deferred<any[]>();
    vi.mocked(imApi.createGroupFileDownloadTicket).mockResolvedValue(localTicket as any);
    const view = await openFiles([target]);
    await settleDesktop();
    desktop.downloads.mockResolvedValueOnce([]).mockReturnValueOnce(late.promise);
    await view.downloadGroupFile(target);
    await settleDesktop();
    fixture.route.params.conversationId = '102';
    vi.mocked(imApi.groupFiles).mockResolvedValueOnce([targetB] as any);
    await settleDesktop();
    await view.downloadGroupFile(targetB);
    await settleDesktop();

    late.resolve([{ id: 'group-a-done', direction: 'download', attachmentRefId: target.attachmentRefId, status: 'done', createdAt: Date.now() }]);
    await settleDesktop();
    expect(view.groupFileDownloadState(targetB).phase).toBe('started');
    expect(view.canOpenGroupFileLocation(targetB)).toBe(false);
    desktop.rows.push({ id: 'group-b-done', direction: 'download', attachmentRefId: targetB.attachmentRefId, status: 'done', createdAt: Date.now() });
    await vi.advanceTimersByTimeAsync(1800);
    await settleDesktop();
    expect(view.groupFileDownloadState(targetB)).toMatchObject({ phase: 'done', downloadId: 'group-b-done' });
    view.stopGroupFileDownloadSync();
  });

  it('退群失权后旧轮询迟到结果不恢复状态且清理轮询计时器', async () => {
    const desktop = desktopStub();
    const target = file();
    const late = deferred<any[]>();
    vi.mocked(imApi.createGroupFileDownloadTicket).mockResolvedValue(localTicket as any);
    const view = await openFiles([target]);
    await settleDesktop();
    desktop.downloads.mockResolvedValueOnce([]).mockReturnValueOnce(late.promise);
    await view.downloadGroupFile(target);
    await settleDesktop();
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    vi.mocked(imApi.groupFiles).mockRejectedValueOnce(new ApiError('无权访问该群聊', { status: 403 }));
    await view.refreshGroupFiles();
    await flush();
    expect(view.groupFilesError.value).toBe('无权访问该群聊');
    expect(view.groupFileDownloads.value).toEqual({});
    expect(vi.getTimerCount()).toBe(0);
    late.resolve([{ id: 'after-leave-done', direction: 'download', attachmentRefId: target.attachmentRefId, status: 'done', createdAt: Date.now() }]);
    await settleDesktop();
    expect(view.groupFileDownloads.value).toEqual({});
    expect(view.canOpenGroupFileLocation(target)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    view.stopGroupFileDownloadSync();
  });

  it('卸载后下载记录轮询的迟到结果不落地且清理计时器', async () => {
    const desktop = desktopStub();
    const target = file();
    const late = deferred<any[]>();
    vi.mocked(imApi.createGroupFileDownloadTicket).mockResolvedValue(localTicket as any);
    const view = await openFiles([target]);
    await settleDesktop();
    desktop.downloads.mockResolvedValueOnce([]).mockReturnValueOnce(late.promise);
    await view.downloadGroupFile(target);
    await settleDesktop();
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    fixture.beforeUnmount();
    expect(vi.getTimerCount()).toBe(0);
    late.resolve([{ id: 'after-unmount-done', direction: 'download', attachmentRefId: target.attachmentRefId, status: 'done', createdAt: Date.now() }]);
    await settleDesktop();
    expect(view.groupFileDownloadState(target)?.phase).toBe('started');
    expect(view.canOpenGroupFileLocation(target)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('轮询查询一直未返回时可以退出等待，且不阻塞下一次下载', async () => {
    const desktop = desktopStub();
    const target = file();
    const waiting = deferred<any[]>();
    vi.mocked(imApi.createGroupFileDownloadTicket).mockResolvedValue(localTicket as any);
    const another = groupFile('9007199254740994', '另一份.txt');
    const view = await openFiles([target, another]);
    await settleDesktop();
    desktop.downloads.mockResolvedValueOnce([]).mockReturnValueOnce(waiting.promise);
    await view.downloadGroupFile(target);
    await settleDesktop();
    await vi.advanceTimersByTimeAsync(120000);
    const busy = view.groupFileDownloadBusy(target);
    const phase = view.groupFileDownloadState(target).phase;

    await view.downloadGroupFile(another);
    desktop.rows.push({ id: 'other-done', direction: 'download', attachmentRefId: another.attachmentRefId, status: 'done', createdAt: Date.now() });
    await vi.advanceTimersByTimeAsync(2400);
    await settleDesktop();
    const otherPhase = view.groupFileDownloadState(another).phase;
    waiting.resolve([]);
    await settleDesktop();
    expect({ phase, busy, otherPhase }).toEqual({ phase: 'failed', busy: false, otherPhase: 'done' });
    expect(view.groupFileDownloadState(target).phase).toBe('failed');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('单个文件查询挂起时不阻塞其他文件完成，查询超时不自动重复发起下载', async () => {
    const desktop = desktopStub();
    const target = file();
    const another = groupFile('9007199254740994', '另一份.txt');
    const late = deferred<any[]>();
    vi.mocked(imApi.createGroupFileDownloadTicket).mockResolvedValue(localTicket as any);
    const view = await openFiles([target, another]);
    await settleDesktop();
    desktop.downloads.mockResolvedValueOnce([]).mockReturnValueOnce(late.promise);
    await view.downloadGroupFile(target);
    await settleDesktop();
    expect(view.groupFileDownloadBusy(target)).toBe(true);

    await view.downloadGroupFile(another);
    await settleDesktop();
    desktop.rows.push({ id: 'b-done', direction: 'download', attachmentRefId: another.attachmentRefId, status: 'done', createdAt: Date.now() });
    await vi.advanceTimersByTimeAsync(1600);
    await settleDesktop();
    expect(view.groupFileDownloadState(another)).toMatchObject({ phase: 'done', downloadId: 'b-done' });
    expect(view.groupFileDownloadState(target).phase).toBe('started');
    expect(view.groupFileDownloadBusy(target)).toBe(true);

    await vi.advanceTimersByTimeAsync(14000);
    await settleDesktop();
    expect(view.groupFileDownloadState(target)).toMatchObject({ phase: 'failed', error: '下载状态查询超时，请重试' });
    expect(view.groupFileDownloadBusy(target)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    late.resolve([{ id: 'a-late-done', direction: 'download', attachmentRefId: target.attachmentRefId, status: 'done', createdAt: Date.now() }]);
    await settleDesktop();
    expect(view.groupFileDownloadState(target).phase).toBe('failed');
    expect(view.canOpenGroupFileLocation(target)).toBe(false);
    expect(desktop.download).toHaveBeenCalledTimes(2);
    expect(imApi.createGroupFileDownloadTicket).toHaveBeenCalledTimes(2);
  });

  it('已创建下载任务的查询超时不误杀进行中或暂停任务，迟到结果不覆盖状态', async () => {
    const desktop = desktopStub();
    const target = file();
    const late = deferred<any[]>();
    vi.mocked(imApi.createGroupFileDownloadTicket).mockResolvedValue(localTicket as any);
    const view = await openFiles([target]);
    await settleDesktop();
    desktop.downloads
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 'big', direction: 'download', attachmentRefId: target.attachmentRefId, status: 'pending', createdAt: 1 }])
      .mockReturnValueOnce(late.promise);
    await view.downloadGroupFile(target);
    await settleDesktop();
    expect(view.groupFileDownloadState(target)).toMatchObject({ phase: 'started', downloadId: 'big' });
    desktop.rows.push({ id: 'big', direction: 'download', attachmentRefId: target.attachmentRefId, status: 'pending', createdAt: 1 });

    await vi.advanceTimersByTimeAsync(900);
    await settleDesktop();
    await vi.advanceTimersByTimeAsync(15500);
    await settleDesktop();
    expect(view.groupFileDownloadState(target)).toMatchObject({ phase: 'started', downloadId: 'big' });
    expect(view.groupFileDownloadBusy(target)).toBe(true);
    expect(view.canOpenGroupFileLocation(target)).toBe(false);
    expect(fixture.toastShow).not.toHaveBeenCalledWith('下载状态查询超时，请重试');

    desktop.rows[0].status = 'paused';
    await vi.advanceTimersByTimeAsync(16000);
    await settleDesktop();
    expect(view.groupFileDownloadState(target)).toMatchObject({ phase: 'started', downloadId: 'big' });
    expect(view.groupFileDownloadBusy(target)).toBe(true);
    view.stopGroupFileDownloadSync();
    expect(vi.getTimerCount()).toBe(0);
    late.resolve([{ id: 'late-done', direction: 'download', attachmentRefId: target.attachmentRefId, status: 'failed', createdAt: 2 }]);
    await settleDesktop();
    expect(view.groupFileDownloadState(target)).toMatchObject({ phase: 'started', downloadId: 'big' });
  });

  it('下载前首次记录查询超时后解锁并提示重试，迟到响应不发起下载', async () => {
    const desktop = desktopStub();
    const target = file();
    const late = deferred<any[]>();
    vi.mocked(imApi.createGroupFileDownloadTicket).mockResolvedValue(localTicket as any);
    const view = await openFiles([target]);
    await settleDesktop();
    desktop.downloads.mockClear();
    desktop.downloads.mockReturnValueOnce(late.promise);
    const pending = view.downloadGroupFile(target);
    await settleDesktop();
    expect(desktop.downloads).toHaveBeenCalledTimes(1);
    expect(view.groupFileDownloadState(target).phase).toBe('pending');
    expect(view.groupFileDownloadBusy(target)).toBe(true);

    await vi.advanceTimersByTimeAsync(120000);
    await settleDesktop();
    expect(view.groupFileDownloadState(target)).toMatchObject({ phase: 'failed', error: '下载记录查询超时，请重试' });
    expect(view.groupFileDownloadBusy(target)).toBe(false);
    expect(desktop.download).not.toHaveBeenCalled();
    expect(fixture.toastShow).toHaveBeenCalledWith('下载记录查询超时，请重试');
    expect(vi.getTimerCount()).toBe(0);

    late.resolve([]);
    await pending;
    await settleDesktop();
    expect(desktop.download).not.toHaveBeenCalled();
    expect(view.groupFileDownloadState(target).phase).toBe('failed');
    expect(view.groupFileDownloadBusy(target)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('下载前记录查询超时后可手动重试并重新申请凭证，首次迟到结果不覆盖新操作', async () => {
    const desktop = desktopStub();
    const target = file();
    const first = deferred<any[]>();
    const second = deferred<any[]>();
    vi.mocked(imApi.createGroupFileDownloadTicket).mockResolvedValue(localTicket as any);
    const view = await openFiles([target]);
    await settleDesktop();
    desktop.downloads.mockClear();
    desktop.downloads.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const firstOperation = view.downloadGroupFile(target);
    await settleDesktop();
    await vi.advanceTimersByTimeAsync(16000);
    await settleDesktop();
    expect(view.groupFileDownloadState(target).phase).toBe('failed');
    expect(desktop.download).not.toHaveBeenCalled();

    const retryOperation = view.downloadGroupFile(target);
    await settleDesktop();
    expect(imApi.createGroupFileDownloadTicket).toHaveBeenCalledTimes(2);
    expect(imApi.createGroupFileDownloadTicket).toHaveBeenLastCalledWith('101', target.attachmentRefId, 'ATTACHMENT');
    expect(view.groupFileDownloadState(target).phase).toBe('pending');
    expect(view.groupFileDownloadBusy(target)).toBe(true);
    first.resolve([]);
    await firstOperation;
    await settleDesktop();
    expect(desktop.download).not.toHaveBeenCalled();
    expect(view.groupFileDownloadState(target).phase).toBe('pending');

    second.resolve([]);
    await retryOperation;
    await settleDesktop();
    expect(desktop.download).toHaveBeenCalledTimes(1);
    expect(view.groupFileDownloadState(target).phase).toBe('started');
    view.stopGroupFileDownloadSync();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('单个文件的下载前查询超时不影响其他文件及已开始或暂停的任务', async () => {
    const desktop = desktopStub();
    const target = file();
    const another = groupFile('9007199254740994', '另一份.txt');
    const pendingSnapshot = deferred<any[]>();
    vi.mocked(imApi.createGroupFileDownloadTicket).mockResolvedValue(localTicket as any);
    const view = await openFiles([target, another]);
    await settleDesktop();
    desktop.downloads.mockClear();
    desktop.downloads.mockResolvedValueOnce([]);
    await view.downloadGroupFile(another);
    await settleDesktop();
    desktop.rows.push({ id: 'b-active', direction: 'download', attachmentRefId: another.attachmentRefId, status: 'paused', createdAt: 1 });
    await vi.advanceTimersByTimeAsync(900);
    await settleDesktop();
    expect(view.groupFileDownloadState(another)).toMatchObject({ phase: 'started', downloadId: 'b-active' });

    desktop.downloads.mockReturnValueOnce(pendingSnapshot.promise);
    const operation = view.downloadGroupFile(target);
    await settleDesktop();
    await vi.advanceTimersByTimeAsync(16000);
    await settleDesktop();
    expect(view.groupFileDownloadState(target)).toMatchObject({ phase: 'failed', error: '下载记录查询超时，请重试' });
    expect(view.groupFileDownloadBusy(target)).toBe(false);
    expect(view.groupFileDownloadState(another)).toMatchObject({ phase: 'started', downloadId: 'b-active' });
    expect(view.groupFileDownloadBusy(another)).toBe(true);
    expect(view.canOpenGroupFileLocation(another)).toBe(false);

    pendingSnapshot.resolve([]);
    await operation;
    await settleDesktop();
    expect(view.groupFileDownloadState(another)).toMatchObject({ phase: 'started', downloadId: 'b-active' });
    expect(desktop.download).toHaveBeenCalledTimes(1);
    view.stopGroupFileDownloadSync();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('切群时下载前记录查询立即失效并清理计时器，迟到响应不落地', async () => {
    const desktop = desktopStub();
    const target = file();
    const late = deferred<any[]>();
    vi.mocked(imApi.createGroupFileDownloadTicket).mockResolvedValue(localTicket as any);
    const view = await openFiles([target]);
    await settleDesktop();
    desktop.downloads.mockClear();
    desktop.downloads.mockReturnValueOnce(late.promise);
    const operation = view.downloadGroupFile(target);
    await settleDesktop();
    expect(view.groupFileDownloadBusy(target)).toBe(true);
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    fixture.route.params.conversationId = '102';
    vi.mocked(imApi.groupFiles).mockResolvedValueOnce([] as any);
    await settleDesktop();
    expect(view.groupFileDownloads.value).toEqual({});
    expect(vi.getTimerCount()).toBe(0);
    late.resolve([]);
    await operation;
    await settleDesktop();
    expect(desktop.download).not.toHaveBeenCalled();
    expect(view.groupFileDownloads.value).toEqual({});
    expect(vi.getTimerCount()).toBe(0);
  });

  it('失权时下载前记录查询立即失效并清理计时器，迟到响应不落地', async () => {
    const desktop = desktopStub();
    const target = file();
    const late = deferred<any[]>();
    vi.mocked(imApi.createGroupFileDownloadTicket).mockResolvedValue(localTicket as any);
    const view = await openFiles([target]);
    await settleDesktop();
    desktop.downloads.mockClear();
    desktop.downloads.mockReturnValueOnce(late.promise);
    const operation = view.downloadGroupFile(target);
    await settleDesktop();
    vi.mocked(imApi.groupFiles).mockRejectedValueOnce(new ApiError('无权访问该群聊', { status: 403 }));
    await view.refreshGroupFiles();
    await flush();
    expect(view.groupFilesError.value).toBe('无权访问该群聊');
    expect(view.groupFileDownloads.value).toEqual({});
    expect(vi.getTimerCount()).toBe(0);
    late.resolve([]);
    await operation;
    await settleDesktop();
    expect(desktop.download).not.toHaveBeenCalled();
    expect(view.groupFileDownloads.value).toEqual({});
    expect(vi.getTimerCount()).toBe(0);
  });

  it('卸载时下载前记录查询等待立即失效并清理计时器，迟到响应不落地', async () => {
    const desktop = desktopStub();
    const target = file();
    const late = deferred<any[]>();
    vi.mocked(imApi.createGroupFileDownloadTicket).mockResolvedValue(localTicket as any);
    const view = await openFiles([target]);
    await settleDesktop();
    desktop.downloads.mockClear();
    desktop.downloads.mockReturnValueOnce(late.promise);
    const operation = view.downloadGroupFile(target);
    await settleDesktop();
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    fixture.beforeUnmount();
    expect(vi.getTimerCount()).toBe(0);
    late.resolve([]);
    await operation;
    await settleDesktop();
    expect(desktop.download).not.toHaveBeenCalled();
    expect(view.groupFileDownloadState(target)?.phase).toBe('pending');
    expect(vi.getTimerCount()).toBe(0);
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

describe('群文件安全预览（任务点 E）', () => {
  const previewUrl = 'blob:preview-file';
  let fetchMock: any;
  let createUrl: any;
  let revokeUrl: any;

  const setupPreview = async (fileRows: ImGroupFileResponse[], ticketImpl?: any, fetchImpl?: any) => {
    fetchMock = vi.fn(fetchImpl || (async () => new Response(new Blob(['png-bytes'], { type: 'image/png' }), { status: 200, headers: { 'Content-Type': 'image/png' } })));
    vi.stubGlobal('fetch', fetchMock);
    createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue(previewUrl);
    revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const ticket = ticketImpl || (async () => ({ ticketNo: 'IMDLPREVIEW', downloadUrl: '/api/employee/im/attachments/download/IMDLPREVIEW' }));
    vi.mocked(imApi.createGroupFileDownloadTicket).mockImplementation(ticket as any);
    vi.mocked(imApi.groupFiles).mockResolvedValueOnce(fileRows as any);
    const view = setupView('101');
    await flush();
    view.openGroupFilesDialog();
    return view;
  };

  afterEach(() => vi.restoreAllMocks());

  it('图片预览使用独立 INLINE 票据并从响应字节渲染，关闭释放临时地址并可重新打开', async () => {
    const image = groupFile('9007199254740993', '照片.png', { mimeType: 'image/png' });
    const view = await setupPreview([image]);
    await view.openGroupFilePreview(image);
    await flush();
    expect(imApi.createGroupFileDownloadTicket).toHaveBeenCalledWith('101', '9007199254740993', 'INLINE');
    expect(imApi.createMessageAttachmentDownloadTicket).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledWith('/api/employee/im/attachments/download/IMDLPREVIEW', expect.objectContaining({ credentials: 'include' }));
    expect(view.groupFilePreview.value).toMatchObject({ loading: false, failed: false, url: previewUrl });
    expect(view.canOpenGroupFileLocation(image)).toBe(false);
    // 从完整列表打开预览时列表暂时隐藏，关闭后恢复列表
    expect(view.groupFilesDialogOpen.value).toBe(false);
    view.closeGroupFilePreview();
    await flush();
    expect(view.groupFilePreview.value).toBeNull();
    expect(revokeUrl).toHaveBeenCalledWith(previewUrl);
    expect(view.groupFilesDialogOpen.value).toBe(true);
  });

  it('预览后仍可单独下载：再次申请 ATTACHMENT 票据，不复用预览票据或假造消息附件', async () => {
    const image = groupFile('9007199254740993', '照片.png', { mimeType: 'image/png' });
    const view = await setupPreview([image], (async (_c: string, _a: string, downloadType: string) => ({
      ticketNo: downloadType === 'INLINE' ? 'IMDLINLINE' : 'IMDLATTACH',
      downloadUrl: `/api/employee/im/attachments/download/${downloadType === 'INLINE' ? 'IMDLINLINE' : 'IMDLATTACH'}`,
    })) as any);
    await view.openGroupFilePreview(image);
    await flush();
    expect(view.groupFilePreview.value?.url).toBe(previewUrl);
    await view.downloadGroupFile(image);
    await flush();
    expect(imApi.createGroupFileDownloadTicket).toHaveBeenNthCalledWith(1, '101', '9007199254740993', 'INLINE');
    expect(imApi.createGroupFileDownloadTicket).toHaveBeenNthCalledWith(2, '101', '9007199254740993', 'ATTACHMENT');
    expect(downloadFile).toHaveBeenCalledWith('/api/employee/im/attachments/download/IMDLATTACH');
    expect(imApi.createMessageAttachmentDownloadTicket).not.toHaveBeenCalled();
    expect(view.groupFilePreview.value?.url).toBe(previewUrl);
    expect(revokeUrl).not.toHaveBeenCalled();
  });

  it('不支持类型不发预览请求并提示下载；响应类型不符/失效/失败不渲染且仍可下载或重试预览', async () => {
    const unsupported = groupFile('9007199254740995', '源码.html', { mimeType: 'text/html' });
    const image = groupFile('9007199254740993', '照片.png', { mimeType: 'image/png' });
    const view = await setupPreview([unsupported, image]);
    await view.openGroupFilePreview(unsupported);
    expect(fixture.toastShow).toHaveBeenCalledWith('该文件暂不支持预览，请下载查看');
    expect(view.groupFilePreview.value).toBeNull();
    expect(imApi.createGroupFileDownloadTicket).not.toHaveBeenCalled();

    // 响应真实内容类型不是图片：不创建临时 URL
    fetchMock.mockResolvedValueOnce(new Response('<script>alert(1)</script>', { status: 200, headers: { 'Content-Type': 'text/html' } }));
    await view.openGroupFilePreview(image);
    await flush();
    expect(view.groupFilePreview.value).toMatchObject({ loading: false, failed: true, url: '' });
    expect(view.groupFilePreview.value?.message).toContain('不支持预览');
    expect(createUrl).not.toHaveBeenCalled();

    // 预览失败仍可下载（独立申请 ATTACHMENT 票据）
    vi.mocked(imApi.createGroupFileDownloadTicket).mockResolvedValueOnce({ ticketNo: 'IMDLDL', downloadUrl: '/api/employee/im/attachments/download/IMDLDL' } as any);
    await view.downloadGroupFile(image);
    expect(downloadFile).toHaveBeenCalledWith('/api/employee/im/attachments/download/IMDLDL');

    // 预览票据失效提示后可重新申请预览票据
    fetchMock.mockResolvedValueOnce(new Response('', { status: 410 }));
    await view.retryGroupFilePreview();
    await flush();
    expect(view.groupFilePreview.value?.failed).toBe(true);
    expect(view.groupFilePreview.value?.message).toContain('失效');
    vi.mocked(imApi.createGroupFileDownloadTicket).mockResolvedValueOnce({ ticketNo: 'IMDLPREVIEW2', downloadUrl: '/api/employee/im/attachments/download/IMDLPREVIEW2' } as any);
    fetchMock.mockResolvedValueOnce(new Response(new Blob(['png'], { type: 'image/png' }), { status: 200, headers: { 'Content-Type': 'image/png' } }));
    await view.retryGroupFilePreview();
    await flush();
    expect(view.groupFilePreview.value).toMatchObject({ failed: false, url: previewUrl });
    expect(imApi.createGroupFileDownloadTicket).toHaveBeenLastCalledWith('101', '9007199254740993', 'INLINE');
  });

  it('图片解码失败释放旧 URL、仅响应当前图片错误，保留下载并可重试申请新票据', async () => {
    const image = groupFile('9007199254740993', '照片.png', { mimeType: 'image/png' });
    const view = await setupPreview([image]);
    await view.openGroupFilePreview(image);
    await flush();
    expect(view.groupFilePreview.value?.url).toBe(previewUrl);

    // 陈旧或非当前图片的 error 事件不得影响当前预览
    view.handleGroupFilePreviewImageError({ target: { getAttribute: () => 'blob:stale' } } as any);
    expect(view.groupFilePreview.value).toMatchObject({ failed: false, url: previewUrl });
    expect(revokeUrl).not.toHaveBeenCalled();

    view.handleGroupFilePreviewImageError({ target: { getAttribute: () => previewUrl } } as any);
    await flush();
    expect(view.groupFilePreview.value).toMatchObject({ failed: true, url: '', message: '图片无法显示，请重试' });
    expect(revokeUrl).toHaveBeenCalledWith(previewUrl);

    // 失败后仍可独立下载（申请 ATTACHMENT 票据）
    vi.mocked(imApi.createGroupFileDownloadTicket).mockResolvedValueOnce({ ticketNo: 'IMDLDL', downloadUrl: '/api/employee/im/attachments/download/IMDLDL' } as any);
    await view.downloadGroupFile(image);
    await flush();
    expect(downloadFile).toHaveBeenCalledWith('/api/employee/im/attachments/download/IMDLDL');

    // 重试重新申请 INLINE 票据并恢复显示
    vi.mocked(imApi.createGroupFileDownloadTicket).mockResolvedValueOnce({ ticketNo: 'IMDLPREVIEW2', downloadUrl: '/api/employee/im/attachments/download/IMDLPREVIEW2' } as any);
    fetchMock.mockResolvedValueOnce(new Response(new Blob(['png-ok'], { type: 'image/png' }), { status: 200, headers: { 'Content-Type': 'image/png' } }));
    await view.retryGroupFilePreview();
    await flush();
    expect(view.groupFilePreview.value).toMatchObject({ failed: false, url: previewUrl });
    expect(imApi.createGroupFileDownloadTicket).toHaveBeenLastCalledWith('101', '9007199254740993', 'INLINE');
    expect(createUrl).toHaveBeenCalledTimes(2);
  });

  it('关闭、切群或切账号会清掉预览并释放 URL；迟到的预览响应不得重新打开窗口', async () => {
    const image = groupFile('9007199254740993', '照片.png', { mimeType: 'image/png' });
    const view = await setupPreview([image]);
    // 关闭前响应未返回：关闭后迟到响应被忽略且不创建 URL
    const pendingFetch = deferred<Response>();
    fetchMock.mockReturnValueOnce(pendingFetch.promise);
    vi.mocked(imApi.createGroupFileDownloadTicket).mockResolvedValueOnce({ ticketNo: 'IMDLLATE', downloadUrl: '/api/employee/im/attachments/download/IMDLLATE' } as any);
    const loading = view.openGroupFilePreview(image);
    await flush();
    expect(view.groupFilePreview.value?.loading).toBe(true);
    const signal = fetchMock.mock.calls.at(-1)![1].signal as AbortSignal;
    view.closeGroupFilePreview();
    expect(signal.aborted).toBe(true);
    pendingFetch.resolve(new Response(new Blob(['png'], { type: 'image/png' }), { status: 200, headers: { 'Content-Type': 'image/png' } }));
    await loading;
    await flush();
    expect(view.groupFilePreview.value).toBeNull();
    expect(createUrl).not.toHaveBeenCalled();

    // 预览成功后切群：清空预览并释放 URL
    fetchMock.mockResolvedValueOnce(new Response(new Blob(['png'], { type: 'image/png' }), { status: 200, headers: { 'Content-Type': 'image/png' } }));
    vi.mocked(imApi.createGroupFileDownloadTicket).mockResolvedValueOnce({ ticketNo: 'IMDLOK', downloadUrl: '/api/employee/im/attachments/download/IMDLOK' } as any);
    await view.openGroupFilePreview(image);
    await flush();
    expect(view.groupFilePreview.value?.url).toBe(previewUrl);
    fixture.route.params.conversationId = '102';
    vi.mocked(imApi.groupFiles).mockResolvedValueOnce([] as any);
    await flush();
    expect(view.groupFilePreview.value).toBeNull();
    expect(revokeUrl).toHaveBeenCalledWith(previewUrl);

    // 切账号同样清理预览状态
    fixture.route.params.conversationId = '101';
    vi.mocked(imApi.groupFiles).mockResolvedValueOnce([image] as any);
    await flush();
    fetchMock.mockResolvedValueOnce(new Response(new Blob(['png'], { type: 'image/png' }), { status: 200, headers: { 'Content-Type': 'image/png' } }));
    vi.mocked(imApi.createGroupFileDownloadTicket).mockResolvedValueOnce({ ticketNo: 'IMDLOK2', downloadUrl: '/api/employee/im/attachments/download/IMDLOK2' } as any);
    await view.openGroupFilePreview(image);
    await flush();
    expect(view.groupFilePreview.value?.url).toBe(previewUrl);
    fixture.session.user = { userId: '2', loginName: 'p1.yi', displayName: '测试乙' };
    vi.mocked(imApi.groupFiles).mockResolvedValueOnce([image] as any);
    await flush();
    expect(view.groupFilePreview.value).toBeNull();
  });
});
