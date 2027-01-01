<script setup lang="ts">
/**
 * UiPanelHeader — the header row of a `.card.pnl`: title (h2 by default),
 * optional description under it, and actions on the right.
 *
 *   <section class="card pnl">
 *     <UiPanelHeader :title="heading" :subtitle="summary">
 *       <template #actions><UiButton size="sm">…</UiButton></template>
 *     </UiPanelHeader>
 *     …
 *   </section>
 *
 * `level` picks the heading tag so the outline stays right inside nested
 * cards. Use the `title` / `subtitle` slots for markup.
 */
withDefaults(
  defineProps<{
    title?: string
    subtitle?: string
    level?: 'h2' | 'h3' | 'h4'
    tag?: 'header' | 'div'
  }>(),
  { title: '', subtitle: '', level: 'h2', tag: 'header' }
)
</script>

<template>
  <component :is="tag" class="pnl-h">
    <div v-if="subtitle || $slots.subtitle" class="pnl-hd">
      <component :is="level" class="pnl-t"
        ><slot name="title">{{ title }}</slot></component
      >
      <p class="pnl-sub"
        ><slot name="subtitle">{{ subtitle }}</slot></p
      >
    </div>
    <component :is="level" v-else class="pnl-t"
      ><slot name="title">{{ title }}</slot></component
    >
    <div v-if="$slots.actions" class="pnl-acts"><slot name="actions" /></div>
  </component>
</template>
