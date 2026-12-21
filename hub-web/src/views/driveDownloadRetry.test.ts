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
  cancelDownloadRetry('retry-task-1');
  download = vi.fn(async () => undefined);
  vi.stubGlobal('window', { location: { protocol: 'http:' }, workforceDesktop: { download } });
  vi.stubGlobal('document', { cookie: 'XSRF-TOKEN=fixture' });
  vi.stubGlobal('localStorage', { setItem: vi.fn() });
  vi.mocked(fileApi.downloadUrl).mockImplementation((ticketNo: string) => `/api/employee/files/download/${ticketNo}`);
});
afterEach(() => { cancelDownloadRetry('retry-task-1'); vi.useRealTimers(); vi.unstubAllGlobals(); });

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
