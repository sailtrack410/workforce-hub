<script setup lang="ts">
/**
 * HubToast：轻提示（底部居中 pill，2.6s 自动消失）。
 * 配合 composables/useToast 使用。
 */
import { useToast } from '@/composables/useToast';

withDefaults(defineProps<{ message?: string }>(), { message: '' });
const { pause, resume } = useToast();
</script>

<template>
  <transition name="hw-toast">
    <div v-if="message" class="hw-toast" role="status" aria-live="polite" @mouseenter="pause" @mouseleave="resume">{{ message }}</div>
  </transition>
</template>

<style scoped>
.hw-toast {
  position: fixed;
  left: 50%;
  top: 72px;
  transform: translateX(-50%);
  z-index: 70;
  width: max-content;
  max-width: min(600px, calc(100vw - 32px));
  padding: var(--hw-space-3) var(--hw-space-4);
  border: 1px solid var(--hw-border);
  border-radius: var(--hw-radius-panel);
  background: var(--hw-card);
  color: var(--hw-ink);
  font-size: var(--hw-font-body);
  overflow-wrap: anywhere;
  box-shadow: var(--hw-shadow-menu);
}
.hw-toast-enter-active, .hw-toast-leave-active { transition: opacity 0.25s var(--hw-ease), transform 0.25s var(--hw-ease); }
.hw-toast-enter-from, .hw-toast-leave-to { opacity: 0; transform: translate(-50%, 8px); }
</style>
