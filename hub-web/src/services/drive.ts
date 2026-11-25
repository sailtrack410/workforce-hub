import { ref } from 'vue';
import { fileApi } from '@/api';
import type { EmployeeFileBrowserResponse, EmployeeFileResponse } from '@/api/types';

export type DriveSection = 'files' | 'recent' | 'favorites' | 'transfers' | 'trash';

export function useDriveBrowser() {
  const browser = ref<EmployeeFileBrowserResponse | null>(null);
  const currentFolderId = ref<string | null>(null);
  const section = ref<DriveSection>('files');
  const loading = ref(false);
  const error = ref('');
  let sequence = 0;

  async function load(folderId = currentFolderId.value, nextSection: DriveSection = section.value) {
    const request = ++sequence;
    loading.value = true; error.value = '';
    try {
      let result: EmployeeFileBrowserResponse;
      if (nextSection === 'files') result = await fileApi.browser({ folderId: folderId ?? undefined });
      else if (nextSection === 'transfers') result = { breadcrumbs: [], folders: [], files: [] };
      else {
        const files: EmployeeFileResponse[] = [];
        for (let pageNo = 1; ; pageNo++) {
          const page = await (nextSection === 'trash' ? fileApi.recycleBin : fileApi.list)({ pageNo, pageSize: 100 });
          if (request !== sequence) return false;
          files.push(...page.list);
          if (!page.list.length || files.length >= page.total) break;
        }
        result = { breadcrumbs: [], folders: [], files };
      }
      if (request !== sequence) return false;
      // 目录路径和内容一起提交，失败或较晚返回的请求不能覆盖当前工作区。
      browser.value = result;
      currentFolderId.value = nextSection === 'files' ? String(result.currentFolderId ?? folderId ?? '') || null : null;
      section.value = nextSection;
      return true;
    } catch (cause) {
      if (request === sequence) error.value = cause instanceof Error ? cause.message : '文件加载失败';
      return false;
    } finally { if (request === sequence) loading.value = false; }
  }
  return { browser, currentFolderId, section, loading, error, load };
}

export function fileKind(file: EmployeeFileResponse) {
  const name = file.displayName.toLowerCase(), mime = file.mimeType ?? '';
  if (mime.startsWith('image/') || /\.(png|jpe?g|gif|webp|svg)$/.test(name)) return { label: '图片', badge: 'IMG', tone: 'neutral', filter: 'image' };
  if (mime.includes('pdf') || name.endsWith('.pdf')) return { label: 'PDF 文档', badge: 'PDF', tone: 'amber', filter: 'doc' };
  if (/sheet|excel/.test(mime) || /\.(xlsx?|csv)$/.test(name)) return { label: 'Excel 表格', badge: 'X', tone: 'green', filter: 'doc' };
  if (/word|document/.test(mime) || /\.(docx?|txt|md)$/.test(name)) return { label: '文档', badge: 'W', tone: 'blue', filter: 'doc' };
  return { label: '文件', badge: 'FILE', tone: 'neutral', filter: 'other' };
}
export function formatSize(bytes?: number | null) {
  if (bytes == null) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}
