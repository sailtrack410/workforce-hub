<script setup lang="ts">
import { downloadFile } from '@/services/download';
/**
 * 我的云空间：文件/文件夹浏览、搜索、类型筛选、上传、新建文件夹、下载、删除。
 * 分享暂无后端接口，按钮 toast 占位。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue';
import { ArrowLeft, ArrowLeftRight, ChevronDown, ChevronRight, Clock3, Download, FileText, Folder, FolderOpen, Grid2X2, Info, List, MoreHorizontal, PanelLeftClose, RefreshCw, Search, Star, Trash2, Upload, X } from 'lucide-vue-next';
import { fileApi } from '@/api';
import type { EmployeeFileFolderResponse, EmployeeFileResponse, FileQuotaResponse } from '@/api/types';
import { useToast } from '@/composables/useToast';
import { useSessionStore } from '@/stores/session';
import { currentContext } from '@/services/localData';
import { useDriveBrowser, fileKind, formatSize, type DriveSection } from '@/services/drive';
import { transferRecords, refreshTransfers, startDriveUpload, controlTransfer, clearCompletedTransfers, startDownloadRetry, refreshDownloadRetry, cancelDownloadRetry, isDownloadRetryPending, type TransferRecord } from '@/services/transfers';
import HubButton from '@/components/base/HubButton.vue';
import HubDialog from '@/components/base/HubDialog.vue';
import HubEmpty from '@/components/base/HubEmpty.vue';
import HubToast from '@/components/base/HubToast.vue';

const { message: toastMessage, show: showToast } = useToast();
const { browser, currentFolderId, section, loading, error, load } = useDriveBrowser();
const session = useSessionStore();
const desktop = Boolean(window.workforceDesktop);
const DOWNLOAD_TICKET_TIMEOUT_MS = 15_000;
const keyword = ref('');
const typeFilter = ref('all');
const sort = ref('recent');
const layout = ref<'list' | 'grid'>('list');
const allFolders = ref<EmployeeFileFolderResponse[]>([]);
const quota = ref<FileQuotaResponse | null>(null);
const expanded = ref<string[]>([]);
const selected = ref<string[]>([]);
const favorites = ref<string[]>([]);
const recent = ref<Record<string, number>>({});
const sidebarOpen = ref(true);
const showFolder = ref(false);
const folderName = ref('');
const saving = ref(false);
const deleting = ref<EmployeeFileResponse[]>([]);
const moving = ref<EmployeeFileResponse[]>([]);
const targetFolder = ref('');
const detail = ref<EmployeeFileResponse | null>(null);
const uploadInput = ref<HTMLInputElement | null>(null);
const uploadTrigger = ref<InstanceType<typeof HubButton> | null>(null);
const uploadChoose = ref<InstanceType<typeof HubButton> | null>(null);
const showUpload = ref(false);
const uploadFiles = ref<File[]>([]);
const uploadFolderId = ref<string | null>(null);
const uploadFolderPath = ref('我的文件');
const dragDepth = ref(0);
const menu = ref<{ file: EmployeeFileResponse; x: number; y: number } | null>(null);
const transferTab = ref<'all' | 'upload' | 'download'>('all');
const transferBusy = ref<string[]>([]);
let poll: number | undefined;
let draftContext: string | null = null;
const preferenceKey = `workforce-drive:${String(session.user?.userId ?? '')}`;
const sections = [
  { id: 'files', label: '我的文件', icon: Folder }, { id: 'recent', label: '最近使用', icon: Clock3 },
  { id: 'favorites', label: '我的收藏', icon: Star }, { id: 'transfers', label: '传输中心', icon: ArrowLeftRight },
  { id: 'trash', label: '回收站', icon: Trash2 },
] as const;
const title = computed(() => section.value === 'files' ? browser.value?.breadcrumbs.at(-1)?.folderName || '我的文件' : sections.find(item => item.id === section.value)?.label);
const canUpload = computed(() => section.value === 'files' && quota.value?.uploadWritable !== false);
const uploadTotal = computed(() => uploadFiles.value.reduce((bytes, file) => bytes + file.size, 0));
const uploadError = computed(() => quota.value?.uploadWritable === false ? quota.value.blockReason || '当前不可上传' : quota.value && uploadTotal.value > quota.value.personalQuotaBytes - quota.value.personalUsedBytes ? '所选文件超出剩余存储空间' : '');
const tree = computed(() => {
  const result: { folder: EmployeeFileFolderResponse; depth: number; children: boolean }[] = [];
  const visited = new Set<string>();
  function walk(parent: string | null, depth: number) {
    for (const folder of allFolders.value.filter(item => (item.parentFolderId == null ? null : String(item.parentFolderId)) === parent)) {
      const id = String(folder.folderId); if (visited.has(id)) continue;
      visited.add(id);
      result.push({ folder, depth, children: allFolders.value.some(item => String(item.parentFolderId) === id) });
      if (expanded.value.includes(id)) walk(id, depth + 1);
    }
  }
  walk(null, 0); return result;
});
const query = computed(() => keyword.value.trim().toLocaleLowerCase());
const folders = computed(() => section.value === 'files' && ['all', 'folder'].includes(typeFilter.value)
  ? (browser.value?.folders ?? []).filter(item => item.folderName.toLocaleLowerCase().includes(query.value)).sort((a, b) => a.folderName.localeCompare(b.folderName, 'zh-CN')) : []);
const files = computed(() => {
  const rows = (browser.value?.files ?? []).filter(file => {
    if (typeFilter.value !== 'all' && fileKind(file).filter !== typeFilter.value) return false;
    if (!file.displayName.toLocaleLowerCase().includes(query.value)) return false;
    if (section.value === 'favorites') return favorites.value.includes(String(file.attachmentRefId));
    if (section.value === 'recent') return Boolean(recent.value[String(file.attachmentRefId)]);
    return true;
  });
  return rows.sort((a, b) => sort.value === 'name' ? a.displayName.localeCompare(b.displayName, 'zh-CN') : sort.value === 'size' ? (b.fileSize ?? 0) - (a.fileSize ?? 0) : section.value === 'recent' ? recent.value[String(b.attachmentRefId)] - recent.value[String(a.attachmentRefId)] : (b.updatedAt ?? b.createdAt ?? '').localeCompare(a.updatedAt ?? a.createdAt ?? ''));
});
const selectedFiles = computed(() => files.value.filter(file => selected.value.includes(String(file.attachmentRefId))));
const allSelected = computed(() => files.value.length > 0 && selectedFiles.value.length === files.value.length);
const count = computed(() => folders.value.length + files.value.length);
const pendingTransfers = computed(() => transferRecords.value.filter(row => row.status === 'pending'));
const startingTransfers = computed(() => transferRecords.value.filter(row => row.status === 'starting'));
const activeTransfers = computed(() => [...pendingTransfers.value, ...startingTransfers.value]);
const visibleTransfers = computed(() => transferRecords.value.filter(row => transferTab.value === 'all' || row.direction === transferTab.value).sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0)));
const quotaPercent = computed(() => quota.value?.personalQuotaBytes ? Math.min(100, quota.value.personalUsedBytes / quota.value.personalQuotaBytes * 100) : 0);
function timeText(value?: string | null) { return value ? value.slice(0, 16).replace('T', ' ') : '—'; }
function fail(cause: unknown, fallback: string) { showToast(cause instanceof Error ? cause.message : fallback); }
async function refreshMeta() {
  const results = await Promise.allSettled([fileApi.folders(), fileApi.quota()]);
  if (results[0].status === 'fulfilled') allFolders.value = results[0].value;
  if (results[1].status === 'fulfilled') quota.value = results[1].value;
}
async function navigate(folderId: string | null, nextSection: DriveSection = 'files') {
  menu.value = null;
  if (await load(folderId, nextSection)) {
    selected.value = []; keyword.value = ''; typeFilter.value = 'all';
    expanded.value = [...new Set([...expanded.value, ...(browser.value?.breadcrumbs.map(item => String(item.folderId)) ?? [])])];
  }
}
async function refresh() {
  await Promise.all([load(), refreshMeta(), refreshTransfers().catch(() => undefined)]);
  selected.value = selected.value.filter(id => files.value.some(file => String(file.attachmentRefId) === id));
}
function back() {
  const crumbs = browser.value?.breadcrumbs ?? [];
  void navigate(crumbs.length > 1 ? String(crumbs.at(-2)!.folderId) : null);
}
function toggleFolder(id: string) { expanded.value = expanded.value.includes(id) ? expanded.value.filter(value => value !== id) : [...expanded.value, id]; }
function toggleSelection(id: string) { selected.value = selected.value.includes(id) ? selected.value.filter(value => value !== id) : [...selected.value, id]; }
function toggleAll() { selected.value = allSelected.value ? [] : files.value.map(file => String(file.attachmentRefId)); }
async function savePreferences() {
  const value = { favorites: favorites.value, recent: recent.value };
  try {
    if (draftContext) await window.workforceDesktop!.saveDraft(draftContext, 'drive-preferences', value);
    else localStorage.setItem(preferenceKey, JSON.stringify(value));
  } catch { showToast('文件偏好保存失败'); }
}
function remember(file: EmployeeFileResponse) { recent.value[String(file.attachmentRefId)] = Date.now(); void savePreferences(); }
function favorite(file: EmployeeFileResponse) {
  const id = String(file.attachmentRefId);
  favorites.value = favorites.value.includes(id) ? favorites.value.filter(value => value !== id) : [...favorites.value, id];
  menu.value = null; void savePreferences();
}
function inspect(file: EmployeeFileResponse) { detail.value = file; menu.value = null; remember(file); }
function openMenu(file: EmployeeFileResponse, event: MouseEvent) {
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
  menu.value = { file, x: Math.max(16, Math.min(rect.right - 168, window.innerWidth - 184)), y: Math.max(16, Math.min(rect.bottom + 4, window.innerHeight - 252)) };
}
function closeMenu() { menu.value = null; }
function escape(event: KeyboardEvent) { if (event.key === 'Escape') closeMenu(); }
async function openUpload() {
  if (!canUpload.value || loading.value) return;
  uploadFiles.value = []; dragDepth.value = 0;
  uploadFolderId.value = currentFolderId.value;
  uploadFolderPath.value = ['我的文件', ...(browser.value?.breadcrumbs.map(folder => folder.folderName) ?? [])].join(' / ');
  showUpload.value = true;
  await nextTick(); uploadChoose.value?.$el.focus();
}
async function closeUpload() {
  showUpload.value = false; uploadFiles.value = []; dragDepth.value = 0;
  await nextTick(); uploadTrigger.value?.$el.focus();
}
function addUploadFiles(files: File[]) {
  const existing = new Set(uploadFiles.value.map(file => `${file.name}:${file.size}:${file.lastModified}`));
  for (const file of files) {
    if (!file.size) { showToast(`「${file.name}」为空文件`); continue; }
    if (desktop && file.size > 128 * 1024 * 1024) { showToast(`「${file.name}」超过单文件 128 MB 限制`); continue; }
    if (file.name.length > 256) { showToast('文件名不能超过 256 个字符'); continue; }
    const key = `${file.name}:${file.size}:${file.lastModified}`;
    if (existing.has(key)) continue;
    existing.add(key); uploadFiles.value.push(file);
  }
}
function onSelectFiles(event: Event) {
  const input = event.target as HTMLInputElement;
  addUploadFiles([...(input.files ?? [])]); input.value = '';
}
function onDropFiles(event: DragEvent) {
  dragDepth.value = 0;
  if ([...(event.dataTransfer?.items ?? [])].some(item => item.webkitGetAsEntry?.()?.isDirectory)) {
    showToast('不支持上传文件夹'); return;
  }
  addUploadFiles([...(event.dataTransfer?.files ?? [])]);
}
function trapUploadFocus(event: KeyboardEvent) {
  if (event.key !== 'Tab') return;
  const buttons = [...(event.currentTarget as HTMLElement).querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];
  const first = buttons[0], last = buttons.at(-1);
  if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
  else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
}
async function submitUpload() {
  if (!showUpload.value || !uploadFiles.value.length || uploadError.value) return;
  const picked = [...uploadFiles.value], folder = uploadFolderId.value;
  await closeUpload();
  await Promise.all(picked.map(async file => {
    try { await startDriveUpload(file, folder); } catch (cause) { fail(cause, '上传失败'); }
  }));
  await refresh();
}
async function submitFolder() {
  if (!folderName.value.trim()) { showToast('请填写文件夹名称'); return; }
  if (saving.value) return;
  saving.value = true;
  try {
    await fileApi.createFolder({ parentFolderId: currentFolderId.value, folderName: folderName.value.trim() });
    showFolder.value = false; folderName.value = ''; await refresh();
  } catch (cause) { fail(cause, '创建失败'); } finally { saving.value = false; }
}
function requestDownloadTicket(attachmentRefId: EmployeeFileResponse['attachmentRefId']) {
  return new Promise<Awaited<ReturnType<typeof fileApi.createDownloadTicket>>>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error('获取下载票据超时，请重试'));
    }, DOWNLOAD_TICKET_TIMEOUT_MS);
    fileApi.createDownloadTicket(attachmentRefId, 'SINGLE').then(
      ticket => {
        if (settled) return;
        settled = true; clearTimeout(timer); resolve(ticket);
      },
      error => {
        if (settled) return;
        settled = true; clearTimeout(timer); reject(error);
      },
    );
  });
}
async function download(file: EmployeeFileResponse, retryOf?: string, batchContext?: string) {
  menu.value = null;
  const bound = typeof window.workforceDesktop?.cacheContext === 'function';
  const context = batchContext ?? (bound ? await currentContext() : null);
  if (bound && !context) return;
  const retryToken = retryOf ? startDownloadRetry(retryOf) : null;
  if (retryOf && !retryToken) return;
  let launched = false;
  try {
    const ticket = await requestDownloadTicket(file.attachmentRefId);
    if (bound && await currentContext() !== context) {
      if (retryToken) cancelDownloadRetry(retryOf!, retryToken);
      return;
    }
    const url = fileApi.downloadUrl(ticket.ticketNo);
    const metadata: { attachmentRefId: string; retryOf?: string } = { attachmentRefId: String(file.attachmentRefId) };
    if (retryOf) metadata.retryOf = retryOf;
    if (window.workforceDesktop) {
      if (bound) await window.workforceDesktop.download(url, metadata, context!);
      else await window.workforceDesktop.download(url, metadata);
    } else await downloadFile(url);
    launched = true;
    if (bound && await currentContext() !== context) {
      if (retryToken) cancelDownloadRetry(retryOf!, retryToken);
      return;
    }
    if (retryOf) refreshDownloadRetry(retryOf, retryToken ?? undefined);
    remember(file); await refreshTransfers();
  } catch (cause) {
    if (retryOf && !launched) cancelDownloadRetry(retryOf, retryToken ?? undefined);
    if (bound && await currentContext() !== context) return;
    fail(cause, '下载失败');
  }
}
async function downloadSelected() {
  const bound = typeof window.workforceDesktop?.cacheContext === 'function';
  let batchContext: string | undefined;
  for (const file of selectedFiles.value) {
    if (bound) {
      const current = await currentContext();
      if (!current || (batchContext !== undefined && current !== batchContext)) return;
      batchContext ??= current;
    }
    await download(file, undefined, batchContext);
  }
}
async function batchAction(action: 'delete' | 'move' | 'restore', rows: EmployeeFileResponse[]) {
  if (saving.value) return;
  saving.value = true;
  const failed: EmployeeFileResponse[] = [];
  for (const file of rows) {
    try {
      if (action === 'delete') await fileApi.trash(file.attachmentRefId, '云空间手动删除');
      else if (action === 'move') await fileApi.move(file.attachmentRefId, targetFolder.value || null);
      else await fileApi.restore(file.attachmentRefId);
    } catch (cause) { failed.push(file); fail(cause, '操作失败'); }
  }
  if (action === 'delete') deleting.value = failed;
  if (action === 'move') moving.value = failed;
  saving.value = false;
  if (!failed.length) showToast(action === 'delete' ? '已移入回收站' : action === 'move' ? '文件已移动' : '文件已恢复');
  await refresh(); selected.value = failed.map(file => String(file.attachmentRefId));
}
function progress(row: TransferRecord) { return row.status === 'done' ? 100 : row.fileSize ? Math.min(100, Math.floor((row.received ?? 0) / row.fileSize * 100)) : 0; }
function statusLabel(row: TransferRecord) {
  return row.status === 'done' ? '已完成' : row.status === 'paused' ? '已暂停' : row.status === 'cancelled' ? '已取消' : row.status === 'failed' ? (row.direction === 'upload' ? '上传失败' : '下载失败') : row.status === 'starting' ? '等待启动' : row.direction === 'upload' ? '上传中' : '下载中';
}
async function transferAction(row: TransferRecord, action: 'pause' | 'resume' | 'cancel' | 'open' | 'location') {
  if (transferBusy.value.includes(row.id) || (action === 'resume' && row.direction === 'download' && row.status === 'failed' && isDownloadRetryPending(row.id))) return;
  transferBusy.value.push(row.id);
  try {
    if (action === 'open' || action === 'location') {
      const context = await currentContext(); if (context) await window.workforceDesktop!.openDownload(context, row.id, action === 'location');
    } else if (action === 'resume' && row.direction === 'download' && row.status === 'failed') {
      if (!row.attachmentRefId) throw new Error('请从原文件重新下载');
      await download({ attachmentRefId: row.attachmentRefId, displayName: row.fileName }, row.id);
    } else await controlTransfer(row, action);
    if (row.direction === 'upload' && action === 'resume') await refresh();
  } catch (cause) { fail(cause, '传输操作失败'); }
  finally { transferBusy.value = transferBusy.value.filter(id => id !== row.id); }
}
async function pauseAll() { await Promise.all(pendingTransfers.value.map(row => transferAction(row, 'pause'))); }
async function clearCompleted() { try { await clearCompletedTransfers(); } catch (cause) { fail(cause, '清理失败'); } }
async function openDownloads() {
  try { const message = await window.workforceDesktop?.openDownloads(); if (message) showToast('下载目录打开失败'); }
  catch (cause) { fail(cause, '下载目录打开失败'); }
}
onMounted(async () => {
  poll = window.setInterval(() => { void refreshTransfers().catch(() => undefined); }, 1200);
  document.addEventListener('click', closeMenu); document.addEventListener('keydown', escape);
  draftContext = await currentContext();
  try {
    const saved = draftContext ? await window.workforceDesktop!.readDraft(draftContext, 'drive-preferences') : JSON.parse(localStorage.getItem(preferenceKey) || 'null');
    if (saved && typeof saved === 'object') {
      const value = saved as { favorites?: string[]; recent?: Record<string, number> };
      favorites.value = Array.isArray(value.favorites) ? value.favorites.filter(id => typeof id === 'string') : [];
      recent.value = value.recent && typeof value.recent === 'object' ? value.recent : {};
    }
  } catch { /* 隐私模式不阻断文件浏览。 */ }
  await refresh();
});
onBeforeUnmount(() => { window.clearInterval(poll); document.removeEventListener('click', closeMenu); document.removeEventListener('keydown', escape); });
</script>

<template>
  <div class="dv-page">
    <aside v-if="sidebarOpen" class="dv-sidebar" aria-label="云空间导航">
      <div class="dv-side-title"><h2>云空间</h2><button class="dv-icon" title="收起目录" aria-label="收起目录" @click="sidebarOpen = false"><PanelLeftClose :size="16" /></button></div>
      <nav class="dv-categories"><button v-for="item in sections" :key="item.id" :class="{ active: section === item.id, separated: item.id === 'transfers' }" @click="navigate(null, item.id)"><component :is="item.icon" :size="17" :class="{ 'dv-folder-icon': item.id === 'files' }" /><span>{{ item.label }}</span><small v-if="item.id === 'transfers' && activeTransfers.length">{{ activeTransfers.length }}</small></button></nav>
      <div class="dv-tree"><h3>文件夹</h3><div v-for="item in tree" :key="String(item.folder.folderId)" class="dv-tree-row" :class="{ active: section === 'files' && currentFolderId === String(item.folder.folderId) }" :style="{ paddingLeft: `${Math.min(item.depth, 5) * 16}px` }"><button class="dv-tree-toggle" :disabled="!item.children" :aria-label="`${expanded.includes(String(item.folder.folderId)) ? '收起' : '展开'}${item.folder.folderName}`" :aria-expanded="item.children ? expanded.includes(String(item.folder.folderId)) : undefined" @click="toggleFolder(String(item.folder.folderId))"><ChevronDown v-if="expanded.includes(String(item.folder.folderId))" :size="13" /><ChevronRight v-else :size="13" /></button><button class="dv-tree-link" :title="item.folder.folderName" @click="navigate(String(item.folder.folderId))"><Folder :size="15" class="dv-folder-icon" /><span>{{ item.folder.folderName }}</span></button></div></div>
      <div v-if="quota" class="dv-storage"><span>存储空间</span><strong>{{ formatSize(quota.personalUsedBytes) }} / {{ formatSize(quota.personalQuotaBytes) }}</strong><progress :value="quotaPercent" max="100" aria-label="存储空间使用率" /></div>
    </aside>
    <main class="dv-main">
      <header class="dv-head"><button v-if="!sidebarOpen" class="dv-icon" title="展开目录" aria-label="展开目录" @click="sidebarOpen = true"><List :size="18" /></button><h1>{{ title }}</h1><span v-if="section !== 'transfers' && browser" class="dv-count">{{ count }} 项</span><span class="dv-spacer" /><template v-if="section === 'files'"><HubButton :disabled="loading" @click="showFolder = true">新建文件夹</HubButton><HubButton ref="uploadTrigger" variant="primary" :disabled="!canUpload || loading" :title="quota?.blockReason || undefined" @click="openUpload"><Upload :size="16" />上传文件</HubButton></template><HubButton v-if="section === 'transfers' && desktop" @click="openDownloads"><FolderOpen :size="16" />打开下载目录</HubButton></header>
      <template v-if="section !== 'transfers'">
        <nav class="dv-crumbs" aria-label="目录路径"><button class="dv-icon" :disabled="section === 'files' && !currentFolderId || loading" title="返回上级" aria-label="返回上级" @click="back"><ArrowLeft :size="16" /></button><button @click="navigate(null)">我的文件</button><template v-if="section === 'files'"><template v-for="crumb in browser?.breadcrumbs" :key="String(crumb.folderId)"><ChevronRight :size="14" /><button :aria-current="String(crumb.folderId) === currentFolderId ? 'page' : undefined" @click="navigate(String(crumb.folderId))">{{ crumb.folderName }}</button></template></template><template v-else><ChevronRight :size="14" /><span>{{ title }}</span></template><span class="dv-spacer" /><button class="dv-icon" :disabled="loading" title="刷新" aria-label="刷新" @click="refresh"><RefreshCw :size="16" :class="{ 'dv-spinning': loading }" /></button></nav>
        <div class="dv-toolbar">
          <template v-if="selectedFiles.length"><span class="dv-selected">已选 {{ selectedFiles.length }} 项</span><template v-if="section !== 'trash'"><HubButton size="sm" @click="downloadSelected"><Download :size="14" />下载</HubButton><HubButton size="sm" @click="moving = [...selectedFiles]; targetFolder = currentFolderId || ''">移动</HubButton><HubButton size="sm" @click="deleting = [...selectedFiles]">删除</HubButton></template><HubButton v-else size="sm" :disabled="saving" @click="batchAction('restore', selectedFiles)">恢复</HubButton><HubButton size="sm" variant="ghost" @click="selected = []">取消选择</HubButton></template>
          <template v-else><label class="dv-search"><Search :size="15" /><input v-model="keyword" aria-label="搜索文件或文件夹" placeholder="搜索文件或文件夹" /></label><select v-model="typeFilter" aria-label="文件类型"><option value="all">全部类型</option><option v-if="section === 'files'" value="folder">文件夹</option><option value="doc">文档</option><option value="image">图片</option><option value="other">其他文件</option></select><select v-model="sort" aria-label="排序方式"><option value="recent">最近更新</option><option value="name">名称排序</option><option value="size">大小排序</option></select></template>
          <span class="dv-spacer" /><div class="dv-view-switch"><button class="dv-icon" :class="{ active: layout === 'list' }" title="列表视图" aria-label="列表视图" :aria-pressed="layout === 'list'" @click="layout = 'list'"><List :size="18" /></button><button class="dv-icon" :class="{ active: layout === 'grid' }" title="网格视图" aria-label="网格视图" :aria-pressed="layout === 'grid'" @click="layout = 'grid'"><Grid2X2 :size="17" /></button><button class="dv-icon" title="文件详情" aria-label="文件详情" :disabled="selectedFiles.length !== 1" @click="inspect(selectedFiles[0]!)"><Info :size="16" /></button></div>
        </div>
        <div v-if="error" class="dv-error" role="alert">{{ error }}<HubButton size="sm" variant="ghost" @click="refresh">重试</HubButton></div>
        <div class="dv-files" :aria-busy="loading"><div v-if="loading && !browser" class="dv-state" role="status">正在加载…</div><template v-else>
          <div v-if="layout === 'list' && count" class="dv-table-head"><input type="checkbox" aria-label="全选文件" :checked="allSelected" :indeterminate="selectedFiles.length > 0 && !allSelected" :disabled="!files.length" @change="toggleAll" /><span>名称</span><span class="dv-col-owner">所有者</span><span class="dv-col-time">修改时间</span><span class="dv-col-size">大小</span><span class="dv-col-actions">操作</span></div>
          <div :class="layout === 'grid' ? 'dv-grid' : 'dv-list'">
            <div v-for="folder in folders" :key="`folder-${folder.folderId}`" class="dv-row dv-folder-row" :class="{ 'dv-tile': layout === 'grid' }"><span class="dv-check-space" /><button class="dv-name" @click="navigate(String(folder.folderId))"><Folder :size="26" class="dv-folder-icon" /><span><strong>{{ folder.folderName }}</strong><small>文件夹</small></span></button><span class="dv-col-owner">我</span><span class="dv-col-time">{{ timeText(folder.updatedAt) }}</span><span class="dv-col-size">—</span><span class="dv-col-actions" /></div>
            <div v-for="file in files" :key="String(file.attachmentRefId)" class="dv-row" :class="{ selected: selected.includes(String(file.attachmentRefId)), 'dv-tile': layout === 'grid' }"><input type="checkbox" :aria-label="`选择${file.displayName}`" :checked="selected.includes(String(file.attachmentRefId))" @change="toggleSelection(String(file.attachmentRefId))" /><button class="dv-name" @click="inspect(file)"><span class="dv-file-badge" :class="`dv-badge-${fileKind(file).tone}`">{{ fileKind(file).badge }}</span><span><strong>{{ file.displayName }}<Star v-if="favorites.includes(String(file.attachmentRefId))" :size="12" class="dv-star" /></strong><small>{{ fileKind(file).label }}</small></span></button><span class="dv-col-owner">{{ file.uploaderName || '我' }}</span><span class="dv-col-time">{{ timeText(file.updatedAt ?? file.createdAt) }}</span><span class="dv-col-size">{{ formatSize(file.fileSize) }}</span><span class="dv-col-actions"><button class="dv-icon" :aria-label="`${file.displayName}更多操作`" :title="`${file.displayName}更多操作`" @click.stop="openMenu(file, $event)"><MoreHorizontal :size="18" /></button></span></div>
          </div>
          <HubEmpty v-if="!count && !error" :title="query || typeFilter !== 'all' ? '无匹配文件' : section === 'trash' ? '回收站为空' : section === 'favorites' ? '暂无收藏' : section === 'recent' ? '暂无使用记录' : '暂无文件'" /><div v-if="count" class="dv-total">共 {{ count }} 项<span v-if="selectedFiles.length"> · 已选 {{ selectedFiles.length }} 项</span></div>
        </template></div>
        <button v-if="transferRecords.length" class="dv-transfer-summary" @click="navigate(null, 'transfers')"><ArrowLeftRight :size="17" /><span><strong>正在上传 {{ pendingTransfers.filter(row => row.direction === 'upload').length }} 项 · 正在下载 {{ pendingTransfers.filter(row => row.direction === 'download').length }} 项<template v-if="startingTransfers.length"> · 等待启动 {{ startingTransfers.length }} 项</template></strong><small v-if="pendingTransfers[0]">{{ pendingTransfers[0].fileName }} · {{ progress(pendingTransfers[0]) }}%</small><small v-else-if="startingTransfers.length">等待启动 {{ startingTransfers.length }} 项</small><small v-else>已完成 {{ transferRecords.filter(row => row.status === 'done').length }} 项</small></span><span class="dv-spacer" /><span class="dv-link">查看传输</span><ChevronRight :size="16" /></button>
      </template>
      <template v-else>
        <div class="dv-transfer-tabs" role="tablist" aria-label="传输类型"><button v-for="tab in ([{ id: 'all', label: '全部' }, { id: 'upload', label: '上传' }, { id: 'download', label: '下载' }] as const)" :key="tab.id" role="tab" :aria-selected="transferTab === tab.id" :class="{ active: transferTab === tab.id }" @click="transferTab = tab.id">{{ tab.label }} {{ transferRecords.filter(row => tab.id === 'all' || row.direction === tab.id).length }}</button></div>
        <div class="dv-transfer-toolbar"><span>进行中 {{ pendingTransfers.length }} 项<template v-if="startingTransfers.length"> · 等待启动 {{ startingTransfers.length }} 项</template></span><span class="dv-spacer" /><HubButton variant="ghost" size="sm" :disabled="!pendingTransfers.length" @click="pauseAll">全部暂停</HubButton><HubButton variant="ghost" size="sm" :disabled="!transferRecords.some(row => row.status === 'done' || row.status === 'cancelled')" @click="clearCompleted">清除已完成</HubButton></div>
        <div class="dv-transfer-list"><HubEmpty v-if="!visibleTransfers.length" title="暂无传输记录" /><article v-for="row in visibleTransfers" :key="row.id" class="dv-transfer-row"><span class="dv-file-badge dv-badge-blue"><FileText :size="20" /></span><div class="dv-transfer-body"><div class="dv-transfer-title"><strong>{{ row.fileName }}</strong><span :class="['dv-status', `dv-status-${row.status}`]">{{ statusLabel(row) }}</span></div><small>{{ row.direction === 'upload' ? '上传至 ' + (allFolders.find(folder => String(folder.folderId) === String(row.folderId))?.folderName || '我的文件') : row.savePath || '下载文件' }}</small><progress v-if="['pending', 'paused'].includes(row.status || '')" :class="{ paused: row.status === 'paused' }" :value="progress(row)" max="100" :aria-label="`${row.fileName}传输进度`" /><small v-if="row.status === 'pending' || row.status === 'paused'">{{ formatSize(row.received || 0) }} / {{ formatSize(row.fileSize) }} · {{ progress(row) }}%</small><small v-else-if="row.status === 'failed'" class="dv-failed">{{ row.error || '传输中断' }}</small><small v-else>{{ formatSize(row.fileSize) }}</small></div><div class="dv-transfer-actions"><template v-if="row.status === 'pending'"><button :disabled="transferBusy.includes(row.id)" @click="transferAction(row, 'pause')">暂停</button><button :disabled="transferBusy.includes(row.id)" @click="transferAction(row, 'cancel')">取消</button></template><template v-else-if="row.status === 'paused' || row.status === 'failed'"><button :disabled="transferBusy.includes(row.id) || isDownloadRetryPending(row.id)" @click="transferAction(row, 'resume')">{{ row.status === 'paused' ? '继续' : '重试' }}</button><button v-if="row.direction === 'upload' || row.status === 'paused'" :disabled="transferBusy.includes(row.id)" @click="transferAction(row, 'cancel')">取消</button></template><template v-else-if="row.status === 'done' && row.direction === 'download'"><button @click="transferAction(row, 'open')">打开文件</button><button @click="transferAction(row, 'location')">打开位置</button></template></div></article></div>
      </template>
    </main>
    <Teleport to="body"><div v-if="menu" class="dv-menu" role="menu" :style="{ left: `${menu.x}px`, top: `${menu.y}px` }" @click.stop><template v-if="section !== 'trash'"><button role="menuitem" @click="download(menu.file)"><Download :size="15" />下载</button><button role="menuitem" @click="favorite(menu.file)"><Star :size="15" />{{ favorites.includes(String(menu.file.attachmentRefId)) ? '取消收藏' : '收藏' }}</button><button role="menuitem" @click="moving = [menu.file]; targetFolder = currentFolderId || ''; closeMenu()"><Folder :size="15" />移动</button><button role="menuitem" @click="inspect(menu.file)"><Info :size="15" />详情</button><button role="menuitem" class="dv-danger" @click="deleting = [menu.file]; closeMenu()"><Trash2 :size="15" />删除</button></template><button v-else role="menuitem" @click="batchAction('restore', [menu.file]); closeMenu()"><RefreshCw :size="15" />恢复</button></div></Teleport>
    <HubDialog v-if="showUpload" title-id="dv-upload-title" @close="closeUpload">
      <form class="dv-form dv-upload-form" @submit.prevent="submitUpload" @keydown="trapUploadFocus">
        <header class="dv-upload-head">
          <div><h2 id="dv-upload-title">上传文件</h2><p class="dv-upload-path" :title="uploadFolderPath">上传至 {{ uploadFolderPath }}</p></div>
          <button class="dv-icon" type="button" aria-label="关闭上传" title="关闭上传" @click="closeUpload"><X :size="18" /></button>
        </header>
        <div class="dv-dropzone" :class="{ dragging: dragDepth > 0 }" @dragenter.prevent="dragDepth++" @dragover.prevent @dragleave.prevent="dragDepth = Math.max(0, dragDepth - 1)" @drop.prevent="onDropFiles">
          <span class="dv-upload-mark"><Upload :size="26" /></span>
          <strong>{{ dragDepth ? '松开即可添加文件' : '拖拽文件到此处' }}</strong>
          <HubButton ref="uploadChoose" type="button" @click="uploadInput?.click()">{{ uploadFiles.length ? '继续添加' : '选择文件' }}</HubButton>
          <input ref="uploadInput" class="dv-hidden" type="file" hidden multiple tabindex="-1" aria-label="选择上传文件" @change="onSelectFiles" />
        </div>
        <section v-if="uploadFiles.length" class="dv-upload-queue" aria-label="待上传文件">
          <div class="dv-upload-count"><span>已选择 {{ uploadFiles.length }} 个文件</span><span>{{ formatSize(uploadTotal) }}</span></div>
          <ul class="dv-upload-list">
            <li v-for="(file, index) in uploadFiles" :key="`${file.name}:${file.size}:${file.lastModified}`">
              <span class="dv-file-badge" :class="`dv-badge-${fileKind({ displayName: file.name, mimeType: file.type, attachmentRefId: '' }).tone}`"><FileText :size="18" /></span>
              <span class="dv-upload-file"><strong :title="file.name">{{ file.name }}</strong><small>{{ formatSize(file.size) }}</small></span>
              <button class="dv-icon" type="button" :aria-label="`移除${file.name}`" :title="`移除${file.name}`" @click="uploadFiles.splice(index, 1)"><X :size="16" /></button>
            </li>
          </ul>
        </section>
        <p v-if="uploadError" class="dv-upload-error" role="alert">{{ uploadError }}</p>
        <footer class="dv-form-actions dv-upload-footer"><HubButton type="button" @click="closeUpload">取消</HubButton><HubButton variant="primary" type="submit" :disabled="!uploadFiles.length || !!uploadError">开始上传<span v-if="uploadFiles.length">（{{ uploadFiles.length }}）</span></HubButton></footer>
      </form>
    </HubDialog>
    <HubDialog v-if="showFolder" :lock="saving" title-id="dv-folder-title" @close="showFolder = false"><form class="dv-form" @submit.prevent="submitFolder"><h2 id="dv-folder-title">新建文件夹</h2><label>名称<input v-model="folderName" autofocus maxlength="128" placeholder="文件夹名称" /></label><div class="dv-form-actions"><HubButton :disabled="saving" @click="showFolder = false">取消</HubButton><HubButton variant="primary" type="submit" :disabled="saving">{{ saving ? '创建中…' : '创建' }}</HubButton></div></form></HubDialog>
    <HubDialog v-if="moving.length" :lock="saving" title-id="dv-move-title" @close="moving = []"><form class="dv-form" @submit.prevent="batchAction('move', moving)"><h2 id="dv-move-title">移动 {{ moving.length }} 个文件</h2><label>目标文件夹<select v-model="targetFolder"><option value="">我的文件</option><option v-for="folder in allFolders" :key="String(folder.folderId)" :value="String(folder.folderId)">{{ folder.folderName }}</option></select></label><div class="dv-form-actions"><HubButton :disabled="saving" @click="moving = []">取消</HubButton><HubButton variant="primary" type="submit" :disabled="saving">{{ saving ? '移动中…' : '移动' }}</HubButton></div></form></HubDialog>
    <HubDialog v-if="deleting.length" :lock="saving" title-id="dv-delete-title" @close="deleting = []"><div class="dv-form"><h2 id="dv-delete-title">删除文件</h2><p>确定将{{ deleting.length === 1 ? `「${deleting[0]!.displayName}」` : `所选 ${deleting.length} 个文件` }}移入回收站？</p><div class="dv-form-actions"><HubButton :disabled="saving" @click="deleting = []">取消</HubButton><HubButton variant="danger" :disabled="saving" @click="batchAction('delete', deleting)">{{ saving ? '删除中…' : '删除' }}</HubButton></div></div></HubDialog>
    <HubDialog v-if="detail" title-id="dv-detail-title" @close="detail = null"><div class="dv-form"><h2 id="dv-detail-title">文件详情</h2><dl class="dv-detail"><dt>名称</dt><dd>{{ detail.displayName }}</dd><dt>类型</dt><dd>{{ fileKind(detail).label }}</dd><dt>大小</dt><dd>{{ formatSize(detail.fileSize) }}</dd><dt>所有者</dt><dd>{{ detail.uploaderName || '我' }}</dd><dt>修改时间</dt><dd>{{ timeText(detail.createdAt) }}</dd><dt>所在文件夹</dt><dd>{{ allFolders.find(folder => String(folder.folderId) === String(detail!.folderId))?.folderName || '我的文件' }}</dd></dl><div class="dv-form-actions"><HubButton @click="detail = null">关闭</HubButton><HubButton v-if="section !== 'trash'" @click="favorite(detail)"><Star :size="14" />{{ favorites.includes(String(detail.attachmentRefId)) ? '取消收藏' : '收藏' }}</HubButton><HubButton v-if="section !== 'trash'" variant="primary" @click="download(detail)">下载</HubButton></div></div></HubDialog>
    <HubToast :message="toastMessage" />
  </div>
</template>

<style scoped src="../styles/drive.css" />
