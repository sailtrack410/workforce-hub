import { afterEach, expect, it, vi } from 'vitest';
import { downloadFile } from './download';

afterEach(() => vi.unstubAllGlobals());

it('桌面下载透传附件标识元数据，浏览器降级打开窗口且不传桌面专属参数', async () => {
  const desktop = { download: vi.fn(async () => undefined) };
  vi.stubGlobal('window', { workforceDesktop: desktop, open: vi.fn() });
  await downloadFile('/api/employee/im/attachments/download/IMDL1', { attachmentRefId: '9007199254740993' });
  expect(desktop.download).toHaveBeenCalledWith('/api/employee/im/attachments/download/IMDL1', { attachmentRefId: '9007199254740993' });
  await downloadFile('/api/employee/im/attachments/download/IMDL2');
  expect(desktop.download).toHaveBeenLastCalledWith('/api/employee/im/attachments/download/IMDL2', undefined);

  const open = vi.fn();
  vi.stubGlobal('window', { open });
  await downloadFile('/api/employee/im/attachments/download/IMDL3');
  expect(open).toHaveBeenCalledWith('/api/employee/im/attachments/download/IMDL3', '_blank', 'noopener');
});
