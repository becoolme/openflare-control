<script setup lang="ts">
import I18nText from '~/components/I18nText.vue'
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
      ><I18nText keypath="legacyAuth.body"
        ><template #env><code class="mono">CONSOLE_LEGACY_BASIC_AUTH</code></template></I18nText
      ></span
    >
  </UiBanner>
</template>
