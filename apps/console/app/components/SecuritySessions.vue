<script setup lang="ts">
/** The signed-in principal's console sessions: where they are signed in,
 *  revoke any one of them, or sign out everywhere else. */
import type { ConsoleSessionInfo } from '~/composables/useConsoleAuth'

const { legacyBasicAuth, refresh: refreshAuth } = useConsoleAuth()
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
  if (count === 0) confirmOthers.value = false
})
const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : '—')
function device(ua: string | null) {
  if (!ua) return 'Unknown client'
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
  return [browser, os].filter(Boolean).join(' on ') || ua.slice(0, 60)
}

const confirmRevoke = ref('')
const confirmOthers = ref(false)
function revoke(id: string) {
  confirmRevoke.value = ''
  return run(async () => {
    await consoleApi(`/api/v1/auth/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' })
    note.value = 'Session revoked.'
    await reload()
  })
}
function revokeOthers() {
  confirmOthers.value = false
  return run(async () => {
    const result = await consoleApi<{ revoked: number }>('/api/v1/auth/sessions/revoke-others', {
      method: 'POST',
    })
    note.value =
      result.revoked === 1
        ? 'Signed out 1 other session.'
        : `Signed out ${result.revoked} other sessions.`
    await reload()
  })
}
</script>

<template>
  <section v-if="!legacyBasicAuth" class="card pnl" data-test="security-sessions">
    <header class="pnl-h"
      ><h3 class="pnl-t">Sign-in sessions</h3
      ><span class="pnl-sub">Browsers signed in to this console as you</span
      ><div class="pnl-acts"
        ><UiButton
          size="sm"
          data-test="revoke-others"
          :disabled="busy || others === 0"
          @click="confirmOthers = true"
          >Sign out other sessions</UiButton
        ></div
      ></header
    >
    <div
      v-if="confirmOthers && others > 0"
      class="pnl-note"
      role="alertdialog"
      aria-label="Confirm sign out other sessions"
    >
      Sign out all {{ others }} other session{{ others === 1 ? '' : 's' }}? This browser stays
      signed in.
      <UiButton
        size="sm"
        class="danger"
        data-test="confirm-revoke-others"
        :disabled="busy"
        @click="revokeOthers"
        >Confirm sign out</UiButton
      >
      <UiButton size="sm" :disabled="busy" @click="confirmOthers = false">Cancel</UiButton>
    </div>
    <p v-if="error" class="pnl-note" role="alert" style="color: var(--err)"
      >{{ error }}
      <UiButton
        v-if="initialLoadFailed"
        size="sm"
        :disabled="busy"
        style="margin-left: 10px"
        @click="loadInitial"
        >Retry</UiButton
      ></p
    >
    <p v-else-if="note" class="pnl-note" role="status">{{ note }}</p>
    <UiSkeleton v-if="!loaded && !error" :lines="2" />
    <div v-else-if="loaded" style="overflow-x: auto">
      <table class="tbl" style="width: 100%; min-width: 560px">
        <thead
          ><tr><th>Client</th><th>Address</th><th>Signed in</th><th>Last active</th><th></th></tr
        ></thead>
        <tbody>
          <tr v-for="s in sessions" :key="s.id" :data-session="s.id">
            <td
              >{{ device(s.userAgent) }}
              <UiBadge v-if="s.current" tone="ok" style="margin-left: 6px"
                >This browser</UiBadge
              ></td
            >
            <td class="mono">{{ s.ip ?? '—' }}</td>
            <td>{{ when(s.createdAt) }}</td>
            <td>{{ when(s.lastSeenAt) }}</td>
            <td style="text-align: right; white-space: nowrap">
              <template v-if="!s.current && confirmRevoke === s.id">
                <UiButton
                  size="sm"
                  class="danger"
                  data-test="confirm-revoke-session"
                  :disabled="busy"
                  :aria-label="`Confirm revoke ${device(s.userAgent)} session`"
                  :title="`Revoke the ${device(s.userAgent)} session signed in at ${when(s.createdAt)}?`"
                  @click="revoke(s.id)"
                  >Confirm revoke</UiButton
                >
                <UiButton size="sm" :disabled="busy" @click="confirmRevoke = ''">Cancel</UiButton>
              </template>
              <UiButton
                v-else-if="!s.current"
                size="sm"
                data-test="revoke-session"
                :disabled="busy"
                @click="confirmRevoke = s.id"
                >Revoke</UiButton
              >
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </section>
</template>
