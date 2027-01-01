<script setup lang="ts">
/** The frame of the signed-out account pages (setup, invitations, password
 *  resets): the same card as the sign-in page. */
import LanguageSwitcher from '~/components/shell/LanguageSwitcher.vue'
import ShellLogo from '~/components/shell/Logo.vue'
import { useI18n } from '~/composables/useI18n'

defineProps<{ title: string; busy?: boolean }>()
const { t } = useI18n()
</script>

<template>
  <main class="account-page">
    <div class="account-card card" :aria-busy="busy">
      <div class="account-head">
        <ShellLogo />
        <LanguageSwitcher />
      </div>
      <div>
        <div class="gl" style="margin-bottom: 6px">{{ t('signIn.console') }}</div>
        <h1 class="account-title">{{ title }}</h1>
      </div>
      <slot />
    </div>
  </main>
</template>

<style scoped>
.account-page {
  min-height: 100vh;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px 16px;
  box-sizing: border-box;
}
.account-card {
  width: 100%;
  max-width: 420px;
  padding: 24px 24px 20px;
  display: flex;
  flex-direction: column;
  gap: 18px;
}
.account-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
}
.account-title {
  margin: 0;
  font-size: 22px;
  font-weight: 600;
  letter-spacing: -0.02em;
}
:slotted(.account-form) {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
:slotted(.account-error) {
  margin: 0;
  color: var(--err);
  font-size: 13px;
}
:slotted(.account-hint) {
  margin: 0;
  font-size: 12.5px;
  line-height: 1.5;
}
:slotted(.account-link) {
  color: var(--accent);
  font-size: 12.5px;
  text-decoration: none;
}
</style>
