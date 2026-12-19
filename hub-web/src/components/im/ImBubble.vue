<script setup lang="ts">
/**
 * ImBubble：消息行（飞书/钉钉取向）。
 * 头像顶部对齐、姓名与时间同行、分组续接缩进；引用块内嵌在气泡顶部；
 * 附件不进气泡，用独立卡片；自己的消息在气泡下方显示发送状态。
 */
import { computed, onMounted, ref } from 'vue';
import {
  AlertCircle, Download, FileSpreadsheet, FileText, File as FileIcon,
  Loader2, MoreHorizontal, Play, X, ZoomIn,
} from 'lucide-vue-next';
import HubAvatar from '../base/HubAvatar.vue';
import type { EntityId, ImageVariant, ImMessageAttachment } from '@/api/types';
import { isImageAttachment, isVideoAttachment, type MessageView } from '@/utils/message';
import { fetchImImageUrl, type ImImageRef } from '@/services/imImage';
import { formatFileSize as fileSize, type ImageViewerItem } from '@/utils/imageViewer';

const props = withDefaults(defineProps<{
  message: MessageView;
  avatarId?: EntityId | null;
  avatarUrl?: string;
  avatarLabel?: string;
  /** 分组续接的消息不重复渲染头像与姓名，左侧留等宽占位 */
  showAvatar?: boolean;
  quote?: { id: string; author: string; body: string } | null;
  mentionNames?: string[];
  /** 当前已加载的会话图片，供独立查看窗口左右切换 */
  imageGallery?: ImageViewerItem[];
}>(), {
  avatarUrl: '',
  avatarLabel: '',
  showAvatar: true,
  quote: null,
  mentionNames: () => [],
  imageGallery: () => [],
});

const emit = defineEmits<{
  (e: 'action', message: MessageView, event: MouseEvent): void;
  (e: 'attachment', file: ImMessageAttachment): void;
  (e: 'quote', id: string): void;
}>();

const isRight = computed(() => props.message.side === 'right');
const displayBody = computed(() => (props.message.recalled ? '消息已撤回' : props.message.body));
const hasBubble = computed(() => Boolean(displayBody.value.trim()) || Boolean(props.quote) || props.message.recalled);
const clockTime = computed(() => {
  const raw = props.message.sentAt;
  if (!raw) return '';
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return '';
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
});
const pending = computed(() => props.message.status === 'PENDING');
const failed = computed(() => props.message.status === 'FAILED');

/* ---------- 附件分流：图片 / 视频 / 文件文档 ---------- */
const imageFiles = computed(() => props.message.attachments.filter(isImageAttachment));
const videoFiles = computed(() => props.message.attachments.filter(isVideoAttachment));
const docFiles = computed(() =>
  props.message.attachments.filter((a) => !isImageAttachment(a) && !isVideoAttachment(a)));

/* 图片按档位取用：气泡铺缩略图（THUMB），点开取预览图（PREVIEW），用户点「查看原图」才取原图。
   走 IM 消息附件 INLINE 票证换取可展示 URL（个人文件接口会 403）；
   缓存键按档位区分，三档互不覆盖，原图沿用旧键以复用历史缓存。 */
interface ImageLightbox {
  refId: string;
  file: ImMessageAttachment;
  previewUrl: string;
  previewLoading: boolean;
  originalUrl: string;
  originalLoading: boolean;
  originalFailed: boolean;
}
const thumbUrls = ref<Record<string, string>>({});
const thumbFailed = ref<Record<string, boolean>>({});
const videoUrls = ref<Record<string, string>>({});
const lightbox = ref<ImageLightbox | null>(null);

function attachmentRef(f: ImMessageAttachment): ImImageRef {
  return { conversationId: props.message.conversationId, messageId: props.message.id, attachmentRefId: f.attachmentRefId };
}
async function loadThumb(f: ImMessageAttachment) {
  const key = String(f.attachmentRefId);
  if (thumbUrls.value[key] || thumbFailed.value[key]) return;
  try {
    thumbUrls.value[key] = await fetchImImageUrl(attachmentRef(f), 'THUMB');
  } catch {
    // 换票失败：降级为占位块
    thumbFailed.value[key] = !thumbUrls.value[key];
  }
}
function openImage(f: ImMessageAttachment) {
  const bridge = window.workforceDesktop;
  if (!bridge?.openImageViewer) { void openInlineImage(f); return; }
  const single: ImageViewerItem = {
    messageId: String(props.message.id),
    attachmentRefId: String(f.attachmentRefId),
    fileName: f.displayName,
    fileSize: f.fileSize ?? null,
  };
  const found = props.imageGallery.findIndex((item) => item.messageId === single.messageId
    && item.attachmentRefId === single.attachmentRefId);
  const start = found < 0 ? 0 : Math.max(0, found - 1000);
  const images = found < 0 ? [single] : props.imageGallery.slice(start, start + 2000);
  void bridge.openImageViewer({
    conversationId: String(props.message.conversationId),
    index: found < 0 ? 0 : found - start,
    images,
  }).then((opened) => { if (!opened) void openInlineImage(f); }).catch(() => openInlineImage(f));
}
async function openInlineImage(f: ImMessageAttachment) {
  lightbox.value = {
    refId: String(f.attachmentRefId), file: f, previewUrl: '', previewLoading: true,
    originalUrl: '', originalLoading: false, originalFailed: false,
  };
  const box = lightbox.value;
  try {
    const url = await fetchImImageUrl(attachmentRef(f), 'PREVIEW');
    if (lightbox.value === box) box.previewUrl = url;
  } catch {
    // 预览图取不到时仍可通过「查看原图」加载
  } finally {
    if (lightbox.value === box) box.previewLoading = false;
  }
}
function onLightboxError() {
  const box = lightbox.value;
  if (!box) return;
  if (box.originalUrl) {
    box.originalUrl = '';
    box.originalFailed = true;
  } else {
    box.previewUrl = '';
  }
}
function onThumbError(f: ImMessageAttachment) {
  const key = String(f.attachmentRefId);
  delete thumbUrls.value[key];
  thumbFailed.value[key] = true;
}
function closeLightbox() {
  lightbox.value = null;
}
async function viewOriginal() {
  const box = lightbox.value;
  if (!box || box.originalUrl || box.originalLoading) return;
  box.originalLoading = true;
  box.originalFailed = false;
  try {
    const url = await fetchImImageUrl(attachmentRef(box.file), 'ORIGINAL');
    if (lightbox.value === box) box.originalUrl = url;
  } catch {
    if (lightbox.value === box) box.originalFailed = true;
  } finally {
    if (lightbox.value === box) box.originalLoading = false;
  }
}
function originalLabel(box: ImageLightbox) {
  if (box.originalLoading) return '正在加载原图…';
  if (box.originalFailed) return '原图加载失败，重试';
  const size = fileSize(box.file.fileSize);
  return size ? `查看原图 ${size}` : '查看原图';
}
onMounted(() => {
  void Promise.allSettled(imageFiles.value.map(loadThumb));
});
function openVideo(f: ImMessageAttachment) {
  const url = videoUrls.value[String(f.attachmentRefId)];
  if (url) window.open(url, '_blank');
  else emit('attachment', f);
}
async function ensureVideoUrl(f: ImMessageAttachment) {
  const key = String(f.attachmentRefId);
  if (videoUrls.value[key]) return;
  try {
    videoUrls.value[key] = await fetchImImageUrl(attachmentRef(f));
  } catch {
    // 视频地址获取失败：点击时按附件打开
  }
}

/* 文件类型标识：颜色与字形只表达文件类型，不表达操作 */
function docTone(f: ImMessageAttachment) {
  const mime = f.mimeType ?? '';
  const name = f.displayName ?? '';
  if (mime.includes('pdf') || /\.pdf$/i.test(name)) return 'red';
  if (mime.includes('sheet') || /\.(xlsx?|csv)$/i.test(name)) return 'green';
  if (mime.includes('word') || /\.(docx?)$/i.test(name)) return 'blue';
  return 'gray';
}
function docIcon(f: ImMessageAttachment) {
  const mime = f.mimeType ?? '';
  const name = f.displayName ?? '';
  if (mime.includes('sheet') || /\.(xlsx?|csv)$/i.test(name)) return FileSpreadsheet;
  if (mime.includes('pdf') || /\.pdf$/i.test(name)) return FileIcon;
  return FileText;
}
function docType(f: ImMessageAttachment) {
  const ext = (f.displayName.match(/\.([a-z0-9]+)$/i)?.[1] ?? '').toUpperCase();
  return ext || '文件';
}

// @提及高亮：把 @名字 片段切出来渲染成高亮 span
const bodySegments = computed(() => {
  const body = displayBody.value;
  const names = [...props.mentionNames]
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  if (!body || !names.length) return [{ text: body, mention: false }];
  const segments: Array<{ text: string; mention: boolean }> = [];
  let rest = body;
  while (rest.length) {
    let hitIndex = -1;
    let hitName = '';
    for (const name of names) {
      const idx = rest.indexOf(`@${name}`);
      if (idx >= 0 && (hitIndex < 0 || idx < hitIndex)) {
        hitIndex = idx;
        hitName = name;
      }
    }
    if (hitIndex < 0) {
      segments.push({ text: rest, mention: false });
      break;
    }
    if (hitIndex > 0) segments.push({ text: rest.slice(0, hitIndex), mention: false });
    segments.push({ text: `@${hitName}`, mention: true });
    rest = rest.slice(hitIndex + hitName.length + 1);
  }
  return segments;
});

function openMenu(event: MouseEvent) {
  event.stopPropagation();
  emit('action', props.message, event);
}
</script>

<template>
  <div class="im-msg" :class="{ right: isRight, head: showAvatar }">
    <div class="im-msg-avatar">
      <HubAvatar
        v-if="showAvatar"
        :label="avatarLabel || (isRight ? '我' : message.author)"
        :image="avatarUrl"
        :attachment-id="avatarId"
        size="sm"
        :agent="message.senderType === 'AGENT'"
      />
    </div>

    <div class="im-msg-body">
      <header v-if="showAvatar && !isRight" class="im-msg-head">
        <strong>{{ message.author }}</strong>
        <em v-if="message.senderType === 'AGENT'">Agent</em>
        <time v-if="clockTime">{{ clockTime }}</time>
      </header>

      <div v-if="hasBubble" class="im-bubble" :class="{ right: isRight, recalled: message.recalled }">
        <button v-if="quote" type="button" class="im-quote" @click="emit('quote', quote.id)">
          <span>{{ quote.author }}：{{ quote.body }}</span>
        </button>
        <p v-if="displayBody" class="im-bubble-text">
          <template v-for="(seg, i) in bodySegments" :key="i">
            <span v-if="seg.mention" class="im-bubble-mention">{{ seg.text }}</span>
            <template v-else>{{ seg.text }}</template>
          </template>
        </p>
      </div>

      <!-- 图片：缩略图直接铺，hover 出放大角标 -->
      <div v-if="imageFiles.length" class="im-media">
        <button
          v-for="f in imageFiles" :key="String(f.attachmentRefId)" type="button"
          class="im-media-img" :class="{ failed: thumbFailed[String(f.attachmentRefId)] }"
          :aria-label="`查看图片 ${f.displayName}`"
          @click="openImage(f)"
        >
          <img v-if="thumbUrls[String(f.attachmentRefId)]" :src="thumbUrls[String(f.attachmentRefId)]" :alt="f.displayName" @error="onThumbError(f)" />
          <span v-else-if="thumbFailed[String(f.attachmentRefId)]" class="im-media-failed">
            <FileIcon :size="20" :stroke-width="1.6" />
            <em>{{ f.displayName }}</em>
          </span>
          <span v-else class="im-media-loading" />
          <span v-if="thumbUrls[String(f.attachmentRefId)]" class="im-media-zoom" aria-hidden="true">
            <ZoomIn :size="16" :stroke-width="1.8" />
          </span>
        </button>
      </div>

      <!-- 视频：封面 + 中央播放 -->
      <div v-if="videoFiles.length" class="im-media">
        <button
          v-for="f in videoFiles" :key="String(f.attachmentRefId)" type="button"
          class="im-media-video" :aria-label="`播放视频 ${f.displayName}`"
          @mouseenter="ensureVideoUrl(f)" @click="openVideo(f)"
        >
          <span class="im-media-play"><Play :size="18" :stroke-width="2" /></span>
          <span class="im-media-video-name">{{ f.displayName }}</span>
        </button>
      </div>

      <!-- 文件：独立卡片 -->
      <div v-if="docFiles.length" class="im-docs">
        <button
          v-for="file in docFiles" :key="String(file.attachmentRefId)" type="button"
          class="im-doc" @click="emit('attachment', file)"
        >
          <span class="im-doc-type" :class="docTone(file)">
            <component :is="docIcon(file)" :size="18" :stroke-width="1.8" />
          </span>
          <span class="im-doc-copy">
            <strong>{{ file.displayName }}</strong>
            <small>{{ docType(file) }}<template v-if="fileSize(file.fileSize)"> · {{ fileSize(file.fileSize) }}</template></small>
          </span>
          <Download :size="16" :stroke-width="1.6" class="im-doc-dl" />
        </button>
      </div>

      <div v-if="isRight && (pending || failed)" class="im-msg-status" :class="{ failed }">
        <Loader2 v-if="pending" :size="12" :stroke-width="2" class="im-spin" />
        <AlertCircle v-else :size="12" :stroke-width="2" />
        <span>{{ pending ? '发送中' : '发送失败' }}</span>
      </div>
    </div>

    <button type="button" class="im-msg-more" aria-label="消息操作" @click="openMenu">
      <MoreHorizontal :size="15" :stroke-width="1.8" />
    </button>

    <Teleport to="body">
      <div v-if="lightbox" class="im-lightbox" @click="closeLightbox">
        <img
          v-if="lightbox.originalUrl || lightbox.previewUrl"
          :src="lightbox.originalUrl || lightbox.previewUrl" alt="预览" @click.stop @error="onLightboxError"
        />
        <span v-else-if="lightbox.previewLoading" class="im-lightbox-state">加载中…</span>
        <span v-else class="im-lightbox-state">预览图加载失败</span>
        <div v-if="!lightbox.originalUrl" class="im-lightbox-actions" @click.stop>
          <button
            type="button" class="im-lightbox-original"
            :disabled="lightbox.originalLoading" @click="viewOriginal"
          >
            {{ originalLabel(lightbox) }}
          </button>
        </div>
        <button type="button" class="im-lightbox-close" aria-label="关闭" @click="closeLightbox">
          <X :size="18" :stroke-width="2" />
        </button>
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.im-msg {
  position: relative;
  display: flex;
  align-items: flex-start;
  gap: 8px;
  max-width: 100%;
}
.im-msg.right { flex-direction: row-reverse; }
.im-msg-avatar { width: 32px; flex: none; }
.im-msg-body {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
  max-width: 420px;
}
.im-msg.right .im-msg-body { align-items: flex-end; }
.im-msg-head {
  display: flex;
  align-items: baseline;
  gap: 6px;
  height: 18px;
}
.im-msg-head strong { font-size: 12px; font-weight: 500; color: var(--hw-secondary); }
.im-msg-head em {
  padding: 0 5px;
  border-radius: 3px;
  background: var(--hw-sky);
  color: var(--hw-primary);
  font-size: 10px;
  font-style: normal;
  line-height: 16px;
}
.im-msg-head time { font-size: 11px; color: var(--hw-muted); }

.im-bubble {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 14px;
  border-radius: 8px 8px 8px 2px;
  background: var(--hw-chip);
  color: var(--hw-ink);
  min-width: 0;
}
.im-bubble.right {
  border-radius: 8px 8px 2px 8px;
  background: var(--hw-primary);
  color: var(--hw-on-primary);
}
.im-bubble.recalled { background: transparent; color: var(--hw-muted); font-style: italic; padding: 0; }
.im-bubble-text {
  font-size: 14px;
  line-height: 22px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  word-break: break-word;
}
.im-bubble-mention { color: var(--hw-primary); font-weight: 500; }
.im-bubble.right .im-bubble-mention { color: var(--hw-on-primary); text-decoration: underline; text-underline-offset: 2px; }

/* 引用：单行「作者：原话」，左侧细竖线，不占多行文本块 */
.im-quote {
  display: block;
  width: 100%;
  padding: 1px 0 1px 8px;
  border: 0;
  border-left: 2px solid var(--hw-primary);
  background: transparent;
  text-align: left;
  cursor: pointer;
  max-width: 100%;
}
.im-quote span {
  display: block;
  font-size: 12px;
  line-height: 18px;
  color: var(--hw-tertiary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.im-bubble.right .im-quote { border-left-color: rgba(255, 255, 255, 0.6); }
.im-bubble.right .im-quote span { color: rgba(255, 255, 255, 0.85); }

.im-media { display: flex; flex-wrap: wrap; gap: 6px; }
.im-media-img {
  position: relative;
  display: block;
  padding: 0;
  border: 0;
  border-radius: 8px;
  overflow: hidden;
  background: var(--hw-inner);
  cursor: zoom-in;
  max-width: 240px;
  max-height: 180px;
}
.im-media-img img {
  display: block;
  max-width: 240px;
  max-height: 180px;
  object-fit: cover;
}
.im-media-zoom {
  position: absolute;
  right: 6px;
  bottom: 6px;
  display: grid;
  place-items: center;
  width: 28px;
  height: 28px;
  border-radius: 999px;
  background: rgba(10, 14, 20, 0.5);
  color: #fff;
  opacity: 0;
  transition: opacity var(--hw-duration-fast);
}
.im-media-img:hover .im-media-zoom { opacity: 1; }
.im-media-loading {
  display: block;
  width: 180px;
  height: 120px;
  background: linear-gradient(90deg, var(--hw-inner) 25%, var(--hw-track) 37%, var(--hw-inner) 63%);
  background-size: 200% 100%;
  animation: im-shimmer 1.4s linear infinite;
}
.im-media-img.failed { cursor: default; }
.im-media-failed {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  width: 180px;
  height: 110px;
  padding: 8px;
  color: var(--hw-muted);
}
.im-media-failed em {
  max-width: 100%;
  font-style: normal;
  font-size: 12px;
  color: var(--hw-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.im-media-video {
  position: relative;
  display: grid;
  place-items: center;
  width: 240px;
  height: 140px;
  border: 0;
  border-radius: 8px;
  background: linear-gradient(135deg, #2b3648, #141a26);
  color: #fff;
  cursor: pointer;
  overflow: hidden;
}
.im-media-play {
  display: grid;
  place-items: center;
  width: 44px;
  height: 44px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.22);
}
.im-media-video-name {
  position: absolute;
  left: 10px;
  right: 10px;
  bottom: 8px;
  font-size: 11px;
  color: rgba(255, 255, 255, 0.85);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  text-align: left;
}

/* 文件卡片 */
.im-docs { display: flex; flex-direction: column; gap: 6px; }
.im-doc {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 320px;
  max-width: 100%;
  padding: 10px 12px;
  border: 1px solid var(--hw-border);
  border-radius: 8px;
  background: var(--hw-card);
  text-align: left;
  cursor: pointer;
  transition: border-color var(--hw-duration-fast);
}
.im-doc:hover { border-color: var(--hw-sky-strong); }
.im-doc-type {
  display: grid;
  place-items: center;
  width: 40px;
  height: 40px;
  border-radius: 8px;
  color: var(--hw-on-primary);
  flex: none;
}
.im-doc-type.red { background: var(--hw-tile-red); }
.im-doc-type.green { background: var(--hw-tile-green); }
.im-doc-type.blue { background: var(--hw-tile-blue); }
.im-doc-type.gray { background: var(--hw-tile-gray); }
.im-doc-copy { display: flex; flex-direction: column; gap: 1px; min-width: 0; flex: 1; }
.im-doc-copy strong {
  font-size: 13px;
  font-weight: 500;
  color: var(--hw-ink);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.im-doc-copy small { font-size: 12px; color: var(--hw-muted); }
.im-doc-dl { color: var(--hw-muted); flex: none; opacity: 0; transition: opacity var(--hw-duration-fast); }
.im-doc:hover .im-doc-dl { opacity: 1; }

.im-msg-status {
  display: flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  color: var(--hw-muted);
}
.im-msg-status.failed { color: var(--hw-tile-red); }
.im-spin { animation: im-spin 900ms linear infinite; }

.im-msg-more {
  position: absolute;
  top: 0;
  right: 0;
  display: grid;
  place-items: center;
  width: 24px;
  height: 24px;
  border: 0;
  border-radius: 6px;
  background: var(--hw-card);
  color: var(--hw-muted);
  cursor: pointer;
  opacity: 0;
  transition: opacity var(--hw-duration-fast), background var(--hw-duration-fast), color var(--hw-duration-fast);
}
.im-msg.right .im-msg-more { right: auto; left: 0; }
.im-msg:hover .im-msg-more, .im-msg-more:focus-visible { opacity: 1; }
.im-msg-more:hover { background: var(--hw-chip); color: var(--hw-secondary); }

.im-lightbox {
  position: fixed;
  inset: 0;
  z-index: 100;
  display: grid;
  place-items: center;
  background: rgba(10, 14, 20, 0.82);
}
.im-lightbox img { max-width: 88vw; max-height: 88vh; border-radius: 8px; }
.im-lightbox-state { font-size: 13px; color: var(--hw-nav-text); }
.im-lightbox-actions {
  position: absolute;
  bottom: 24px;
  left: 50%;
  transform: translateX(-50%);
}
.im-lightbox-original {
  padding: 7px 16px;
  border: 0;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.16);
  color: var(--hw-on-primary);
  font-size: 13px;
  cursor: pointer;
}
.im-lightbox-original:hover:not(:disabled) { background: rgba(255, 255, 255, 0.26); }
.im-lightbox-original:disabled { opacity: 0.6; cursor: default; }
.im-lightbox-close {
  position: absolute;
  top: 20px;
  right: 20px;
  display: grid;
  place-items: center;
  width: 36px;
  height: 36px;
  border: 0;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.16);
  color: #fff;
  cursor: pointer;
}

@keyframes im-shimmer { from { background-position: 200% 0; } to { background-position: -200% 0; } }
@keyframes im-spin { to { transform: rotate(360deg); } }
</style>
