import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fileApi } from '@/api';
import { useDriveBrowser, fileKind, formatSize } from './drive';
import DriveView from '@/views/DriveView.vue';
import { startDriveUpload } from '@/services/transfers';

vi.mock('vue', async original => ({ ...await original<typeof import('vue')>(), onMounted: vi.fn(), onBeforeUnmount: vi.fn(), useSSRContext: () => ({ modules: new Set() }) }));
vi.mock('@/api', async original => ({
  fileApi: {
    ...(await original<typeof import('@/api')>()).fileApi,
    browser: vi.fn(), list: vi.fn(), recycleBin: vi.fn(), folders: vi.fn(), quota: vi.fn(), move: vi.fn(), trash: vi.fn(), restore: vi.fn(),
  },
}));
vi.mock('@/stores/session', () => ({ useSessionStore: () => ({ user: { userId: '9007199254740993' } }) }));
vi.mock('@/services/transfers', () => ({ transferRecords: { value: [] }, refreshTransfers: vi.fn(async () => undefined), startDriveUpload: vi.fn(), controlTransfer: vi.fn(), clearCompletedTransfers: vi.fn(), startDownloadRetry: vi.fn(() => Symbol('retry')), refreshDownloadRetry: vi.fn(), cancelDownloadRetry: vi.fn(), isDownloadRetryPending: vi.fn(() => false) }));
vi.mock('@/composables/useToast', () => ({ useToast: () => ({ message: '', show: vi.fn() }) }));
const folder = '9007199254740993';
const file = (id = '9007199254740995', name = '文件.pdf') => ({ attachmentRefId: id, displayName: name, fileSize: 128 });
const response = (id: string | null = null) => ({ currentFolderId: id, breadcrumbs: id ? [{ folderId: id, folderName: '目录' }] : [], folders: [], files: [file()] });
function setup(): any { return (DriveView as { setup: Function }).setup({}, { expose: vi.fn() }); }
beforeEach(() => {
  vi.clearAllMocks(); vi.stubGlobal('window', {});
  vi.mocked(fileApi.browser).mockImplementation(async query => response(String(query?.folderId ?? '') || null));
  vi.mocked(fileApi.folders).mockResolvedValue([]);
  vi.mocked(fileApi.quota).mockResolvedValue({ personalQuotaBytes: 1000, personalUsedBytes: 100, uploadWritable: true });
});
afterEach(() => vi.unstubAllGlobals());
it('进入大整数文件夹保持 ID 精度，失败时保留已确认路径和列表', async () => {
  const view = useDriveBrowser(); await view.load(folder);
  const prior = view.browser.value;
  vi.mocked(fileApi.browser).mockRejectedValueOnce(new Error('文件夹不存在'));
  expect(await view.load('9007199254740997')).toBe(false);
  expect(view.currentFolderId.value).toBe(folder); expect(view.browser.value).toBe(prior);
  expect(view.error.value).toBe('文件夹不存在'); expect(view.loading.value).toBe(false);
  expect(fileApi.browser).toHaveBeenCalledWith({ folderId: folder });
});
it('快速切换目录时忽略较晚完成的旧请求', async () => {
  const view = useDriveBrowser(); let resolve!: (value: ReturnType<typeof response>) => void;
  vi.mocked(fileApi.browser).mockReturnValueOnce(new Promise(r => { resolve = r; }));
  const stale = view.load(folder); await view.load('9007199254740997');
  resolve(response(folder)); await stale;
  expect(view.currentFolderId.value).toBe('9007199254740997');
});
it('回收站读取全部分页，切换失败不冒充空列表', async () => {
  const view = useDriveBrowser(); await view.load(folder);
  vi.mocked(fileApi.recycleBin).mockResolvedValueOnce({ pageNo: 1, pageSize: 100, total: 2, list: [file()] }).mockResolvedValueOnce({ pageNo: 2, pageSize: 100, total: 2, list: [file('9007199254740997')] });
  await view.load(null, 'trash'); expect(view.browser.value!.files).toHaveLength(2);
  expect(fileApi.recycleBin).toHaveBeenLastCalledWith({ pageNo: 2, pageSize: 100 });
  vi.mocked(fileApi.list).mockRejectedValueOnce(new Error('无权限'));
  await view.load(null, 'favorites'); expect(view.section.value).toBe('trash'); expect(view.browser.value!.files).toHaveLength(2);
});
it('文件类型筛选只展示对应文件，收藏与多选仅包含当前结果', () => {
  const view = setup();
  view.browser.value = { ...response(), folders: [{ folderId: folder, folderName: '资料' }], files: [file(), file('2', '图片.png')] };
  view.typeFilter.value = 'image'; expect(view.folders.value).toHaveLength(0); expect(view.files.value.map((row: any) => row.displayName)).toEqual(['图片.png']);
  view.toggleAll(); expect(view.selected.value).toEqual(['2']);
  view.typeFilter.value = 'all'; view.favorites.value = ['2']; view.section.value = 'favorites';
  expect(view.files.value.map((row: any) => row.attachmentRefId)).toEqual(['2']);
});
function mockDownloadRequests() {
  vi.stubGlobal('document', { cookie: 'XSRF-TOKEN=fixture' });
  vi.stubGlobal('localStorage', { setItem: vi.fn() });
  let number = 0;
  const request = vi.fn<typeof fetch>(async () => Response.json({ code: 0, data: { ticketNo: 'DL' + ++number } }));
  vi.stubGlobal('fetch', request);
  return request;
}
it('云空间单文件下载按附件 ID 申请 SINGLE 票据，浏览器打开对应地址', async () => {
  const request = mockDownloadRequests();
  const open = vi.fn();
  vi.stubGlobal('window', { open });
  await setup().download(file());
  expect(request).toHaveBeenCalledOnce();
  expect(request).toHaveBeenCalledWith('/api/employee/files/9007199254740995/download-tickets',
    expect.objectContaining({ method: 'POST', body: JSON.stringify({ downloadType: 'SINGLE' }) }));
  expect(open).toHaveBeenCalledWith('/api/employee/files/download/DL1', '_blank', 'noopener');
});
it('桌面批量下载逐个申请 SINGLE 票据，失败重试重新取票并保留附件 ID', async () => {
  const request = mockDownloadRequests();
  const download = vi.fn();
  vi.stubGlobal('window', { location: { protocol: 'http:' }, workforceDesktop: { download } });
  const view = setup();
  const rows = [file(), file('9007199254740997')];
  view.browser.value = { ...response(), files: rows };
  view.toggleAll();
  await view.downloadSelected();
  await view.transferAction({ id: 'failed', direction: 'download', status: 'failed', attachmentRefId: rows[0].attachmentRefId }, 'resume');
  const ids = [rows[0].attachmentRefId, rows[1].attachmentRefId, rows[0].attachmentRefId];
  expect(request.mock.calls.map(([url, init]) => [url, JSON.parse(init!.body as string)])).toEqual(
    ids.map(id => [`/api/employee/files/${id}/download-tickets`, { downloadType: 'SINGLE' }]));
  expect(download.mock.calls).toEqual(ids.map((attachmentRefId, i) => [
    `/api/employee/files/download/DL${i + 1}`, i === 2 ? { attachmentRefId, retryOf: 'failed' } : { attachmentRefId },
  ]));
});
it('批量移动保留失败项，目标目录原样传递大整数 ID', async () => {
  const view = setup(); view.targetFolder.value = folder;
  vi.mocked(fileApi.move).mockResolvedValueOnce(file()).mockRejectedValueOnce(new Error('文件已删除'));
  const rows = [file(), file('9007199254740997')]; view.moving.value = rows;
  await view.batchAction('move', rows);
  expect(fileApi.move).toHaveBeenCalledWith('9007199254740995', folder);
  expect(view.moving.value.map((row: any) => row.attachmentRefId)).toEqual(['9007199254740997']);
});
it('大小为零和缺失 MIME 的文件仍准确显示', () => {
  expect(formatSize(0)).toBe('0 B'); expect(fileKind(file('1', '报表.xlsx')).filter).toBe('doc');
  expect(fileKind(file('2', '照片.PNG')).filter).toBe('image');
});
const pickedFile = (name: string, size = 16) => ({ name, size, type: 'text/plain', lastModified: 1 }) as File;
it('文件选择先进入清单，重复选择去重，不自动上传', async () => {
  const view = setup(); await view.openUpload();
  const input = { files: [pickedFile('a.txt'), pickedFile('b.txt')], value: 'fixture' };
  view.onSelectFiles({ target: input }); view.onSelectFiles({ target: { files: [pickedFile('a.txt')], value: '' } });
  expect(input.value).toBe(''); expect(view.uploadFiles.value.map((file: File) => file.name)).toEqual(['a.txt', 'b.txt']);
  expect(view.uploadTotal.value).toBe(32); expect(startDriveUpload).not.toHaveBeenCalled();
});
it('确认后才上传，始终使用打开面板时的目标目录', async () => {
  const view = setup(); view.currentFolderId.value = folder; view.browser.value = response(folder);
  await view.openUpload(); view.addUploadFiles([pickedFile('a.txt')]);
  expect(view.uploadFolderPath.value).toBe('我的文件 / 目录');
  view.currentFolderId.value = '9007199254740997';
  await view.submitUpload();
  expect(startDriveUpload).toHaveBeenCalledOnce(); expect(startDriveUpload).toHaveBeenCalledWith(expect.objectContaining({ name: 'a.txt' }), folder);
  expect(view.showUpload.value).toBe(false); expect(view.uploadFiles.value).toHaveLength(0);
});
it('取消和空选择不创建上传任务，空文件不进入清单', async () => {
  const view = setup(); await view.openUpload();
  view.addUploadFiles([pickedFile('empty.txt', 0), pickedFile('a.txt')]);
  expect(view.uploadFiles.value).toHaveLength(1);
  await view.closeUpload(); await view.submitUpload();
  expect(startDriveUpload).not.toHaveBeenCalled(); expect(view.uploadFiles.value).toHaveLength(0);
});
it('拖放文件夹被拒绝，普通多文件拖放进入待上传清单', () => {
  const view = setup();
  view.onDropFiles({ dataTransfer: { items: [{ webkitGetAsEntry: () => ({ isDirectory: true }) }], files: [pickedFile('folder')] } });
  expect(view.uploadFiles.value).toHaveLength(0);
  view.onDropFiles({ dataTransfer: { items: [], files: [pickedFile('a.txt'), pickedFile('b.txt')] } });
  expect(view.uploadFiles.value).toHaveLength(2); expect(startDriveUpload).not.toHaveBeenCalled();
});
it('桌面暂存限制与实际剩余配额在开始上传前校验', async () => {
  vi.stubGlobal('window', { workforceDesktop: {} });
  const view = setup(); await view.openUpload();
  view.addUploadFiles([pickedFile('large.txt', 128 * 1024 * 1024 + 1), pickedFile('a.txt', 16)]);
  expect(view.uploadFiles.value.map((file: File) => file.name)).toEqual(['a.txt']);
  view.quota.value = { personalQuotaBytes: 100, personalUsedBytes: 90, uploadWritable: true };
  expect(view.uploadError.value).toBe('所选文件超出剩余存储空间');
  await view.submitUpload(); expect(startDriveUpload).not.toHaveBeenCalled(); expect(view.showUpload.value).toBe(true);
});
