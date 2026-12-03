<script setup lang="ts">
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
  'workers', 'kv', 'd1', 'r2', 'queues', 'hyperdrive', 'workflows',
  'durable-objects', 'domains', 'cells', 'teams', 'backups', 'edge', 'git-deploy', 'assets',
] as const

const action = useAction()
const { data, pending, error, refresh } = await useAsyncData('api-keys', () =>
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
const createdToken = ref<string | null>(null)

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
  const scopes = scopesFromPicks()
  if (scopes.length === 0) {
    createError.value = 'Select at least one permission'
    return
  }
  const done = await action.run(
    () =>
      consoleApi<{ key: ApiKey & { token: string } }>('/api/v1/api-keys', {
        method: 'POST',
        body: JSON.stringify({
          label: label.value,
          scopes,
          ...(expiresAt.value ? { expiresAt: new Date(expiresAt.value).toISOString() } : {}),
        }),
      }),
    { success: 'API key created' }
  )
  if (done !== undefined) {
    createdToken.value = done.key.token
    label.value = ''
    expiresAt.value = ''
    fullAccess.value = false
    for (const r of RESOURCES) delete picks[r]
    await refresh()
  } else createError.value = action.error.value
}

async function revokeKey(key: ApiKey) {
  await action.run(
    () =>
      consoleApi(`/api/v1/api-keys/${encodeURIComponent(key.id)}`, { method: 'DELETE' }),
    { success: `key '${key.label}' revoked` }
  )
  await refresh()
}

const fmtDate = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : '—')
const copied = ref(false)
async function copyToken() {
  if (!createdToken.value) return
  await navigator.clipboard.writeText(createdToken.value)
  copied.value = true
  setTimeout(() => (copied.value = false), 1500)
}
</script>

<template>
  <div class="wrap pg-apikeys" style="display: flex; flex-direction: column; gap: 20px">
    <div>
      <div class="gl" style="margin-bottom: 6px">Access</div>
      <h1 style="margin: 0; font-size: 26px; font-weight: 600; letter-spacing: -0.03em">API keys</h1>
      <p class="muted" style="margin: 6px 0 0; font-size: 13.5px; max-width: 720px">
        Scoped credentials for the management API — plural, labeled, expirable, revocable. Use
        them for CI, scripts and integrations instead of the master admin token. Keys are shown
        once at creation; only the hash is stored. Key management itself always requires the
        master token, so a leaked key can never mint new credentials.
      </p>
    </div>

    <div style="display: flex; align-items: center; gap: 12px">
      <UiButton variant="primary" @click="showCreate = !showCreate">
        {{ showCreate ? 'Cancel' : 'Create API key' }}
      </UiButton>
    </div>

    <!-- one-time token display -->
    <section v-if="createdToken" class="card" style="border-color: var(--ok); padding: 16px 18px">
      <h2 style="margin: 0 0 8px; font-size: 15px; font-weight: 600">
        Copy this key now — it will never be shown again
      </h2>
      <div style="display: flex; gap: 10px; align-items: center; flex-wrap: wrap">
        <code class="mono" style="font-size: 13px; word-break: break-all">{{ createdToken }}</code>
        <UiButton variant="secondary" size="sm" @click="copyToken">{{ copied ? 'copied' : 'copy' }}</UiButton>
        <UiButton variant="secondary" size="sm" @click="createdToken = null">done</UiButton>
      </div>
    </section>

    <!-- create form -->
    <section v-if="showCreate" class="card" style="padding: 16px 18px">
      <h2 style="margin: 0 0 12px; font-size: 15px; font-weight: 600">New API key</h2>
      <form style="display: flex; flex-direction: column; gap: 14px" @submit.prevent="createKey">
        <div style="display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 10px">
          <label class="sm">Label<input v-model="label" required class="inp" placeholder="ci-deploy"></label>
          <label class="sm">Expires at (optional)<input v-model="expiresAt" type="datetime-local" class="inp"></label>
        </div>

        <div>
          <label class="sm" style="display: flex; align-items: center; gap: 8px; margin-bottom: 8px">
            <input v-model="fullAccess" type="checkbox">
            Full access (<span class="mono">*</span>) — everything except key management
          </label>
          <table v-if="!fullAccess" class="tbl">
            <thead>
              <tr><th>Resource</th><th>Permission</th></tr>
            </thead>
            <tbody>
              <tr v-for="r in RESOURCES" :key="r">
                <td class="sm mono">{{ r }}</td>
                <td>
                  <select v-model="picks[r]" class="inp" style="padding: 4px 8px; font-size: 12.5px">
                    <option :value="undefined">no access</option>
                    <option value="read">read</option>
                    <option value="write">write</option>
                    <option value="both">read + write</option>
                  </select>
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        <div style="display: flex; align-items: center; gap: 12px">
          <UiButton variant="primary" type="submit" :disabled="action.pending.value">Create key</UiButton>
          <span v-if="createError" style="color: var(--err); font-size: 12.5px">{{ createError }}</span>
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
          <tr v-if="pending && !data"><td colspan="6" class="muted" style="padding: 18px">Loading…</td></tr>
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
              <button
                v-if="!key.revokedAt"
                class="mono"
                style="font-size: 12.5px; color: var(--err); background: none; border: none; cursor: pointer"
                @click="revokeKey(key)"
              >revoke</button>
              <span v-else class="muted" style="font-size: 12.5px">—</span>
            </td>
          </tr>
        </tbody>
      </table>
    </section>
  </div>
</template>
