import { currentContext } from './localData';
import { uploadEmployeeFile } from '@/composables/useUpload';
import { ref } from 'vue';
import { useSessionStore } from '@/stores/session';
export interface UploadRecord {
  id: string; fileName: string; mimeType: string; fileSize: number; ownerType: string;
  ownerId?: string | number | null; folderId?: string | number | null; taskId?: string; conversationId?: string; status?: string; createdAt?: number;
}
export interface TransferRecord extends UploadRecord {
  direction: 'upload' | 'download';
  received?: number;
  error?: string;
  attachmentRefId?: string;
  retryCount?: number;
  completedAt?: number;
  savePath?: string;
}
export const transferRecords = ref<TransferRecord[]>([]);
export const DOWNLOAD_RETRY_TIMEOUT_MS = 15_000;
export const downloadRetryPending = ref<Record<string, number>>({});
const downloadRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
const downloadRetryOwners = new Map<string, symbol>();
const activeUploads = new Map<string, AbortController>();
const uploadFiles = new Map<string, File>();
const cancelling = new Set<string>();
let account = '';
let accountVersion = 0;
let scopeAttempt = 0;
let accountAttempt = 0;
let refreshOrder = 0;
let appliedRefreshOrder = 0;
let accountUser: unknown;
const clearedTransferMarks = new Map<string, number>();
const transferKey = (direction: TransferRecord['direction'], id: string) => `${direction}\n${id}`;
function updateDownloadRetry(id: string, expiresAt: number | null) {
  const next = { ...downloadRetryPending.value };
  if (expiresAt === null) delete next[id]; else next[id] = expiresAt;
  downloadRetryPending.value = next;
}
export function isDownloadRetryPending(id: string) {
  return (downloadRetryPending.value[id] ?? 0) > Date.now();
}
function scheduleDownloadRetry(id: string, expiresAt: number, token: symbol) {
  const previous = downloadRetryTimers.get(id);
  if (previous) clearTimeout(previous);
  const timer = setTimeout(() => {
    if (downloadRetryPending.value[id] !== expiresAt || downloadRetryOwners.get(id) !== token) return;
    cancelDownloadRetry(id, token);
  }, Math.max(1, expiresAt - Date.now()));
  downloadRetryTimers.set(id, timer);
}
export function startDownloadRetry(id: string) {
  if (isDownloadRetryPending(id)) return null;
  const token = Symbol(id);
  downloadRetryOwners.set(id, token);
  const expiresAt = Date.now() + DOWNLOAD_RETRY_TIMEOUT_MS;
  updateDownloadRetry(id, expiresAt);
  scheduleDownloadRetry(id, expiresAt, token);
  return token;
}
export function beginDownloadRetry(id: string) {
  return startDownloadRetry(id) !== null;
}
export function refreshDownloadRetry(id: string, token?: symbol) {
  if (token && downloadRetryOwners.get(id) !== token) return;
  if (!downloadRetryPending.value[id]) return;
  const owner = downloadRetryOwners.get(id);
  if (!owner) return;
  const expiresAt = Date.now() + DOWNLOAD_RETRY_TIMEOUT_MS;
  updateDownloadRetry(id, expiresAt);
  scheduleDownloadRetry(id, expiresAt, owner);
}
export function cancelDownloadRetry(id: string, token?: symbol) {
  if (token && downloadRetryOwners.get(id) !== token) return;
  const timer = downloadRetryTimers.get(id);
  if (timer) clearTimeout(timer);
  downloadRetryTimers.delete(id);
  downloadRetryOwners.delete(id);
  if (id in downloadRetryPending.value) updateDownloadRetry(id, null);
}
async function readTransferContext(): Promise<{ context: string | null; failed: boolean }> {
  if (typeof window === 'undefined' || typeof window.workforceDesktop?.cacheContext !== 'function') return { context: null, failed: false };
  try {
    return { context: await window.workforceDesktop!.cacheContext!() ?? null, failed: false };
  } catch {
    return { context: null, failed: true };
  }
}
const scopeContextFailed = Symbol('scope-context-failed');
const scopeContextChanged = Symbol('scope-context-changed');
async function manualTransferScope(): Promise<string | null | typeof scopeContextFailed | typeof scopeContextChanged> {
  const version = accountVersion;
  const startAccount = account;
  const desktopBridge = typeof window !== 'undefined' && typeof window.workforceDesktop?.cacheContext === 'function';
  const attempt = scopeAttempt + 1;
  const session = useSessionStore();
  const startUser = session.user;
  const startUserId = startUser?.userId;
  const scope = await transferScope();
  if (scope === scopeContextFailed) return scopeContextFailed;
  const currentUser = session.user;
  if (currentUser?.userId !== startUserId || currentUser !== startUser) return scopeContextChanged;
  if (accountAttempt > attempt && startUser !== accountUser) return scopeContextChanged;
  if (desktopBridge && (!scope || scope !== account)) return scopeContextChanged;
  if (account === startAccount && (accountVersion !== version || (desktopBridge && scope !== startAccount))) return scopeContextChanged;
  return scope;
}
async function transferScope(skipTransientFailure = false): Promise<string | null | typeof scopeContextFailed> {
  const attempt = ++scopeAttempt;
  const result = await readTransferContext();
  if (result.failed) return skipTransientFailure ? null : scopeContextFailed;
  const context = result.context;
  const key = context ?? String(useSessionStore().user?.userId ?? '');
  if (account !== key) {
    if (attempt < accountAttempt) return null;
    accountAttempt = attempt;
    accountVersion += 1;
    try { accountUser = useSessionStore().user; } catch { accountUser = undefined; }
    for (const controller of activeUploads.values()) controller.abort();
    activeUploads.clear(); uploadFiles.clear(); transferRecords.value = []; account = key;
    for (const timer of downloadRetryTimers.values()) clearTimeout(timer);
    downloadRetryTimers.clear(); downloadRetryOwners.clear(); downloadRetryPending.value = {};
    clearedTransferMarks.clear();
  }
  return context;
}
export async function refreshTransfers() {
  const order = ++refreshOrder;
  const ownersAtStart = new Map(downloadRetryOwners);
  const context = await transferScope(true);
  if (!context || context === scopeContextFailed) return;
  const version = accountVersion;
  const [saved, downloads] = await Promise.all([window.workforceDesktop!.uploads(context), window.workforceDesktop?.downloads?.(context) ?? []]);
  if (order <= appliedRefreshOrder) return;
  if (context !== account || version !== accountVersion) return;
  if (await currentContext() !== context || context !== account || version !== accountVersion || order <= appliedRefreshOrder) return;
  const local = transferRecords.value.filter(row => row.direction === 'upload');
  const isCleared = (direction: TransferRecord['direction'], id: string) => {
    const clearedAt = clearedTransferMarks.get(transferKey(direction, id));
    return clearedAt !== undefined && clearedAt > order;
  };
  const visibleSaved = saved.filter(row => !isCleared('upload', row.id));
  const visibleDownloads = downloads.filter(row => !isCleared(row.direction ?? 'download', row.id));
  transferRecords.value = [...visibleSaved.map(row => local.find(item => item.id === row.id) ?? { ...row, direction: 'upload' as const, status: row.status === 'pending' ? 'paused' : row.status }), ...local.filter(row => activeUploads.has(row.id) && !visibleSaved.some(item => item.id === row.id)), ...visibleDownloads];
  appliedRefreshOrder = order;
  for (const [key, marked] of clearedTransferMarks) if (marked <= appliedRefreshOrder) clearedTransferMarks.delete(key);
  for (const row of visibleDownloads) if (row.status !== 'failed') { const owner = ownersAtStart.get(row.id); if (owner) cancelDownloadRetry(row.id, owner); }
}
function uploadGuard() {
  let user: unknown;
  try { user = useSessionStore().user; } catch { user = undefined; }
  return { version: accountVersion, user, context: account };
}
function sessionUnchanged(guard: { version: number; user: unknown; context: string | null }) {
  let user: unknown;
  try { user = useSessionStore().user; } catch { user = undefined; }
  // 登录实例失效时必须与任务归属一并比较上下文，避免同账号重登后旧读取覆盖新会话。
  if (guard.version !== accountVersion || guard.context !== account) return false;
  // 有上下文时以生效上下文作为归属依据；无上下文模式（既有单元测试替身）以登录实例或 userId 为准。
  return guard.context ? guard.context === account : guard.user === user || (guard.user as { userId?: string } | undefined)?.userId === (user as { userId?: string } | undefined)?.userId;
}
async function runUpload(record: TransferRecord, file: File, stage: boolean, guard?: { version: number; user: unknown; context: string | null }) {
  const controller = new AbortController();
  activeUploads.set(record.id, controller); uploadFiles.set(record.id, file);
  record.status = 'pending'; record.received = 0; record.error = '';
  try {
    const result = await uploadEmployeeFile({ file, ownerType: record.ownerType, ownerId: record.ownerId, folderId: record.folderId, transferId: record.id, taskId: record.taskId, conversationId: record.conversationId, stage, signal: controller.signal, onProgress: bytes => { record.received = bytes; } });
    if (guard && !sessionUnchanged(guard)) {
      controller.abort();
      record.status = 'paused'; record.received = 0; record.error = '';
      uploadFiles.delete(record.id);
      return undefined;
    }
    record.status = 'done'; record.received = file.size;
    uploadFiles.delete(record.id);
    return result;
  } catch (error) {
    record.status = cancelling.has(record.id) ? 'cancelled' : controller.signal.aborted ? 'paused' : 'failed';
    record.error = controller.signal.aborted ? '' : error instanceof Error ? error.message : '上传失败';
    if (!controller.signal.aborted) throw error;
  } finally {
    activeUploads.delete(record.id);
    if (cancelling.delete(record.id) && record.status !== 'done') {
      await discardUpload(record.id); uploadFiles.delete(record.id);
      transferRecords.value = transferRecords.value.filter(row => row.id !== record.id);
    }
  }
}
export async function startDriveUpload(file: File, folderId: string | null) {
  const scope = await manualTransferScope();
  if (scope === scopeContextFailed) throw new Error('登录状态读取失败，请稍后重试');
  if (scope === scopeContextChanged) throw new Error('登录状态已变化，请稍后重试');
  const record: TransferRecord = { id: crypto.randomUUID(), fileName: file.name, mimeType: file.type, fileSize: file.size, ownerType: 'PERSONAL_FILE', folderId, createdAt: Date.now(), direction: 'upload', status: 'pending' };
  transferRecords.value.unshift(record);
  return runUpload(transferRecords.value[0], file, true);
}
export async function controlTransfer(record: TransferRecord, action: 'pause' | 'resume' | 'cancel') {
  // 首次 await 之前捕获发起时的登录实例与上下文，跨异步边界后据此确认归属。
  const guard = uploadGuard();
  const context = await manualTransferScope();
  if (context === scopeContextFailed) throw new Error(record.direction === 'download' ? '下载记录不可用' : '登录状态读取失败，请稍后重试');
  if (context === scopeContextChanged) throw new Error(record.direction === 'download' ? '下载记录不可用' : '登录状态已变化，请稍后重试');
  if (record.direction === 'download') {
    if (!context) throw new Error('下载记录不可用');
    await window.workforceDesktop!.controlDownload(context, record.id, action);
    await refreshTransfers(); return;
  }
  if (action === 'pause') activeUploads.get(record.id)?.abort();
  else if (action === 'cancel') {
    // 等待上传退出后再丢弃暂存，避免状态回写重新生成已删除的记录。
    const controller = activeUploads.get(record.id);
    if (controller) { cancelling.add(record.id); controller.abort(); return; }
    await discardUpload(record.id); uploadFiles.delete(record.id);
    transferRecords.value = transferRecords.value.filter(row => row.id !== record.id);
  } else {
    if (activeUploads.has(record.id)) return;
    const file = uploadFiles.get(record.id);
    if (file) return runUpload(record, file, true, guard);
    return retryUpload(record.id, guard);
  }
}
export async function clearCompletedTransfers() {
  const targets = transferRecords.value.filter(row => row.status === 'done' || row.status === 'cancelled').map(row => ({ id: row.id, direction: row.direction }));
  const version = accountVersion;
  const startAccount = account;
  const desktopBridge = typeof window !== 'undefined' && typeof window.workforceDesktop?.cacheContext === 'function';
  let context: string | null = null;
  if (desktopBridge) {
    const attempt = ++scopeAttempt;
    try { context = await currentContext(); } catch { return; }
    if (attempt < accountAttempt || version !== accountVersion || !context || context !== startAccount) return;
  } else {
    const scoped = await transferScope();
    if (scoped === scopeContextFailed || version !== accountVersion) return;
    context = scoped;
  }
  let failure: unknown = null;
  let failed = false;
  for (const target of targets) {
    if (version !== accountVersion || (context && context !== account)) break;
    const current = transferRecords.value.find(row => row.id === target.id && row.direction === target.direction);
    if (!current || (current.status !== 'done' && current.status !== 'cancelled')) continue;
    try {
      if (context) {
        if (target.direction === 'upload') await window.workforceDesktop!.discardUpload(context, target.id);
        else await window.workforceDesktop!.discardDownload(context, target.id);
      }
    } catch (error) {
      if (!failed) { failure = error; failed = true; }
      continue;
    }
    if (version !== accountVersion || (context && context !== account)) break;
    clearedTransferMarks.set(transferKey(target.direction, target.id), ++refreshOrder);
    transferRecords.value = transferRecords.value.filter(row => !(row.id === target.id && row.direction === target.direction && (row.status === 'done' || row.status === 'cancelled')));
  }
  if (failed) throw failure;
}
export async function uploads() { const context = await currentContext(); return context ? window.workforceDesktop!.uploads(context) : []; }
export async function retryUpload(id: string, outerGuard?: { version: number; user: unknown; context: string | null }) {
  const guard = outerGuard ?? uploadGuard();
  let context: string | null = null;
  try { context = await currentContext(); } catch { return undefined; }
  if (!context || !sessionUnchanged(guard)) return undefined;
  let record;
  try { record = await window.workforceDesktop!.readUpload(context, id); } catch { return undefined; }
  if (!sessionUnchanged(guard)) return undefined;
  const file = new File([new Uint8Array(record.bytes)], record.fileName, { type: record.mimeType });
  const visible = transferRecords.value.find(row => row.id === id);
  if (visible) return runUpload(visible, file, false, guard);
  const result = await uploadEmployeeFile({ file, ownerType: record.ownerType, ownerId: record.ownerId, folderId: record.folderId, transferId: id, taskId: record.taskId, conversationId: record.conversationId });
  if (!sessionUnchanged(guard)) return undefined;
  return result;
}
export async function discardUpload(id: string) { const context = await currentContext(); if (context) await window.workforceDesktop!.discardUpload(context, id); }
