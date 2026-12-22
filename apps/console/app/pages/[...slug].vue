<script setup lang="ts">
import { useI18n } from '~/composables/useI18n'

const { t } = useI18n()
</script>

<template>
  <section class="card" style="max-width: 560px; margin: 48px auto; padding: 24px">
    <h1 style="margin: 0 0 8px; font-size: 22px">{{ t('notFound.title') }}</h1>
    <p class="muted" style="margin: 0 0 16px; font-size: 13.5px">{{ t('notFound.body') }}</p>
    <NuxtLink class="lnk" to="/workers">{{ t('notFound.back') }}</NuxtLink>
  </section>
</template>
