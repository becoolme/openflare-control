<script lang="ts">
export interface TabListItem {
  id: string
  label: string
  disabled?: boolean
  /** Tooltip, e.g. why the tab is disabled. */
  title?: string
}
</script>

<script setup lang="ts">
/**
 * UiTabList — in-page tabs that switch a panel without navigating (UiTabs /
 * UiTab are route links). Renders a `role="tablist"` of buttons with roving
 * focus: arrow keys, Home and End move between enabled tabs and select them.
 * Give the panel `role="tabpanel"`, `:id="panelId"` and
 * `:aria-labelledby="tabId(active)"`; `tabId` follows the `${idPrefix}-${id}`
 * pattern.
 */
import { ref } from 'vue'

const props = defineProps<{
  items: TabListItem[]
  /** Accessible name of the tab list. */
  label: string
  idPrefix: string
  panelId: string
}>()
const active = defineModel<string>({ required: true })
const buttons = ref<HTMLButtonElement[]>([])

function move(event: KeyboardEvent, index: number) {
  const enabled = props.items.map((item, i) => (item.disabled ? -1 : i)).filter((i) => i >= 0)
  if (!enabled.length) return
  const at = enabled.indexOf(index)
  let next: number | undefined
  if (event.key === 'ArrowRight') next = enabled[(at + 1) % enabled.length]
  else if (event.key === 'ArrowLeft') next = enabled[(at - 1 + enabled.length) % enabled.length]
  else if (event.key === 'Home') next = enabled[0]
  else if (event.key === 'End') next = enabled[enabled.length - 1]
  else return
  event.preventDefault()
  if (next === undefined) return
  active.value = props.items[next]!.id
  buttons.value[next]?.focus()
}
</script>

<template>
  <div class="sub ui-tablist" role="tablist" :aria-label="label">
    <button
      v-for="(item, index) in items"
      :id="`${idPrefix}-${item.id}`"
      :key="item.id"
      ref="buttons"
      type="button"
      role="tab"
      :class="{ on: item.id === active }"
      :aria-selected="item.id === active"
      :aria-controls="panelId"
      :tabindex="item.id === active ? 0 : -1"
      :disabled="item.disabled"
      :title="item.title"
      :data-tab="item.id"
      @click="active = item.id"
      @keydown="move($event, index)"
    >
      {{ item.label }}
    </button>
  </div>
</template>
