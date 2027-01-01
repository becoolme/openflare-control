<script setup lang="ts">
/**
 * UiCardHeader — the compact title strip at the top of a small `.card`
 * (`.ch-h`): a 13px title on the left, and on the right a muted hint, a
 * mono value, or whatever the default slot holds (badges, buttons, links).
 *
 *   <section class="card">
 *     <UiCardHeader :title="heading" :hint="note" />
 *     <UiCardHeader :title="heading" :value="count"><UiBadge>…</UiBadge></UiCardHeader>
 *     …
 *   </section>
 *
 * With both a hint and slot content, the hint sits beside the title and the
 * slot goes right. Use `UiPanelHeader` for a `.card.pnl` section header.
 */
withDefaults(
  defineProps<{
    title?: string
    hint?: string
    value?: string | number
    mono?: boolean
  }>(),
  { title: '', hint: '', value: '', mono: false }
)
</script>

<template>
  <div class="ch-h">
    <div v-if="(hint || $slots.hint) && $slots.default" class="ch-hd">
      <span class="t" :class="{ mono }"
        ><slot name="title">{{ title }}</slot></span
      >
      <span class="ch-hint"
        ><slot name="hint">{{ hint }}</slot></span
      >
    </div>
    <template v-else>
      <span class="t" :class="{ mono }"
        ><slot name="title">{{ title }}</slot></span
      >
      <span v-if="hint || $slots.hint" class="ch-hint"
        ><slot name="hint">{{ hint }}</slot></span
      >
    </template>
    <span v-if="value !== ''" class="v">{{ value }}</span>
    <slot />
  </div>
</template>
