<script setup lang="ts">
/** Approval page for `of login --browser`. A current CLI registers a pending
 *  request with the plane first (PKCE challenge, loopback port, key label)
 *  and opens this page with the returned id. The page shows the values the
 *  plane stored for that request and approves that row by id; it never takes
 *  the challenge, port or label from its own URL.
 *
 *  CLI releases that predate request registration still open the URL-only
 *  form. It keeps working behind a visible deprecation notice until those
 *  clients register. */
import { ConsoleApiError } from '~/composables/useConsoleApi'

definePageMeta({
  nav: 'API Keys',
  crumbs: () => [{ label: 'cli login' }],
})

const route = useRoute()
const action = useAction()
const q = (k: string) => (typeof route.query[k] === 'string' ? (route.query[k] as string) : '')
const requestId = q('id')
const state = q('state')
const legacyChallenge = q('challenge')
const legacyPort = Number(q('port'))
const legacyLabel = (q('label') || 'of CLI').slice(0, 80)
const stateValid = /^[A-Za-z0-9_-]{16,128}$/.test(state)
const hasId = requestId !== ''
const registered = /^[A-Za-z0-9_-]{22}$/.test(requestId)
// A link that names an id is a registered request, even when the id is
// malformed: it never falls back to the deprecated URL-only form.
const legacy =
  !hasId &&
  /^[A-Za-z0-9_-]{43}$/.test(legacyChallenge) &&
  Number.isInteger(legacyPort) &&
  legacyPort >= 1024 &&
  legacyPort <= 65535 &&
  stateValid
const valid = stateValid && (registered || legacy)

interface PendingRequest {
  id: string
  port: number
  label: string
  expiresAt: string
}

const pending = ref<PendingRequest | null>(null)
// A registered request is fetched before its values can be shown; start in
// the loading state so the first paint never renders placeholder values.
const loading = ref(registered && stateValid)
const loadError = ref<string | null>(null)
const finished = ref<'approved' | 'denied' | null>(null)
const port = computed(() => pending.value?.port ?? legacyPort)
const label = computed(() => pending.value?.label ?? legacyLabel)

onMounted(async () => {
  if (!registered || !stateValid) return
  try {
    pending.value = await consoleApi<PendingRequest>(
      `/api/v1/cli-auth/requests/${encodeURIComponent(requestId)}`
    )
  } catch (e) {
    loadError.value =
      e instanceof ConsoleApiError ? e.serverMessage : e instanceof Error ? e.message : String(e)
  } finally {
    loading.value = false
  }
})

function back(params: Record<string, string>) {
  const qs = new URLSearchParams({ ...params, state }).toString()
  window.location.href = `http://127.0.0.1:${port.value}/callback?${qs}`
}

async function approve() {
  const res = await action.run(() =>
    pending.value
      ? consoleApi<{ code: string }>(
          `/api/v1/cli-auth/requests/${encodeURIComponent(pending.value.id)}/approve`,
          { method: 'POST' }
        )
      : consoleApi<{ code: string }>('/api/v1/cli-auth/approve', {
          method: 'POST',
          body: JSON.stringify({ challenge: legacyChallenge, label: legacyLabel }),
        })
  )
  if (res === undefined) return
  finished.value = 'approved'
  back({ code: res.code })
}
function deny() {
  if (action.pending.value || finished.value) return
  finished.value = 'denied'
  back({ error: 'access_denied' })
}
</script>

<template>
  <div class="wrap" style="display: flex; flex-direction: column; gap: 20px; max-width: 560px">
    <div>
      <div class="gl" style="margin-bottom: 6px">Access</div>
      <h1 style="margin: 0; font-size: 26px; font-weight: 600; letter-spacing: -0.03em">Authorize the <code class="mono">of</code> CLI</h1>
    </div>
    <section v-if="!valid" class="card" style="padding: 16px 18px; border-color: var(--err)">
      This link is not a valid CLI login request. Run <code class="mono">of login --browser</code> again.
    </section>
    <section v-else-if="finished" class="card" style="padding: 16px 18px">
      <template v-if="finished === 'approved'">Approved. You can return to your terminal.</template>
      <template v-else>Denied. You can close this tab.</template>
    </section>
    <section v-else-if="loading" class="card" style="padding: 16px 18px">
      <UiSkeleton :lines="3" label="Loading the pending login request…" />
    </section>
    <section v-else-if="loadError" class="card" style="padding: 16px 18px; border-color: var(--err)">
      <p style="margin: 0; font-size: 14px">{{ loadError }}</p>
    </section>
    <template v-else>
      <section v-if="legacy" class="card" style="padding: 12px 16px; border-color: var(--warn)">
        <p style="margin: 0; font-size: 13px">
          This link did not register with the control plane before it was opened. It still works
          for older <code class="mono">of</code> releases and is deprecated; update the CLI so
          approval is bound to a registered request.
        </p>
      </section>
      <section class="card" style="padding: 16px 18px; display: flex; flex-direction: column; gap: 14px">
        <p style="margin: 0; font-size: 14px">
          A command-line session on <strong>this computer</strong> (<code class="mono">127.0.0.1:{{ port }}</code>) is
          asking for full management access. Approving creates a revocable API key
          named <code class="mono">{{ label }}</code>, valid for 90 days. Only approve if you just ran
          <code class="mono">of login --browser</code>.
        </p>
        <p v-if="action.error.value" role="status" style="margin: 0; color: var(--err)">{{ action.error.value }}</p>
        <div style="display: flex; gap: 10px">
          <UiButton variant="primary" :disabled="action.pending.value || !!finished" @click="approve">Approve</UiButton>
          <UiButton variant="secondary" :disabled="action.pending.value || !!finished" @click="deny">Deny</UiButton>
        </div>
      </section>
    </template>
  </div>
</template>
