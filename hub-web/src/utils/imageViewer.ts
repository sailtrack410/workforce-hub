export interface Point { x: number; y: number }
export interface Size { width: number; height: number }

export interface Rect { x: number; y: number; width: number; height: number }

/** 图片查看窗口的数据项：只传标识与展示名，不在窗口之间传输图片内容 */
export interface ImageViewerItem {
  messageId: string;
  attachmentRefId: string;
  fileName: string;
  fileSize?: number | null;
}
export interface ImageViewerPayload {
  conversationId: string;
  index: number;
  images: ImageViewerItem[];
}

export const MIN_ZOOM = 0.05;
export const MAX_ZOOM = 8;

export function formatFileSize(bytes?: number | null) {
  if (!bytes) return '';
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

/** 旋转 90°/270° 时宽高互换 */
export function orientedSize(width: number, height: number, rotation = 0): Size {
  return ((rotation % 180) + 180) % 180 === 90 ? { width: height, height: width } : { width, height };
}

/** 适应窗口的缩放比例；小图不放大 */
export function fitScale(naturalWidth: number, naturalHeight: number, viewWidth: number, viewHeight: number, rotation = 0) {
  const size = orientedSize(naturalWidth, naturalHeight, rotation);
  if (size.width <= 0 || size.height <= 0 || viewWidth <= 0 || viewHeight <= 0) return 1;
  return Math.min(viewWidth / size.width, viewHeight / size.height, 1);
}

export function clampZoom(scale: number) {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, scale));
}

/** 只允许在内容超出视口的方向上拖动，避免把图片拖出画面 */
export function clampPan(pan: Point, contentWidth: number, contentHeight: number, viewWidth: number, viewHeight: number): Point {
  const maxX = Math.max(0, (contentWidth - viewWidth) / 2);
  const maxY = Math.max(0, (contentHeight - viewHeight) / 2);
  return {
    x: Math.max(-maxX, Math.min(maxX, pan.x)),
    y: Math.max(-maxY, Math.min(maxY, pan.y)),
  };
}

/** 以光标为锚点缩放（光标坐标相对视口中心），缩放后光标下的图像点保持不动 */
export function zoomPanAt(pan: Point, oldScale: number, newScale: number, cursorX: number, cursorY: number): Point {
  if (!oldScale) return pan;
  const ratio = newScale / oldScale;
  return {
    x: pan.x + (cursorX - pan.x) * (1 - ratio),
    y: pan.y + (cursorY - pan.y) * (1 - ratio),
  };
}

export function normalizeDragRect(x1: number, y1: number, x2: number, y2: number): Rect {
  return {
    x: Math.min(x1, x2),
    y: Math.min(y1, y2),
    width: Math.abs(x2 - x1),
    height: Math.abs(y2 - y1),
  };
}
