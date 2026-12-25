import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createRenderer, defineComponent, h, nextTick } from 'vue';
import DriveView from './DriveView.vue';
import { fileApi } from '@/api';
import { cancelDownloadRetry, isDownloadRetryPending, refreshTransfers, transferRecords } from '@/services/transfers';

vi.mock('vue', async original => {
  const actual = await original<typeof import('vue')>();
  const passthrough = actual.defineComponent({ inheritAttrs: false, setup: (_props, { slots }) => () => slots.default?.() });
  return { ...actual, onMounted: vi.fn(), onBeforeUnmount: vi.fn(), useSSRContext: () => ({ modules: new Set() }), Transition: passthrough, TransitionGroup: passthrough, Teleport: passthrough };
});
vi.mock('@/api', async original => ({
  fileApi: { ...(await original<typeof import('@/api')>()).fileApi, browser: vi.fn(), folders: vi.fn(), quota: vi.fn(), createDownloadTicket: vi.fn(), downloadUrl: vi.fn() },
}));
vi.mock('@/stores/session', () => ({ useSessionStore: () => ({ user: { userId: '9007199254740993' } }) }));
vi.mock('@/composables/useUpload', () => ({ uploadEmployeeFile: vi.fn() }));
vi.mock('@/composables/useToast', () => ({ useToast: () => ({ message: '', show: vi.fn() }) }));
vi.mock('@/services/download', () => ({ downloadFile: vi.fn(async () => undefined) }));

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
function buttonByText(container: TestNode, text: string): TestNode | undefined {
  return elements(container).find(item => item.type === 'button' && collectText(item).includes(text));
}
function transferRows(container: TestNode): TestNode[] { return elements(container).filter(item => hasClass(item, 'dv-transfer-row')); }
function statusOf(container: TestNode, index = 0): string {
  const status = elements(transferRows(container)[index]!).find(item => hasClass(item, 'dv-status'));
  return status ? collectText(status).trim() : '';
}
function buttonsOf(node: TestNode): string[] { return elements(node).filter(item => item.type === 'button').map(item => collectText(item).trim()); }
async function flushUi(times = 5) { for (let i = 0; i < times; i += 1) { await Promise.resolve(); await nextTick(); } }
function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const mountedApps: Array<{ unmount: () => void }> = [];
afterEach(() => {
  for (const app of mountedApps.splice(0)) app.unmount();
  cancelDownloadRetry(MAIN_ROW_ID);
  vi.unstubAllGlobals();
});

// Captured verbatim from the WH-DL-08 combo main fixture probe (electron/desktop-runtime.test.cjs
// runtime(fakeTimers:true), stages afterRetryAccepted / after15sTimeout / afterManualRetryAccepted /
// manualWillDownload / afterSuccess in main-timeout-stages.json).
const MAIN_ROW_ID = '20cab268-0434-48fe-9516-17c4bbd9b880';
const MAIN_FIXTURE_BASE = {
  id: MAIN_ROW_ID,
  direction: 'download',
  fileName: 'timeout-feedback.txt',
  fileSize: 100,
  received: 0,
  createdAt: 1797920085092,
  attachmentRefId: '701',
  savePath: '/var/folders/vm/js1lw2zd3m30kkk70l6d6y040000gn/T/workforce-runtime-1OLroo/timeout-feedback.txt',
};
const startingRow = { ...MAIN_FIXTURE_BASE, status: 'starting', error: null, retryCount: 0 };
const timeoutFailedRow = { ...MAIN_FIXTURE_BASE, status: 'failed', error: '下载启动超时，请重试', retryCount: 0 };
const manualAcceptedRow = { ...MAIN_FIXTURE_BASE, status: 'starting', error: null, retryCount: 0 };
const pendingRow = { ...MAIN_FIXTURE_BASE, status: 'pending', error: null, retryCount: 1 };
const doneRow = { ...MAIN_FIXTURE_BASE, status: 'done', error: null, retryCount: 1 };

let desktop: any;
let downloadsImpl: () => Promise<any[]>;
beforeEach(() => {
  vi.clearAllMocks();
  downloadsImpl = async () => [startingRow];
  desktop = {
    cacheContext: vi.fn(async () => 'ctx-synthetic'),
    uploads: vi.fn(async () => []),
    downloads: vi.fn(async () => downloadsImpl()),
    download: vi.fn(),
  };
  vi.mocked(fileApi.downloadUrl).mockImplementation((ticketNo: string) => `/api/employee/files/download/${ticketNo}`);
  vi.stubGlobal('window', {
    workforceDesktop: desktop, localStorage: { getItem: () => null, setItem: vi.fn() }, location: { protocol: 'http:' },
    setTimeout: (fn: any, ms?: number) => globalThis.setTimeout(fn, ms) as any, clearTimeout: (id: any) => globalThis.clearTimeout(id),
    addEventListener: vi.fn(), removeEventListener: vi.fn(), matchMedia: vi.fn(() => ({ matches: false })),
    innerWidth: 1280, innerHeight: 900, open: vi.fn(),
  });
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn() });
  vi.stubGlobal('document', { addEventListener: vi.fn(), removeEventListener: vi.fn() });
  vi.stubGlobal('Element', class Element {});
  vi.stubGlobal('Node', class Node {});
  vi.stubGlobal('IntersectionObserver', undefined);
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { callback(0); return 1; });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
});

it('WH-DL-08 真实刷新乱序迟到 starting 不回滚超时失败并保持手动重试单行恢复', async () => {
  const container = createTestNode('#root');
  const app = renderer.createApp(defineComponent({ render: () => h(DriveView) }));
  app.mount(container);
  mountedApps.push(app);
  await flushUi();
  click(elements(container).find(item => item.type === 'button' && collectText(item).includes('传输中心')));
  await flushUi();

  await refreshTransfers();
  await flushUi(8);
  expect(transferRows(container)).toHaveLength(1);
  expect(statusOf(container)).toBe('等待启动');

  const staleEntered = deferred<void>();
  const staleDownloads = deferred<any[]>();
  downloadsImpl = () => { staleEntered.resolve(); return staleDownloads.promise; };
  const staleRefresh = refreshTransfers();
  await staleEntered.promise;

  downloadsImpl = async () => [timeoutFailedRow];
  await refreshTransfers();
  await flushUi(8);
  expect(statusOf(container)).toBe('下载失败');
  expect(collectText(transferRows(container)[0]!)).toContain('下载启动超时，请重试');
  expect(buttonsOf(transferRows(container)[0]!)).toEqual(['重试']);
  expect(buttonByText(transferRows(container)[0]!, '重试')?.props.disabled).toBe(false);

  const ticket = deferred<any>();
  const dispatched = deferred<void>();
  vi.mocked(fileApi.createDownloadTicket).mockImplementationOnce(() => ticket.promise);
  desktop.download.mockImplementationOnce(() => dispatched.promise);
  click(buttonByText(transferRows(container)[0]!, '重试'));
  await vi.waitFor(() => expect(fileApi.createDownloadTicket).toHaveBeenCalledTimes(1));
  expect(isDownloadRetryPending(MAIN_ROW_ID)).toBe(true);
  expect(fileApi.createDownloadTicket).toHaveBeenCalledWith('701', 'SINGLE');
  expect(desktop.download).not.toHaveBeenCalled();
  expect(buttonByText(transferRows(container)[0]!, '重试')?.props.disabled).toBe(true);

  click(buttonByText(transferRows(container)[0]!, '重试'));
  await flushUi();
  expect(fileApi.createDownloadTicket).toHaveBeenCalledTimes(1);
  expect(desktop.download).not.toHaveBeenCalled();

  staleDownloads.resolve([startingRow]);
  await staleRefresh;
  await flushUi(8);
  expect({
    records: transferRecords.value.filter(item => item.id === MAIN_ROW_ID).map(item => [item.id, item.status, item.error ?? null]),
    status: statusOf(container),
    rows: transferRows(container).length,
    locked: isDownloadRetryPending(MAIN_ROW_ID),
    retryDisabled: buttonByText(transferRows(container)[0]!, '重试')?.props.disabled,
  }).toEqual({
    records: [[MAIN_ROW_ID, 'failed', '下载启动超时，请重试']],
    status: '下载失败',
    rows: 1,
    locked: true,
    retryDisabled: true,
  });
  expect(collectText(transferRows(container)[0]!)).toContain('下载启动超时，请重试');
  expect(buttonsOf(transferRows(container)[0]!)).toEqual(['重试']);

  click(buttonByText(transferRows(container)[0]!, '重试'));
  await flushUi();
  expect(fileApi.createDownloadTicket).toHaveBeenCalledTimes(1);
  expect(desktop.download).not.toHaveBeenCalled();

  ticket.resolve({ ticketNo: 'DL-WH08-701' });
  await vi.waitFor(() => expect(desktop.download).toHaveBeenCalledTimes(1));
  expect(desktop.download).toHaveBeenCalledWith('/api/employee/files/download/DL-WH08-701', { attachmentRefId: '701', retryOf: MAIN_ROW_ID }, 'ctx-synthetic');
  click(buttonByText(transferRows(container)[0]!, '重试'));
  click(buttonByText(transferRows(container)[0]!, '重试'));
  await flushUi();
  expect(fileApi.createDownloadTicket).toHaveBeenCalledTimes(1);
  expect(desktop.download).toHaveBeenCalledTimes(1);

  downloadsImpl = async () => [manualAcceptedRow];
  dispatched.resolve();
  await vi.waitFor(() => expect(transferRecords.value.find(item => item.id === MAIN_ROW_ID)?.status).toBe('starting'));
  await flushUi(8);
  expect(statusOf(container)).toBe('等待启动');
  expect(transferRows(container)).toHaveLength(1);
  expect(isDownloadRetryPending(MAIN_ROW_ID)).toBe(false);

  downloadsImpl = async () => [pendingRow];
  await refreshTransfers();
  await flushUi(8);
  expect(statusOf(container)).toBe('下载中');
  expect(transferRows(container)).toHaveLength(1);
  expect(collectText(transferRows(container)[0]!)).not.toContain('下载启动超时');
  expect(elements(transferRows(container)[0]!).some(item => item.type === 'progress')).toBe(true);

  downloadsImpl = async () => [doneRow];
  await refreshTransfers();
  await flushUi(8);
  expect(statusOf(container)).toBe('已完成');
  expect(transferRows(container)).toHaveLength(1);
  expect(collectText(transferRows(container)[0]!)).toContain('timeout-feedback.txt');
  expect(collectText(transferRows(container)[0]!)).not.toContain('下载启动超时');
  expect(transferRecords.value.filter(item => item.id === MAIN_ROW_ID).map(item => [item.id, item.status, item.error ?? null, item.retryCount ?? 0])).toEqual([[MAIN_ROW_ID, 'done', null, 1]]);
  expect(isDownloadRetryPending(MAIN_ROW_ID)).toBe(false);
});
