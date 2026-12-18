<script setup lang="ts">
/**
 * 独立图片查看窗口（桌面端点开聊天图片后由主进程打开，独立 HTML 入口，不经过主应用路由）。
 * 先显示本机缓存的缩略图，预览图加载完成后原地替换；只有点「查看原图」才取原图。
 * 支持切图、缩放/平移、旋转/翻转；保存原图与导出当前视图分开。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue';
import {
  ChevronLeft, ChevronRight, Download, FlipHorizontal2, FlipVertical2,
  Loader2, Maximize, RotateCcw, RotateCw, Scan, X, ZoomIn, ZoomOut,
} from 'lucide-vue-next';
import { fetchImImageUrl, requestImAttachmentUrl, type ImImageRef } from '@/services/imImage';
import { useImageViewerPreview } from '@/composables/useImageViewerPreview';
import {
  clampPan, clampZoom, fitScale, formatFileSize, orientedSize, zoomPanAt,
  type ImageViewerItem, type Point,
} from '@/utils/imageViewer';

const platform = window.workforceDesktop?.platform ?? '';
const showCustomClose = platform !== 'win32' && platform !== 'linux';

/* ---------- 当前会话图片列表与当前项 ---------- */
const conversationId = ref('');
const images = ref<ImageViewerItem[]>([]);
const index = ref(0);
const current = computed<ImageViewerItem | null>(() => images.value[index.value] ?? null);
const fileName = computed(() => current.value?.fileName || '图片');
const fileSize = computed(() => current.value?.fileSize ?? 0);
const imageRef = computed<ImImageRef>(() => ({
  conversationId: conversationId.value,
  messageId: current.value?.messageId ?? '',
  attachmentRefId: current.value?.attachmentRefId ?? '',
}));
function refFor(item: ImageViewerItem): ImImageRef {
  return { conversationId: conversationId.value, messageId: item.messageId, attachmentRefId: item.attachmentRefId };
}

/* ---------- 图片加载：缩略图先显示，预览图到位后替换，原图只在点击后加载 ---------- */
const thumbUrl = ref('');
const { previewUrl, previewFailed, loadPreview, resetPreview, rejectPreview } = useImageViewerPreview();
const originalUrl = ref('');
const loadError = ref('');
const originalLoading = ref(false);
const originalFailed = ref(false);
const saving = ref(false);
const displayUrl = computed(() => originalUrl.value || previewUrl.value);
const displayImage = ref<HTMLImageElement | null>(null);
const loadedUrl = ref('');
const imageReady = computed(() => Boolean(displayUrl.value) && loadedUrl.value === displayUrl.value);
const canShowOriginal = computed(() => Boolean(current.value) && !originalUrl.value);
const originalLabel = computed(() => {
  if (originalLoading.value) return '正在加载原图…';
  if (originalFailed.value) return '原图加载失败，重试';
  const size = formatFileSize(fileSize.value);
  return size ? `查看原图 ${size}` : '查看原图';
});

/* ---------- 查看模式：缩放与平移 ---------- */
const viewport = ref<HTMLElement | null>(null);
const natural = ref({ width: 0, height: 0 });
const viewSize = ref({ width: 1, height: 1 });
const scale = ref(1);
const pan = ref<Point>({ x: 0, y: 0 });
const rotation = ref(0);
const flipH = ref(false);
const flipV = ref(false);
const fitMode = ref(true);
const dragging = ref(false);
let panStart: { pointerId: number; clientX: number; clientY: number; pan: Point } | null = null;

function measureView() {
  const el = viewport.value;
  if (!el) return;
  viewSize.value = { width: Math.max(1, el.clientWidth - 56), height: Math.max(1, el.clientHeight - 132) };
}
function currentFit() {
  return fitScale(natural.value.width, natural.value.height, viewSize.value.width, viewSize.value.height, rotation.value);
}
function contentBox(atScale = scale.value) {
  const size = orientedSize(natural.value.width, natural.value.height, rotation.value);
  return { width: size.width * atScale, height: size.height * atScale };
}
function clampCurrentPan(next: Point, atScale = scale.value) {
  const box = contentBox(atScale);
  return clampPan(next, box.width, box.height, viewSize.value.width, viewSize.value.height);
}
function applyFit() {
  scale.value = currentFit();
  pan.value = { x: 0, y: 0 };
  fitMode.value = true;
}
function resetViewTransform() {
  natural.value = { width: 0, height: 0 };
  scale.value = 1;
  pan.value = { x: 0, y: 0 };
  rotation.value = 0;
  flipH.value = false;
  flipV.value = false;
  fitMode.value = true;
  dragging.value = false;
  panStart = null;
}
function setScale(nextScale: number, cursor?: Point) {
  const old = scale.value;
  const next = clampZoom(nextScale);
  if (!natural.value.width) { scale.value = next; return; }
  const nextPan = cursor ? zoomPanAt(pan.value, old, next, cursor.x, cursor.y) : pan.value;
  scale.value = next;
  fitMode.value = Math.abs(next - currentFit()) < 0.001;
  pan.value = clampCurrentPan(nextPan, next);
}
function zoomBy(factor: number, cursor?: Point) {
  setScale(scale.value * factor, cursor);
}
function actualSize() {
  if (!natural.value.width) return;
  scale.value = 1;
  pan.value = { x: 0, y: 0 };
  fitMode.value = Math.abs(1 - currentFit()) < 0.001;
}
function toggleActual() {
  if (!natural.value.width) return;
  if (fitMode.value) actualSize(); else applyFit();
}
function onWheel(event: WheelEvent) {
  if (!displayUrl.value) return;
  const el = viewport.value;
  if (!el) return;
  const rect = el.getBoundingClientRect();
  const factor = Math.exp(-event.deltaY * 0.0015);
  zoomBy(factor, {
    x: event.clientX - rect.left - rect.width / 2,
    y: event.clientY - rect.top - rect.height / 2,
  });
}
function rotate(delta: number) {
  if (!displayUrl.value) return;
  rotation.value = (rotation.value + delta + 360) % 360;
  applyFit();
}
function toggleFlip(axis: 'h' | 'v') {
  if (axis === 'h') flipH.value = !flipH.value; else flipV.value = !flipV.value;
  applyFit();
}
const pannable = computed(() => {
  if (!natural.value.width) return false;
  const box = contentBox();
  return box.width > viewSize.value.width + 1 || box.height > viewSize.value.height + 1;
});
const zoomPercent = computed(() => Math.round(scale.value * 100));
const canvasStyle = computed(() => ({
  transform: `translate(${pan.value.x}px, ${pan.value.y}px) scale(${scale.value}) translate(-50%, -50%)`,
}));
const imageStyle = computed(() => ({
  transform: `rotate(${rotation.value}deg) scaleX(${flipH.value ? -1 : 1}) scaleY(${flipV.value ? -1 : 1})`,
}));

function onPanStart(event: PointerEvent) {
  if (event.button !== 0 || !pannable.value) return;
  panStart = { pointerId: event.pointerId, clientX: event.clientX, clientY: event.clientY, pan: { ...pan.value } };
  dragging.value = true;
  try { (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId); } catch { /* 预览环境无指针捕获 */ }
}
function onPanMove(event: PointerEvent) {
  if (!panStart || panStart.pointerId !== event.pointerId) return;
  pan.value = clampCurrentPan({
    x: panStart.pan.x + event.clientX - panStart.clientX,
    y: panStart.pan.y + event.clientY - panStart.clientY,
  });
}
function onPanEnd(event: PointerEvent) {
  if (!panStart || panStart.pointerId !== event.pointerId) return;
  panStart = null;
  dragging.value = false;
}
function onImageLoad(event: Event) {
  const img = event.target as HTMLImageElement;
  if (displayImage.value !== img || !img.naturalWidth || !img.naturalHeight) return;
  loadedUrl.value = displayUrl.value;
  natural.value = { width: img.naturalWidth, height: img.naturalHeight };
  measureView();
  applyFit();
}
function onImageError(event: Event) {
  if (displayImage.value !== event.target || !displayUrl.value) return;
  loadedUrl.value = '';
  if (originalUrl.value) { originalUrl.value = ''; originalFailed.value = true; }
  else { rejectPreview(); }
  if (!thumbUrl.value) loadError.value = '图片显示失败';
}

/* ---------- 左右切换、缩略图先显、预览图后换 ---------- */
let loadToken = 0;
function prefetchThumb(item?: ImageViewerItem | null) {
  if (!item) return;
  void fetchImImageUrl(refFor(item), 'THUMB').catch(() => undefined);
}
function startImageLoad() {
  const item = current.value;
  if (!item) return;
  const token = ++loadToken;
  loadedUrl.value = '';
  thumbUrl.value = '';
  resetPreview();
  originalUrl.value = '';
  loadError.value = '';
  originalFailed.value = false;
  originalLoading.value = false;
  resetViewTransform();
  document.title = item.fileName || '图片';
  const ref = refFor(item);
  // 缩略图：已有本机缓存时立即返回，先铺满查看区
  void fetchImImageUrl(ref, 'THUMB').then((url) => {
    if (token !== loadToken) return;
    thumbUrl.value = url;
    loadError.value = '';
  }).catch(() => undefined);
  // 预览图：加载完成后原地替换缩略图
  void loadPreview(ref);
  prefetchThumb(images.value[index.value - 1]);
  prefetchThumb(images.value[index.value + 1]);
}
function go(delta: number) {
  const next = index.value + delta;
  if (next < 0 || next >= images.value.length) return;
  index.value = next;
  startImageLoad();
}
async function loadOriginal() {
  if (originalLoading.value || originalUrl.value || !current.value) return;
  const token = loadToken;
  originalLoading.value = true;
  originalFailed.value = false;
  try {
    const url = await fetchImImageUrl(imageRef.value, 'ORIGINAL');
    if (token !== loadToken) return;
    originalUrl.value = url;
  } catch {
    if (token === loadToken) originalFailed.value = true;
  } finally {
    if (token === loadToken) originalLoading.value = false;
  }
}

/* ---------- 保存与提示 ---------- */
const toast = ref('');
let toastTimer: number | undefined;
function showToast(text: string) {
  toast.value = text;
  if (toastTimer) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => { toast.value = ''; }, 2800);
}
function createOrientedCanvas(img: HTMLImageElement, degrees: number, mirrorH: boolean, mirrorV: boolean) {
  const rot = ((degrees % 360) + 360) % 360;
  const swap = rot % 180 !== 0;
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, swap ? img.naturalHeight : img.naturalWidth);
  canvas.height = Math.max(1, swap ? img.naturalWidth : img.naturalHeight);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('无法创建画布');
  ctx.translate(canvas.width / 2, canvas.height / 2);
  ctx.rotate((rot * Math.PI) / 180);
  ctx.scale(mirrorH ? -1 : 1, mirrorV ? -1 : 1);
  ctx.drawImage(img, -img.naturalWidth / 2, -img.naturalHeight / 2);
  return canvas;
}
async function saveOriginal() {
  if (saving.value || !current.value) return;
  const token = loadToken;
  const name = fileName.value;
  saving.value = true;
  try {
    const url = await requestImAttachmentUrl(imageRef.value, 'ORIGINAL');
    if (token !== loadToken) return;
    const result = await window.workforceDesktop?.saveOriginalImage({ fileName: name, url });
    if (result?.saved && token === loadToken) showToast('已保存原图');
  } catch (error) {
    if (token === loadToken) showToast(error instanceof Error ? error.message : '保存失败');
  } finally {
    saving.value = false;
  }
}
async function exportCurrentView() {
  const img = displayImage.value;
  if (saving.value || !img || !loadedUrl.value || loadedUrl.value !== displayUrl.value) return;
  if (img.naturalWidth * img.naturalHeight > 32_000_000) {
    showToast('当前图片尺寸过大，请保存原图');
    return;
  }
  const token = loadToken;
  const exportName = fileName.value.replace(/\.[^.]{1,8}$/, '') + '-当前视图.png';
  saving.value = true;
  try {
    // 复用已显示的图片，不再次请求已使用的下载票据。
    const dataUrl = createOrientedCanvas(img, rotation.value, flipH.value, flipV.value).toDataURL('image/png');
    const result = await window.workforceDesktop?.saveImage({ fileName: exportName, dataUrl });
    if (result?.saved && token === loadToken) showToast('已导出当前视图');
  } catch (error) {
    if (token === loadToken) showToast(error instanceof Error ? error.message : '导出失败');
  } finally {
    saving.value = false;
  }
}

/* ---------- 窗口与快捷键 ---------- */
function closeWindow() {
  const bridge = window.workforceDesktop;
  if (bridge?.closeImageViewer) void bridge.closeImageViewer().catch(() => window.close());
  else window.close();
}
function onKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape') { closeWindow(); return; }
  if (event.key === 'ArrowLeft') { event.preventDefault(); go(-1); return; }
  if (event.key === 'ArrowRight') { event.preventDefault(); go(1); return; }
  if (!displayUrl.value) return;
  if (event.key === '+' || event.key === '=') { event.preventDefault(); zoomBy(1.25); }
  else if (event.key === '-') { event.preventDefault(); zoomBy(0.8); }
  else if (event.key === '0') { event.preventDefault(); applyFit(); }
}

let resizeObserver: ResizeObserver | null = null;
onMounted(async () => {
  window.addEventListener('keydown', onKeydown);
  await nextTick();
  measureView();
  if (viewport.value && typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(() => {
      measureView();
      if (!natural.value.width) return;
      if (fitMode.value) applyFit(); else pan.value = clampCurrentPan(pan.value);
    });
    resizeObserver.observe(viewport.value);
  }
  const payload = await window.workforceDesktop?.initialImageViewerData?.().catch(() => null);
  if (!payload || !Array.isArray(payload.images) || !payload.images.length) {
    loadError.value = '图片参数无效';
    return;
  }
  conversationId.value = String(payload.conversationId ?? '');
  images.value = payload.images;
  index.value = Math.max(0, Math.min(payload.images.length - 1, Number(payload.index) || 0));
  startImageLoad();
});
onBeforeUnmount(() => {
  loadToken++;
  resetPreview();
  window.removeEventListener('keydown', onKeydown);
  resizeObserver?.disconnect();
  if (toastTimer) window.clearTimeout(toastTimer);
});
</script>

<template>
  <div class="image-viewer" :class="{ 'is-darwin': platform === 'darwin', 'is-win': platform === 'win32' }">
    <header class="iv-top">
      <span>{{ fileName }}</span>
    </header>
    <button v-if="showCustomClose" type="button" class="iv-close" aria-label="关闭" title="关闭 (Esc)" @click="closeWindow">
      <X :size="18" :stroke-width="2" />
    </button>
    <template v-if="images.length > 1">
      <button type="button" class="iv-nav prev" aria-label="上一张" title="上一张 (←)" :disabled="index <= 0" @click.stop="go(-1)">
        <ChevronLeft :size="22" :stroke-width="2" />
      </button>
      <button type="button" class="iv-nav next" aria-label="下一张" title="下一张 (→)" :disabled="index >= images.length - 1" @click.stop="go(1)">
        <ChevronRight :size="22" :stroke-width="2" />
      </button>
    </template>

    <!-- 查看模式：缩略图占位 → 预览图原地替换 -->
    <div
      ref="viewport"
      class="iv-stage"
      :class="{ pannable, grabbing: dragging }"
      @wheel.prevent="onWheel"
      @dblclick="toggleActual"
      @pointerdown="onPanStart"
      @pointermove="onPanMove"
      @pointerup="onPanEnd"
      @pointercancel="onPanEnd"
    >
      <div v-if="displayUrl" class="iv-canvas" :class="{ loading: !imageReady }" :style="canvasStyle">
        <img
          ref="displayImage" :key="displayUrl" :src="displayUrl" :alt="fileName" :style="imageStyle"
          draggable="false" @load="onImageLoad" @error="onImageError"
        />
      </div>
      <div v-if="thumbUrl && !imageReady" class="iv-thumb-wrap">
        <img class="iv-thumb" :src="thumbUrl" :alt="fileName" draggable="false" @error="thumbUrl = ''; if (!displayUrl) loadError = '图片显示失败'" />
      </div>
      <div v-else-if="!imageReady && loadError && !previewFailed" class="iv-state">
        <span>{{ loadError }}</span>
        <button type="button" @click="startImageLoad">重试</button>
      </div>
      <div v-else-if="!imageReady && !previewFailed" class="iv-state">
        <Loader2 class="iv-spin" :size="22" :stroke-width="2" />
        <span>加载中…</span>
      </div>
      <div v-if="previewFailed && !imageReady" class="iv-state iv-preview-error" :class="{ 'over-thumb': thumbUrl }">
        <span role="status">预览暂不可用</span>
        <button type="button" @click="loadPreview(imageRef, true)">重试预览</button>
      </div>
    </div>

    <!-- 查看工具栏 -->
    <footer class="iv-bar" @pointerdown.stop @dblclick.stop>
      <button
        v-if="canShowOriginal" type="button" class="iv-original"
        :disabled="originalLoading" @click="loadOriginal"
      >
        {{ originalLabel }}
      </button>
      <div class="iv-tools">
        <button type="button" class="iv-tool" title="缩小 (-)" aria-label="缩小" @click="zoomBy(0.8)">
          <ZoomOut :size="18" :stroke-width="1.8" />
        </button>
        <button type="button" class="iv-tool iv-scale" title="实际大小 (1:1)" @click="actualSize">{{ displayUrl ? zoomPercent + '%' : '—' }}</button>
        <button type="button" class="iv-tool" title="放大 (+)" aria-label="放大" @click="zoomBy(1.25)">
          <ZoomIn :size="18" :stroke-width="1.8" />
        </button>
        <span class="iv-divider" />
        <button type="button" class="iv-tool" :class="{ active: fitMode }" title="适应窗口 (0)" aria-label="适应窗口" @click="applyFit">
          <Maximize :size="18" :stroke-width="1.8" />
        </button>
        <button type="button" class="iv-tool" title="1:1 原始尺寸" aria-label="原始尺寸" @click="actualSize">
          <Scan :size="18" :stroke-width="1.8" />
        </button>
        <span class="iv-divider" />
        <button type="button" class="iv-tool" title="向左旋转 90°" aria-label="向左旋转" @click="rotate(-90)">
          <RotateCcw :size="18" :stroke-width="1.8" />
        </button>
        <button type="button" class="iv-tool" title="向右旋转 90°" aria-label="向右旋转" @click="rotate(90)">
          <RotateCw :size="18" :stroke-width="1.8" />
        </button>
        <button type="button" class="iv-tool" title="水平翻转" aria-label="水平翻转" @click="toggleFlip('h')">
          <FlipHorizontal2 :size="18" :stroke-width="1.8" />
        </button>
        <button type="button" class="iv-tool" title="垂直翻转" aria-label="垂直翻转" @click="toggleFlip('v')">
          <FlipVertical2 :size="18" :stroke-width="1.8" />
        </button>
        <span class="iv-divider" />
        <button type="button" class="iv-tool" title="保存原图" aria-label="保存原图" :disabled="saving || !current" @click="saveOriginal">
          <Download :size="18" :stroke-width="1.8" />
          <span>保存原图</span>
        </button>
        <button type="button" class="iv-tool" title="导出当前视图（可含旋转或翻转）" aria-label="导出当前视图" :disabled="saving || !loadedUrl || loadedUrl !== displayUrl" @click="exportCurrentView">
          导出当前视图
        </button>
      </div>
    </footer>

    <div v-if="toast" class="iv-toast">{{ toast }}</div>
  </div>
</template>

<style scoped>
.image-viewer {
  position: fixed;
  inset: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background: var(--hw-viewer-bg);
  color: var(--hw-viewer-fg);
  font-family: -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Microsoft YaHei', sans-serif;
  user-select: none;
}
.iv-top {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  z-index: 3;
  display: flex;
  align-items: center;
  justify-content: center;
  height: 44px;
  padding: 0 64px;
  color: var(--hw-viewer-muted);
  font-size: 13px;
  -webkit-app-region: drag;
}
.image-viewer.is-darwin .iv-top { padding-left: 84px; }
.image-viewer.is-win .iv-top { padding-right: 150px; }
.iv-top span {
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.iv-close {
  position: absolute;
  top: 8px;
  right: 12px;
  z-index: 5;
  display: grid;
  place-items: center;
  width: 32px;
  height: 32px;
  padding: 0;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: var(--hw-viewer-muted);
  cursor: pointer;
  -webkit-app-region: no-drag;
  transition: background var(--hw-duration-fast), color var(--hw-duration-fast);
}
.iv-close:hover { background: var(--hw-viewer-hover); color: var(--hw-viewer-fg); }

.iv-nav {
  position: absolute;
  top: 50%;
  z-index: 4;
  display: grid;
  place-items: center;
  width: 40px;
  height: 40px;
  padding: 0;
  border: 0;
  border-radius: 999px;
  background: var(--hw-viewer-hover);
  color: var(--hw-viewer-fg);
  cursor: pointer;
  transform: translateY(-50%);
  transition: background var(--hw-duration-fast), opacity var(--hw-duration-fast);
}
.iv-nav:hover:not(:disabled) { background: var(--hw-viewer-active); }
.iv-nav:disabled { opacity: 0.22; cursor: default; }
.iv-nav.prev { left: 16px; }
.iv-nav.next { right: 16px; }

.iv-stage {
  position: absolute;
  inset: 0;
  z-index: 1;
  overflow: hidden;
  touch-action: none;
}
.iv-stage.pannable { cursor: grab; }
.iv-stage.grabbing { cursor: grabbing; }
.iv-canvas {
  position: absolute;
  top: 50%;
  left: 50%;
  /* 原点放元素左上角：translate(-50%,-50%) 先把中心对到视口中心，再缩放/平移都绕中心 */
  transform-origin: 0 0;
  will-change: transform;
}
.iv-canvas.loading { visibility: hidden; }
.iv-canvas img {
  display: block;
  max-width: none;
  max-height: none;
  pointer-events: none;
  transform-origin: center center;
  -webkit-user-drag: none;
}
.iv-thumb-wrap {
  position: absolute;
  inset: 0;
  display: grid;
  place-items: center;
  box-sizing: border-box;
  padding: 66px 28px;
  pointer-events: none;
}
.iv-thumb {
  width: 100%;
  height: 100%;
  object-fit: contain;
  -webkit-user-drag: none;
}
.iv-state {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  color: var(--hw-viewer-muted);
  font-size: 13px;
}
.iv-preview-error.over-thumb {
  inset: auto 0 112px;
  flex-direction: row;
  pointer-events: none;
}
.iv-preview-error.over-thumb span {
  padding: 6px 10px;
  border-radius: 999px;
  background: var(--hw-viewer-bg);
  color: var(--hw-viewer-fg);
}
.iv-preview-error button { pointer-events: auto; }
.iv-state button {
  padding: 6px 14px;
  border: 0;
  border-radius: 999px;
  background: var(--hw-viewer-hover);
  color: var(--hw-viewer-fg);
  font-size: 13px;
  cursor: pointer;
}
.iv-spin { animation: iv-spin 900ms linear infinite; }

.iv-bar {
  position: absolute;
  left: 50%;
  bottom: 18px;
  z-index: 4;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: center;
  gap: 4px 6px;
  width: max-content;
  max-width: calc(100vw - 32px);
  padding: 6px 10px;
  border: 1px solid var(--hw-viewer-border);
  border-radius: 12px;
  background: var(--hw-viewer-bar);
  transform: translateX(-50%);
}
.iv-original {
  padding: 7px 14px;
  border: 0;
  border-radius: 999px;
  background: var(--hw-viewer-active);
  color: var(--hw-viewer-fg);
  font-size: 13px;
  cursor: pointer;
  transition: background var(--hw-duration-fast);
}
.iv-original:hover:not(:disabled) { background: var(--hw-viewer-hover); }
.iv-original:disabled { opacity: 0.6; cursor: default; }
.iv-tools {
  flex-wrap: wrap;
  justify-content: center;
  display: flex;
  align-items: center;
  gap: 2px;
}
.iv-tool {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  min-width: 32px;
  height: 32px;
  padding: 0 8px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--hw-viewer-fg);
  font-size: 12px;
  cursor: pointer;
  transition: background var(--hw-duration-fast);
}
.iv-tool:hover:not(:disabled) { background: var(--hw-viewer-hover); }
.iv-tool.active { background: var(--hw-viewer-active); }
.iv-tool:disabled { opacity: 0.35; cursor: default; }
.iv-tool.primary {
  padding: 0 12px;
  background: var(--hw-primary);
  color: var(--hw-on-primary);
}
.iv-tool.primary:hover:not(:disabled) { background: var(--hw-primary-deep); }
.iv-scale {
  min-width: 52px;
  font-variant-numeric: tabular-nums;
}
.iv-divider {
  width: 1px;
  height: 18px;
  margin: 0 4px;
  background: var(--hw-viewer-border);
}
.iv-toast {
  position: absolute;
  left: 50%;
  bottom: 78px;
  z-index: 8;
  max-width: 80vw;
  padding: 8px 14px;
  border: 1px solid var(--hw-viewer-border);
  border-radius: 8px;
  background: var(--hw-viewer-bar);
  color: var(--hw-viewer-fg);
  font-size: 12px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  transform: translateX(-50%);
}

@keyframes iv-spin { to { transform: rotate(360deg); } }
</style>
