<script setup lang="ts">
/**
 * 设置：对齐画布「员工端-设置-桌面端1280」。
 * 左侧二级导航（通用/消息通知/存储/关于）+ 右侧分组表单。
 */
import { computed, onMounted, ref } from 'vue';
import { useSessionStore } from '@/stores/session';
import HubToast from '@/components/base/HubToast.vue';
import HubDialog from '@/components/base/HubDialog.vue';
import brandIcon from '@/assets/brand/workforce.png';
import { useToast } from '@/composables/useToast';
import { preferences, savePreferences, chooseDownloadDirectory, type LocalPreferences } from '@/services/preferences';
import { pendingOperations, syncPending, discardOperation, readTodoConflict, resolveTodoConflict, type TodoConflict, type SyncOperation } from '@/services/sync';
import type { PersonalTodoResponse } from '@/api/types';
import { currentContext } from '@/services/localData';
import { uploads, retryUpload, discardUpload, type UploadRecord } from '@/services/transfers';
import { useImStore } from '@/stores/im';

const session = useSessionStore();
const { message: toastMessage, show: showToast } = useToast();
const section = ref<'general' | 'notifications' | 'storage' | 'about'>('general');
const saving = ref(false);
const desktop = Boolean(window.workforceDesktop);
const serverAddress = ref(preferences.serverUrl);
const operations = ref<SyncOperation[]>([]);
const uploadRecords = ref<UploadRecord[]>([]);
const discardingOperation = ref<SyncOperation | null>(null);
const discardingUpload = ref<UploadRecord | null>(null);
const conflict = ref<TodoConflict | null>(null);
const mergeDraft = ref<PersonalTodoResponse | null>(null);
const conflictFields = [
  { key: 'title', label: '名称' }, { key: 'category', label: '分类' }, { key: 'status', label: '状态' },
  { key: 'startAt', label: '开始时间' }, { key: 'dueAt', label: '截止时间' }, { key: 'allDay', label: '全天' },
  { key: 'reminderMinutes', label: '提前提醒（分钟）' }, { key: 'note', label: '备注' },
] as const;
const localDelete = computed(() => conflict.value?.operations.at(-1)?.method === 'DELETE');
function conflictValue(value: unknown) {
  if (value == null || value === '') return '—';
  if (typeof value === 'boolean') return value ? '是' : '否';
  return ({ PENDING: '未完成', DONE: '已完成', TASK: '任务', MEETING: '会议', REMINDER: '提醒', APPROVAL: '审批' } as Record<string, string>)[String(value)] ?? String(value).replace('T', ' ');
}
async function compareOperation(operation: SyncOperation) {
  saving.value = true;
  try {
    conflict.value = await readTodoConflict(operation.id);
    mergeDraft.value = { ...conflict.value.local };
  } catch (error) { showToast(error instanceof Error ? error.message : '版本加载失败'); }
  finally { saving.value = false; }
}
function copyRemoteField(key: typeof conflictFields[number]['key']) {
  if (mergeDraft.value && conflict.value?.remote) Object.assign(mergeDraft.value, { [key]: conflict.value.remote[key] });
}
async function resolveConflict(choice: 'local' | 'remote' | 'merge') {
  if (!conflict.value || saving.value) return;
  saving.value = true;
  try {
    await resolveTodoConflict(conflict.value, choice, mergeDraft.value ?? undefined);
    conflict.value = null; mergeDraft.value = null;
    await refreshOperations(); await refreshStorage(); showToast('冲突已处理');
  } catch (error) { showToast(error instanceof Error ? error.message : '冲突处理失败'); }
  finally { saving.value = false; }
}
async function confirmDiscard() {
  saving.value = true;
  try {
    if (discardingOperation.value) await discardOperation(discardingOperation.value.id);
    if (discardingUpload.value) await discardUpload(discardingUpload.value.id);
    discardingOperation.value = null; discardingUpload.value = null;
    await refreshOperations(); await refreshUploads(); await refreshStorage();
  } catch { showToast('操作失败'); }
  finally { saving.value = false; }
}
async function refreshUploads() { uploadRecords.value = await uploads(); }
async function resumeUpload(id: string) {
  saving.value = true;
  try { const result = await retryUpload(id); if (!result) { showToast('登录状态已变化，请稍后重试'); return; } if (result.message) useImStore().upsertMessage(result.message); if (result.profile) session.profile = result.profile; showToast('上传已完成'); }
  catch (error) { showToast(error instanceof Error ? error.message : '上传失败'); }
  finally { saving.value = false; await refreshUploads(); await refreshStorage(); }
}
const storage = ref<Awaited<ReturnType<WorkforceDesktopBridge['storageStats']>> | null>(null);
const clearingCache = ref(false);
async function refreshStorage() { if (window.workforceDesktop) storage.value = await window.workforceDesktop.storageStats(await currentContext()); }
function formatBytes(bytes: number) { return bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`; }
async function clearLocalCache() {
  const context = await currentContext(); if (!context) return;
  saving.value = true;
  try { await window.workforceDesktop!.clearCache(context); await refreshStorage(); clearingCache.value = false; showToast('缓存已清理'); }
  catch { showToast('缓存清理失败'); }
  finally { saving.value = false; }
}
async function exportLogs() {
  try { if (await window.workforceDesktop?.exportDiagnostics()) showToast('日志已导出'); }
  catch { showToast('日志导出失败'); }
}
async function openDownloads() {
  try { const error = await window.workforceDesktop?.openDownloads(); if (error) showToast('下载目录打开失败'); }
  catch { showToast('下载目录打开失败'); }
}
async function refreshOperations() { operations.value = await pendingOperations(); }
async function syncNow() { await syncPending(); await refreshOperations(); }
function operationLabel(operation: SyncOperation) {
  const value = operation.snapshot as { title?: string; contentText?: string } | undefined;
  return value?.title || value?.contentText || '待同步操作';
}

const SECTIONS = [
  { id: 'general', label: '通用' },
  { id: 'notifications', label: '消息通知' },
  { id: 'storage', label: '存储' },
  { id: 'about', label: '关于' },
] as const;

onMounted(() => {
  /* 隐私模式不阻断 */
  if (!session.profile) void session.ensureOrgProfile();
  void refreshOperations();
  void refreshStorage();
  void refreshUploads();
});

const title = computed(() => SECTIONS.find((s) => s.id === section.value)?.label ?? '通用');
const subtitle = computed(() => ({
  general: '管理桌面端外观、通知与本机使用偏好',
  notifications: '设置新消息提醒、声音和内容预览',
  storage: '查看本机数据占用，按需清理临时文件',
  about: '应用版本、服务支持与许可信息',
}[section.value] ?? ''));

async function save(patch: Partial<LocalPreferences>) {
  if (saving.value) return;
  saving.value = true;
  try { await savePreferences(patch); return true; }
  catch (error) { /* 隐私模式不阻断 */ showToast(error instanceof Error ? error.message : '设置保存失败'); return false; }
  finally { saving.value = false; }
}
async function selectDirectory() {
  saving.value = true;
  try { await chooseDownloadDirectory(); }
  catch { showToast('下载目录设置失败'); }
  finally { saving.value = false; }
}
</script>

<template>
  <div class="st-page">
    <aside class="st-sidebar">
      <h1>设置</h1>
      <nav>
        <button
          v-for="s in SECTIONS" :key="s.id" type="button"
          :class="{ active: section === s.id }" @click="section = s.id"
        >{{ s.label }}</button>
      </nav>
    </aside>
    <main class="st-main">
      <header class="st-head"><h2>{{ title }}</h2><p>{{ subtitle }}</p></header>

      <template v-if="section === 'general'">
        <section v-if="operations.length" class="st-card">
          <h3>待同步 {{ operations.length }}</h3>
          <div v-for="operation in operations" :key="operation.id" class="st-row"><div class="st-copy"><strong>{{ operationLabel(operation) }}</strong><small>{{ operation.error || '等待同步' }}</small></div><button v-if="['conflict', 'error'].includes(operation.state || '') && /^\/api\/employee\/personal-todos\/\d+/.test(operation.path)" class="st-btn" :disabled="saving" @click="compareOperation(operation)">处理冲突</button><button class="st-btn" :disabled="saving" @click="discardingOperation = operation">放弃本次修改</button></div>
          <button class="st-btn" @click="syncNow">立即同步</button>
        </section>
        <section class="st-card">
          <h3>服务连接</h3>
          <form class="st-row" @submit.prevent="save({ serverUrl: serverAddress }).then(saved => { if (saved) showToast('重启应用后生效'); })">
            <label class="st-copy" for="server-address"><strong>服务器地址</strong></label>
            <input id="server-address" v-model="serverAddress" class="st-select" type="url" required :disabled="saving || !desktop" />
            <button class="st-btn" :disabled="saving || !desktop">保存</button>
          </form>
        </section>
        <section class="st-card">
          <h3>外观</h3>
          <div class="st-row">
            <div class="st-copy"><strong>外观主题</strong><small>选择浅色、深色或跟随系统</small></div>
            <div class="st-seg">
              <button v-for="t in ['system', 'light', 'dark'] as const" :key="t" type="button" :class="{ active: preferences.theme === t }" :disabled="saving" @click="save({ theme: t })">
                {{ t === 'system' ? '跟随系统' : t === 'light' ? '浅色' : '深色' }}
              </button>
            </div>
          </div>
        </section>
        <section class="st-card">
          <h3>桌面端</h3>
          <div class="st-row">
            <div class="st-copy"><strong>开机时启动</strong><small>登录系统后自动打开 workforce</small></div>
            <span v-if="!preferences.canLaunchAtLogin" class="st-status">仅安装版可设置</span>
            <button type="button" class="st-toggle" :class="{ on: preferences.launchAtLogin }" role="switch" :aria-checked="preferences.launchAtLogin" aria-label="开机时启动" :disabled="saving || !preferences.canLaunchAtLogin" @click="save({ launchAtLogin: !preferences.launchAtLogin })"><i /></button>
          </div>
          <div class="st-row">
            <div class="st-copy"><strong>关闭窗口时</strong><small>选择关闭窗口后的应用行为</small></div>
            <select class="st-select" aria-label="关闭窗口时" :value="preferences.closeBehavior" :disabled="saving || !desktop" @change="save({ closeBehavior: ($event.target as HTMLSelectElement).value as LocalPreferences['closeBehavior'] })"><option value="quit">退出应用</option><option value="background">后台运行</option></select>
          </div>
          <div class="st-row">
            <div class="st-copy"><strong>窗口状态</strong></div><span class="st-status">{{ desktop ? '自动保存位置、大小与最大化状态' : '由浏览器管理' }}</span>
          </div>
        </section>
      </template>

      <template v-else-if="section === 'notifications'">
        <section class="st-card">
          <h3>消息通知</h3>
          <div class="st-row">
            <div class="st-copy"><strong>桌面通知</strong><small>收到新消息时在桌面显示提醒</small></div>
            <span v-if="!desktop || !preferences.notificationsSupported" class="st-status">当前环境不支持</span>
            <button type="button" class="st-toggle" :class="{ on: preferences.desktopNotifications }" role="switch" :aria-checked="preferences.desktopNotifications" aria-label="桌面通知" :disabled="saving || !desktop || !preferences.notificationsSupported" @click="save({ desktopNotifications: !preferences.desktopNotifications })"><i /></button>
          </div>
          <div class="st-row">
            <div class="st-copy"><strong>通知声音</strong><small>新消息提醒时播放提示音</small></div>
            <button type="button" class="st-toggle" :class="{ on: preferences.notificationSound }" role="switch" :aria-checked="preferences.notificationSound" aria-label="通知声音" :disabled="saving || !desktop || !preferences.desktopNotifications" @click="save({ notificationSound: !preferences.notificationSound })"><i /></button>
          </div>
          <div class="st-row">
            <div class="st-copy"><strong>显示消息预览</strong><small>关闭后仅提示收到新消息，不展示正文</small></div>
            <button type="button" class="st-toggle" :class="{ on: preferences.messagePreview }" role="switch" :aria-checked="preferences.messagePreview" aria-label="显示消息预览" :disabled="saving || !desktop || !preferences.desktopNotifications" @click="save({ messagePreview: !preferences.messagePreview })"><i /></button>
          </div>
        </section>
        <section class="st-card">
          <h3>免打扰</h3>
          <div class="st-row">
            <div class="st-copy"><strong>免打扰时段</strong><small>仅暂停本机提醒，不影响消息接收</small></div>
            <button type="button" class="st-toggle" :class="{ on: preferences.dndEnabled }" role="switch" :aria-checked="preferences.dndEnabled" aria-label="免打扰时段" :disabled="saving || !desktop" @click="save({ dndEnabled: !preferences.dndEnabled })"><i /></button>
          </div>
          <div v-if="preferences.dndEnabled" class="st-row st-time-range">
            <label>开始时间<input type="time" aria-label="免打扰开始时间" :value="preferences.dndStart" :disabled="saving" @change="save({ dndStart: ($event.target as HTMLInputElement).value })" /></label>
            <label>结束时间<input type="time" aria-label="免打扰结束时间" :value="preferences.dndEnd" :disabled="saving" @change="save({ dndEnd: ($event.target as HTMLInputElement).value })" /></label>
          </div>
        </section>
      </template>

      <template v-else-if="section === 'storage'">
        <section v-if="uploadRecords.length" class="st-card"><h3>文件传输</h3><div v-for="upload in uploadRecords" :key="upload.id" class="st-row"><div class="st-copy"><strong>{{ upload.fileName }}</strong><small>{{ upload.status === 'done' ? '已上传' : upload.status === 'failed' ? '上传失败' : '待上传' }} · {{ formatBytes(upload.fileSize) }}</small></div><button v-if="upload.status !== 'done'" class="st-btn" :disabled="saving" @click="resumeUpload(upload.id)">重试</button><button class="st-btn" :disabled="saving" @click="discardingUpload = upload">{{ upload.status === 'done' ? '移除记录' : '取消上传' }}</button></div></section>
        <section class="st-card">
          <h3>默认存储位置</h3>
          <div class="st-row">
            <div class="st-copy"><strong>下载文件保存到</strong><small>仅影响本机下载目录，不改变云端文件位置</small></div>
            <span class="st-path" :title="preferences.downloadDirectory">{{ desktop ? preferences.downloadDirectory : '由浏览器管理' }}</span>
            <button type="button" class="st-btn" :disabled="saving || !desktop" @click="selectDirectory">更改位置</button>
          </div>
        </section>
        <section class="st-card">
          <h3>本机数据</h3>
          <div class="st-row">
            <div class="st-copy"><strong class="st-big">{{ storage ? formatBytes(storage.databaseBytes + storage.mediaBytes + storage.logBytes + storage.transferBytes) : '—' }}</strong><small v-if="storage">数据库 {{ formatBytes(storage.databaseBytes) }} · 图片 {{ formatBytes(storage.mediaBytes) }} · 日志 {{ formatBytes(storage.logBytes) }} · 待上传 {{ formatBytes(storage.transferBytes) }}</small><small v-if="storage?.recovered">本地数据库异常，原文件已保留</small></div>
            <button type="button" class="st-btn" :disabled="!desktop" @click="openDownloads">管理文件</button>
          </div>
        </section>
        <section class="st-card">
          <h3>临时文件</h3>
          <div class="st-row">
            <div class="st-copy"><strong>清理临时文件</strong><small>不会删除离线消息或已保存的业务文件</small></div>
            <button type="button" class="st-btn" :disabled="saving || !desktop" @click="clearingCache = true">清理</button>
          </div>
          <div v-if="clearingCache" class="st-row"><div class="st-copy"><strong>清理查询与图片缓存？</strong><small>保留消息、草稿、待同步操作和下载文件</small></div><button class="st-btn" :disabled="saving" @click="clearingCache = false">取消</button><button class="st-btn" :disabled="saving" @click="clearLocalCache">确认清理</button></div>
        </section>
        <section class="st-card"><h3>诊断日志</h3><div class="st-row"><div class="st-copy"><strong>本机日志</strong><small>{{ storage ? formatBytes(storage.logBytes) : '—' }}</small></div><button class="st-btn" :disabled="!desktop" @click="exportLogs">导出日志</button></div>
        </section>
      </template>

      <template v-else>
        <section class="st-card st-about">
          <img class="st-logo" :src="brandIcon" alt="" width="48" height="48" />
          <h3>workforce</h3>
          <small>版本 0.1.0 · 私有化部署</small>
          <p>面向组织协作、审批与知识服务的工作平台</p>
          <div class="st-links">
            <button type="button" @click="showToast('用户协议即将上线')">用户协议</button>
            <button type="button" @click="showToast('隐私政策即将上线')">隐私政策</button>
          </div>
        </section>
        <section class="st-card">
          <h3>支持</h3>
          <div class="st-row">
            <div class="st-copy"><strong>问题反馈</strong><small>反馈使用中遇到的问题，不包含消息正文</small></div>
            <button type="button" class="st-link" @click="showToast('问题反馈即将上线')">›</button>
          </div>
        </section>
      </template>
    </main>
    <HubDialog v-if="discardingOperation || discardingUpload" :lock="saving" title-id="st-discard-title" @close="discardingOperation = null; discardingUpload = null"><section class="st-card"><h3 id="st-discard-title">{{ discardingOperation ? '放弃未同步修改？' : discardingUpload?.status === 'done' ? '移除上传记录？' : '取消上传并删除本机暂存？' }}</h3><div class="st-row"><button class="st-btn" :disabled="saving" @click="discardingOperation = null; discardingUpload = null">取消</button><button class="st-btn" :disabled="saving" @click="confirmDiscard">确认</button></div></section></HubDialog>
    <HubDialog v-if="conflict && mergeDraft" :lock="saving" @close="conflict = null; mergeDraft = null">
      <div class="st-conflict">
        <h2>处理待办冲突</h2>
        <p>待处理修改 {{ conflict.operations.length }}<span v-if="!conflict.remote"> · 服务端已删除</span><span v-if="localDelete"> · 本地待删除</span></p>
        <table><thead><tr><th>字段</th><th>本地版本</th><th>服务端版本</th><th v-if="conflict.remote && !localDelete">合并</th></tr></thead><tbody><tr v-for="field in conflictFields" :key="field.key"><th>{{ field.label }}</th><td>{{ conflictValue(conflict.local[field.key]) }}</td><td>{{ conflictValue(conflict.remote?.[field.key]) }}</td><td v-if="conflict.remote && !localDelete"><button class="st-btn" :disabled="saving" :aria-label="`采用服务端${field.label}`" @click="copyRemoteField(field.key)">采用服务端</button></td></tr></tbody></table>
        <form v-if="!localDelete" class="st-merge-form" @submit.prevent="resolveConflict('merge')">
          <h3>合并结果</h3>
          <label>名称<input v-model="mergeDraft.title" required maxlength="200" :disabled="saving" /></label>
          <label>分类<select v-model="mergeDraft.category" :disabled="saving"><option value="TASK">任务</option><option value="MEETING">会议</option><option value="REMINDER">提醒</option><option value="APPROVAL">审批</option></select></label>
          <label>状态<select v-model="mergeDraft.status" :disabled="saving"><option value="PENDING">未完成</option><option value="DONE">已完成</option></select></label>
          <label>开始时间<input v-model="mergeDraft.startAt" type="datetime-local" :disabled="saving" /></label>
          <label>截止时间<input v-model="mergeDraft.dueAt" type="datetime-local" :disabled="saving" /></label>
          <label>提前提醒（分钟）<input v-model.number="mergeDraft.reminderMinutes" type="number" min="0" :disabled="saving" /></label>
          <label class="st-merge-check"><input v-model="mergeDraft.allDay" type="checkbox" :disabled="saving" />全天</label>
          <label class="st-merge-note">备注<textarea v-model="mergeDraft.note" :disabled="saving" /></label>
          <button class="st-btn" :disabled="saving">保存合并并同步</button>
        </form>
        <div class="st-conflict-actions"><button class="st-btn" :disabled="saving" @click="compareOperation(conflict.operation)">重新加载版本</button><button class="st-btn" :disabled="saving" @click="resolveConflict('remote')">采用服务端</button><button class="st-btn" :disabled="saving" @click="resolveConflict('local')">{{ localDelete ? '确认本地删除' : conflict.remote ? '保留本地' : '保留本地并新建' }}</button></div>
      </div>
    </HubDialog>
    <HubToast :message="toastMessage" />
  </div>
</template>

<style scoped src="../styles/settings.css" />
