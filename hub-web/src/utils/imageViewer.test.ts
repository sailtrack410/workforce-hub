import { expect, it } from 'vitest';
import { clampPan, clampZoom, fitScale, formatFileSize, normalizeDragRect, orientedSize, zoomPanAt } from './imageViewer';

it('旋转 90°/270° 宽高互换，适应窗口比例不超过 1', () => {
  expect(orientedSize(400, 300, 90)).toEqual({ width: 300, height: 400 });
  expect(orientedSize(400, 300, 180)).toEqual({ width: 400, height: 300 });
  expect(fitScale(1600, 1000, 800, 600)).toBe(0.5);
  expect(fitScale(400, 300, 800, 600)).toBe(1);
  expect(fitScale(1600, 1000, 800, 600, 90)).toBeCloseTo(0.375);
});

it('缩放钳制在范围内，平移只允许在内容超出视口的方向上', () => {
  expect(clampZoom(100)).toBe(8);
  expect(clampZoom(0.0001)).toBe(0.05);
  expect(clampPan({ x: 500, y: -300 }, 1600, 800, 1000, 600)).toEqual({ x: 300, y: -100 });
  expect(clampPan({ x: 50, y: 50 }, 800, 400, 1000, 600)).toEqual({ x: 0, y: 0 });
});

it('以光标为锚点缩放后光标下的图像点保持不动', () => {
  const pan = { x: 10, y: -20 };
  const cursor = { x: 100, y: 50 };
  const next = zoomPanAt(pan, 1, 2, cursor.x, cursor.y);
  const imagePoint = { x: cursor.x - pan.x, y: cursor.y - pan.y };
  expect(next.x + 2 * imagePoint.x).toBeCloseTo(cursor.x);
  expect(next.y + 2 * imagePoint.y).toBeCloseTo(cursor.y);
});

it('拖拽矩形归一化与文件体积格式化', () => {
  expect(normalizeDragRect(100, 80, 20, 10)).toEqual({ x: 20, y: 10, width: 80, height: 70 });
  expect(formatFileSize(3355443)).toBe('3.2MB');
  expect(formatFileSize(880000)).toBe('859.4KB');
  expect(formatFileSize(0)).toBe('');
});
