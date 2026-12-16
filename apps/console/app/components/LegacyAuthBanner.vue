<script setup lang="ts">
import { useI18n } from '~/composables/useI18n'

/** Shown while the operator still runs the deprecated HTTP Basic console
 *  mode (`CONSOLE_LEGACY_BASIC_AUTH=true`). */
const { legacyBasicAuth, refresh } = useConsoleAuth()
const { t } = useI18n()
onMounted(() => void refresh())
</script>

<template>
  <UiBanner
    v-if="legacyBasicAuth"
    tone="warn"
    icon="warn"
    role="status"
    data-test="legacy-auth-banner"
    style="margin: 12px 16px 0"
  >
    <span
      >{{ t('legacyAuth.beforeEnv') }}<code class="mono">CONSOLE_LEGACY_BASIC_AUTH</code
      >{{ t('legacyAuth.afterEnv') }}</span
    >
  </UiBanner>
</template>
