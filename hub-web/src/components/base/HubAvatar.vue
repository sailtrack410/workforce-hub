<script setup lang="ts">
/**
 * HubAvatar：方形头像（圆角随尺寸等比）。无图回退人形/机器人图标。
 */
import { computed, ref, watch } from 'vue';
import { Bot, UserRound } from 'lucide-vue-next';

const props = withDefaults(defineProps<{
  label?: string;
  image?: string;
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
const imageFailed = ref(false);
watch(() => props.image, () => { imageFailed.value = false; });
</script>

<template>
  <span class="hw-avatar" :class="{ agent }" :style="{ width: `${px}px`, height: `${px}px`, borderRadius: `${radius}px` }" role="img" :aria-label="label">
    <img v-if="image && !imageFailed" :src="image" :alt="label" loading="lazy" @error="imageFailed = true" />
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
