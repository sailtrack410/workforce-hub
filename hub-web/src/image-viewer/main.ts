import { createApp } from 'vue';
import ImageViewerWindow from '@/views/ImageViewerWindow.vue';
import '@/styles/tokens.css';

// 独立图片查看窗口入口：不挂主应用壳、路由和登录态，只读主进程给的图片清单
if (window.workforceDesktop?.platform) {
  document.body.dataset.desktopPlatform = window.workforceDesktop.platform;
  for (const kind of ['error', 'unhandledrejection']) window.addEventListener(kind, () => { void window.workforceDesktop?.reportError(kind).catch(() => undefined); });
}

createApp(ImageViewerWindow).mount('#app');
