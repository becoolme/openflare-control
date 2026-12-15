<script setup lang="ts">
import { workerPath } from '~/utils/workerPath'
import { useI18n } from '~/composables/useI18n'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { crumbDisplayLabel, type Crumb } from '../../utils/nav'
import LanguageSwitcher from './LanguageSwitcher.vue'
import ShellLogo from './Logo.vue'
import ThemeToggle from './ThemeToggle.vue'

defineProps<{ crumbs: Crumb[] }>()
const { t } = useI18n()
const crumbLabel = (crumb: Crumb) => crumbDisplayLabel(crumb, t)
const { cells, cellId, pending: cellsPending, error: cellsError, refresh } = useCellSelection()
const {
  teams,
  teamId,
  pending: teamsPending,
  error: teamsError,
  refresh: refreshTeams,
} = useTeamSelection()
const auth = useConsoleAuth()
const toasts = useToasts()
const signingOut = ref(false)
async function signOut() {
  signingOut.value = true
  try {
    if (!(await auth.signOut())) {
      toasts.err(t('topbar.signOutFailed'))
    }
  } finally {
    signingOut.value = false
  }
}
onMounted(() => {
  refresh()
  refreshTeams()
  void auth.refresh()
  window.addEventListener('keydown', onKey)
})
onBeforeUnmount(() => window.removeEventListener('keydown', onKey))

const navOpen = useState('nav-open', () => false)
const activeCellInfo = computed(() => cells.value.find((c) => c.cellId === cellId.value))
const cellStatusTone = computed(() => {
  const status = activeCellInfo.value?.status
  if (status === 'DRAINING') return 'err'
  if (status === 'ACTIVE') return 'ok'
  return 'neu'
})
const cellStatusText = computed(() => {
  const status = activeCellInfo.value?.status
  if (status === 'DRAINING') return t('topbar.cellDraining')
  if (status === 'ACTIVE') return t('topbar.cellActive')
  if (cellsPending.value && !cells.value.length) return t('topbar.cellChecking')
  return t('topbar.cellUnknown')
})
const router = useRouter()
const { activeCell } = useCellSelection()
const paletteOpen = ref(false)
const paletteQuery = ref('')
const paletteInput = ref<HTMLInputElement | null>(null)
const paletteDialog = ref<HTMLElement | null>(null)
const searchButton = ref<HTMLElement | null>(null)
const paletteActive = ref(0)
const paletteWorkers = ref<{ name: string; teamId: string }[]>([])
const paletteLoading = ref(false)
const paletteError = ref<string | null>(null)
let paletteSeq = 0

function onKey(e: KeyboardEvent) {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault()
    paletteOpen.value = !paletteOpen.value
  }
}
watch(paletteOpen, async (openNow) => {
  if (!openNow) {
    // The watcher runs before the teleport is removed, so this still knows
    // whether closing strands focus inside the palette.
    const hadPaletteFocus = paletteDialog.value?.contains(document.activeElement) === true
    if (hadPaletteFocus) await nextTick()
    if (hadPaletteFocus) searchButton.value?.focus()
    return
  }
  const seq = ++paletteSeq
  paletteQuery.value = ''
  paletteActive.value = 0
  paletteError.value = null
  await nextTick()
  paletteInput.value?.focus()
  if (activeCell.value) {
    paletteLoading.value = true
    try {
      const data = await consoleApi<{ workers: { name: string; teamId: string }[] }>(
        `/api/v1/cells/${encodeURIComponent(activeCell.value)}/workers`
      )
      if (seq !== paletteSeq) return
      paletteWorkers.value = data.workers
    } catch (e) {
      if (seq !== paletteSeq) return
      paletteWorkers.value = []
      paletteError.value = e instanceof Error ? e.message : String(e)
    } finally {
      if (seq === paletteSeq) paletteLoading.value = false
    }
  }
})
watch(paletteQuery, () => {
  paletteActive.value = 0
})

const PAGES = computed(() => [
  { kind: t('topbar.kind.page'), label: t('topbar.pages.workers'), to: '/workers' },
  { kind: t('topbar.kind.page'), label: t('topbar.pages.d1'), to: '/d1' },
  { kind: t('topbar.kind.page'), label: t('topbar.pages.kv'), to: '/kv' },
  { kind: t('topbar.kind.page'), label: t('topbar.pages.r2'), to: '/r2' },
  { kind: t('topbar.kind.page'), label: t('topbar.pages.queues'), to: '/queues' },
  { kind: t('topbar.kind.page'), label: t('topbar.pages.durableObjects'), to: '/durable-objects' },
  { kind: t('topbar.kind.page'), label: t('topbar.pages.workflows'), to: '/workflows' },
  { kind: t('topbar.kind.page'), label: t('topbar.pages.hyperdrive'), to: '/hyperdrive' },
  { kind: t('topbar.kind.page'), label: t('topbar.pages.storage'), to: '/storage' },
])
const paletteItems = computed(() => {
  const q = paletteQuery.value.trim().toLowerCase()
  const workerEntries = paletteWorkers.value.map((w) => ({
    kind: t('topbar.kind.worker'),
    label: `${w.teamId} / ${w.name}`,
    to: workerPath(w),
  }))
  const all = [...PAGES.value, ...workerEntries]
  if (!q) return all.slice(0, 12)
  return all.filter((i) => i.label.toLowerCase().includes(q)).slice(0, 12)
})
function go(to: string) {
  paletteOpen.value = false
  void router.push(to)
}
function goActive() {
  const item = paletteItems.value[paletteActive.value] ?? paletteItems.value[0]
  if (item) go(item.to)
}
function paletteLinks() {
  return Array.from(paletteDialog.value?.querySelectorAll<HTMLElement>('.pal-item') ?? [])
}
function focusPaletteItem(index: number) {
  const links = paletteLinks()
  if (!links.length) return
  paletteActive.value = Math.max(0, Math.min(index, links.length - 1))
  const target = links[paletteActive.value]
  target?.focus()
  target?.scrollIntoView({ block: 'nearest' })
}
function onPaletteKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape') {
    event.preventDefault()
    paletteOpen.value = false
    return
  }
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
  const links = paletteLinks()
  if (!links.length) return
  event.preventDefault()
  const focused = links.indexOf(document.activeElement as HTMLElement)
  const base = focused >= 0 ? focused : paletteActive.value
  if (event.key === 'Home') focusPaletteItem(0)
  else if (event.key === 'End') focusPaletteItem(links.length - 1)
  else if (event.key === 'ArrowDown') focusPaletteItem(focused >= 0 ? base + 1 : base + 1)
  else focusPaletteItem(focused >= 0 ? base - 1 : links.length - 1)
}
</script>

<template>
  <header class="top">
    <button
      type="button"
      class="ibtn nav-toggle"
      :aria-label="t('topbar.toggleNavigation')"
      :aria-expanded="navOpen"
      @click="navOpen = !navOpen"
    >
      <svg
        width="16"
        height="16"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        aria-hidden="true"
      >
        <path d="M4 7h16M4 12h16M4 17h16" />
      </svg>
    </button>
    <slot name="logo"><ShellLogo /></slot>
    <span class="sep" aria-hidden="true">/</span>
    <span class="crumb" :title="t('topbar.team')">
      <UiSelect
        v-if="teams.length > 0 || !teamsError"
        v-model="teamId"
        :aria-label="t('topbar.team')"
        variant="bare"
      >
        <option v-if="teamsPending && teams.length === 0" :value="null">{{
          t('topbar.loadingTeams')
        }}</option>
        <option v-else-if="teams.length === 0" :value="null">{{ t('common.noTeam') }}</option>
        <option v-for="t in teams" :key="t.teamId" :value="t.teamId">{{
          t.name ?? t.teamId
        }}</option>
      </UiSelect>
      <template v-if="teamsError">
        <span
          role="alert"
          data-test="team-load-error"
          :title="teamsError"
          style="color: var(--err); font-size: 12px"
          >{{ t('topbar.teamsLoadFailed') }}</span
        >
        <UiButton variant="secondary" size="sm" :disabled="teamsPending" @click="refreshTeams()">{{
          t('common.retry')
        }}</UiButton>
      </template>
    </span>
    <span class="sep" aria-hidden="true">/</span>
    <span class="crumb" :title="t('topbar.cell')">
      <span
        v-if="!cellsError && (cells.length > 0 || cellsPending)"
        class="st"
        :class="cellStatusTone"
        style="font-size: 12px"
        data-test="cell-status"
        ><i></i>{{ cellStatusText }}</span
      >
      <UiSelect
        v-if="cells.length > 0 || !cellsError"
        v-model="cellId"
        :aria-label="t('topbar.cell')"
        variant="bare"
      >
        <option v-if="cellsPending && cells.length === 0" :value="null">{{
          t('topbar.loadingCells')
        }}</option>
        <option v-else-if="cells.length === 0" :value="null">{{ t('common.noCell') }}</option>
        <option v-for="cell in cells" :key="cell.cellId" :value="cell.cellId">
          {{ cell.cellId }}
        </option>
      </UiSelect>
      <template v-if="cellsError">
        <span
          role="alert"
          data-test="cell-load-error"
          :title="cellsError"
          style="color: var(--err); font-size: 12px"
          >{{ t('topbar.cellsLoadFailed') }}</span
        >
        <UiButton variant="secondary" size="sm" :disabled="cellsPending" @click="refresh()">{{
          t('common.retry')
        }}</UiButton>
      </template>
    </span>
    <template v-for="(crumb, index) in crumbs" :key="index">
      <span class="sep" aria-hidden="true">/</span>
      <span
        v-if="index === crumbs.length - 1"
        class="crumb crumb-data"
        style="color: var(--t1)"
        :title="crumbLabel(crumb)"
        ><span>{{ crumbLabel(crumb) }}</span></span
      >
      <NuxtLink
        v-else-if="crumb.to"
        :to="crumb.to"
        class="crumb crumb-data"
        :title="crumbLabel(crumb)"
        ><span>{{ crumbLabel(crumb) }}</span></NuxtLink
      >
      <span v-else class="crumb crumb-data" :title="crumbLabel(crumb)"
        ><span>{{ crumbLabel(crumb) }}</span></span
      >
    </template>
    <div style="flex: 1; min-width: 12px"></div>
    <button ref="searchButton" type="button" class="search" @click="paletteOpen = true">
      <svg
        width="14"
        height="14"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <circle cx="11" cy="11" r="7" />
        <path d="m20 20-3.5-3.5" />
      </svg>
      <span style="flex: 1">{{ t('topbar.search') }}</span><kbd>⌘K</kbd>
    </button>
    <a
      href="https://github.com/becoolme/openflare-control/tree/main/docs"
      target="_blank"
      rel="noopener"
      class="btn btn-sm"
      style="color: var(--t3)"
      >{{ t('topbar.openDocs') }}</a
    >
    <LanguageSwitcher />
    <ThemeToggle />
    <span v-if="auth.principal.value" class="acct" data-test="account">
      <span
        class="mono acct-login"
        :title="t('topbar.signedInAs', { login: auth.principal.value.login })"
        >{{ auth.principal.value.login }}</span
      >
      <UiButton size="sm" data-test="sign-out" :loading="signingOut" @click="signOut">{{
        t('topbar.signOut')
      }}</UiButton>
    </span>
    <Teleport to="body">
      <div
        v-if="paletteOpen"
        class="dlg-backdrop"
        style="align-items: flex-start; padding-top: 14vh"
        @click.self="paletteOpen = false"
      >
        <div
          ref="paletteDialog"
          class="dlg"
          role="dialog"
          :aria-label="t('topbar.commandPalette')"
          style="width: 520px; overflow: hidden"
          @keydown="onPaletteKeydown"
        >
          <input
            ref="paletteInput"
            v-model="paletteQuery"
            type="text"
            :placeholder="t('topbar.jumpPlaceholder')"
            :aria-label="t('common.search')"
            style="
              width: 100%;
              padding: 14px 16px;
              background: none;
              border: none;
              border-bottom: 1px solid var(--b1);
              outline: none;
              color: inherit;
              font: inherit;
              font-size: 14px;
              box-sizing: border-box;
            "
            @keydown.enter="goActive"
          />
          <div style="max-height: 300px; overflow-y: auto; padding: 6px">
            <a
              v-for="(item, index) in paletteItems"
              :key="item.to"
              :href="item.to"
              class="pal-item"
              :class="{ 'is-active': index === paletteActive }"
              style="
                display: flex;
                gap: 10px;
                align-items: center;
                padding: 9px 10px;
                border-radius: 6px;
              "
              @mouseenter="paletteActive = index"
              @click.prevent="go(item.to)"
            >
              <span class="kind mono" style="font-size: 11px; min-width: 64px">{{
                item.kind
              }}</span>{{ item.label }}
            </a>
            <div
              v-if="paletteLoading"
              class="muted"
              style="padding: 14px 10px; font-size: 13px"
              role="status"
              >Loading workers…</div
            >
            <div
              v-else-if="paletteError"
              class="muted"
              style="padding: 14px 10px; font-size: 13px"
              role="alert"
              >Couldn't load workers — pages are still available.
              <span class="mono">{{ paletteError }}</span></div
            >
            <div
              v-else-if="paletteItems.length === 0"
              class="muted"
              style="padding: 14px 10px; font-size: 13px"
              >{{ t('topbar.noMatches') }}</div
            >
          </div>
        </div>
      </div>
    </Teleport>
  </header>
</template>

<style>
/* Route-param crumbs (worker / bucket / project names) are unbounded:
   cap them and ellipsize instead of pushing search and account off-screen. */
.crumb-data {
  min-width: 0;
  max-width: 40ch;
}
.crumb-data > span {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.acct {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}
.acct-login {
  font-size: 12px;
  color: var(--t3);
  max-width: 140px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
@media (max-width: 720px) {
  .acct-login {
    display: none;
  }
}
.pal-item,
.pal-item:visited {
  color: inherit;
  text-decoration: none;
  font-size: 13.5px;
}
.pal-item:hover,
.pal-item.is-active,
.pal-item:focus-visible {
  background: var(--b1);
  outline: none;
}
.pal-item .kind {
  color: var(--t3);
  opacity: 0.7;
}
</style>
