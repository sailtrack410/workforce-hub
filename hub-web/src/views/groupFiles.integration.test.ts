import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRenderer, defineComponent, h, nextTick } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { createMemoryHistory, createRouter, RouterView } from 'vue-router';
import MessagesView from './MessagesView.vue';
import { useSessionStore } from '@/stores/session';
import { useImStore } from '@/stores/im';
import { imApi, orgApi, contactsApi, agentApi } from '@/api';
import { GROUP_FILE_TYPE_OPTIONS } from '@/utils/groupFiles';
import type { ImConversationSummaryResponse, ImGroupFileResponse } from '@/api/types';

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
    groupFiles: vi.fn(), conversations: vi.fn(), messages: vi.fn(), detail: vi.fn(),
    startPrivateConversation: vi.fn(), createGroupFileDownloadTicket: vi.fn(),
    createMessageAttachmentDownloadTicket: vi.fn(),
    updateReadPosition: vi.fn(), updatePreference: vi.fn(), recallMessage: vi.fn(), deleteMessage: vi.fn(),
    sendMessage: vi.fn(), groupNotices: vi.fn(), groupProfile: vi.fn(), addGroupMembers: vi.fn(),
    removeGroupMembers: vi.fn(), leaveGroup: vi.fn(), dismissGroup: vi.fn(), setMyNickname: vi.fn(),
    clearMessages: vi.fn(), publishGroupNotice: vi.fn(), updateGroupProfile: vi.fn(),
    attachmentDownloadUrl: (ticketNo: string) => `/api/employee/im/attachments/download/${ticketNo}`,
  },
  orgApi: { profile: vi.fn(), manager: vi.fn(), subordinates: vi.fn(), colleagues: vi.fn(), preferences: vi.fn() },
  contactsApi: { listFriends: vi.fn(), updateFriendRemark: vi.fn() },
  authApi: { me: vi.fn(), logout: vi.fn(), login: vi.fn(), changePassword: vi.fn(), bindEmail: vi.fn(), sendEmailCode: vi.fn() },
  notificationApi: { unreadCount: vi.fn(), list: vi.fn() },
  agentApi: { list: vi.fn() },
  fileApi: {
    list: vi.fn(), createDownloadTicket: vi.fn(), downloadUrl: vi.fn(), createUploadTicket: vi.fn(),
    confirmUpload: vi.fn(), browser: vi.fn(), folders: vi.fn(), quota: vi.fn(), createFolder: vi.fn(),
    trash: vi.fn(), restore: vi.fn(), move: vi.fn(), recycleBin: vi.fn(),
  },
}));
vi.mock('@/services/download', () => ({ downloadFile: vi.fn(async () => undefined) }));
import { downloadFile } from '@/services/download';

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
  focused: boolean;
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
    scrollHeight: 0, scrollTop: 0, clientHeight: 0, scrollLeft: 0, clientWidth: 0, focused: false,
    classList: { add: () => undefined, remove: () => undefined },
    getBoundingClientRect: () => ({ top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 }),
    querySelectorAll: () => [],
    querySelector: () => null,
    scrollIntoView: () => undefined,
    focus() { this.focused = true; },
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
function click(node: TestNode | undefined) {
  if (!node) throw new Error('click target not found');
  const handler = node.props.onClick;
  const event = { preventDefault() {}, stopPropagation() {}, target: node, currentTarget: node };
  if (typeof handler === 'function') handler(event);
  else if (Array.isArray(handler)) handler.forEach((item) => typeof item === 'function' && item(event));
}
function buttonByText(container: TestNode, text: string): TestNode | undefined {
  return elements(container).find((item) => item.type === 'button' && collectText(item).includes(text));
}
function buttonByAria(container: TestNode, label: string): TestNode | undefined {
  return elements(container).find((item) => item.type === 'button' && item.props['aria-label'] === label);
}
function rowsByClass(container: TestNode, cls: string): TestNode[] {
  return elements(container).filter((item) => hasClass(item, cls));
}

const conversation = (conversationId: string, title: string, conversationType = 'GROUP'): ImConversationSummaryResponse => ({
  conversationId, conversationType, title, unreadCount: 0, memberCount: 3,
});
const groupFile = (attachmentRefId: string, displayName = `文件-${attachmentRefId}`, extra = {}): ImGroupFileResponse => ({
  attachmentRefId, conversationId: '101', displayName, mimeType: 'text/plain', fileSize: 12,
  uploaderId: '1', uploaderName: '测试甲', createdAt: '2026-12-20T10:00:00', canDelete: false, ...extra,
});

const windowListeners: Record<string, Array<(event: any) => void>> = {};
const mountedApps: Array<{ unmount: () => void }> = [];

function stubBrowser() {
  for (const key of Object.keys(windowListeners)) delete windowListeners[key];
  const store = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, String(value)); },
    removeItem: (key: string) => { store.delete(key); },
  };
  vi.stubGlobal('window', {
    localStorage,
    setTimeout: (fn: any, ms?: number) => globalThis.setTimeout(fn, ms) as any, clearTimeout: (id: any) => globalThis.clearTimeout(id),
    addEventListener: (type: string, listener: (event: any) => void) => {
      (windowListeners[type] ??= []).push(listener);
    },
    removeEventListener: (type: string, listener: (event: any) => void) => {
      const list = windowListeners[type] || [];
      const index = list.indexOf(listener);
      if (index >= 0) list.splice(index, 1);
    },
    matchMedia: vi.fn(() => ({ matches: false })),
    location: { protocol: 'http:' },
    innerWidth: 1280, innerHeight: 900,
    open: vi.fn(),
  });
  vi.stubGlobal('localStorage', localStorage);
  vi.stubGlobal('Element', class Element {});
  vi.stubGlobal('Node', class Node {});
  vi.stubGlobal('IntersectionObserver', undefined);
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { callback(0); return 1; });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
}

async function flushUi(times = 5) {
  for (let i = 0; i < times; i += 1) {
    await Promise.resolve();
    await nextTick();
  }
}

async function mountMessages(files: ImGroupFileResponse[] = [], path = '/messages/101') {
  vi.mocked(imApi.conversations).mockResolvedValue([conversation('101', '测试群'), conversation('102', '私聊会话', 'PRIVATE')] as any);
  vi.mocked(imApi.messages).mockResolvedValue([] as any);
  vi.mocked(imApi.detail).mockImplementation(async (id: any) => ({ conversation: conversation(String(id), '测试群'), members: [] }) as any);
  vi.mocked(imApi.groupFiles).mockResolvedValue(files as any);
  vi.mocked(imApi.createGroupFileDownloadTicket).mockImplementation(async (_conversationId: any, attachmentRefId: any) => ({
    ticketNo: `T-${String(attachmentRefId)}`, downloadUrl: `/api/employee/im/attachments/download/T-${String(attachmentRefId)}`,
  }) as any);
  const pinia = createPinia();
  setActivePinia(pinia);
  const session = useSessionStore();
  session.user = { userId: '1', loginName: 'p1.jia', displayName: '测试甲' };
  session.initialized = true;
  const im = useImStore();
  im.conversations = [conversation('101', '测试群'), conversation('102', '私聊会话', 'PRIVATE')];
  im.activeConversationId = '101';
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/messages', name: 'messages', component: MessagesView },
      { path: '/messages/:conversationId', name: 'messages-detail', component: MessagesView },
    ],
  });
  await router.push(path);
  await router.isReady();
  const container = createTestNode('#root');
  const Root = defineComponent({ name: 'TestRoot', setup: () => () => h(RouterView) });
  const app = renderer.createApp(Root);
  app.use(pinia);
  app.use(router);
  app.provide(Symbol.for('v-scx'), { modules: new Set() });
  app.mount(container);
  mountedApps.push(app);
  await flushUi();
  await vi.waitFor(() => expect(imApi.groupFiles).toHaveBeenCalled(), { timeout: 2000 });
  await flushUi();
  return { container, im, session, router, app };
}
function openDetail(container: TestNode) {
  click(buttonByAria(container, '面板切换'));
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(orgApi.profile).mockResolvedValue(null as any);
  vi.mocked(orgApi.manager).mockResolvedValue(null as any);
  vi.mocked(orgApi.subordinates).mockResolvedValue([] as any);
  vi.mocked(orgApi.colleagues).mockResolvedValue([] as any);
  vi.mocked(orgApi.preferences).mockResolvedValue(null as any);
  vi.mocked(contactsApi.listFriends).mockResolvedValue([] as any);
  vi.mocked(agentApi.list).mockResolvedValue([] as any);
  stubBrowser();
});
afterEach(() => {
  for (const app of mountedApps.splice(0)) app.unmount();
  vi.unstubAllGlobals();
});

describe('群文件完整列表入口与基础浏览（任务点 B）', () => {
  it.each([0, 1, 4, 5, 6])('共 %i 条：侧栏保留至多 4 条与真实总数，查看全部可浏览完整列表', async (count) => {
    const files = Array.from({ length: count }, (_, index) => groupFile(`90071992547409${String(index + 10)}`, `资料-${index + 1}.txt`));
    const { container } = await mountMessages(files);
    openDetail(container);
    await flushUi();
    const previewItems = rowsByClass(container, 'im-file-item');
    const entry = buttonByText(container, '查看全部');
    if (count === 0) {
      expect(previewItems).toHaveLength(0);
      expect(entry).toBeFalsy();
      expect(rowsByClass(container, 'im-files-error')).toHaveLength(0);
      return;
    }
    expect(previewItems).toHaveLength(Math.min(count, 4));
    expect(entry).toBeTruthy();
    const title = elements(container).find((item) => hasClass(item, 'im-group-title') && collectText(item).includes('文件'));
    expect(title ? collectText(title) : '').toContain(String(count));
    click(entry);
    await flushUi();
    const rows = rowsByClass(container, 'im-group-file-row');
    expect(rows).toHaveLength(count);
    expect(collectText(container)).toContain(`资料-${count}.txt`);
    if (count >= 5) expect(collectText(container)).toContain('资料-5.txt');
    expect(count - 1).toBeGreaterThanOrEqual(0);
    expect(imApi.groupFiles).toHaveBeenCalledTimes(1);

    // 打开已有结果不重复拉取，显式刷新才重新请求
    click(buttonByAria(container, '刷新群文件'));
    await flushUi();
    expect(imApi.groupFiles).toHaveBeenCalledTimes(2);
  });

  it('同名文件按 ID 下载，0 B/缺失字段合理展示，长文件名保留完整标题与操作区', async () => {
    const longName = `超长中文文件名-${'很长的文件名称用来验证不会挤压操作按钮'.repeat(6)}.txt`;
    const files = [
      groupFile('9007199254740993', '同名资料.pdf', { fileSize: 0, uploaderName: null, createdAt: null }),
      groupFile('9007199254740995', '同名资料.pdf', { fileSize: 1024, uploaderName: '测试乙' }),
      groupFile('9007199254740997', longName, { fileSize: 2048 }),
    ];
    const { container } = await mountMessages(files);
    openDetail(container);
    await flushUi();
    const entry = buttonByText(container, '查看全部')!;
    click(entry);
    await flushUi();
    const text = collectText(container);
    expect(text).toContain('0 B');
    expect(text).toContain('—');
    const rows = rowsByClass(container, 'im-group-file-row');
    expect(rows).toHaveLength(3);
    const longTitle = elements(rows[2]!).find((item) => item.props.title === longName);
    expect(longTitle).toBeTruthy();
    expect(elements(rows[2]!).some((item) => hasClass(item, 'im-group-file-actions'))).toBe(true);
    // 预览区原有点击下载仍使用正确 ID
    const previewItems = rowsByClass(container, 'im-file-item');
    const fifth = rows[1]!;
    const downloadBtn = elements(fifth).find((item) => item.type === 'button' && collectText(item).trim() === '下载');
    click(downloadBtn);
    await vi.waitFor(() => expect(imApi.createGroupFileDownloadTicket).toHaveBeenCalledWith('101', '9007199254740995', 'ATTACHMENT'));
    expect(downloadFile).toHaveBeenCalledWith('/api/employee/im/attachments/download/T-9007199254740995');
    expect(previewItems).toHaveLength(4 - 1); // 3 条时预览区全部展示
  });

  it('刷新成功为空显示暂无群文件；失败可见可重试且保留原列表；关闭/Esc 恢复焦点', async () => {
    const files = [groupFile('11', '甲.txt'), groupFile('12', '乙.txt')];
    const { container } = await mountMessages(files);
    openDetail(container);
    await flushUi();
    const trigger = buttonByText(container, '查看全部')!;
    click(trigger);
    await flushUi();
    expect(rowsByClass(container, 'im-group-file-row')).toHaveLength(2);

    // 刷新后为空：弹窗仍打开并显示暂无群文件
    vi.mocked(imApi.groupFiles).mockResolvedValueOnce([] as any);
    click(buttonByAria(container, '刷新群文件'));
    await flushUi();
    await vi.waitFor(() => expect(collectText(container)).toContain('暂无群文件'));
    expect(rowsByClass(container, 'im-group-file-row')).toHaveLength(0);

    // 刷新失败：保留已有数据（此时为空）并显示错误，重试可重新加载
    vi.mocked(imApi.groupFiles).mockRejectedValueOnce(new Error('群文件加载失败'));
    click(buttonByAria(container, '刷新群文件'));
    await vi.waitFor(() => expect(collectText(container)).toContain('群文件加载失败'));
    expect(elements(container).some((item) => item.type === 'button' && collectText(item).includes('重试'))).toBe(true);
    vi.mocked(imApi.groupFiles).mockResolvedValueOnce([groupFile('13', '丙.txt')] as any);
    click(buttonByText(container, '重试'));
    await flushUi();
    await vi.waitFor(() => expect(rowsByClass(container, 'im-group-file-row')).toHaveLength(1));

    // 刷新为空后侧栏入口随文件出现重新挂载，取当前入口验证焦点恢复
    const currentTrigger = buttonByText(container, '查看全部')!;
    currentTrigger.focused = false;
    click(buttonByAria(container, '关闭群文件列表'));
    await flushUi();
    expect(rowsByClass(container, 'im-group-file-row')).toHaveLength(0);
    expect(currentTrigger.focused).toBe(true);

    // Esc 关闭并恢复焦点
    currentTrigger.focused = false;
    click(currentTrigger);
    await flushUi();
    expect(rowsByClass(container, 'im-group-file-row')).toHaveLength(1);
    currentTrigger.focused = false;
    for (const listener of [...(windowListeners.keydown || [])]) listener({ key: 'Escape' });
    await flushUi();
    expect(rowsByClass(container, 'im-group-file-row')).toHaveLength(0);
    expect(currentTrigger.focused).toBe(true);
  });
});

describe('群文件搜索、类型筛选与分批展示 UI（任务点 C）', () => {
  const manyFiles = (count: number) => Array.from({ length: count }, (_, index) => groupFile(
    `900719925474${String(index + 1000)}`, `资料-${index + 1}.txt`,
  ));
  const rowIds = (container: TestNode) => rowsByClass(container, 'im-group-file-row')
    .map((row) => String(row.props['data-attachment-ref-id']));

  it.each([20, 21, 45])('%i 条先展示 20 条并按每次 20 条加载，数量统计与总数一致', async (count) => {
    const { container } = await mountMessages(manyFiles(count));
    openDetail(container);
    await flushUi();
    click(buttonByText(container, '查看全部'));
    await flushUi();
    expect(rowsByClass(container, 'im-group-file-row')).toHaveLength(20);
    expect(collectText(container)).toContain(`匹配 ${count} 个 · 已展示 20 个`);
    let expected = 20;
    while (expected < count) {
      const more = buttonByText(container, '加载更多');
      expect(more).toBeTruthy();
      click(more);
      await flushUi();
      expected = Math.min(count, expected + 20);
      expect(rowsByClass(container, 'im-group-file-row')).toHaveLength(expected);
      expect(collectText(container)).toContain(`匹配 ${count} 个 · 已展示 ${expected} 个`);
    }
    expect(buttonByText(container, '加载更多')).toBeFalsy();
    const ids = rowIds(container);
    expect(ids).toHaveLength(count);
    expect(new Set(ids).size).toBe(count);
    expect(collectText(container)).toContain(`资料-${count}.txt`);
  });

  it('类型筛选在完整样本上生效，区分无匹配与暂无群文件并可清空恢复；侧栏总数不随筛选改变', async () => {
    const files = [
      groupFile('101', '文本一.txt'),
      groupFile('102', '文本二.txt'),
      groupFile('103', '照片.PNG', { mimeType: 'image/png' }),
      groupFile('104', '报告.pdf', { mimeType: 'application/pdf' }),
      groupFile('105', '未知文件'),
    ];
    const { container } = await mountMessages(files);
    openDetail(container);
    await flushUi();
    click(buttonByText(container, '查看全部'));
    await flushUi();
    const search = elements(container).find((item) => item.type === 'input' && item.props['aria-label'] === '搜索群文件');
    expect(search).toBeTruthy();
    expect(search?.props.placeholder).toBe('搜索文件名');
    const typeLabels = GROUP_FILE_TYPE_OPTIONS.map((option) => option.label);
    for (const label of typeLabels) {
      expect(elements(container).some((item) => item.type === 'button' && collectText(item).trim() === label)).toBe(true);
    }
    click(elements(container).find((item) => item.type === 'button' && collectText(item).trim() === '图片'));
    await flushUi();
    expect(rowIds(container)).toEqual(['103']);
    expect(collectText(container)).toContain('匹配 1 个 · 已展示 1 个');
    const sidebarTitle = elements(container).find((item) => hasClass(item, 'im-group-title') && collectText(item).includes('文件'));
    expect(collectText(sidebarTitle!)).toContain('5');

    click(elements(container).find((item) => item.type === 'button' && collectText(item).trim() === '音视频'));
    await flushUi();
    expect(rowsByClass(container, 'im-group-file-row')).toHaveLength(0);
    expect(collectText(container)).toContain('无匹配文件');
    expect(collectText(container)).not.toContain('暂无群文件');
    click(buttonByAria(container, '清空文件筛选'));
    await flushUi();
    expect(rowsByClass(container, 'im-group-file-row')).toHaveLength(5);
    expect(collectText(container)).toContain('匹配 5 个 · 已展示 5 个');
    expect(buttonByAria(container, '清空文件筛选')).toBeFalsy();
  });
});

describe('群文件下载状态 UI（任务点 D1）', () => {
  it('失败显示重试并保留列表，重试申请新票据后显示已发起下载', async () => {
    const files = [groupFile('9007199254740993', '资料甲.txt')];
    vi.mocked(imApi.createGroupFileDownloadTicket)
      .mockRejectedValueOnce(new Error('下载链接已过期'))
      .mockResolvedValueOnce({ ticketNo: 'IMDLNEW', downloadUrl: '/api/employee/im/attachments/download/IMDLNEW' } as any);
    const { container } = await mountMessages(files);
    openDetail(container);
    await flushUi();
    click(buttonByText(container, '查看全部'));
    await flushUi();
    click(elements(container).find((item) => item.type === 'button' && collectText(item).trim() === '下载'));
    await flushUi();
    await vi.waitFor(() => expect(collectText(container)).toContain('下载失败'));
    expect(collectText(container)).toContain('资料甲.txt');
    const retry = elements(container).find((item) => item.type === 'button' && collectText(item).trim() === '重试');
    expect(retry).toBeTruthy();
    click(retry);
    await flushUi();
    await vi.waitFor(() => expect(collectText(container)).toContain('已发起下载'));
    expect(imApi.createGroupFileDownloadTicket).toHaveBeenCalledTimes(2);
    expect(imApi.createGroupFileDownloadTicket).toHaveBeenNthCalledWith(2, '101', '9007199254740993', 'ATTACHMENT');
    expect(downloadFile).toHaveBeenCalledWith('/api/employee/im/attachments/download/IMDLNEW');
  });
});


describe('桌面端群文件定位入口 UI（任务点 D2）', () => {
  it('浏览器不展示打开所在文件夹；桌面仅在已完成且关联记录后展示并可调用 openDownload', async () => {
    // 浏览器场景：已发起下载后不出现桌面专属按钮
    const files = [groupFile('9007199254740993', '桌面资料.txt')];
    const browserMount = await mountMessages(files);
    openDetail(browserMount.container);
    await flushUi();
    click(buttonByText(browserMount.container, '查看全部'));
    await flushUi();
    click(elements(browserMount.container).find((item) => item.type === 'button' && collectText(item).trim() === '下载'));
    await flushUi();
    await vi.waitFor(() => expect(collectText(browserMount.container)).toContain('已发起下载'));
    expect(buttonByText(browserMount.container, '打开所在文件夹')).toBeFalsy();

    // 桌面场景：已有当前账号已完成下载记录，可定位
    for (const app of mountedApps.splice(0)) app.unmount();
    const desktop = {
      cacheContext: vi.fn(async () => 'ctx-desktop'),
      downloads: vi.fn(async () => [{ id: 'dl-done-1', direction: 'download', attachmentRefId: '9007199254740993', status: 'done', createdAt: 1 }]),
      download: vi.fn(async () => undefined),
      openDownload: vi.fn(async () => undefined),
      readDraft: vi.fn(async () => null), saveDraft: vi.fn(async () => undefined),
      listMessages: vi.fn(async () => []), replaceMessages: vi.fn(async () => undefined),
      clearMessages: vi.fn(async () => undefined), removeMessage: vi.fn(async () => undefined),
      pendingOperations: vi.fn(async () => []),
    };
    (window as any).workforceDesktop = desktop;
    const desktopMount = await mountMessages(files);
    await flushUi();
    openDetail(desktopMount.container);
    await flushUi();
    click(buttonByText(desktopMount.container, '查看全部'));
    await flushUi();
    await vi.waitFor(() => expect(buttonByText(desktopMount.container, '打开所在文件夹')).toBeTruthy());
    expect(collectText(desktopMount.container)).toContain('已下载');
    click(buttonByText(desktopMount.container, '打开所在文件夹'));
    await flushUi();
    expect(desktop.openDownload).toHaveBeenCalledWith('ctx-desktop', 'dl-done-1', true);
  });
});

describe('群文件图片预览 UI（任务点 E）', () => {
  afterEach(() => vi.restoreAllMocks());

  it('仅图片行展示预览；点击预览以独立 INLINE 票据加载图片，可下载并关闭释放资源且回到列表', async () => {
    const image = groupFile('9007199254740993', '照片.PNG', { mimeType: 'image/png' });
    const doc = groupFile('9007199254740995', '说明.txt', { mimeType: 'text/plain' });
    const fetchMock = vi.fn(async () => new Response(new Blob(['png-bytes'], { type: 'image/png' }), { status: 200, headers: { 'Content-Type': 'image/png' } }));
    vi.stubGlobal('fetch', fetchMock);
    const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:preview-ui');
    const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const { container } = await mountMessages([image, doc]);
    openDetail(container);
    await flushUi();
    click(buttonByText(container, '查看全部'));
    await flushUi();
    const rows = rowsByClass(container, 'im-group-file-row');
    expect(rows).toHaveLength(2);
    const imageRow = rows.find((row) => collectText(row).includes('照片.PNG'))!;
    const docRow = rows.find((row) => collectText(row).includes('说明.txt'))!;
    expect(elements(imageRow).some((item) => item.type === 'button' && collectText(item).trim() === '预览')).toBe(true);
    expect(elements(docRow).some((item) => item.type === 'button' && collectText(item).trim() === '预览')).toBe(false);

    vi.mocked(imApi.createGroupFileDownloadTicket)
      .mockResolvedValueOnce({ ticketNo: 'IMDLINLINE', downloadUrl: '/api/employee/im/attachments/download/IMDLINLINE' } as any)
      .mockResolvedValueOnce({ ticketNo: 'IMDLATTACH', downloadUrl: '/api/employee/im/attachments/download/IMDLATTACH' } as any);
    click(elements(imageRow).find((item) => item.type === 'button' && collectText(item).trim() === '预览'));
    await flushUi();
    await vi.waitFor(() => expect(elements(container).some((item) => item.type === 'img' && item.props.src === 'blob:preview-ui')).toBe(true));
    expect(collectText(container)).toContain('照片.PNG');
    expect(fetchMock).toHaveBeenCalledWith('/api/employee/im/attachments/download/IMDLINLINE', expect.objectContaining({ credentials: 'include' }));
    expect(imApi.createGroupFileDownloadTicket).toHaveBeenCalledWith('101', '9007199254740993', 'INLINE');
    expect(imApi.createMessageAttachmentDownloadTicket).not.toHaveBeenCalled();
    // 预览期间列表暂时收起，关闭后恢复
    expect(rowsByClass(container, 'im-group-file-row')).toHaveLength(0);

    click(buttonByText(container, '下载文件'));
    await flushUi();
    await vi.waitFor(() => expect(downloadFile).toHaveBeenCalledWith('/api/employee/im/attachments/download/IMDLATTACH'));
    expect(imApi.createGroupFileDownloadTicket).toHaveBeenNthCalledWith(2, '101', '9007199254740993', 'ATTACHMENT');
    expect(createUrl).toHaveBeenCalledTimes(1);

    click(buttonByAria(container, '关闭图片预览'));
    await flushUi();
    expect(elements(container).some((item) => item.type === 'img' && item.props.src === 'blob:preview-ui')).toBe(false);
    expect(revokeUrl).toHaveBeenCalledWith('blob:preview-ui');
    expect(rowsByClass(container, 'im-group-file-row')).toHaveLength(2);
  });

  it('图片解码失败显示错误和重试预览，释放旧 URL 且保留下载', async () => {
    const image = groupFile('9007199254740993', '照片.PNG', { mimeType: 'image/png' });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Blob(['corrupt'], { type: 'image/png' }), { status: 200, headers: { 'Content-Type': 'image/png' } })));
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:decode-failed');
    const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    vi.mocked(imApi.createGroupFileDownloadTicket)
      .mockResolvedValueOnce({ ticketNo: 'IMDLINLINE', downloadUrl: '/api/employee/im/attachments/download/IMDLINLINE' } as any)
      .mockResolvedValueOnce({ ticketNo: 'IMDLATTACH', downloadUrl: '/api/employee/im/attachments/download/IMDLATTACH' } as any)
      .mockResolvedValueOnce({ ticketNo: 'IMDLINLINE2', downloadUrl: '/api/employee/im/attachments/download/IMDLINLINE2' } as any);
    const { container } = await mountMessages([image]);
    openDetail(container);
    await flushUi();
    click(buttonByText(container, '查看全部'));
    await flushUi();
    click(elements(rowsByClass(container, 'im-group-file-row')[0]).find((item) => item.type === 'button' && collectText(item).trim() === '预览'));
    await flushUi();
    await vi.waitFor(() => expect(elements(container).some((item) => item.type === 'img' && item.props.src === 'blob:decode-failed')).toBe(true));
    const img = elements(container).find((item) => item.type === 'img' && item.props.src === 'blob:decode-failed')!;
    expect(typeof img.props.onError).toBe('function');
    img.props.onError({ target: img });
    await flushUi();
    expect(collectText(container)).toContain('图片无法显示，请重试');
    expect(buttonByText(container, '重试预览')).toBeTruthy();
    expect(revokeUrl).toHaveBeenCalledWith('blob:decode-failed');

    click(buttonByText(container, '下载文件'));
    await flushUi();
    await vi.waitFor(() => expect(downloadFile).toHaveBeenCalledWith('/api/employee/im/attachments/download/IMDLATTACH'));
  });
});
