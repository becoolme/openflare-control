<script setup lang="ts">
/** Shown while the operator still runs the deprecated HTTP Basic console
 *  mode (`CONSOLE_LEGACY_BASIC_AUTH=true`). */
const { legacyBasicAuth, refresh } = useConsoleAuth()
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
      >This console uses deprecated HTTP Basic sign-in (<code class="mono"
        >CONSOLE_LEGACY_BASIC_AUTH</code
      >). It cannot be signed out of or revoked and will be removed in a future release. Unset the
      variable to switch to session sign-in.</span
    >
  </UiBanner>
</template>
