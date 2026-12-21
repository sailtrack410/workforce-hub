import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fileApi } from '@/api';
import DriveView from '@/views/DriveView.vue';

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
vi.mock('@/services/transfers', () => ({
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
  download = vi.fn(async () => undefined);
  vi.stubGlobal('window', { location: { protocol: 'http:' }, workforceDesktop: { download } });
  vi.stubGlobal('document', { cookie: 'XSRF-TOKEN=fixture' });
  vi.stubGlobal('localStorage', { setItem: vi.fn() });
  vi.mocked(fileApi.downloadUrl).mockImplementation((ticketNo: string) => `/api/employee/files/download/${ticketNo}`);
});
afterEach(() => vi.unstubAllGlobals());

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
});

it('换票失败、IPC 启动失败保留原失败任务并可继续重试，发起成功不伪装成已落盘', async () => {
  const row = failedRow(); state.records.value = [row];
  const view = setup();
  vi.mocked(fileApi.createDownloadTicket).mockRejectedValueOnce(new Error('票据失效'));
  await view.transferAction(row, 'resume');
  expect(download).not.toHaveBeenCalled();
  expect(state.records.value).toContain(row); expect(row.status).toBe('failed');
  expect(state.toastShow).toHaveBeenCalledWith('票据失效');

  vi.mocked(fileApi.createDownloadTicket).mockResolvedValueOnce({ ticketNo: 'DL2' } as any);
  download.mockRejectedValueOnce(new Error('启动失败'));
  await view.transferAction(row, 'resume');
  expect(download).toHaveBeenCalledTimes(1);
  expect(state.records.value).toContain(row); expect(row.status).toBe('failed');
  expect(state.toastShow).toHaveBeenCalledWith('启动失败');

  vi.mocked(fileApi.createDownloadTicket).mockResolvedValueOnce({ ticketNo: 'DL3' } as any);
  download.mockResolvedValueOnce(undefined);
  await view.transferAction(row, 'resume');
  expect(download).toHaveBeenCalledTimes(2);
  expect(state.records.value).toContain(row); expect(row.status).toBe('failed');

  vi.mocked(fileApi.createDownloadTicket).mockResolvedValueOnce({ ticketNo: 'DL4' } as any);
  download.mockResolvedValueOnce(undefined);
  await view.transferAction(row, 'resume');
  expect(download).toHaveBeenCalledTimes(3);
});

it('主动再次下载同一附件不携带 retryOf，作为新任务提交', async () => {
  vi.mocked(fileApi.createDownloadTicket).mockResolvedValue({ ticketNo: 'DL1' } as any);
  await setup().download({ attachmentRefId, displayName: 'drive-retry.txt' });
  expect(download).toHaveBeenCalledTimes(1);
  expect(download).toHaveBeenCalledWith('/api/employee/files/download/DL1', { attachmentRefId });
});
