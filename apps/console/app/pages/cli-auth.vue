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
import { useI18n } from '~/composables/useI18n'

definePageMeta({
  nav: 'API Keys',
  crumbs: () => [{ label: 'cli login' }],
})

const route = useRoute()
const { t } = useI18n()
const action = useAction()
const q = (k: string) => (typeof route.query[k] === 'string' ? (route.query[k] as string) : '')
const requestId = q('id')
const state = q('state')
const legacyChallenge = q('challenge')
const legacyPort = Number(q('port'))
// i18n-ignore: default API key label stored on the plane, not UI copy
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
      <div class="gl" style="margin-bottom: 6px">{{ t('cliAuth.eyebrow') }}</div>
      <h1 style="margin: 0; font-size: 26px; font-weight: 600; letter-spacing: -0.03em">
        <I18nText keypath="cliAuth.title"><template #cli><code class="mono">of</code></template></I18nText>
      </h1>
    </div>
    <section v-if="!valid" class="card" style="padding: 16px 18px; border-color: var(--err)">
      <I18nText keypath="cliAuth.invalid"
        ><template #command
              ><!-- i18n-ignore: CLI command --><code class="mono"
                >of login --browser</code
              ></template
            ></I18nText
      >
    </section>
    <section v-else-if="finished" class="card" style="padding: 16px 18px">
      <template v-if="finished === 'approved'">{{ t('cliAuth.approved') }}</template>
      <template v-else>{{ t('cliAuth.denied') }}</template>
    </section>
    <section v-else-if="loading" class="card" style="padding: 16px 18px">
      <UiSkeleton :lines="3" :label="t('cliAuth.loading')" />
    </section>
    <section v-else-if="loadError" class="card" style="padding: 16px 18px; border-color: var(--err)">
      <p style="margin: 0; font-size: 14px">{{ loadError }}</p>
    </section>
    <template v-else>
      <section v-if="legacy" class="card" style="padding: 12px 16px; border-color: var(--warn)">
        <p style="margin: 0; font-size: 13px">
          <I18nText keypath="cliAuth.legacy"
            ><template #cli><code class="mono">of</code></template></I18nText
          >
        </p>
      </section>
      <section class="card" style="padding: 16px 18px; display: flex; flex-direction: column; gap: 14px">
        <p style="margin: 0; font-size: 14px">
          <I18nText keypath="cliAuth.request"
            ><template #computer><strong>{{ t('cliAuth.thisComputer') }}</strong></template
            ><template #address><code class="mono">127.0.0.1:{{ port }}</code></template
            ><template #label><code class="mono">{{ label }}</code></template
            ><template #command
              ><!-- i18n-ignore: CLI command --><code class="mono"
                >of login --browser</code
              ></template
            ></I18nText
          >
        </p>
        <p v-if="action.error.value" role="status" style="margin: 0; color: var(--err)">{{ action.error.value }}</p>
        <div style="display: flex; gap: 10px">
          <UiButton variant="primary" :disabled="action.pending.value || !!finished" @click="approve">{{ t('cliAuth.approve') }}</UiButton>
          <UiButton variant="secondary" :disabled="action.pending.value || !!finished" @click="deny">{{ t('cliAuth.deny') }}</UiButton>
        </div>
      </section>
    </template>
  </div>
</template>
