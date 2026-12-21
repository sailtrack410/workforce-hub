import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fileApi } from '@/api';
import DriveView from '@/views/DriveView.vue';
import { cancelDownloadRetry, isDownloadRetryPending } from '@/services/transfers';

const state = vi.hoisted(() => ({ records: { value: [] as any[] }, toastShow: vi.fn() }));
vi.mock('vue', async original => ({ ...await original<typeof import('vue')>(), onMounted: vi.fn(), onBeforeUnmount: vi.fn(), useSSRContext: () => ({ modules: new Set() }) }));
vi.mock('@/api', async original => ({
  fileApi: {
    ...(await original<typeof import('@/api')>()).fileApi,
    browser: vi.fn(), folders: vi.fn(), quota: vi.fn(),
    createDownloadTicket: vi.fn(), downloadUrl: vi.fn(),
  },
}));
vi.mock('@/stores/session', () => ({ useSessionStore: () => ({ user: { userId: '9007199254740993' } }) }));
vi.mock('@/services/transfers', async original => ({
  ...await original<typeof import('@/services/transfers')>(),
  transferRecords: state.records,
  refreshTransfers: vi.fn(async () => undefined),
  startDriveUpload: vi.fn(),
  controlTransfer: vi.fn(),
  clearCompletedTransfers: vi.fn(),
}));
vi.mock('@/composables/useToast', () => ({ useToast: () => ({ message: '', show: state.toastShow }) }));

const attachmentRefId = '9007199254740995';
const failedRow = () => ({ id: 'retry-task-1', direction: 'download', status: 'failed', attachmentRefId, fileName: 'drive-retry.txt', displayName: 'drive-retry.txt', fileSize: 128, createdAt: 1 });
const setup = (): any => (DriveView as { setup: Function }).setup({}, { expose: vi.fn() });
let download: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.clearAllMocks();
  state.records.value = [];
  cancelDownloadRetry('retry-task-1'); cancelDownloadRetry('retry-task-2');
  download = vi.fn(async () => undefined);
  vi.stubGlobal('window', { location: { protocol: 'http:' }, workforceDesktop: { download } });
  vi.stubGlobal('document', { cookie: 'XSRF-TOKEN=fixture' });
  vi.stubGlobal('localStorage', { setItem: vi.fn() });
  vi.mocked(fileApi.downloadUrl).mockImplementation((ticketNo: string) => `/api/employee/files/download/${ticketNo}`);
});
afterEach(() => { cancelDownloadRetry('retry-task-1'); cancelDownloadRetry('retry-task-2'); vi.useRealTimers(); vi.unstubAllGlobals(); });

it('失败下载重试按任务身份传递 retryOf，连续双击只取票和启动一次', async () => {
  const row = failedRow(); state.records.value = [row];
  vi.mocked(fileApi.createDownloadTicket).mockResolvedValue({ ticketNo: 'DL1' } as any);
  const view = setup();
  await Promise.all([view.transferAction(row, 'resume'), view.transferAction(row, 'resume')]);
  expect(fileApi.createDownloadTicket).toHaveBeenCalledTimes(1);
  expect(fileApi.createDownloadTicket).toHaveBeenCalledWith(attachmentRefId, 'SINGLE');
  expect(download).toHaveBeenCalledTimes(1);
  expect(download).toHaveBeenCalledWith('/api/employee/files/download/DL1', { attachmentRefId, retryOf: 'retry-task-1' });
  expect(row.status).toBe('failed');
  expect(isDownloadRetryPending('retry-task-1')).toBe(true);
});

it('换票失败、IPC 启动失败保留原失败任务并可继续重试，发起成功保持锁定直到主进程接管', async () => {
  const row = failedRow(); state.records.value = [row];
  const view = setup();
  vi.mocked(fileApi.createDownloadTicket).mockRejectedValueOnce(new Error('票据失效'));
  await view.transferAction(row, 'resume');
  expect(download).not.toHaveBeenCalled();
  expect(state.records.value).toContain(row); expect(row.status).toBe('failed');
  expect(state.toastShow).toHaveBeenCalledWith('票据失效');
  expect(isDownloadRetryPending('retry-task-1')).toBe(false);

  vi.mocked(fileApi.createDownloadTicket).mockResolvedValueOnce({ ticketNo: 'DL2' } as any);
  download.mockRejectedValueOnce(new Error('启动失败'));
  await view.transferAction(row, 'resume');
  expect(download).toHaveBeenCalledTimes(1);
  expect(state.records.value).toContain(row); expect(row.status).toBe('failed');
  expect(state.toastShow).toHaveBeenCalledWith('启动失败');
  expect(isDownloadRetryPending('retry-task-1')).toBe(false);

  vi.mocked(fileApi.createDownloadTicket).mockResolvedValueOnce({ ticketNo: 'DL3' } as any);
  download.mockResolvedValueOnce(undefined);
  await view.transferAction(row, 'resume');
  expect(download).toHaveBeenCalledTimes(2);
  expect(state.records.value).toContain(row); expect(row.status).toBe('failed');
  expect(isDownloadRetryPending('retry-task-1')).toBe(true);
  await view.transferAction(row, 'resume');
  expect(fileApi.createDownloadTicket).toHaveBeenCalledTimes(3);
  expect(download).toHaveBeenCalledTimes(2);

  state.records.value = [{ ...row, status: 'starting' }];
  cancelDownloadRetry(row.id);
  vi.mocked(fileApi.createDownloadTicket).mockResolvedValueOnce({ ticketNo: 'DL4' } as any);
  download.mockResolvedValueOnce(undefined);
  await view.transferAction(row, 'resume');
  expect(download).toHaveBeenCalledTimes(3);
});

it('重试等待原生任务期间页面重新挂载仍阻止重复取票，超时后可重新发起', async () => {
  vi.useFakeTimers(); vi.setSystemTime(1000);
  const row = failedRow(); state.records.value = [row];
  vi.mocked(fileApi.createDownloadTicket).mockResolvedValue({ ticketNo: 'DL1' } as any);
  const first = setup();
  await first.transferAction(row, 'resume');
  expect(fileApi.createDownloadTicket).toHaveBeenCalledTimes(1);
  const remounted = setup();
  await remounted.transferAction(row, 'resume');
  expect(fileApi.createDownloadTicket).toHaveBeenCalledTimes(1);
  expect(download).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(15_000);
  await remounted.transferAction(row, 'resume');
  expect(fileApi.createDownloadTicket).toHaveBeenCalledTimes(2);
  expect(download).toHaveBeenCalledTimes(2);
});

it('主动再次下载同一附件不携带 retryOf，作为新任务提交且不受失败重试锁影响', async () => {
  const row = failedRow(); state.records.value = [row];
  vi.mocked(fileApi.createDownloadTicket).mockResolvedValue({ ticketNo: 'DL1' } as any);
  const view = setup();
  await view.transferAction(row, 'resume');
  expect(isDownloadRetryPending('retry-task-1')).toBe(true);
  await view.download({ attachmentRefId, displayName: 'drive-retry.txt' });
  expect(fileApi.createDownloadTicket).toHaveBeenCalledTimes(2);
  expect(download).toHaveBeenLastCalledWith('/api/employee/files/download/DL1', { attachmentRefId });
});

it('ReviewB1 同一用户退出重登后，旧登录时申请的票据不能在新登录中启动下载', async () => {
  const real = await vi.importActual<typeof import('@/services/transfers')>('@/services/transfers');
  const row = failedRow(); state.records.value = [row];
  let context = 'login-A-1';
  Object.assign(window.workforceDesktop!, {
    cacheContext: async () => context, uploads: async () => [], downloads: async () => [row],
  });
  await real.refreshTransfers();
  let release!: (ticket: any) => void;
  const pending = new Promise<any>(resolve => { release = resolve; });
  vi.mocked(fileApi.createDownloadTicket).mockImplementationOnce(() => pending);
  const first = setup().transferAction(row, 'resume');
  await vi.waitFor(() => expect(fileApi.createDownloadTicket).toHaveBeenCalledTimes(1));
  context = 'login-A-2';
  await real.refreshTransfers();
  release({ ticketNo: 'DL1' });
  await first;
  expect(download).not.toHaveBeenCalled();
  expect(isDownloadRetryPending(row.id)).toBe(false);
});

it('ReviewB2 首次换票超过 15 秒，同页面解除 busy，迟到成功不启动下载', async () => {
  vi.useFakeTimers(); vi.setSystemTime(1000);
  const row = failedRow(); state.records.value = [row];
  let release!: (ticket: any) => void;
  const pending = new Promise<any>(resolve => { release = resolve; });
  vi.mocked(fileApi.createDownloadTicket).mockImplementationOnce(() => pending);
  const view = setup();
  const first = view.transferAction(row, 'resume');
  await vi.advanceTimersByTimeAsync(1);
  expect(fileApi.createDownloadTicket).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(16_200);
  const busy = view.transferBusy.value.includes(row.id);
  const locked = isDownloadRetryPending(row.id);
  release({ ticketNo: 'DL1' });
  await first;
  expect({ busy, locked, dispatches: download.mock.calls.length }).toEqual({ busy: false, locked: false, dispatches: 0 });
});

it('ReviewB2 重新进入页面后新重试已取票，旧请求迟到失败不能解除新锁', async () => {
  vi.useFakeTimers(); vi.setSystemTime(1000);
  const row = failedRow(); state.records.value = [row];
  let rejectOld!: (reason: Error) => void;
  const pending = new Promise<any>((_, reject) => { rejectOld = reject; });
  vi.mocked(fileApi.createDownloadTicket).mockImplementationOnce(() => pending)
    .mockResolvedValueOnce({ ticketNo: 'DL2' } as any);
  const first = setup().transferAction(row, 'resume');
  await vi.advanceTimersByTimeAsync(16_200);
  await setup().transferAction(row, 'resume');
  expect(download).toHaveBeenCalledTimes(1);
  expect(isDownloadRetryPending(row.id)).toBe(true);
  rejectOld(new Error('已过期的一次取票失败'));
  await first;
  expect(isDownloadRetryPending(row.id)).toBe(true);
});

it('ReviewB1扩展 正常同会话重试在换票前绑定登录上下文并只派发一次', async () => {
  const row = failedRow(); state.records.value = [row];
  Object.assign(window.workforceDesktop!, { cacheContext: async () => 'login-A' });
  vi.mocked(fileApi.createDownloadTicket).mockResolvedValue({ ticketNo: 'DL1' } as any);
  await setup().transferAction(row, 'resume');
  expect(download).toHaveBeenCalledTimes(1);
  expect(download).toHaveBeenCalledWith('/api/employee/files/download/DL1', { attachmentRefId, retryOf: 'retry-task-1' }, 'login-A');
  expect(isDownloadRetryPending(row.id)).toBe(true);
});

it('ReviewB1扩展 换票期间切换账号或退出未重登时旧票据不下载、不写偏好、不提示并释放自身占用', async () => {
  const row = failedRow(); state.records.value = [row];
  let context: string | null = 'login-A';
  Object.assign(window.workforceDesktop!, { cacheContext: async () => context });
  let release!: (ticket: any) => void;
  vi.mocked(fileApi.createDownloadTicket).mockImplementationOnce(() => new Promise<any>(resolve => { release = resolve; }));
  const first = setup().transferAction(row, 'resume');
  await vi.waitFor(() => expect(fileApi.createDownloadTicket).toHaveBeenCalledTimes(1));
  context = 'login-B';
  release({ ticketNo: 'DL1' });
  await first;
  expect({ calls: download.mock.calls.length, locked: isDownloadRetryPending(row.id), stored: vi.mocked(localStorage.setItem).mock.calls.length, toasted: state.toastShow.mock.calls.length })
    .toEqual({ calls: 0, locked: false, stored: 0, toasted: 0 });

  vi.mocked(fileApi.createDownloadTicket).mockImplementationOnce(() => new Promise<any>(resolve => { release = resolve; }));
  const second = setup().transferAction(row, 'resume');
  await vi.waitFor(() => expect(fileApi.createDownloadTicket).toHaveBeenCalledTimes(2));
  context = null;
  release({ ticketNo: 'DL2' });
  await second;
  expect({ calls: download.mock.calls.length, locked: isDownloadRetryPending(row.id), stored: vi.mocked(localStorage.setItem).mock.calls.length, toasted: state.toastShow.mock.calls.length })
    .toEqual({ calls: 0, locked: false, stored: 0, toasted: 0 });
});

it('ReviewB1扩展 换票期间登录失效后的旧错误不提示、不解除新登录重试占用', async () => {
  const row = failedRow(); state.records.value = [row];
  let context: string | null = 'login-A';
  Object.assign(window.workforceDesktop!, { cacheContext: async () => context });
  let rejectOld!: (reason: Error) => void;
  vi.mocked(fileApi.createDownloadTicket).mockImplementationOnce(() => new Promise<any>((_, reject) => { rejectOld = reject; }));
  const first = setup().transferAction(row, 'resume');
  await vi.waitFor(() => expect(fileApi.createDownloadTicket).toHaveBeenCalledTimes(1));
  context = 'login-B';
  cancelDownloadRetry(row.id);
  vi.mocked(fileApi.createDownloadTicket).mockResolvedValueOnce({ ticketNo: 'DL2' } as any);
  await setup().transferAction(row, 'resume');
  expect(isDownloadRetryPending(row.id)).toBe(true);
  rejectOld(new Error('旧登录换票失败'));
  await first;
  expect({ calls: download.mock.calls.length, locked: isDownloadRetryPending(row.id), toasted: state.toastShow.mock.calls.length })
    .toEqual({ calls: 1, locked: true, toasted: 0 });
});

it('ReviewB2扩展 换票超时给出中文提示且不阻塞其他失败任务重试', async () => {
  vi.useFakeTimers(); vi.setSystemTime(1000);
  const rowA = failedRow(); const rowB = { ...failedRow(), id: 'retry-task-2', fileName: 'other.txt' };
  state.records.value = [rowA, rowB];
  let release!: (ticket: any) => void;
  vi.mocked(fileApi.createDownloadTicket).mockImplementationOnce(() => new Promise<any>(resolve => { release = resolve; }));
  const view = setup();
  const first = view.transferAction(rowA, 'resume');
  await vi.advanceTimersByTimeAsync(1);
  expect(fileApi.createDownloadTicket).toHaveBeenCalledTimes(1);
  vi.mocked(fileApi.createDownloadTicket).mockResolvedValueOnce({ ticketNo: 'DL2' } as any);
  await view.transferAction(rowB, 'resume');
  expect(download).toHaveBeenCalledTimes(1);
  expect(download).toHaveBeenLastCalledWith('/api/employee/files/download/DL2', { attachmentRefId, retryOf: 'retry-task-2' });
  await vi.advanceTimersByTimeAsync(16_200);
  expect(view.transferBusy.value.includes(rowA.id)).toBe(false);
  expect(isDownloadRetryPending(rowA.id)).toBe(false);
  expect(state.toastShow).toHaveBeenCalledWith('获取下载票据超时，请重试');
  release({ ticketNo: 'DL1' });
  await first;
  expect(download).toHaveBeenCalledTimes(1);
});

it('ReviewB2扩展 超时后手动重试成功，旧票据迟到完成不重复下载也不改新锁', async () => {
  vi.useFakeTimers(); vi.setSystemTime(1000);
  const row = failedRow(); state.records.value = [row];
  let release!: (ticket: any) => void;
  vi.mocked(fileApi.createDownloadTicket).mockImplementationOnce(() => new Promise<any>(resolve => { release = resolve; }));
  const first = setup().transferAction(row, 'resume');
  await vi.advanceTimersByTimeAsync(16_200);
  await first;
  vi.mocked(fileApi.createDownloadTicket).mockResolvedValueOnce({ ticketNo: 'DL2' } as any);
  await setup().transferAction(row, 'resume');
  expect(download).toHaveBeenCalledTimes(1);
  expect(download).toHaveBeenCalledWith('/api/employee/files/download/DL2', { attachmentRefId, retryOf: 'retry-task-1' });
  expect(isDownloadRetryPending(row.id)).toBe(true);
  release({ ticketNo: 'DL1' });
  await Promise.resolve(); await Promise.resolve();
  expect(download).toHaveBeenCalledTimes(1);
  expect(isDownloadRetryPending(row.id)).toBe(true);
});

it.each(['同一登录', '重登后旧票据成功', '重登后旧票据失败'] as const)('ReviewC 批量下载第 2 项换票期间：%s', async scenario => {
  let context = 'login-a-1';
  Object.assign(window.workforceDesktop!, { cacheContext: async () => context });
  const view = setup();
  const ids = ['101', '102', '103', '104'];
  view.browser.value = { breadcrumbs: [], folders: [], files: ids.map(attachmentRefId => ({
    attachmentRefId, displayName: attachmentRefId + '.txt', fileSize: 128,
  })) };
  view.toggleAll();
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let reached!: () => void;
  const second = new Promise<void>(resolve => { reached = resolve; });
  const tickets = vi.mocked(fileApi.createDownloadTicket);
  tickets.mockImplementation(async id => {
    if (String(id) === ids[1]) {
      reached();
      await held;
      if (scenario === '重登后旧票据失败') throw new Error('旧请求失败');
    }
    return { ticketNo: 'DL' + id } as Awaited<ReturnType<typeof fileApi.createDownloadTicket>>;
  });
  try {
    const batch = view.downloadSelected();
    await second;
    expect(download).toHaveBeenCalledTimes(1);
    const sameLogin = scenario === '同一登录';
    if (!sameLogin) context = 'login-a-2';
    release();
    await batch;
    expect({
      requested: tickets.mock.calls.map(([id]) => String(id)),
      started: download.mock.calls.map(([, meta, session]) => [meta.attachmentRefId, session]),
    }).toEqual({
      requested: sameLogin ? ids : ids.slice(0, 2),
      started: (sameLogin ? ids : ids.slice(0, 1)).map(id => [id, 'login-a-1']),
    });
    expect(state.toastShow).not.toHaveBeenCalled();
  } finally {
    release();
    tickets.mockReset();
  }
});
