import { afterEach, expect, it, vi } from 'vitest';
import { fileApi, imApi } from './index';

afterEach(() => vi.unstubAllGlobals());
function mockFetch(payload: string) {
  vi.stubGlobal('window', { location: { protocol: 'http:' } });
  vi.stubGlobal('document', { cookie: 'XSRF-TOKEN=fixture' });
  const fetcher = vi.fn<typeof fetch>(async () => new Response(payload));
  vi.stubGlobal('fetch', fetcher);
  return fetcher;
}

it('消息分页使用后端 size 和 beforeSeq 契约', async () => {
  const fetcher = mockFetch('[]');
  await imApi.messages('9007199254740993', { beforeSeq: 201, size: 100 });
  expect(fetcher.mock.calls[0][0]).toBe('/api/employee/im/conversations/9007199254740993/messages?beforeSeq=201&size=100');
});

it('消息在线分页失败不使用普通 GET 快照冒充实时响应', async () => {
  mockFetch('[]');
  const cacheGet = vi.fn(async () => ({ value: [], updatedAt: 1 }));
  vi.stubGlobal('window', { location: { protocol: 'http:' }, workforceDesktop: { cacheContext: async () => 'scope', cacheGet } });
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('offline')));
  await expect(imApi.messages('9', { size: 100 })).rejects.toThrow('offline');
  expect(cacheGet).not.toHaveBeenCalled();
});

it('头像可按 THUMB 申请内联票据，原图与普通文件下载不附带图片档位', async () => {
  const fetcher = mockFetch('{"ticketNo":"DL1"}');
  const id = '9007199254740993';
  await fileApi.createDownloadTicket(id, 'INLINE', 'THUMB');
  await fileApi.createDownloadTicket(id);
  await fileApi.createDownloadTicket(id, 'ATTACHMENT');
  expect(fetcher.mock.calls[0][0]).toBe('/api/employee/files/9007199254740993/download-tickets');
  expect(fetcher.mock.calls.map(([, init]) => JSON.parse(init!.body as string))).toEqual([
    { downloadType: 'INLINE', imageVariant: 'THUMB' },
    { downloadType: 'INLINE' },
    { downloadType: 'ATTACHMENT' },
  ]);
});

it('消息图片取用按档位申请下载票据，未指定档位时保持原请求体', async () => {
  const fetcher = mockFetch('{"ticketNo":"DL1","downloadUrl":"/api/employee/im/attachments/download/DL1"}');
  await imApi.createMessageAttachmentDownloadTicket('1', '2', '3', 'INLINE', 'THUMB');
  expect(JSON.parse(fetcher.mock.calls[0][1]!.body as string)).toEqual({ downloadType: 'INLINE', imageVariant: 'THUMB' });
  await imApi.createMessageAttachmentDownloadTicket('1', '2', '3', 'INLINE', 'PREVIEW');
  expect(JSON.parse(fetcher.mock.calls[1][1]!.body as string)).toEqual({ downloadType: 'INLINE', imageVariant: 'PREVIEW' });
  await imApi.createMessageAttachmentDownloadTicket('1', '2', '3');
  expect(JSON.parse(fetcher.mock.calls[2][1]!.body as string)).toEqual({ downloadType: 'INLINE' });
});

it('文件夹和父文件夹的裸数字响应保留完整精度，并原样发送目录查询与新建请求', async () => {
  const fetcher = mockFetch('{"folderId":9007199254740993,"parentFolderId":9007199254740995}');
  const folder = await fileApi.createFolder({ parentFolderId: '9007199254740995', folderName: '文件夹' });
  expect(folder.folderId).toBe('9007199254740993'); expect(folder.parentFolderId).toBe('9007199254740995');
  await fileApi.browser({ folderId: folder.folderId });
  expect(fetcher.mock.calls[1][0]).toBe('/api/employee/files/browser?folderId=9007199254740993');
  expect(JSON.parse(fetcher.mock.calls[0][1]!.body as string)).toEqual({ parentFolderId: '9007199254740995', folderName: '文件夹' });
});

it('文件浏览的当前目录、面包屑和文件归属目录均保留雪花 ID', async () => {
  mockFetch('{"currentFolderId":9007199254740993,"breadcrumbs":[{"folderId":9007199254740993,"parentFolderId":9007199254740995,"folderName":"目录"}],"folders":[],"files":[{"folderId":9007199254740993}]}');
  const browser = await fileApi.browser();
  expect(browser.currentFolderId).toBe('9007199254740993');
  expect(browser.breadcrumbs[0].folderId).toBe('9007199254740993');
  expect(browser.breadcrumbs[0].parentFolderId).toBe('9007199254740995');
  expect(browser.files[0].folderId).toBe('9007199254740993');
});

it('群文件下载票据传当前会话与附件标识，默认 ATTACHMENT，可显式申请 INLINE 预览票据', async () => {
  const fetcher = mockFetch('{"ticketNo":"IMDL1","downloadUrl":"/api/employee/im/attachments/download/IMDL1"}');
  await imApi.createGroupFileDownloadTicket('9007199254740993', '9007199254740995');
  expect(fetcher.mock.calls[0][0]).toBe('/api/employee/im/group-conversations/9007199254740993/files/9007199254740995/download-tickets');
  expect(JSON.parse(fetcher.mock.calls[0][1]!.body as string)).toEqual({ downloadType: 'ATTACHMENT' });
  await imApi.createGroupFileDownloadTicket('9007199254740993', '9007199254740995', 'INLINE');
  expect(JSON.parse(fetcher.mock.calls[1][1]!.body as string)).toEqual({ downloadType: 'INLINE' });
});
