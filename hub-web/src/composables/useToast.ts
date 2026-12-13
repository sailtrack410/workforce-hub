// hub-web 轻提示：模块级单例状态 + show 方法
import { ref } from 'vue';

const message = ref('');
let timer: number | undefined;
let remaining = 0;
let startedAt = 0;

function pause() {
  if (timer === undefined) return;
  window.clearTimeout(timer);
  timer = undefined;
  remaining = Math.max(0, remaining - (Date.now() - startedAt));
}

function resume() {
  if (!message.value || timer !== undefined) return;
  startedAt = Date.now();
  timer = window.setTimeout(() => {
    message.value = '';
    timer = undefined;
    remaining = 0;
  }, remaining);
}

export function useToast() {
  function show(text: string) {
    pause();
    message.value = text;
    remaining = 3000;
    resume();
  }
  return { message, show, pause, resume };
}
