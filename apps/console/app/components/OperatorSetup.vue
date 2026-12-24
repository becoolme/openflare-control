<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from '~/composables/useI18n'
import { useConsoleAuth as useConsoleAuthDirect } from '~/composables/useConsoleAuth'

const props = withDefaults(
  defineProps<{
    docs: string
    messageKey?: string
    params?: Record<string, string | number>
  }>(),
  { messageKey: 'operatorSetup.notEnabled', params: undefined }
)

const { t } = useI18n()
// Tests stub the auto-imported composable on globalThis; the direct import
// keeps the component usable when a page is mounted without that stub.
const authFn =
  (globalThis as unknown as { useConsoleAuth?: typeof useConsoleAuthDirect }).useConsoleAuth ??
  useConsoleAuthDirect
const auth = authFn()
const isAdmin = computed(
  () => auth.legacyBasicAuth?.value === true || auth.principal?.value?.kind === 'admin'
)
</script>

<template>
  <div class="op-setup" data-operator-setup>
    <p class="op-setup-message" data-operator-message>
      <span
        ><slot name="message">{{ t(props.messageKey, props.params) }}</slot></span
      >
      {{ ' ' }}
      <a
        class="op-setup-link"
        :href="props.docs"
        target="_blank"
        rel="noopener noreferrer"
        data-operator-docs-link
        >{{ t('operatorSetup.docsLink') }}</a
      >
    </p>
    <details v-if="isAdmin && $slots.default" class="op-setup-details" data-operator-admin-details>
      <summary>{{ t('operatorSetup.details') }}</summary>
      <div class="op-setup-details-body"><slot /></div>
    </details>
  </div>
</template>

<style scoped>
.op-setup {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.op-setup-message {
  margin: 0;
  font-size: 13px;
  color: var(--t2);
}
.op-setup-link {
  color: var(--accent);
}
.op-setup-details {
  font-size: 12.5px;
}
.op-setup-details summary {
  cursor: pointer;
  color: var(--t2);
}
.op-setup-details-body {
  margin-top: 6px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
</style>
