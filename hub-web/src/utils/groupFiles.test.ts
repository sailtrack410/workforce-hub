import { describe, expect, it } from 'vitest';
import {
  GROUP_FILE_PAGE_SIZE,
  GROUP_FILE_TYPE_OPTIONS,
  filterGroupFiles,
  groupFileCategory,
  isAllowedGroupFilePreviewMime,
  isPreviewableGroupFile,
} from './groupFiles';
import type { ImGroupFileResponse } from '@/api/types';

const file = (displayName: string, mimeType = '', extra: Partial<ImGroupFileResponse> = {}): ImGroupFileResponse => ({
  attachmentRefId: String(Math.random()), conversationId: '101', displayName, mimeType,
  fileSize: 10, canDelete: false, ...extra,
});

describe('群文件类型分类与筛选', () => {
  it('优先按 MIME 分类，MIME 缺失时按扩展名兜底，未知类型归其他', () => {
    expect(groupFileCategory(file('伪装.txt', 'image/png'))).toBe('image');
    expect(groupFileCategory(file('照片.JPG', ''))).toBe('image');
    expect(groupFileCategory(file('方案.pdf', 'application/pdf'))).toBe('doc');
    expect(groupFileCategory(file('表格.xlsx', ''))).toBe('doc');
    expect(groupFileCategory(file('说明', 'text/plain'))).toBe('doc');
    expect(groupFileCategory(file('演讲.pptx', ''))).toBe('doc');
    expect(groupFileCategory(file('录音', 'audio/mpeg'))).toBe('media');
    expect(groupFileCategory(file('演示.mp4', ''))).toBe('media');
    expect(groupFileCategory(file('资料.zip', 'application/octet-stream'))).toBe('archive');
    expect(groupFileCategory(file('备份.tar.gz', ''))).toBe('archive');
    expect(groupFileCategory(file('README', ''))).toBe('other');
    expect(groupFileCategory(file('数据.bin', 'application/octet-stream'))).toBe('other');
  });

  it('明确 MIME 优先于冲突后缀；空 MIME 与通用二进制 MIME 按扩展名兜底', () => {
    expect(groupFileCategory(file('资料.png', 'application/pdf'))).toBe('doc');
    expect(groupFileCategory(file('说明.pdf', 'image/png'))).toBe('image');
    expect(groupFileCategory(file('资料.png', 'application/pdf; charset=binary'))).toBe('doc');
    expect(groupFileCategory(file('资料.png', 'application/zip'))).toBe('archive');
    expect(groupFileCategory(file('说明.txt', 'video/mp4'))).toBe('media');
    expect(groupFileCategory(file('资料.png', 'application/x-unknown'))).toBe('other');
    expect(groupFileCategory(file('照片.JPG', ''))).toBe('image');
    expect(groupFileCategory(file('方案.pdf', '   '))).toBe('doc');
    expect(groupFileCategory(file('资料.png', 'application/octet-stream'))).toBe('image');
    expect(groupFileCategory(file('资料.zip', 'binary/octet-stream'))).toBe('archive');
    expect(groupFileCategory(file('方案.pdf', 'application/unknown'))).toBe('doc');
  });

  it('分类调整不放宽预览白名单', () => {
    expect(isPreviewableGroupFile(file('资料.png', 'application/pdf'))).toBe(false);
    expect(isPreviewableGroupFile(file('照片.png', 'application/octet-stream'))).toBe(false);
    expect(isAllowedGroupFilePreviewMime('application/pdf')).toBe(false);
    expect(isAllowedGroupFilePreviewMime('application/octet-stream')).toBe(false);
  });

  it('提供全部、图片、文档、音视频、压缩包、其他分类且默认分批 20', () => {
    expect(GROUP_FILE_TYPE_OPTIONS.map((item) => item.label)).toEqual(['全部', '图片', '文档', '音视频', '压缩包', '其他']);
    expect(GROUP_FILE_TYPE_OPTIONS.map((item) => item.value)).toEqual(['all', 'image', 'doc', 'media', 'archive', 'other']);
    expect(GROUP_FILE_PAGE_SIZE).toBe(20);
  });

  it('搜索去首尾空白、英文大小写不敏感、中文可用，并保留服务端顺序', () => {
    const rows = [
      file('年度报告.PDF', 'application/pdf'),
      file('会议记录.docx', ''),
      file('照片.png', 'image/png'),
      file('演示.mp4', 'video/mp4'),
      file('资料.zip', ''),
      file('其他文件', ''),
    ];
    expect(filterGroupFiles(rows, ' 报告 ', 'all').map((item) => item.displayName)).toEqual(['年度报告.PDF']);
    expect(filterGroupFiles(rows, 'pdf', 'all').map((item) => item.displayName)).toEqual(['年度报告.PDF']);
    expect(filterGroupFiles(rows, '片', 'all').map((item) => item.displayName)).toEqual(['照片.png']);
    expect(filterGroupFiles(rows, '不存在', 'all')).toEqual([]);
    expect(filterGroupFiles(rows, '', 'all').map((item) => item.displayName)).toEqual(rows.map((item) => item.displayName));
  });

  it('类型与文件名组合过滤，不修改原数组', () => {
    const rows = [
      file('年度报告.PDF', 'application/pdf'),
      file('报告附件.zip', ''),
      file('年会照片.png', 'image/png'),
      file('会议记录.docx', ''),
    ];
    expect(filterGroupFiles(rows, '报告', 'doc').map((item) => item.displayName)).toEqual(['年度报告.PDF']);
    expect(filterGroupFiles(rows, '报告', 'archive').map((item) => item.displayName)).toEqual(['报告附件.zip']);
    expect(filterGroupFiles(rows, '', 'media')).toEqual([]);
    expect(rows).toHaveLength(4);
  });
});


describe('群文件图片预览白名单', () => {
  it('仅明确支持的常见栅格图片可预览，SVG/HTML 与未知类型不支持', () => {
    expect(isPreviewableGroupFile(file('照片.png', 'image/png'))).toBe(true);
    expect(isPreviewableGroupFile(file('图片.bin', 'image/jpeg'))).toBe(true);
    expect(isPreviewableGroupFile(file('动图.GIF', ''))).toBe(true);
    expect(isPreviewableGroupFile(file('图.webp', 'image/webp'))).toBe(true);
    expect(isPreviewableGroupFile(file('图.svg', 'image/svg+xml'))).toBe(false);
    expect(isPreviewableGroupFile(file('图.png', 'text/html'))).toBe(false);
    expect(isPreviewableGroupFile(file('资料.zip', 'application/zip'))).toBe(false);
    expect(isPreviewableGroupFile(file('README', ''))).toBe(false);
  });

  it('按响应 MIME 再校验白名单，不支持带参数以外的未知/脚本类型', () => {
    expect(isAllowedGroupFilePreviewMime('image/png')).toBe(true);
    expect(isAllowedGroupFilePreviewMime('image/jpeg; charset=binary')).toBe(true);
    expect(isAllowedGroupFilePreviewMime('image/svg+xml')).toBe(false);
    expect(isAllowedGroupFilePreviewMime('text/html; charset=utf-8')).toBe(false);
    expect(isAllowedGroupFilePreviewMime('application/octet-stream')).toBe(false);
    expect(isAllowedGroupFilePreviewMime(null)).toBe(false);
  });
});
