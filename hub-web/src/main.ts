import { createApp } from 'vue';
import { createPinia } from 'pinia';
import App from './App.vue';
import { router } from './router';
import './styles/tokens.css';
import { loadPreferences } from '@/services/preferences';

if (window.workforceDesktop?.platform) {
  document.body.dataset.desktopPlatform = window.workforceDesktop.platform;
  for (const kind of ['error', 'unhandledrejection']) window.addEventListener(kind, () => { void window.workforceDesktop?.reportError(kind).catch(() => undefined); });
}

void loadPreferences().catch(() => undefined).finally(() => {
  const app = createApp(App).use(createPinia()).use(router);
  // 等首轮路由解析完成后再挂载：独立图片查看窗口等裸页不能先闪出主壳并触发登录跳转
  void router.isReady().catch(() => undefined).finally(() => app.mount('#app'));
});
