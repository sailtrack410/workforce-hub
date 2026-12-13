<script setup lang="ts">
/**
 * HubEmpty：空态（圆形图标底 + 标题 + 说明 + 动作区）。
 */
import type { Component } from 'vue';
import { Inbox } from 'lucide-vue-next';

withDefaults(defineProps<{
  title?: string;
  note?: string;
  // 不能给 lucide 图标作 default：Vue 会把函数型默认值当 props 工厂调用，
  // 触发 Inbox.call(null, props) → 解构 { slots } 抛错并冻结渲染调度。默认值改为 null，模板兜底。
  icon?: Component | null;
}>(), {
  title: '暂无数据',
  note: '',
  icon: null,
});
</script>

<template>
  <div class="hw-empty">
    <span class="hw-empty-icon"><component :is="icon ?? Inbox" :size="20" :stroke-width="2" /></span>
    <strong>{{ title }}</strong>
    <small v-if="note">{{ note }}</small>
    <div v-if="$slots.default" class="hw-empty-actions"><slot /></div>
  </div>
</template>

<style scoped>
.hw-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 32px 16px;
  flex: 1;
  text-align: center;
}
.hw-empty-icon {
  display: grid;
  place-items: center;
  width: 60px;
  height: 60px;
  border-radius: var(--hw-radius-panel);
  background: var(--hw-chip);
  color: var(--hw-tertiary);
  margin-bottom: 4px;
}
.hw-empty strong { font-size: var(--hw-font-body); font-weight: 500; color: var(--hw-secondary); }
.hw-empty small { font-size: 12px; color: var(--hw-muted); }
.hw-empty-actions { display: flex; gap: 8px; margin-top: 8px; }
</style>
