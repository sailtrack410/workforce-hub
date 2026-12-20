<script setup lang="ts">
/**
 * HubAvatar：方形头像（圆角随尺寸等比）。无图回退人形/机器人图标。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { Bot, UserRound } from 'lucide-vue-next';
import type { EntityId } from '@/api/types';
import { useAvatar } from '@/composables/useAvatar';

const props = withDefaults(defineProps<{
  label?: string;
  image?: string;
  attachmentId?: EntityId | null;
  size?: 'xs' | 'sm' | 'md' | 'lg' | 'xl';
  agent?: boolean;
}>(), {
  label: '',
  image: '',
  size: 'md',
  agent: false,
});

const SIZE: Record<string, number> = { xs: 24, sm: 32, md: 40, lg: 48, xl: 64 };
const px = computed(() => SIZE[props.size]);
const radius = computed(() => Math.round(px.value * 0.16));
const root = ref<HTMLElement | null>(null);
const visible = ref(false);
let observer: IntersectionObserver | undefined;
onMounted(() => {
  if (!root.value || typeof IntersectionObserver === 'undefined') {
    visible.value = true;
    return;
  }
  // 长通讯录和历史消息只为即将进入视口的头像换票。
  observer = new IntersectionObserver(([entry]) => {
    if (!entry.isIntersecting) return;
    visible.value = true;
    observer?.disconnect();
  }, { rootMargin: '120px' });
  observer.observe(root.value);
});
onBeforeUnmount(() => observer?.disconnect());
const avatar = useAvatar(() => visible.value && !props.image ? props.attachmentId : null);
const source = computed(() => props.image || avatar.value);
const imageFailed = ref(false);
watch(source, () => { imageFailed.value = false; });
</script>

<template>
  <span ref="root" class="hw-avatar" :class="{ agent }" :style="{ width: `${px}px`, height: `${px}px`, borderRadius: `${radius}px` }" role="img" :aria-label="label">
    <img v-if="source && !imageFailed" :key="source" :src="source" :alt="label" loading="lazy" @error="imageFailed = true" />
    <span v-else class="hw-avatar-fallback"><component :is="agent ? Bot : UserRound" :size="Math.round(px * 0.5)" :stroke-width="2" aria-hidden="true" /></span>
  </span>
</template>

<style scoped>
.hw-avatar {
  display: inline-grid;
  place-items: center;
  flex: none;
  overflow: hidden;
}
.hw-avatar img { width: 100%; height: 100%; object-fit: cover; display: block; }
.hw-avatar-fallback {
  display: grid;
  place-items: center;
  width: 100%;
  height: 100%;
  font-weight: 500;
  user-select: none;
  background: var(--hw-track);
  color: var(--hw-secondary);
}
.hw-avatar.agent .hw-avatar-fallback {
  background: var(--hw-sky);
  color: var(--hw-primary);
}
</style>
