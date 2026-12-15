<script setup lang="ts">
import { useI18n } from '~/composables/useI18n'

const { toasts, dismiss } = useToasts()
const { t: translate } = useI18n()
</script>

<template>
  <div class="toasts" aria-live="polite">
    <div v-for="t in toasts" :key="t.id" class="toast" :class="t.kind" role="status">
      <span style="flex: 1; min-width: 0; overflow-wrap: anywhere">{{ t.text }}</span>
      <button class="x" :aria-label="translate('common.dismiss')" @click="dismiss(t.id)">×</button>
    </div>
  </div>
</template>

<style scoped>
.toasts {
  position: fixed;
  /* bottom-centre: bottom-right would cover dialog footers' primary actions */
  bottom: 18px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 300;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  width: max-content;
  max-width: min(420px, calc(100vw - 32px));
}
.toast {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 10px 12px;
  border-radius: 8px;
  font-size: 13px;
  background: var(--s2);
  border: 1px solid var(--b1);
  box-shadow: 0 8px 24px rgb(0 0 0 / 0.35);
}
.toast.ok {
  border-color: var(--ok, #3fb950);
}
.toast.err {
  border-color: var(--err, #f85149);
}
.x {
  background: none;
  border: none;
  color: var(--t3);
  cursor: pointer;
  font-size: 15px;
  line-height: 1;
  padding: 0 2px;
}
.x:hover {
  color: var(--t1);
}
</style>
