import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createRenderer, defineComponent, h, nextTick } from 'vue';
import DriveView from './DriveView.vue';
import { fileApi } from '@/api';

const holder = vi.hoisted(() => ({
  transferRecords: null as any, controlTransfer: null as any,
  startDownloadRetry: null as any, refreshDownloadRetry: null as any, cancelDownloadRetry: null as any, isDownloadRetryPending: null as any,
}));

vi.mock('vue', async original => {
  const actual = await original<typeof import('vue')>();
  const passthrough = actual.defineComponent({ inheritAttrs: false, setup: (_props, { slots }) => () => slots.default?.() });
  return { ...actual, onMounted: vi.fn(), onBeforeUnmount: vi.fn(), useSSRContext: () => ({ modules: new Set() }), Transition: passthrough, TransitionGroup: passthrough, Teleport: passthrough };
});
vi.mock('@/api', async original => ({
  fileApi: { ...(await original<typeof import('@/api')>()).fileApi, browser: vi.fn(), folders: vi.fn(), quota: vi.fn(), createDownloadTicket: vi.fn() },
}));
vi.mock('@/services/transfers', async () => {
  const { ref } = await import('vue');
  const transferRecords = ref<any[]>([]);
  const controlTransfer = vi.fn(async () => undefined);
  const startDownloadRetry = vi.fn(() => Symbol('retry'));
  const refreshDownloadRetry = vi.fn();
  const cancelDownloadRetry = vi.fn();
  const isDownloadRetryPending = vi.fn(() => false);
  holder.transferRecords = transferRecords;
  holder.controlTransfer = controlTransfer;
  holder.startDownloadRetry = startDownloadRetry;
  holder.refreshDownloadRetry = refreshDownloadRetry;
  holder.cancelDownloadRetry = cancelDownloadRetry;
  holder.isDownloadRetryPending = isDownloadRetryPending;
  return {
    transferRecords,
    refreshTransfers: vi.fn(async () => undefined),
    startDriveUpload: vi.fn(),
    controlTransfer,
    clearCompletedTransfers: vi.fn(),
    startDownloadRetry,
    refreshDownloadRetry,
    cancelDownloadRetry,
    isDownloadRetryPending,
  };
});
vi.mock('@/stores/session', () => ({ useSessionStore: () => ({ user: { userId: '9007199254740993' } }) }));
vi.mock('@/services/localData', () => ({ currentContext: vi.fn(async () => null) }));
vi.mock('@/services/download', () => ({ downloadFile: vi.fn(async () => undefined) }));
vi.mock('@/composables/useToast', () => ({ useToast: () => ({ message: '', show: vi.fn() }) }));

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
  options: TestNode[];
  multiple: boolean;
  value: string;
  checked: boolean;
  disabled: boolean;
  selected: boolean;
  _value: any;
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
    options: [], multiple: false, value: '', checked: false, disabled: false, selected: false, _value: undefined,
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
      if (index >= 0) parent.children.splice(index, 0, child); else parent.children.push(child);
    } else parent.children.push(child);
    child.parent = parent;
  },
  remove(child) {
    if (!child.parent) return;
    const index = child.parent.children.indexOf(child);
    if (index >= 0) child.parent.children.splice(index, 1);
    child.parent = null;
  },
  createElement: type => createTestNode(type),
  createText: text => ({ ...createTestNode('#text'), text }),
  createComment: () => createTestNode('#comment'),
  setText(node, text) { node.text = text; },
  setElementText(node, text) { node.children = []; node.text = text; },
  parentNode: node => node.parent,
  nextSibling: node => {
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
function elements(node: TestNode): TestNode[] { return descendants(node).filter(item => !item.type.startsWith('#')); }
function hasClass(node: TestNode, name: string): boolean {
  const value = node.props.class;
  if (!value) return false;
  if (typeof value === 'string') return value.split(/\s+/).includes(name);
  if (Array.isArray(value)) return value.some(item => item && hasClass({ ...node, props: { class: item } }, name));
  if (typeof value === 'object') return Boolean(value[name]);
  return false;
}
function click(node: TestNode | undefined) {
  if (!node) throw new Error('click target not found');
  const handler = node.props.onClick;
  const event = { preventDefault() {}, stopPropagation() {}, target: node, currentTarget: node };
  if (typeof handler === 'function') handler(event);
  else if (Array.isArray(handler)) handler.forEach(item => typeof item === 'function' && item(event));
}
function rowsByClass(container: TestNode, cls: string): TestNode[] { return elements(container).filter(item => hasClass(item, cls)); }
function buttonByText(container: TestNode, text: string): TestNode | undefined {
  return elements(container).find(item => item.type === 'button' && collectText(item).includes(text));
}
async function flushUi(times = 5) { for (let i = 0; i < times; i += 1) { await Promise.resolve(); await nextTick(); } }

const mountedApps: Array<{ unmount: () => void }> = [];
type Row = {
  id: string; direction: 'upload' | 'download'; status: string; fileName: string; fileSize: number;
  received?: number; createdAt?: number; attachmentRefId?: string; mimeType?: string; ownerType?: string; error?: string;
  savePath?: string;
};
const row = (overrides: Partial<Row> = {}): Row => ({
  id: 'task-1', direction: 'download', status: 'pending', fileName: 'demo.txt', fileSize: 1024, received: 512, createdAt: 1, attachmentRefId: '1', ...overrides,
});

async function mountDrive(rows: Row[]) {
  holder.transferRecords.value = rows;
  const container = createTestNode('#root');
  const app = renderer.createApp(defineComponent({ render: () => h(DriveView) }));
  app.mount(container);
  mountedApps.push(app);
  await flushUi();
  const initialSummary = summaryText(container);
  const nav = elements(container).find(item => item.type === 'button' && collectText(item).includes('传输中心'));
  click(nav);
  await flushUi();
  return { container, initialSummary };
}
function transferRows(container: TestNode): TestNode[] { return rowsByClass(container, 'dv-transfer-row'); }
function statusOf(container: TestNode, index = 0): string {
  const status = elements(transferRows(container)[index]!).find(item => hasClass(item, 'dv-status'));
  return status ? collectText(status).trim() : '';
}
function buttonsOf(node: TestNode): string[] { return elements(node).filter(item => item.type === 'button').map(item => collectText(item).trim()); }
function sidebarCount(container: TestNode): string {
  const nav = elements(container).find(item => item.type === 'button' && collectText(item).includes('传输中心'));
  return nav ? descendants(nav).filter(item => item.type === 'small').map(item => collectText(item).trim()).join('') : '';
}
function toolbarText(container: TestNode): string { return collectText(rowsByClass(container, 'dv-transfer-toolbar')[0] ?? createTestNode('div')); }
function summaryText(container: TestNode): string { return collectText(rowsByClass(container, 'dv-transfer-summary')[0] ?? createTestNode('div')); }

beforeEach(() => {
  vi.clearAllMocks();
  holder.controlTransfer.mockReset().mockImplementation(async () => undefined);
  holder.startDownloadRetry.mockReset().mockImplementation(() => Symbol('retry'));
  holder.refreshDownloadRetry.mockReset();
  holder.cancelDownloadRetry.mockReset();
  holder.isDownloadRetryPending.mockReset().mockReturnValue(false);
  vi.mocked(fileApi.createDownloadTicket).mockReset();
  holder.transferRecords.value = [];
  vi.stubGlobal('window', {
    workforceDesktop: {}, localStorage: { getItem: () => null, setItem: () => undefined }, location: { protocol: 'http:' },
    setTimeout: (fn: any, ms?: number) => globalThis.setTimeout(fn, ms) as any, clearTimeout: (id: any) => globalThis.clearTimeout(id),
    addEventListener: vi.fn(), removeEventListener: vi.fn(), matchMedia: vi.fn(() => ({ matches: false })),
    innerWidth: 1280, innerHeight: 900, open: vi.fn(),
  });
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined });
  vi.stubGlobal('document', { addEventListener: vi.fn(), removeEventListener: vi.fn() });
  vi.stubGlobal('Element', class Element {});
  vi.stubGlobal('Node', class Node {});
  vi.stubGlobal('IntersectionObserver', undefined);
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { callback(0); return 1; });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
});
afterEach(() => {
  for (const app of mountedApps.splice(0)) app.unmount();
  vi.unstubAllGlobals();
});

it('Reviewed-隔离 仅有 starting 时显示等待启动并按侧栏活动数统计，不显示进度与暂停取消', async () => {
  const { container, initialSummary } = await mountDrive([row({ id: 'wait-1', status: 'starting', fileName: 'waiting.txt' })]);
  expect(statusOf(container)).toBe('等待启动');
  expect(toolbarText(container)).toContain('进行中 0 项');
  expect(toolbarText(container)).toContain('等待启动 1 项');
  expect(initialSummary).toContain('正在上传 0 项');
  expect(initialSummary).toContain('正在下载 0 项');
  expect(initialSummary).toContain('等待启动 1 项');
  expect(initialSummary).not.toContain('已完成 0 项');
  expect(sidebarCount(container)).toBe('1');
  const rowNode = transferRows(container)[0]!;
  expect(elements(rowNode).some(item => item.type === 'progress')).toBe(false);
  expect(buttonsOf(rowNode)).not.toContain('暂停');
  expect(buttonsOf(rowNode)).not.toContain('取消');
  expect(buttonsOf(rowNode)).not.toContain('继续');
  expect(buttonsOf(rowNode)).not.toContain('重试');
  const pauseAll = buttonByText(container, '全部暂停');
  expect(pauseAll?.props.disabled).toBe(true);
  click(pauseAll);
  await flushUi();
  expect(holder.controlTransfer).not.toHaveBeenCalled();
});

it('Reviewed-隔离 仅有 pending 时保持下载中/上传中、进度与暂停取消操作', async () => {
  const { container, initialSummary } = await mountDrive([
    row({ id: 'download-1', direction: 'download', status: 'pending', fileName: 'download.txt' }),
    row({ id: 'upload-1', direction: 'upload', status: 'pending', fileName: 'upload.txt' }),
  ]);
  expect(statusOf(container, 0)).toBe('下载中');
  expect(statusOf(container, 1)).toBe('上传中');
  expect(toolbarText(container)).toContain('进行中 2 项');
  expect(toolbarText(container)).not.toContain('等待启动');
  expect(initialSummary).not.toContain('等待启动');
  expect(initialSummary).toContain('正在上传 1 项');
  expect(initialSummary).toContain('正在下载 1 项');
  expect(sidebarCount(container)).toBe('2');
  expect(transferRows(container).every(item => elements(item).some(child => child.type === 'progress'))).toBe(true);
  expect(buttonsOf(transferRows(container)[0]!)).toEqual(expect.arrayContaining(['暂停', '取消']));
  expect(buttonsOf(transferRows(container)[1]!)).toEqual(expect.arrayContaining(['暂停', '取消']));
});

it('Reviewed-隔离 pending 与 starting 混合统计，全部暂停只操作 pending', async () => {
  const { container, initialSummary } = await mountDrive([
    row({ id: 'pending-1', status: 'pending', fileName: 'running.txt' }),
    row({ id: 'starting-1', status: 'starting', fileName: 'waiting.txt' }),
  ]);
  expect(statusOf(container, 0)).toBe('下载中');
  expect(statusOf(container, 1)).toBe('等待启动');
  expect(toolbarText(container)).toContain('进行中 1 项');
  expect(toolbarText(container)).toContain('等待启动 1 项');
  expect(initialSummary).toContain('正在下载 1 项');
  expect(initialSummary).toContain('等待启动 1 项');
  expect(sidebarCount(container)).toBe('2');
  expect(elements(transferRows(container)[1]!).some(item => item.type === 'progress')).toBe(false);
  expect(buttonsOf(transferRows(container)[1]!)).toHaveLength(0);
  await flushUi();
  const pauseAll = buttonByText(container, '全部暂停');
  expect(pauseAll?.props.disabled).toBe(false);
  click(pauseAll);
  await flushUi();
  expect(holder.controlTransfer.mock.calls).toEqual([[expect.objectContaining({ id: 'pending-1' }), 'pause']]);
});

it('Reviewed-隔离 starting 转 pending 后显示进度与操作，转 failed 后显示重试入口', async () => {
  const starting = row({ id: 'transition-1', status: 'starting', fileName: 'change.txt' });
  const { container } = await mountDrive([starting]);
  expect(statusOf(container)).toBe('等待启动');
  holder.transferRecords.value = [{ ...starting, status: 'pending', received: 256 }];
  await flushUi();
  expect(statusOf(container)).toBe('下载中');
  expect(toolbarText(container)).toContain('进行中 1 项');
  expect(toolbarText(container)).not.toContain('等待启动');
  expect(elements(transferRows(container)[0]!).some(item => item.type === 'progress')).toBe(true);
  expect(buttonsOf(transferRows(container)[0]!)).toEqual(expect.arrayContaining(['暂停', '取消']));
  holder.transferRecords.value = [{ ...starting, status: 'failed', error: '传输中断' }];
  await flushUi();
  expect(statusOf(container)).toBe('下载失败');
  expect(toolbarText(container)).toContain('进行中 0 项');
  expect(toolbarText(container)).not.toContain('等待启动');
  expect(buttonsOf(transferRows(container)[0]!)).toContain('重试');
});

it('Reviewed-隔离 混合上传下载与暂停失败完成等待并存时核验汇总、侧栏、工具栏和按钮范围', async () => {
  const { container, initialSummary } = await mountDrive([
    row({ id: 'up-pending', direction: 'upload', status: 'pending', fileName: 'upload-active.bin', fileSize: 4096, received: 1024, createdAt: 8 }),
    row({ id: 'down-pending', direction: 'download', status: 'pending', fileName: 'download-active.bin', fileSize: 2048, received: 512, createdAt: 7 }),
    row({ id: 'wait-1', direction: 'download', status: 'starting', fileName: 'download-waiting.bin', createdAt: 6 }),
    row({ id: 'up-paused', direction: 'upload', status: 'paused', fileName: 'upload-paused.bin', fileSize: 1000, received: 400, createdAt: 5 }),
    row({ id: 'up-failed', direction: 'upload', status: 'failed', error: '上传中断', fileName: 'upload-failed.bin', fileSize: 800, createdAt: 4 }),
    row({ id: 'down-failed', direction: 'download', status: 'failed', error: '连接超时', attachmentRefId: '42', fileName: 'download-failed.bin', fileSize: 3000, createdAt: 3 }),
    row({ id: 'up-done', direction: 'upload', status: 'done', fileName: 'upload-done.bin', fileSize: 500, createdAt: 2 }),
    row({ id: 'down-done', direction: 'download', status: 'done', fileName: 'download-done.bin', fileSize: 600, savePath: '/downloads/done.bin', createdAt: 1 }),
  ]);
  expect(initialSummary).toContain('正在上传 1 项 · 正在下载 1 项 · 等待启动 1 项');
  expect(initialSummary).toContain('upload-active.bin · 25%');
  expect(sidebarCount(container)).toBe('3');
  expect(toolbarText(container)).toContain('进行中 2 项 · 等待启动 1 项');
  expect(buttonByText(container, '全部暂停')?.props.disabled).toBe(false);
  expect(buttonByText(container, '清除已完成')?.props.disabled).toBe(false);
  expect(transferRows(container)).toHaveLength(8);
  expect([0, 1, 2, 3, 4, 5, 6, 7].map(index => statusOf(container, index))).toEqual(['上传中', '下载中', '等待启动', '已暂停', '上传失败', '下载失败', '已完成', '已完成']);
  expect([0, 1, 2, 3, 4, 5, 6, 7].map(index => elements(transferRows(container)[index]!).some(item => item.type === 'progress'))).toEqual([true, true, false, true, false, false, false, false]);
  expect(buttonsOf(transferRows(container)[0]!)).toEqual(expect.arrayContaining(['暂停', '取消']));
  expect(buttonsOf(transferRows(container)[1]!)).toEqual(expect.arrayContaining(['暂停', '取消']));
  expect(buttonsOf(transferRows(container)[2]!)).toHaveLength(0);
  expect(buttonsOf(transferRows(container)[3]!)).toEqual(expect.arrayContaining(['继续', '取消']));
  expect(buttonsOf(transferRows(container)[4]!)).toEqual(expect.arrayContaining(['重试', '取消']));
  expect(buttonsOf(transferRows(container)[5]!)).toEqual(['重试']);
  expect(buttonsOf(transferRows(container)[6]!)).toHaveLength(0);
  expect(buttonsOf(transferRows(container)[7]!)).toEqual(expect.arrayContaining(['打开文件', '打开位置']));
  expect(collectText(transferRows(container)[3]!)).toContain('40%');
  expect(collectText(transferRows(container)[4]!)).toContain('上传中断');
  expect(collectText(transferRows(container)[5]!)).toContain('连接超时');
  expect(collectText(transferRows(container)[7]!)).toContain('/downloads/done.bin');
});

it('Reviewed-隔离 全部暂停处理中重复点击不重复控制，上传下载分开调用且释放后无残留锁', async () => {
  const rows = [
    row({ id: 'up-pending', direction: 'upload', status: 'pending', fileName: 'upload-active.bin', createdAt: 6 }),
    row({ id: 'down-pending', direction: 'download', status: 'pending', fileName: 'download-active.bin', createdAt: 5 }),
    row({ id: 'wait-1', direction: 'download', status: 'starting', fileName: 'waiting.bin', createdAt: 4 }),
    row({ id: 'up-paused', direction: 'upload', status: 'paused', fileName: 'paused.bin', createdAt: 3 }),
    row({ id: 'down-failed', direction: 'download', status: 'failed', fileName: 'failed.bin', attachmentRefId: '42', createdAt: 2 }),
    row({ id: 'down-done', direction: 'download', status: 'done', fileName: 'done.bin', createdAt: 1 }),
  ];
  let hold = true;
  const resolvers: Array<() => void> = [];
  holder.controlTransfer.mockImplementation((record: any) => hold
    ? new Promise<void>(resolve => { resolvers.push(resolve); })
    : Promise.resolve());
  const { container } = await mountDrive(rows);
  click(buttonByText(container, '全部暂停'));
  await flushUi();
  expect(holder.controlTransfer.mock.calls.map(([record, action]: any[]) => [record.id, record.direction, action])).toEqual([
    ['up-pending', 'upload', 'pause'],
    ['down-pending', 'download', 'pause'],
  ]);
  expect(buttonByText(transferRows(container)[0]!, '暂停')?.props.disabled).toBe(true);
  expect(buttonByText(transferRows(container)[1]!, '暂停')?.props.disabled).toBe(true);
  click(buttonByText(container, '全部暂停'));
  click(buttonByText(container, '全部暂停'));
  click(buttonByText(transferRows(container)[0]!, '暂停'));
  await flushUi();
  expect(holder.controlTransfer).toHaveBeenCalledTimes(2);
  expect(buttonsOf(transferRows(container)[2]!)).toHaveLength(0);
  expect(buttonsOf(transferRows(container)[4]!)).toEqual(['重试']);
  expect(buttonsOf(transferRows(container)[5]!)).toEqual(expect.arrayContaining(['打开文件', '打开位置']));
  for (const resolve of resolvers) resolve();
  await flushUi(8);
  expect(buttonByText(transferRows(container)[0]!, '暂停')?.props.disabled).toBe(false);
  expect(buttonByText(transferRows(container)[1]!, '暂停')?.props.disabled).toBe(false);
  hold = false;
  click(buttonByText(transferRows(container)[0]!, '暂停'));
  await flushUi(8);
  expect(holder.controlTransfer).toHaveBeenCalledTimes(3);
  expect(holder.controlTransfer.mock.calls[2]?.slice(1)).toEqual(['pause']);
  expect((holder.controlTransfer.mock.calls[2]?.[0] as any)?.id).toBe('up-pending');
  holder.transferRecords.value = rows.map(item => item.status === 'pending' ? { ...item, status: 'paused' } : item);
  await flushUi();
  expect(buttonByText(container, '全部暂停')?.props.disabled).toBe(true);
  click(buttonByText(container, '全部暂停'));
  await flushUi();
  expect(holder.controlTransfer).toHaveBeenCalledTimes(3);
});

it('Reviewed-隔离 等待启动超时失败后手动重试仅申请一次票据、旧任务归并且等待时禁止重复操作', async () => {
  let retryPending = false;
  let token: symbol | undefined;
  holder.startDownloadRetry.mockImplementation(() => { retryPending = true; token = Symbol('retry'); return token; });
  holder.isDownloadRetryPending.mockImplementation((id?: string) => retryPending && id === 'timeout-1');
  const starting = row({ id: 'timeout-1', direction: 'download', status: 'starting', fileName: 'timeout.bin', attachmentRefId: '42', createdAt: 1 });
  const { container } = await mountDrive([starting]);
  expect(statusOf(container)).toBe('等待启动');
  expect(transferRows(container)).toHaveLength(1);
  expect(buttonsOf(transferRows(container)[0]!)).toHaveLength(0);
  holder.transferRecords.value = [{ ...starting, status: 'failed', error: '下载启动超时，请重试' }];
  await flushUi();
  expect(statusOf(container)).toBe('下载失败');
  expect(toolbarText(container)).toContain('进行中 0 项');
  expect(toolbarText(container)).not.toContain('等待启动');
  expect(collectText(transferRows(container)[0]!)).toContain('下载启动超时，请重试');
  expect(elements(transferRows(container)[0]!).some(item => item.type === 'progress')).toBe(false);
  expect(transferRows(container)).toHaveLength(1);
  expect(buttonsOf(transferRows(container)[0]!)).toEqual(['重试']);
  let resolveTicket!: (ticket: any) => void;
  vi.mocked(fileApi.createDownloadTicket).mockImplementationOnce(() => new Promise<any>(resolve => { resolveTicket = resolve; }));
  let resolveDownload!: () => void;
  const desktopDownload = vi.fn(() => new Promise<void>(resolve => { resolveDownload = resolve; }));
  vi.stubGlobal('window', { ...(window as any), workforceDesktop: { download: desktopDownload } });
  click(buttonByText(transferRows(container)[0]!, '重试'));
  await flushUi();
  expect(holder.startDownloadRetry).toHaveBeenCalledTimes(1);
  expect(holder.startDownloadRetry).toHaveBeenCalledWith('timeout-1');
  expect(fileApi.createDownloadTicket).toHaveBeenCalledTimes(1);
  expect(fileApi.createDownloadTicket).toHaveBeenCalledWith('42', 'SINGLE');
  expect(desktopDownload).not.toHaveBeenCalled();
  expect(buttonByText(transferRows(container)[0]!, '重试')?.props.disabled).toBe(true);
  click(buttonByText(transferRows(container)[0]!, '重试'));
  click(buttonByText(transferRows(container)[0]!, '重试'));
  await flushUi();
  expect(fileApi.createDownloadTicket).toHaveBeenCalledTimes(1);
  expect(holder.startDownloadRetry).toHaveBeenCalledTimes(1);
  resolveTicket({ ticketNo: 'DL-RETRY-42' });
  await flushUi();
  expect(desktopDownload).toHaveBeenCalledTimes(1);
  expect(desktopDownload).toHaveBeenCalledWith('/api/employee/files/download/DL-RETRY-42', { attachmentRefId: '42', retryOf: 'timeout-1' });
  expect(buttonByText(transferRows(container)[0]!, '重试')?.props.disabled).toBe(true);
  click(buttonByText(transferRows(container)[0]!, '重试'));
  await flushUi();
  expect(fileApi.createDownloadTicket).toHaveBeenCalledTimes(1);
  expect(desktopDownload).toHaveBeenCalledTimes(1);
  resolveDownload();
  await flushUi(8);
  expect(holder.refreshDownloadRetry).toHaveBeenCalledTimes(1);
  expect(holder.refreshDownloadRetry).toHaveBeenCalledWith('timeout-1', token);
  expect(transferRows(container)).toHaveLength(1);
  retryPending = false;
  holder.transferRecords.value = [{ ...starting, status: 'starting', received: 0, error: '' }];
  await flushUi();
  expect(statusOf(container)).toBe('等待启动');
  expect(transferRows(container)).toHaveLength(1);
  expect(buttonsOf(transferRows(container)[0]!)).toHaveLength(0);
  holder.transferRecords.value = [{ ...starting, status: 'pending', received: 512, error: '' }];
  await flushUi();
  expect(statusOf(container)).toBe('下载中');
  expect(transferRows(container)).toHaveLength(1);
  expect(collectText(transferRows(container)[0]!)).not.toContain('下载启动超时');
  expect(elements(transferRows(container)[0]!).some(item => item.type === 'progress')).toBe(true);
  holder.transferRecords.value = [{ ...starting, status: 'done', received: 1024, error: '' }];
  await flushUi();
  expect(statusOf(container)).toBe('已完成');
  expect(transferRows(container)).toHaveLength(1);
  expect(collectText(transferRows(container)[0]!)).toContain('timeout.bin');
});
