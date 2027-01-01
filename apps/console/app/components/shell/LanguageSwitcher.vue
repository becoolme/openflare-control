<script setup lang="ts">
import { useI18n, type Locale } from '~/composables/useI18n'

const { locale, locales, setLocale, t } = useI18n()

function select(value: unknown) {
  if (typeof value === 'string') setLocale(value as Locale)
}
</script>

<template>
  <label class="locale-switch" :title="t('locale.label')">
    <span class="sr-only">{{ t('locale.label') }}</span>
    <UiSelect
      :model-value="locale"
      variant="bare"
      :aria-label="t('locale.label')"
      data-test="locale-switcher"
      @update:model-value="select"
    >
      <option v-for="code in locales" :key="code" :value="code">{{ t(`locale.${code}`) }}</option>
    </UiSelect>
  </label>
</template>

<style scoped>
.locale-switch {
  display: inline-flex;
  align-items: center;
  font-size: 12.5px;
  color: var(--t2);
  min-width: 74px;
}
.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}
</style>
