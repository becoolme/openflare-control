<script setup lang="ts">
/**
 * UiPageHeader — the top of a page: eyebrow, h1 title and description on the
 * left, page actions on the right (wrapping below on narrow screens).
 *
 *   <UiPageHeader :eyebrow="eyebrow" :title="name" :subtitle="description">
 *     <template #actions><UiButton variant="primary">…</UiButton></template>
 *   </UiPageHeader>
 *
 * Use the `title` / `subtitle` / `eyebrow` slots for markup (I18nText, links,
 * badges); `below` holds extra content under the description.
 */
withDefaults(defineProps<{ eyebrow?: string; title?: string; subtitle?: string }>(), {
  eyebrow: '',
  title: '',
  subtitle: '',
})
</script>

<template>
  <div class="pg-head">
    <div class="pg-head-main">
      <div v-if="eyebrow || $slots.eyebrow" class="gl pg-eyebrow">
        <slot name="eyebrow">{{ eyebrow }}</slot>
      </div>
      <h1 class="pg-t">
        <slot name="title">{{ title }}</slot>
      </h1>
      <p v-if="subtitle || $slots.subtitle" class="muted pg-sub">
        <slot name="subtitle">{{ subtitle }}</slot>
      </p>
      <slot name="below" />
    </div>
    <div v-if="$slots.actions" class="pg-head-acts"><slot name="actions" /></div>
  </div>
</template>
