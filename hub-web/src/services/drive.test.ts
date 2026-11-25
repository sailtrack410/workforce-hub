import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fileApi } from '@/api';
import { useDriveBrowser, fileKind, formatSize } from './drive';
import DriveView from '@/views/DriveView.vue';

vi.mock('vue', async original => ({ ...await original<typeof import('vue')>(), onMounted: vi.fn(), onBeforeUnmount: vi.fn(), useSSRContext: () => ({ modules: new Set() }) }));
vi.mock('@/api', () => ({ fileApi: { browser: vi.fn(), list: vi.fn(), recycleBin: vi.fn(), folders: vi.fn(), quota: vi.fn(), move: vi.fn(), trash: vi.fn(), restore: vi.fn() } }));
vi.mock('@/stores/session', () => ({ useSessionStore: () => ({ user: { userId: '9007199254740993' } }) }));
vi.mock('@/services/transfers', () => ({ transferRecords: { value: [] }, refreshTransfers: vi.fn(async () => undefined), startDriveUpload: vi.fn(), controlTransfer: vi.fn(), clearCompletedTransfers: vi.fn() }));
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
