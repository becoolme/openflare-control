<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, resolveComponent, watch } from 'vue'
import { useI18n } from '~/composables/useI18n'
import {
  NAV_FOOTER,
  NAV_GROUPS,
  NAV_SETTINGS,
  NAV_SETTINGS_SECTIONS,
  type NavItem,
  type NavKey,
} from '../../utils/nav'
import type { NavIconKey } from '../../utils/localIcons'
import UiNavIcon from '../ui/NavIcon.vue'

const NuxtLink = resolveComponent('NuxtLink')
const { t } = useI18n()
const label = (item: NavItem) =>
  item.literalLabel
    ? item.label
    : t(`nav.${item.key.replace(/\s+(\w)/g, (_match, letter: string) => letter.toUpperCase())}`)
const iconName = (item: NavItem): NavIconKey => {
  if (item.icon) return item.icon
  return item.key.startsWith('Extension:') ? 'Extension' : (item.key as NavIconKey)
}

const props = defineProps<{ active?: NavKey }>()
const features = useFeatures()
const extensions = useExtensions()
const auth = useConsoleAuth()
void features.resolve()
void auth.refresh()
// Ask for extension entries only once the feature is known to be on: while it
// is off the nav endpoint answers OF_FEATURE_DISABLED.
watch(
  () => features.on('extensions'),
  (on) => {
    if (on) void extensions.resolve()
  },
  { immediate: true }
)
const enabled = (item: NavItem) => !item.feature || features.on(item.feature)
const groups = computed(() => {
  const staticGroups = NAV_GROUPS.map((g) => ({ ...g, items: g.items.filter(enabled) })).filter(
    (group) => group.items.length > 0
  )
  if (!extensions.items.value.length) return staticGroups
  return [
    ...staticGroups,
    {
      heading: 'Extensions',
      headingKey: 'nav.group.extensions' as const,
      items: extensions.items.value,
    },
  ]
})
const footer = NAV_FOOTER.filter((item) => item.key !== 'Settings')
const settingsItem = NAV_FOOTER.find((item) => item.key === 'Settings')!
const isAdmin = computed(() => auth.legacyBasicAuth.value || auth.principal.value?.kind === 'admin')
const adminSettings = computed(() => (isAdmin.value ? NAV_SETTINGS : []))
// Settings and its admin pages share one footer row; the pages open in a
// popover above it so they stay visible at the bottom of the sidebar.
const settingsPages = computed<readonly NavItem[]>(() => [
  ...NAV_SETTINGS_SECTIONS,
  ...adminSettings.value,
])
const inSettings = computed(
  () =>
    props.active === 'Settings' ||
    NAV_SETTINGS_SECTIONS.some((item) => item.key === props.active) ||
    NAV_SETTINGS.some((item) => item.key === props.active)
)
const menuOpen = ref(false)
const wrap = ref<HTMLElement | null>(null)
const menu = ref<HTMLElement | null>(null)
const settingsButton = ref<HTMLElement | null>(null)
function closeMenu(restoreFocus = false) {
  const hadMenuFocus =
    typeof document !== 'undefined' && menu.value?.contains(document.activeElement) === true
  menuOpen.value = false
  if (restoreFocus || hadMenuFocus) void nextTick(() => settingsButton.value?.focus())
}
const onPointer = (e: PointerEvent) => {
  if (wrap.value && !wrap.value.contains(e.target as Node)) menuOpen.value = false
}
const onKey = (e: KeyboardEvent) => {
  if (e.key === 'Escape' && menuOpen.value) closeMenu(true)
}
const unlisten = () => {
  document.removeEventListener('pointerdown', onPointer)
  document.removeEventListener('keydown', onKey)
}
watch(menuOpen, (open) => {
  if (open) {
    document.addEventListener('pointerdown', onPointer)
    document.addEventListener('keydown', onKey)
  } else unlisten()
})
onBeforeUnmount(unlisten)
const { latest: updateLatest } = useUpdateAvailable()
useUpdatePolling()
</script>

<template>
  <nav class="side" :aria-label="t('nav.sections')">
    <template v-for="(group, gi) in groups" :key="gi">
      <div v-if="group.heading" class="side-h">
        {{ group.headingKey ? t(group.headingKey) : group.heading }}
      </div>
      <component
        :is="item.to && !item.hardNav ? NuxtLink : 'a'"
        v-for="item in group.items"
        :key="item.key"
        :to="item.to && !item.hardNav ? item.to : undefined"
        :href="item.hardNav && item.to ? String(item.to) : item.to ? undefined : '#'"
        class="nv"
        :class="{ on: item.key === active }"
        :aria-current="item.key === active ? 'page' : undefined"
        :data-k="item.key"
        ><UiNavIcon :name="iconName(item)" /><span>{{ label(item) }}</span
        ><span v-if="item.count !== undefined" class="cnt">{{ item.count }}</span></component
      >
    </template>
    <div style="flex: 1; min-height: 16px"></div>
    <component
      :is="item.to ? NuxtLink : 'a'"
      v-for="item in footer"
      :key="item.key"
      :to="item.to"
      :href="item.to ? undefined : '#'"
      class="nv"
      :class="{ on: item.key === active }"
      :aria-current="item.key === active ? 'page' : undefined"
      :data-k="item.key"
      ><UiNavIcon :name="iconName(item)" /><span>{{ label(item) }}</span></component
    >
    <div ref="wrap" class="nv-set">
      <div
        v-if="menuOpen"
        ref="menu"
        class="menu nv-pop"
        role="menu"
        :aria-label="t('nav.Settings')"
      >
        <NuxtLink
          v-for="item in settingsPages"
          :key="item.key"
          :to="item.to"
          role="menuitem"
          :class="{ hl: item.key === active }"
          :aria-current="item.key === active ? 'page' : undefined"
          :data-k="item.key"
          @click="closeMenu()"
          ><span>{{ label(item) }}</span
          ><span
            v-if="item.key === 'SettingsPlatform' && updateLatest"
            class="upd-dot"
            role="img"
            :aria-label="t('nav.updateAvailable', { version: updateLatest })"
            :title="t('nav.updateAvailable', { version: updateLatest })"
            ><UiIcon name="arrup" :size="11" /></span
        ></NuxtLink>
      </div>
      <button
        ref="settingsButton"
        type="button"
        class="nv"
        :class="{ on: inSettings }"
        aria-haspopup="menu"
        :aria-expanded="menuOpen"
        :data-k="settingsItem.key"
        @click="menuOpen = !menuOpen"
      >
        <UiNavIcon :name="iconName(settingsItem)" /><span>{{ label(settingsItem) }}</span
        ><span
          v-if="updateLatest"
          class="upd-dot"
          role="img"
          :aria-label="t('nav.updateAvailable', { version: updateLatest })"
          :title="t('nav.updateAvailable', { version: updateLatest })"
          ><UiIcon name="arrup" :size="11" /></span
        ><UiIcon name="chev" :size="12" class="nv-chev" :class="{ open: menuOpen }" />
      </button>
    </div>
  </nav>
</template>

<style scoped>
.nv-set {
  position: relative;
}
button.nv {
  width: 100%;
  border: 0;
  background: none;
  font: inherit;
  font-size: 13.5px;
  cursor: pointer;
  text-align: left;
}
.nv-chev {
  margin-left: auto;
  opacity: 0.6;
  transform: rotate(180deg);
  transition: transform 0.15s;
}
.nv-chev.open {
  transform: none;
}
.upd-dot + .nv-chev {
  margin-left: 6px;
}
/* Opens upward from the footer row, matching its width. */
.nv-pop {
  bottom: calc(100% + 6px);
  left: 0;
  right: 0;
  min-width: 0;
}
.upd-dot {
  display: grid;
  place-items: center;
  width: 18px;
  height: 18px;
  margin-left: auto;
  border-radius: 50%;
  color: var(--ok, #2f9e44);
  background: color-mix(in srgb, var(--ok, #2f9e44) 14%, transparent);
}
.upd-dot :deep(svg) {
  stroke-width: 2.5;
}
</style>
