import type { ImGroupFileResponse } from '@/api/types';

export type GroupFileTypeFilter = 'all' | 'image' | 'doc' | 'media' | 'archive' | 'other';

export const GROUP_FILE_PAGE_SIZE = 20;

export const GROUP_FILE_TYPE_OPTIONS: ReadonlyArray<{ value: GroupFileTypeFilter; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'image', label: '图片' },
  { value: 'doc', label: '文档' },
  { value: 'media', label: '音视频' },
  { value: 'archive', label: '压缩包' },
  { value: 'other', label: '其他' },
];

function normalizedMime(file: Pick<ImGroupFileResponse, 'mimeType'>) {
  return (file.mimeType || '').split(';')[0].trim().toLowerCase();
}

const GENERIC_MIME_TYPES = new Set(['application/octet-stream', 'binary/octet-stream', 'application/unknown']);

function categoryFromMime(mime: string): Exclude<GroupFileTypeFilter, 'all'> | null {
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('audio/') || mime.startsWith('video/')) return 'media';
  if (/(?:zip|rar|7z|tar|gzip|bzip|xz|compressed)/.test(mime)) return 'archive';
  if (
    /(?:pdf|word|document|sheet|excel|presentation|powerpoint|opendocument|rtf|csv)/.test(mime)
    || mime.startsWith('text/')
  ) return 'doc';
  return null;
}

function categoryFromName(name: string): Exclude<GroupFileTypeFilter, 'all'> {
  if (/\.(png|jpe?g|gif|webp|svg|bmp|avif)$/i.test(name)) return 'image';
  if (/\.(mp3|wav|flac|aac|ogg|m4a|mp4|mov|m4v|webm|avi|mkv)$/i.test(name)) return 'media';
  if (/\.(zip|rar|7z|tar|gz|tgz|bz2|xz)$/i.test(name)) return 'archive';
  if (/\.(pdf|docx?|xlsx?|csv|pptx?|txt|md|rtf|odt|ods|odp)$/i.test(name)) return 'doc';
  return 'other';
}

export function groupFileCategory(file: Pick<ImGroupFileResponse, 'displayName' | 'mimeType'>): Exclude<GroupFileTypeFilter, 'all'> {
  const mime = normalizedMime(file);
  if (mime && !GENERIC_MIME_TYPES.has(mime)) {
    return categoryFromMime(mime) ?? 'other';
  }
  return categoryFromName((file.displayName || '').toLowerCase());
}

export function filterGroupFiles(
  files: ImGroupFileResponse[],
  keyword: string,
  type: GroupFileTypeFilter,
): ImGroupFileResponse[] {
  const query = (keyword || '').trim().toLowerCase();
  return files.filter((file) => {
    if (type !== 'all' && groupFileCategory(file) !== type) return false;
    if (query && !(file.displayName || '').toLowerCase().includes(query)) return false;
    return true;
  });
}


const PREVIEWABLE_IMAGE_MIME = new Set([
  'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp', 'image/avif',
]);
const PREVIEWABLE_IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp|avif)$/i;

export function isPreviewableGroupFile(file: Pick<ImGroupFileResponse, 'displayName' | 'mimeType'>) {
  const mime = normalizedMime(file);
  if (mime) return PREVIEWABLE_IMAGE_MIME.has(mime);
  return PREVIEWABLE_IMAGE_EXT.test(file.displayName || '');
}

export function isAllowedGroupFilePreviewMime(mimeType?: string | null) {
  return PREVIEWABLE_IMAGE_MIME.has((mimeType || '').split(';')[0].trim().toLowerCase());
}
