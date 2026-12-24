<script setup lang="ts">
/** The signed-in principal's console sessions: where they are signed in,
 *  revoke any one of them, or sign out everywhere else. */
import { nextTick, watch } from 'vue'
import type { ConsoleSessionInfo } from '~/composables/useConsoleAuth'
import { useI18n } from '~/composables/useI18n'

const { legacyBasicAuth, refresh: refreshAuth } = useConsoleAuth()
const { t, locale } = useI18n()
const sessions = ref<ConsoleSessionInfo[]>([])
const loaded = ref(false)
const busy = ref(false)
const error = ref('')
const note = ref('')

async function reload() {
  sessions.value = await consoleApi<ConsoleSessionInfo[]>('/api/v1/auth/sessions')
  loaded.value = true
}
async function run(action: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  note.value = ''
  try {
    await action()
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    busy.value = false
  }
}
const initialLoadFailed = ref(false)
async function loadInitial() {
  initialLoadFailed.value = false
  return run(async () => {
    try {
      await reload()
    } catch (e) {
      initialLoadFailed.value = true
      throw e
    }
  })
}
onMounted(async () => {
  await refreshAuth()
  if (!legacyBasicAuth.value) await loadInitial()
})

const others = computed(() => sessions.value.filter((s) => !s.current).length)
// Revoking down to zero other sessions disarms the sign-out-everywhere
// confirmation instead of leaving it armed for a future session.
watch(others, (count) => {
  if (count === 0 && confirmOthers.value) {
    // Only take focus back when it is inside the disappearing bar.
    const bar = document.querySelector('[data-test="confirm-revoke-others-bar"]')
    const focusInBar = bar?.contains(document.activeElement) ?? false
    confirmOthers.value = false
    if (focusInBar) void restoreOthersFocus()
    else revokeOthersTrigger = null
  }
})
const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString(locale.value) : '—')
function device(ua: string | null) {
  if (!ua) return t('sessions.unknownClient')
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /Firefox\//.test(ua)
      ? 'Firefox'
      : /Chrome\//.test(ua)
        ? 'Chrome'
        : /Safari\//.test(ua)
          ? 'Safari'
          : null
  const os = /Windows/.test(ua)
    ? 'Windows'
    : /Mac OS X|Macintosh/.test(ua)
      ? 'macOS'
      : /Android/.test(ua)
        ? 'Android'
        : /iPhone|iPad/.test(ua)
          ? 'iOS'
          : /Linux/.test(ua)
            ? 'Linux'
            : null
  if (browser && os) return t('sessions.browserOnOs', { browser, os })
  return browser || os || ua.slice(0, 60)
}

const confirmRevoke = ref('')
const confirmOthers = ref(false)
// Arming a per-session revoke replaces its button with the confirmation bar,
// destroying the focused element; the row survives the swap, so remember it
// and refocus the re-rendered Revoke button inside it on cancel. The
// sign-out-others trigger stays in the header, so its element can be kept
// directly.
let armedRevokeRow: HTMLElement | null = null
const feedbackEl = ref<HTMLElement | null>(null)
let revokeOthersTrigger: HTMLElement | null = null
function eventTrigger(event: MouseEvent) {
  return (
    (event.currentTarget as HTMLElement | null) ??
    (document.activeElement instanceof HTMLElement ? document.activeElement : null)
  )
}
function armRevoke(event: MouseEvent, id: string) {
  armedRevokeRow = eventTrigger(event)?.closest<HTMLElement>('[data-session]') ?? null
  confirmRevoke.value = id
}
watch(confirmRevoke, async (id) => {
  if (!id) return
  await nextTick()
  // Only the armed row renders a confirm button, so the document-wide query
  // is a safe fallback when the row capture failed.
  ;(
    armedRevokeRow?.querySelector<HTMLElement>('[data-test="confirm-revoke-session"]') ??
    document.querySelector<HTMLElement>('[data-test="confirm-revoke-session"]')
  )?.focus()
})
async function restoreRevokeFocus() {
  await nextTick()
  const row = armedRevokeRow
  armedRevokeRow = null
  const button = row?.isConnected
    ? row.querySelector<HTMLElement>('[data-test="revoke-session"]')
    : null
  if (button) return button.focus()
  // A successful revoke removes the row's Revoke button (or the whole row),
  // so land on the outcome message instead of letting focus fall to <body>.
  feedbackEl.value?.focus()
}
function cancelRevoke() {
  if (busy.value) return
  confirmRevoke.value = ''
  void restoreRevokeFocus()
}
async function revoke(id: string) {
  confirmRevoke.value = ''
  await run(async () => {
    await consoleApi(`/api/v1/auth/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' })
    note.value = t('sessions.revoked')
    await reload()
  })
  await restoreRevokeFocus()
}
function armRevokeOthers(event: MouseEvent) {
  revokeOthersTrigger = eventTrigger(event)
  confirmOthers.value = true
}
watch(confirmOthers, async (armed) => {
  if (!armed) return
  await nextTick()
  document.querySelector<HTMLElement>('[data-test="confirm-revoke-others"]')?.focus()
})
async function restoreOthersFocus() {
  await nextTick()
  const trigger = revokeOthersTrigger
  revokeOthersTrigger = null
  if (trigger?.isConnected) trigger.focus()
}
function cancelRevokeOthers() {
  if (busy.value) return
  confirmOthers.value = false
  void restoreOthersFocus()
}
async function revokeOthers() {
  confirmOthers.value = false
  await run(async () => {
    const result = await consoleApi<{ revoked: number }>('/api/v1/auth/sessions/revoke-others', {
      method: 'POST',
    })
    note.value =
      result.revoked === 1
        ? t('sessions.signedOutOthers.one', { count: result.revoked })
        : t('sessions.signedOutOthers.other', { count: result.revoked })
    await reload()
  })
  await restoreOthersFocus()
}
</script>

<template>
  <section v-if="!legacyBasicAuth" class="card pnl" data-test="security-sessions">
    <header class="pnl-h"
      ><h3 class="pnl-t">{{ t('sessions.title') }}</h3
      ><span class="pnl-sub">{{ t('sessions.subtitle') }}</span
      ><div class="pnl-acts"
        ><UiButton
          size="sm"
          data-test="revoke-others"
          :disabled="busy || others === 0"
          @click="armRevokeOthers"
          >{{ t('sessions.signOutOthers') }}</UiButton
        ></div
      ></header
    >
    <div
      v-if="confirmOthers && others > 0"
      class="pnl-note"
      role="group"
      :aria-label="t('sessions.confirmSignOutOthersAria')"
      data-test="confirm-revoke-others-bar"
      @keydown.esc.prevent="cancelRevokeOthers"
    >
      {{
        t(
          others === 1
            ? 'sessions.confirmSignOutOthers.one'
            : 'sessions.confirmSignOutOthers.other',
          {
            count: others,
          }
        )
      }}
      <UiButton
        size="sm"
        class="danger"
        data-test="confirm-revoke-others"
        :disabled="busy"
        @click="revokeOthers"
        >{{ t('sessions.confirmSignOut') }}</UiButton
      >
      <UiButton size="sm" :disabled="busy" @click="cancelRevokeOthers">{{
        t('common.cancel')
      }}</UiButton>
    </div>
    <p
      v-if="error"
      ref="feedbackEl"
      tabindex="-1"
      class="pnl-note"
      role="alert"
      style="color: var(--err)"
      >{{ error }}
      <UiButton
        v-if="initialLoadFailed"
        size="sm"
        :disabled="busy"
        style="margin-left: 10px"
        @click="loadInitial"
        >{{ t('common.retry') }}</UiButton
      ></p
    >
    <p v-else-if="note" ref="feedbackEl" tabindex="-1" class="pnl-note" role="status">{{ note }}</p>
    <UiSkeleton v-if="!loaded && !error" :lines="2" />
    <div v-else-if="loaded" style="overflow-x: auto">
      <table class="tbl" style="width: 100%; min-width: 560px">
        <thead
          ><tr
            ><th>{{ t('sessions.col.client') }}</th
            ><th>{{ t('sessions.col.address') }}</th
            ><th>{{ t('sessions.col.signedIn') }}</th
            ><th>{{ t('sessions.col.lastActive') }}</th
            ><th></th></tr
        ></thead>
        <tbody>
          <tr v-for="s in sessions" :key="s.id" :data-session="s.id">
            <td
              >{{ device(s.userAgent) }}
              <UiBadge v-if="s.current" tone="ok" style="margin-left: 6px">{{
                t('sessions.thisBrowser')
              }}</UiBadge></td
            >
            <td class="mono">{{ s.ip ?? '—' }}</td>
            <td>{{ when(s.createdAt) }}</td>
            <td>{{ when(s.lastSeenAt) }}</td>
            <td style="text-align: right; white-space: nowrap">
              <span v-if="!s.current && confirmRevoke === s.id" @keydown.esc.prevent="cancelRevoke">
                <UiButton
                  size="sm"
                  class="danger"
                  data-test="confirm-revoke-session"
                  :disabled="busy"
                  :aria-label="t('sessions.confirmRevokeAria', { device: device(s.userAgent) })"
                  :title="
                    t('sessions.confirmRevokeTitle', {
                      device: device(s.userAgent),
                      time: when(s.createdAt),
                    })
                  "
                  @click="revoke(s.id)"
                  >{{ t('sessions.confirmRevoke') }}</UiButton
                >
                <UiButton size="sm" :disabled="busy" @click="cancelRevoke">{{
                  t('common.cancel')
                }}</UiButton>
              </span>
              <UiButton
                v-else-if="!s.current"
                size="sm"
                data-test="revoke-session"
                :disabled="busy"
                :aria-label="
                  t('sessions.revokeAria', { device: device(s.userAgent), time: when(s.createdAt) })
                "
                @click="armRevoke($event, s.id)"
                >{{ t('sessions.revoke') }}</UiButton
              >
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </section>
</template>
