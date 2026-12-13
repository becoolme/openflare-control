<script setup lang="ts">
import { workerPath } from '~/utils/workerPath'
import { useI18n } from '~/composables/useI18n'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import type { Crumb } from '../../utils/nav'
import LanguageSwitcher from './LanguageSwitcher.vue'
import ShellLogo from './Logo.vue'
import ThemeToggle from './ThemeToggle.vue'

defineProps<{ crumbs: Crumb[] }>()
const { t } = useI18n()
const { cells, cellId, refresh } = useCellSelection()
const { teams, teamId, refresh: refreshTeams } = useTeamSelection()
const auth = useConsoleAuth()
const signingOut = ref(false)
async function signOut() {
  if (signingOut.value) return
  signingOut.value = true
  // Only a confirmed sign-out redirects (see useConsoleAuth.signOut). When
  // the request did not land, the session is still valid: say so, keep the
  // account presented as signed in, and re-enable the button for a retry.
  if (!(await auth.signOut())) {
    signingOut.value = false
    useToasts().err(t('common.signOutFailed'))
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
const router = useRouter()
const { activeCell } = useCellSelection()
const paletteOpen = ref(false)
const paletteQuery = ref('')
const paletteInput = ref<HTMLInputElement | null>(null)
const paletteWorkers = ref<{ name: string; teamId: string }[]>([])

function onKey(e: KeyboardEvent) {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault()
    paletteOpen.value = !paletteOpen.value
  }
}
watch(paletteOpen, async (openNow) => {
  if (!openNow) return
  paletteQuery.value = ''
  await nextTick()
  paletteInput.value?.focus()
  if (activeCell.value) {
    try {
      const data = await consoleApi<{ workers: { name: string; teamId: string }[] }>(
        `/api/v1/cells/${encodeURIComponent(activeCell.value)}/workers`
      )
      paletteWorkers.value = data.workers
    } catch {
      paletteWorkers.value = []
    }
  }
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
function goFirst() {
  const first = paletteItems.value[0]
  if (first) go(first.to)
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
    <label class="crumb" :title="t('topbar.team')">
      <UiSelect v-model="teamId" :aria-label="t('topbar.team')" variant="bare">
        <option v-if="teams.length === 0" :value="null">{{ t('common.noTeam') }}</option>
        <option v-for="t in teams" :key="t.teamId" :value="t.teamId">{{
          t.name ?? t.teamId
        }}</option>
      </UiSelect>
    </label>
    <span class="sep" aria-hidden="true">/</span>
    <label class="crumb" :title="t('topbar.cell')">
      <span class="st ok" style="font-size: 13.5px"><i></i></span>
      <UiSelect v-model="cellId" :aria-label="t('topbar.cell')" variant="bare">
        <option v-if="cells.length === 0" :value="null">{{ t('common.noCell') }}</option>
        <option v-for="cell in cells" :key="cell.cellId" :value="cell.cellId">
          {{ cell.cellId }}
        </option>
      </UiSelect>
    </label>
    <template v-for="(crumb, index) in crumbs" :key="index">
      <span class="sep" aria-hidden="true">/</span>
      <span v-if="index === crumbs.length - 1" class="crumb" style="color: var(--t1)">{{
        crumb.label
      }}</span>
      <NuxtLink v-else-if="crumb.to" :to="crumb.to" class="crumb">{{ crumb.label }}</NuxtLink>
      <span v-else class="crumb">{{ crumb.label }}</span>
    </template>
    <div style="flex: 1; min-width: 12px"></div>
    <button type="button" class="search" @click="paletteOpen = true">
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
          class="dlg"
          role="dialog"
          :aria-label="t('topbar.commandPalette')"
          style="width: 520px; overflow: hidden"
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
            @keydown.escape="paletteOpen = false"
            @keydown.enter="goFirst"
          />
          <div style="max-height: 300px; overflow-y: auto; padding: 6px">
            <a
              v-for="item in paletteItems"
              :key="item.to"
              href="#"
              class="pal-item"
              style="
                display: flex;
                gap: 10px;
                align-items: center;
                padding: 9px 10px;
                border-radius: 6px;
              "
              @click.prevent="go(item.to)"
            >
              <span class="kind mono" style="font-size: 11px; min-width: 64px">{{
                item.kind
              }}</span>{{ item.label }}
            </a>
            <div
              v-if="paletteItems.length === 0"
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
.pal-item:focus-visible {
  background: var(--b1);
  outline: none;
}
.pal-item .kind {
  color: var(--t3);
  opacity: 0.7;
}
</style>
