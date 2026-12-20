<script setup lang="ts">
import { confirmDirtyDiscard, dirtyGuardActive, useDirtyGuard } from '~/composables/useDirtyGuard'
import {
  focusFirstInvalidControl,
  isFieldValidationStatus,
  serverErrorField,
} from '~/utils/formValidation'

definePageMeta({
  nav: 'API Keys',
  crumbs: () => [{ label: 'api keys' }],
})

interface ApiKey {
  id: string
  label: string
  scopes: string[]
  createdAt: string
  expiresAt: string | null
  revokedAt: string | null
  lastUsedAt: string | null
}

// Resource groups mirror the console's own mental model: picking a resource
// grants read, write, or both. '*' exists for operators who want a revocable
// full-access credential — it still cannot manage keys.
const RESOURCES = [
  'workers', 'kv', 'd1', 'r2', 'queues', 'k2', 'hyperdrive', 'pg', 'workflows',
  'durable-objects', 'domains', 'cells', 'teams', 'backups', 'edge', 'git-deploy', 'assets', 'projects', 'containers', 'browser-run', 'notifications', 'log-exports', 'observability', 'vectorize', 'flagship', 'system',
] as const

const { activeTeam, teams, resolving: teamResolving, refresh: loadTeams } = useTeamSelection()
const cfTeam = ref(activeTeam.value)
onMounted(async () => {
  if (!teams.value.length) await loadTeams()
  if (!teams.value.some((team) => team.teamId === cfTeam.value)) cfTeam.value = activeTeam.value
})
// The token form is keyed by team, so picking another team remounts it and
// discards a half-entered token exactly like a shell context switch.
function guardCfTeamSelection(value: unknown) {
  const selected = typeof value === 'string' ? value : ''
  if (selected === cfTeam.value) return true
  if (!dirtyGuardActive.value) return true
  const previous = cfTeam.value
  void confirmDirtyDiscard().then((confirmed) => {
    if (!confirmed || cfTeam.value !== previous) return
    if (teams.value.some((team) => team.teamId === selected)) cfTeam.value = selected
  })
  return false
}
const action = useAction()
const { data, pending, error, refresh } = useLazyAsyncData('api-keys', () =>
  consoleApi<{ keys: ApiKey[] }>('/api/v1/api-keys')
)
const keys = computed(() => data.value?.keys ?? [])

const showCreate = ref(false)
const label = ref('')
const expiresAt = ref('')
const fullAccess = ref(false)
// resource → 'read' | 'write' | 'both' | undefined
const picks = reactive<Record<string, string | undefined>>({})
const createError = ref<string | null>(null)
const fieldErrors = reactive({ label: '', expiresAt: '', scopes: '' })
const createForm = ref<HTMLFormElement | null>(null)
const createdToken = ref<string | null>(null)
const createDirty = computed(
  () =>
    showCreate.value &&
    (label.value !== '' ||
      expiresAt.value !== '' ||
      fullAccess.value ||
      Object.values(picks).some((permission) => permission !== undefined))
)
useDirtyGuard(createDirty, { contextSensitive: false })

function scopesFromPicks(): string[] {
  if (fullAccess.value) return ['*']
  const out: string[] = []
  for (const r of RESOURCES) {
    if (picks[r] === 'read' || picks[r] === 'both') out.push(`${r}:read`)
    if (picks[r] === 'write' || picks[r] === 'both') out.push(`${r}:write`)
  }
  return out
}

async function createKey() {
  createError.value = null
  fieldErrors.label = ''
  fieldErrors.expiresAt = ''
  fieldErrors.scopes = ''
  const trimmedLabel = label.value.trim()
  if (!trimmedLabel) fieldErrors.label = 'Label is required'
  else if (trimmedLabel.length > 80) fieldErrors.label = 'Label must be at most 80 characters'
  if (expiresAt.value && Number.isNaN(new Date(expiresAt.value).getTime()))
    fieldErrors.expiresAt = 'Expiry must be a valid date and time'
  const scopes = scopesFromPicks()
  if (scopes.length === 0) fieldErrors.scopes = 'Select at least one permission'
  if (fieldErrors.label || fieldErrors.expiresAt || fieldErrors.scopes) {
    await focusFirstInvalidControl(createForm.value)
    return
  }
  const done = await action.run(
    () =>
      consoleApi<{ key: ApiKey & { token: string } }>('/api/v1/api-keys', {
        method: 'POST',
        body: JSON.stringify({
          label: trimmedLabel,
          scopes,
          ...(expiresAt.value ? { expiresAt: new Date(expiresAt.value).toISOString() } : {}),
        }),
      }),
    { success: 'API key created' }
  )
  if (done !== undefined) {
    copied.value = false
    createdToken.value = done.key.token
    label.value = ''
    expiresAt.value = ''
    fullAccess.value = false
    for (const r of RESOURCES) delete picks[r]
    await refresh()
  } else {
    const detail = action.errorDetail.value
    const message = action.error.value ?? ''
    const field = serverErrorField(message, [
      ['expiresAt', ['expiresat', 'expiry']],
      ['scopes', ['scope', 'permission']],
      ['label', ['label']],
    ] as const)
    if (field && isFieldValidationStatus(detail?.status)) fieldErrors[field] = message
    else createError.value = message
    await focusFirstInvalidControl(createForm.value)
  }
}

const revokeTarget = ref<ApiKey | null>(null)
function closeRevoke() {
  if (!action.pending.value) revokeTarget.value = null
}
async function revokeKey(key: ApiKey) {
  const done = await action.run(
    () =>
      consoleApi(`/api/v1/api-keys/${encodeURIComponent(key.id)}`, { method: 'DELETE' }),
    { success: `key '${key.label}' revoked` }
  )
  if (done !== undefined) {
    revokeTarget.value = null
    await refresh()
  }
}

const fmtDate = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : '—')
const copied = ref(false)
async function copyToken() {
  if (!createdToken.value) return
  try {
    await navigator.clipboard.writeText(createdToken.value)
  } catch {
    copied.value = false
    useToasts().err(
      'Copy failed — clipboard unavailable. Select the key and copy it manually.'
    )
    return
  }
  copied.value = true
  setTimeout(() => (copied.value = false), 1500)
}
</script>

<template>
  <div class="wrap pg-apikeys" style="display: flex; flex-direction: column; gap: 20px">
    <div class="pg-head">
      <div>
        <div class="gl" style="margin-bottom: 6px">Access</div>
        <h1 style="margin: 0; font-size: 26px; font-weight: 600; letter-spacing: -0.03em">API keys</h1>
        <p class="muted" style="margin: 6px 0 0; font-size: 13.5px; max-width: 720px">
          Scoped credentials for the management API — plural, labeled, expirable, revocable. Use
          them for CI, scripts and integrations instead of the master admin token. Keys are shown
          once at creation; only the hash is stored. Key management itself always requires the
          master token, so a leaked key can never mint new credentials. The
          <span class="mono">workers:write</span> and
          <span class="mono">containers:write</span> scopes also authorize the per-request deploy
          hooks (<span class="mono">POST …/deploy-hook?env=…&amp;build=…&amp;cache=…</span>) shown on
          Worker and app settings pages.
        </p>
      </div>
      <UiButton v-if="!showCreate" variant="primary" @click="showCreate = true">
        <UiIcon name="plus" />Create API key
      </UiButton>
    </div>

    <section v-if="teamResolving && !teams.length" class="card pnl">
      <UiSkeleton :lines="3" />
    </section>
    <section v-else-if="teams.length" class="card pnl">
      <header class="pnl-h">
        <h2 class="pnl-t">Cloudflare DNS</h2>
        <UiSelect v-model="cfTeam" :before-change="guardCfTeamSelection" aria-label="Team">
          <option v-for="team in teams" :key="team.teamId" :value="team.teamId">{{ team.name || team.teamId }}</option>
        </UiSelect>
      </header>
      <CloudflareTokens v-if="cfTeam" :key="cfTeam" :team="cfTeam" manage />
    </section>

    <!-- one-time token display -->
    <section v-if="createdToken" class="card pnl">
      <div class="pnl-secret">
        <h2 class="pnl-t">Copy this key now — it will never be shown again</h2>
        <div style="display: flex; gap: 8px; align-items: center; flex-wrap: wrap">
          <code class="mono" style="flex: 1 1 280px; font-size: 13px; word-break: break-all">{{ createdToken }}</code>
          <UiButton variant="secondary" size="sm" @click="copyToken"><UiIcon name="copy" :size="12" />{{ copied ? 'Copied' : 'Copy' }}</UiButton>
          <UiButton variant="secondary" size="sm" @click="createdToken = null; copied = false">Done</UiButton>
        </div>
      </div>
    </section>

    <!-- create form -->
    <section v-if="showCreate" class="card pnl">
      <header class="pnl-h"><h2 class="pnl-t">New API key</h2></header>
      <form ref="createForm" class="pnl-form pnl-grid" novalidate @submit.prevent="createKey">
        <label class="control-field">Label<input id="api-key-label" v-model="label" required maxlength="80" class="inp" placeholder="ci-deploy" :aria-invalid="fieldErrors.label ? 'true' : undefined" :aria-describedby="fieldErrors.label ? 'api-key-label-error' : undefined" @input="fieldErrors.label = ''"></label>
        <p v-if="fieldErrors.label" id="api-key-label-error" role="alert" class="key-field-error">{{ fieldErrors.label }}</p>
        <label class="control-field">Expires at (optional)<input id="api-key-expires-at" v-model="expiresAt" type="datetime-local" class="inp" :aria-invalid="fieldErrors.expiresAt ? 'true' : undefined" :aria-describedby="fieldErrors.expiresAt ? 'api-key-expires-at-error' : undefined" @input="fieldErrors.expiresAt = ''"></label>
        <p v-if="fieldErrors.expiresAt" id="api-key-expires-at-error" role="alert" class="key-field-error">{{ fieldErrors.expiresAt }}</p>

        <div class="span-all" style="display: grid; gap: 10px">
          <label class="chk-inline">
            <input v-model="fullAccess" type="checkbox" @change="fieldErrors.scopes = ''">
            <span>Full access (<span class="mono">*</span>) — everything except key management</span>
          </label>
          <table v-if="!fullAccess" class="tbl key-scopes">
            <thead>
              <tr><th>Resource</th><th>Permission</th></tr>
            </thead>
            <tbody>
              <tr v-for="r in RESOURCES" :key="r">
                <td class="sm mono">{{ r }}</td>
                <td>
                  <UiSelect
                    :id="r === 'workers' ? 'api-key-permission-first' : undefined"
                    v-model="picks[r]"
                    :aria-label="`${r} permission`"
                    :aria-invalid="r === 'workers' && fieldErrors.scopes ? 'true' : undefined"
                    :aria-describedby="r === 'workers' && fieldErrors.scopes ? 'api-key-scopes-error' : undefined"
                    style="width: 180px"
                    @change="fieldErrors.scopes = ''"
                  >
                    <option :value="undefined">no access</option>
                    <option value="read">read</option>
                    <option value="write">write</option>
                    <option value="both">read + write</option>
                  </UiSelect>
                </td>
              </tr>
            </tbody>
          </table>
          <p v-if="fieldErrors.scopes" id="api-key-scopes-error" role="alert" class="key-field-error">
            {{ fieldErrors.scopes }}
          </p>
        </div>

        <div class="pnl-form-acts span-all">
          <span v-if="createError" role="alert">{{ createError }}</span>
          <UiButton size="sm" @click="showCreate = false">Cancel</UiButton>
          <UiButton variant="primary" size="sm" type="submit" :disabled="action.pending.value">Create key</UiButton>
        </div>
      </form>
    </section>

    <!-- key list -->
    <section class="card" style="padding: 0">
      <table class="tbl">
        <thead>
          <tr>
            <th>Label</th><th>Scopes</th><th>Created</th><th>Last used</th><th>Expires</th><th style="text-align: right"></th>
          </tr>
        </thead>
        <tbody>
          <UiSkeletonRows v-if="pending && !data" :cols="6" />
          <tr v-else-if="error"><td colspan="6" style="padding: 18px; color: var(--err)">{{ error.message }}</td></tr>
          <tr v-else-if="keys.length === 0">
            <td colspan="6" class="muted" style="padding: 18px">No API keys yet.</td>
          </tr>
          <tr v-for="key in keys" v-else :key="key.id">
            <td>
              <div class="nm" style="font-weight: 500">{{ key.label }}</div>
              <div class="sm mono">{{ key.id }}</div>
            </td>
            <td class="sm mono" style="max-width: 280px; word-break: break-all">
              {{ key.scopes.join(' ') }}
            </td>
            <td class="sm">{{ fmtDate(key.createdAt) }}</td>
            <td class="sm">{{ fmtDate(key.lastUsedAt) }}</td>
            <td class="sm">
              <span v-if="key.revokedAt" style="color: var(--err)">revoked</span>
              <span v-else>{{ fmtDate(key.expiresAt) }}</span>
            </td>
            <td style="text-align: right">
              <UiButton v-if="!key.revokedAt" size="sm" class="danger" :disabled="action.pending.value" @click="revokeTarget = key">Revoke</UiButton>
              <span v-else class="muted" style="font-size: 12.5px">—</span>
            </td>
          </tr>
        </tbody>
      </table>
    </section>

    <UiDialog :open="revokeTarget" label="Revoke API key" width="440px" alert @close="closeRevoke">
      <template #title>Revoke '{{ revokeTarget?.label }}'?</template>
      <div class="dlg-body">
        <p class="muted" style="font-size: 13px; margin: 0">
          Integrations using this key will stop working immediately. This cannot be undone.
        </p>
        <div class="dlg-acts">
          <UiButton variant="secondary" :disabled="action.pending.value" @click="closeRevoke">Cancel</UiButton>
          <UiButton
            variant="primary"
            style="background: var(--err)"
            :disabled="action.pending.value"
            @click="revokeKey(revokeTarget!)"
            >{{ action.pending.value ? 'Revoking…' : 'Revoke key' }}</UiButton
          >
        </div>
      </div>
    </UiDialog>
  </div>
</template>
