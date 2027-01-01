<script setup lang="ts">
import { workerPath } from '~/utils/workerPath'
import { useI18n } from '~/composables/useI18n'
import { confirmDirtyDiscard, contextDirtyGuardActive } from '~/composables/useDirtyGuard'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { crumbDisplayLabel, type Crumb } from '../../utils/nav'
import { consoleRouteFeatureIds, ownedConsoleFeatures } from '~/utils/features'
import {
  paletteTerms,
  rankMatches,
  visibleCommands,
  visiblePages,
  type PaletteAccess,
  type PaletteCommandId,
} from '~/utils/palette'
import { statusLabel } from '~/utils/statusLabel'
import LanguageSwitcher from './LanguageSwitcher.vue'
import ShellLogo from './Logo.vue'
import ThemeToggle from './ThemeToggle.vue'

defineProps<{ crumbs: Crumb[] }>()
const { t } = useI18n()
const crumbLabel = (crumb: Crumb) => crumbDisplayLabel(crumb, t)
const {
  cells,
  cellId,
  activeCell,
  pending: cellsPending,
  error: cellsError,
  refresh,
} = useCellSelection()
const {
  teams,
  teamId,
  activeTeam,
  pending: teamsPending,
  error: teamsError,
  refresh: refreshTeams,
} = useTeamSelection()
const auth = useConsoleAuth()
const features = useFeatures()
void features.resolve()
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
function selectionValue(value: unknown) {
  return value == null ? null : String(value)
}
function effectiveSelection(value: unknown) {
  return selectionValue(value) ?? ''
}
function confirmContextSelection(value: unknown, current: () => string, apply: () => void) {
  const initialCurrent = current()
  if (effectiveSelection(value) === initialCurrent) return true
  if (!contextDirtyGuardActive.value) return true
  // The native/select model is synchronous, but the shared alert dialog is
  // not. Veto the pick now, restore the current option, and apply the pending
  // selection only if the shared confirmation resolves to discard. Re-read
  // the context then: an asynchronous refresh or unmount must not turn the
  // deferred click into a stale write.
  void confirmDirtyDiscard({ contextSwitch: true }).then((confirmed) => {
    if (!confirmed || !shellMounted || current() !== initialCurrent) return
    apply()
  })
  return false
}
function teamSelectionExists(value: unknown) {
  const selected = selectionValue(value)
  return selected === null || teams.value.some((team) => team.teamId === selected)
}
function cellSelectionExists(value: unknown) {
  const selected = selectionValue(value)
  return selected === null || cells.value.some((cell) => cell.cellId === selected)
}
function guardTeamSelection(value: unknown) {
  return confirmContextSelection(
    value,
    () => activeTeam.value,
    () => {
      if (teamSelectionExists(value)) selectTeam(value)
    }
  )
}
function guardCellSelection(value: unknown) {
  return confirmContextSelection(
    value,
    () => activeCell.value,
    () => {
      if (cellSelectionExists(value)) selectCell(value)
    }
  )
}
function selectTeam(value: unknown) {
  teamId.value = selectionValue(value)
}
watch(activeTeam, (team, previous) => {
  if (team !== previous) void features.refresh().then(enforceCurrentFeatureRoute)
})
function selectCell(value: unknown) {
  cellId.value = selectionValue(value)
}
onMounted(() => {
  refresh()
  refreshTeams()
  void auth.refresh()
  window.addEventListener('keydown', onKey)
})
let shellMounted = true
onBeforeUnmount(() => {
  shellMounted = false
  window.removeEventListener('keydown', onKey)
})

const navOpen = useState('nav-open', () => false)
const activeCellInfo = computed(() => cells.value.find((c) => c.cellId === activeCell.value))
const cellStatusTone = computed(() => {
  const status = activeCellInfo.value?.status
  if (status === 'LOST') return 'err'
  if (status === 'DRAINING') return 'warn'
  if (status === 'ACTIVE') return 'ok'
  return 'neu'
})
const cellStatusText = computed(() => {
  const status = activeCellInfo.value?.status
  if (status === 'LOST') return t('cellsPage.status.lost')
  if (status === 'DRAINING') return t('topbar.cellDraining')
  if (status === 'ACTIVE') return t('topbar.cellActive')
  if (cellsPending.value && !cells.value.length) return t('topbar.cellChecking')
  return t('topbar.cellUnknown')
})
const router = useRouter()

/** Team selection is route context, but changing it is not a vue-router
 * navigation. Re-apply the same feature ownership decision to the page that
 * is already open; otherwise an operator could switch into a team where the
 * primitive is off and keep its management surface on screen. */
async function enforceCurrentFeatureRoute() {
  const current = router.currentRoute.value
  const featureIds = ownedConsoleFeatures({ path: current.path, meta: current.meta })
  if (featureIds.length === 0) return
  if (features.error.value && !features.ready.value) return
  const disabled = featureIds.filter((id) => !features.on(id))
  if (disabled.length === 0) return
  await auth.refresh()
  if (auth.legacyBasicAuth.value || auth.principal.value?.kind === 'admin') {
    await router.replace({ path: '/feature-off', query: { feature: disabled[0] } })
    return
  }
  await router.replace('/not-found')
}

// Shared so dead-end pages can open the palette from their own Search button.
const paletteOpen = useState('command-palette-open', () => false)
const paletteQuery = ref('')
const paletteInput = ref<HTMLInputElement | null>(null)
const paletteDialog = ref<HTMLElement | null>(null)
const searchButton = ref<HTMLElement | null>(null)
const paletteActive = ref(0)
const paletteWorkers = ref<{ name: string; teamId: string }[]>([])
function teamName(teamId: string) {
  return teams.value.find((team) => team.teamId === teamId)?.name ?? teamId
}
function teamOptionLabel(team: { teamId: string; name?: string | null }) {
  const name = team.name?.trim()
  if (!name) return team.teamId
  return name === team.teamId ? name : `${name} · ${team.teamId}`
}
/** The closed select shows the chosen option's text right after the status
 * badge, so the chosen cell is named by id alone. Other cells carry their
 * status only when it is not ACTIVE, the state worth noticing in the list. */
function cellOptionLabel(cell: { cellId: string; status?: string | null }) {
  if (!cell.status || cell.status === 'ACTIVE' || cell.cellId === activeCell.value)
    return cell.cellId
  return `${statusLabel('cell', cell.status).label} · ${cell.cellId}`
}
// Cell the cached workers belong to. Results are only offered while this
// still matches the active cell, so a previous cell's workers can never be
// shown (or navigated to) after a switch while the next fetch is in flight.
const paletteWorkersCell = ref<string | null>(null)
const paletteLoading = ref(false)
const paletteError = ref<unknown>(null)
let paletteSeq = 0

async function loadPaletteWorkers(cell: string) {
  const seq = ++paletteSeq
  paletteWorkers.value = []
  paletteWorkersCell.value = null
  paletteError.value = null
  if (!cell) {
    paletteLoading.value = false
    return
  }
  paletteLoading.value = true
  try {
    const data = await consoleApi<{ workers: { name: string; teamId: string }[] }>(
      `/api/v1/cells/${encodeURIComponent(cell)}/workers`
    )
    // Ignore late responses for a cell that is no longer active (closed,
    // reopened on another cell, or switched while the palette was open).
    if (seq !== paletteSeq || activeCell.value !== cell) return
    paletteWorkers.value = data.workers
    paletteWorkersCell.value = cell
  } catch (e) {
    if (seq !== paletteSeq || activeCell.value !== cell) return
    paletteWorkers.value = []
    paletteWorkersCell.value = cell
    paletteError.value = e
  } finally {
    if (seq === paletteSeq && activeCell.value === cell) paletteLoading.value = false
  }
}

function onKey(e: KeyboardEvent) {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault()
    paletteOpen.value = !paletteOpen.value
  }
}
watch(paletteOpen, async (openNow) => {
  if (!openNow) {
    // Invalidate any in-flight fetch so a late response cannot populate
    // results for a palette that is already closed.
    paletteSeq++
    paletteLoading.value = false
    // The watcher runs before the teleport is removed, so this still knows
    // whether closing strands focus inside the palette.
    const hadPaletteFocus = paletteDialog.value?.contains(document.activeElement) === true
    if (hadPaletteFocus) await nextTick()
    if (hadPaletteFocus) searchButton.value?.focus()
    return
  }
  paletteQuery.value = ''
  paletteActive.value = 0
  paletteError.value = null
  paletteWorkers.value = []
  paletteWorkersCell.value = null
  await nextTick()
  paletteInput.value?.focus()
  await loadPaletteWorkers(activeCell.value)
})
watch(activeCell, (cell) => {
  // A cell switch invalidates results fetched for the previous cell. While
  // the palette is open, refetch for the new cell; static pages stay
  // searchable either way.
  paletteWorkers.value = []
  paletteWorkersCell.value = null
  paletteError.value = null
  paletteActive.value = 0
  if (paletteOpen.value) {
    void loadPaletteWorkers(cell)
  } else {
    paletteSeq++
    paletteLoading.value = false
  }
})
watch(paletteQuery, () => {
  paletteActive.value = 0
})

const { toggleTheme } = useTheme()
const isAdmin = computed(
  () => auth.legacyBasicAuth.value === true || auth.principal.value?.kind === 'admin'
)
const paletteAccess = computed<PaletteAccess>(() => ({
  featureOn: (id) => features.on(id),
  routeFeatures: consoleRouteFeatureIds,
  admin: isAdmin.value,
  principal: Boolean(auth.principal.value),
}))
/** Workers listed while the query is empty, and the most a search shows. */
const PALETTE_WORKERS_IDLE = 8
const PALETTE_WORKERS_MAX = 50

interface PaletteEntry {
  key: string
  label: string
  hint: string
  to?: string
  run?: () => void
}
interface PaletteGroup {
  id: 'commands' | 'pages' | 'workers'
  heading: string
  items: (PaletteEntry & { index: number })[]
  /** Matches left out of a capped group. */
  hidden: number
}

function runCommand(id: PaletteCommandId) {
  if (id === 'toggleTheme') toggleTheme()
  else if (id === 'signOut') void signOut()
}

const paletteGroups = computed<PaletteGroup[]>(() => {
  const terms = paletteTerms(paletteQuery.value)
  const access = paletteAccess.value
  const commands: PaletteEntry[] = rankMatches(
    visibleCommands(access).map((command) => ({
      key: `command:${command.id}`,
      label: t(`palette.command.${command.id}`),
      hint: t(`palette.commandHint.${command.id}`),
      ...(command.to ? { to: command.to } : { run: () => runCommand(command.id) }),
    })),
    terms,
    (entry) => ({ label: entry.label, extra: entry.hint })
  )
  const pages: PaletteEntry[] = rankMatches(
    visiblePages(access).map((page) => ({
      key: `page:${page.to}`,
      label: t(page.labelKey),
      hint: t(page.sectionKey),
      to: page.to,
      keywords: page.keywords ?? '',
    })),
    terms,
    (entry) => ({
      label: entry.label,
      extra: `${entry.hint} ${entry.to} ${entry.keywords}`,
    })
  )
  // Key the cached workers by cell: never offer another cell's workers,
  // even if a stale list somehow survived a switch.
  const cellWorkers =
    paletteWorkersCell.value !== null && paletteWorkersCell.value === activeCell.value
      ? paletteWorkers.value
      : []
  const workerMatches: PaletteEntry[] = rankMatches(
    cellWorkers.map((w) => ({
      key: `worker:${w.teamId}/${w.name}`,
      label: `${teamName(w.teamId)} / ${w.name}`,
      hint: t('topbar.kind.worker'),
      to: workerPath(w),
    })),
    terms,
    (entry) => ({ label: entry.label })
  )
  const workerCap = terms.length ? PALETTE_WORKERS_MAX : PALETTE_WORKERS_IDLE
  const raw: { id: PaletteGroup['id']; heading: string; entries: PaletteEntry[]; cap?: number }[] =
    [
      { id: 'commands', heading: t('palette.group.commands'), entries: commands },
      { id: 'pages', heading: t('palette.group.pages'), entries: pages },
      {
        id: 'workers',
        heading: t('palette.group.workers'),
        entries: workerMatches,
        cap: workerCap,
      },
    ]
  let index = 0
  return raw
    .filter((group) => group.entries.length > 0)
    .map((group) => {
      const shown = group.cap === undefined ? group.entries : group.entries.slice(0, group.cap)
      return {
        id: group.id,
        heading: group.heading,
        items: shown.map((entry) => ({ ...entry, index: index++ })),
        hidden: group.entries.length - shown.length,
      }
    })
})
const paletteItems = computed(() => paletteGroups.value.flatMap((group) => group.items))
function go(to: string) {
  paletteOpen.value = false
  void router.push(to)
}
function activate(item: PaletteEntry) {
  if (item.to) {
    go(item.to)
    return
  }
  paletteOpen.value = false
  item.run?.()
}
function goActive() {
  const item = paletteItems.value[paletteActive.value] ?? paletteItems.value[0]
  if (item) activate(item)
}
function onPaletteEnter(event: KeyboardEvent) {
  // An Enter that confirms an IME composition belongs to the input method,
  // not to the palette: leave the user editing the query.
  if (event.isComposing || event.keyCode === 229) return
  goActive()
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
const PALETTE_FOCUSABLE = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',')
function paletteFocusables() {
  return Array.from(
    paletteDialog.value?.querySelectorAll<HTMLElement>(PALETTE_FOCUSABLE) ?? []
  ).filter((el) => !el.closest('[hidden], [aria-hidden="true"]'))
}
function trapPaletteTab(event: KeyboardEvent) {
  const all = paletteFocusables()
  if (!all.length) {
    event.preventDefault()
    paletteInput.value?.focus()
    return
  }
  const index = all.indexOf(document.activeElement as HTMLElement)
  const wrap = event.shiftKey ? index <= 0 : index === -1 || index === all.length - 1
  if (!wrap) return
  event.preventDefault()
  const target = event.shiftKey ? all[all.length - 1] : all[0]
  target?.focus()
}
function onPaletteFocusIn(event: FocusEvent) {
  // Keep the highlighted result in step with the focused one however focus
  // got there (arrows, Tab through the list, or pointer).
  const index = paletteLinks().indexOf(event.target as HTMLElement)
  if (index >= 0) paletteActive.value = index
}
function onPaletteKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape') {
    event.preventDefault()
    paletteOpen.value = false
    return
  }
  if (event.key === 'Tab') {
    trapPaletteTab(event)
    return
  }
  // While an IME composition is active, navigation keys belong to the
  // input method (candidate selection, caret movement), not the palette.
  if (event.isComposing) return
  const inInput =
    event.target === paletteInput.value || document.activeElement === paletteInput.value
  // Home/End in the search box move the text caret; only steal them when
  // focus is on a result, where they jump to the first/last item.
  if (inInput && (event.key === 'Home' || event.key === 'End')) return
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
  const links = paletteLinks()
  if (!links.length) return
  event.preventDefault()
  const focused = links.indexOf(document.activeElement as HTMLElement)
  const base = focused >= 0 ? focused : paletteActive.value
  if (event.key === 'Home') focusPaletteItem(0)
  else if (event.key === 'End') focusPaletteItem(links.length - 1)
  else if (event.key === 'ArrowDown') focusPaletteItem(base + 1)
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
        :model-value="activeTeam"
        :aria-label="t('topbar.team')"
        variant="bare"
        :before-change="guardTeamSelection"
        @update:model-value="selectTeam"
      >
        <option v-if="teamsPending && teams.length === 0" :value="null">{{
          t('topbar.loadingTeams')
        }}</option>
        <option v-else-if="teams.length === 0" :value="null">{{ t('common.noTeam') }}</option>
        <option v-for="t in teams" :key="t.teamId" :value="t.teamId">{{
          teamOptionLabel(t)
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
        :model-value="activeCell"
        :aria-label="t('topbar.cell')"
        variant="bare"
        :before-change="guardCellSelection"
        @update:model-value="selectCell"
      >
        <option v-if="cellsPending && cells.length === 0" :value="null">{{
          t('topbar.loadingCells')
        }}</option>
        <option v-else-if="cells.length === 0" :value="null">{{ t('common.noCell') }}</option>
        <option v-for="cell in cells" :key="cell.cellId" :value="cell.cellId">
          {{ cellOptionLabel(cell) }}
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
      <UiButton data-test="sign-out" :loading="signingOut" @click="signOut">{{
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
          aria-modal="true"
          :aria-label="t('topbar.commandPalette')"
          style="width: 520px; overflow: hidden"
          @keydown="onPaletteKeydown"
          @focusin="onPaletteFocusIn"
        >
          <div class="pal-search">
            <input
              ref="paletteInput"
              v-model="paletteQuery"
              type="text"
              :placeholder="t('palette.placeholder')"
              :aria-label="t('common.search')"
              @keydown.enter="onPaletteEnter"
            />
          </div>
          <div style="max-height: 360px; overflow-y: auto; padding: 6px">
            <div
              v-for="group in paletteGroups"
              :key="group.id"
              role="group"
              :aria-labelledby="`pal-group-${group.id}`"
              :data-test="`palette-group-${group.id}`"
            >
              <div :id="`pal-group-${group.id}`" class="pal-heading">{{ group.heading }}</div>
              <component
                :is="item.to ? 'a' : 'button'"
                v-for="item in group.items"
                :key="item.key"
                :href="item.to"
                :type="item.to ? undefined : 'button'"
                class="pal-item"
                :class="{ 'is-active': item.index === paletteActive }"
                @mouseenter="paletteActive = item.index"
                @click.prevent="activate(item)"
              >
                <span class="pal-label">{{ item.label }}</span>
                <span class="pal-hint">{{ item.hint }}</span>
              </component>
              <div v-if="group.hidden > 0" class="muted pal-more" data-test="palette-more">{{
                t('palette.moreMatches', { count: group.hidden })
              }}</div>
            </div>
            <div
              v-if="paletteLoading"
              class="muted"
              style="padding: 14px 10px; font-size: 13px"
              role="status"
              >{{ t('topbar.loadingWorkers') }}</div
            >
            <div v-else-if="paletteError" style="padding: 10px 10px; font-size: 13px">
              <UiErrorInline :error="paletteError" :retry="() => loadPaletteWorkers(activeCell)" />
            </div>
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
/* The search field sits in a padded header, like any other field, so its
   border and focus ring keep clear of the dialog edge. */
.pal-search {
  padding: 10px;
  border-bottom: 1px solid var(--b1);
}
.pal-search input {
  width: 100%;
  height: 36px;
  padding: 0 12px;
  font-size: 14px;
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
.pal-item {
  display: flex;
  gap: 10px;
  align-items: center;
  width: 100%;
  padding: 9px 10px;
  border: 0;
  border-radius: 6px;
  background: none;
  cursor: pointer;
  text-align: left;
  font: inherit;
}
.pal-label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.pal-hint {
  flex: none;
  font-size: 11.5px;
  color: var(--t3);
}
.pal-heading {
  padding: 8px 10px 4px;
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: var(--t3);
}
.pal-more {
  padding: 4px 10px 8px;
  font-size: 12px;
}
</style>
