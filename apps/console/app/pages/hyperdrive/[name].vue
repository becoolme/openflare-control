<script setup lang="ts">
import { paramText } from '~/utils/routeParam'
import { ConsoleApiError } from '~/composables/useConsoleApi'
/** Hyperdrive config detail: connection target, credential state and
 *  connection editing, the binding to paste into a Worker, and which Workers bind it. */
interface HyperdriveDetail {
  hyperdrive_id: string
  team_id: string
  cluster_id: string
  name: string
  origin: string
  caching: boolean
  created_at?: string
  credentialConfigured?: boolean
}
interface BoundWorker { workerId: string; name: string; teamId: string; active: boolean; bindingNames: string[] }

definePageMeta({
  nav: 'Hyperdrive',
  crumbs: (r) => [
    { label: 'storage', to: '/storage' },
    { label: 'hyperdrive', to: '/hyperdrive' },
    { label: paramText(r.params.name), dynamic: true },
  ],
})
const route = useRoute()
const router = useRouter()
const hname = computed(() => String((route.params as { name?: string }).name))
const { activeCell } = useCellSelection()
const action = useAction()

const hd = ref<HyperdriveDetail | null>(null)
const workers = ref<BoundWorker[] | null>(null)
const workersError = ref('')
const notFound = ref(false)
const loadError = ref('')
const { err: toastErr } = useToasts()
let loadSeq = 0
const base = () => `/api/v1/cells/${encodeURIComponent(activeCell.value)}/hyperdrive`

/** Fetch the config and its bound workers. A background refresh (after a
 *  save) keeps the current data on screen instead of flashing the skeleton. */
async function load(opts: { background?: boolean } = {}) {
  const seq = ++loadSeq
  const name = hname.value
  const id = typeof route.query.id === 'string' && route.query.id ? route.query.id : undefined
  if (!opts.background) {
    hd.value = null
    workers.value = null
  }
  workersError.value = ''
  loadError.value = ''
  notFound.value = false
  if (!activeCell.value) return
  try {
    let found: HyperdriveDetail | null
    if (id) {
      // ?id pins the exact config — one GET instead of listing every config.
      try {
        const data = await consoleApi<{ hyperdrive: HyperdriveDetail }>(`${base()}/${encodeURIComponent(id)}`)
        found = data.hyperdrive.name === name ? data.hyperdrive : null
      } catch (e) {
        if (e instanceof ConsoleApiError && (e.status === 404 || e.status === 400)) found = null
        else throw e
      }
    } else {
      const data = await consoleApi<{ hyperdrives: HyperdriveDetail[] }>(base())
      const matches = data.hyperdrives.filter((h) => h.name === name)
      if (seq !== loadSeq) return
      if (matches.length > 1) {
        hd.value = null
        loadError.value = 'Several teams have a config with this name — open it from the list.'
        return
      }
      found = matches[0] ?? null
    }
    if (seq !== loadSeq) return
    hd.value = found
    notFound.value = !found
    if (found) void loadWorkers(seq, found.hyperdrive_id)
    else workers.value = null
  } catch (e) {
    if (seq === loadSeq) loadError.value = e instanceof Error ? e.message : String(e)
  }
}
async function loadWorkers(seq: number, id: string) {
  try {
    const data = await consoleApi<{ workers: BoundWorker[] }>(`${base()}/${encodeURIComponent(id)}/workers`)
    if (seq === loadSeq) workers.value = data.workers
  } catch (e) {
    if (seq === loadSeq) workersError.value = e instanceof Error ? e.message : String(e)
  }
}

/** Parts of the (masked) origin for display; null when it does not parse. */
const target = computed(() => summarizeHyperdriveOrigin(hd.value?.origin ?? ''))
const originDisplay = computed(() => target.value?.display ?? elideSslRootCert(hd.value?.origin ?? ''))

const bindingName = computed(() => hyperdriveBindingName(hd.value?.name ?? 'hyperdrive'))
const tomlSnippet = computed(() => hyperdriveWranglerToml(hd.value?.name ?? '', bindingName.value))
const codeSnippet = computed(() =>
  `import postgres from 'postgres'\n\nexport default {\n  async fetch(request, env) {\n    const sql = postgres(env.${bindingName.value}.connectionString)\n    const rows = await sql\`select now()\`\n    return Response.json(rows)\n  },\n}`
)
const copied = ref('')
async function copy(key: string, text: string) {
  try {
    await navigator.clipboard.writeText(text)
    copied.value = key
    setTimeout(() => { if (copied.value === key) copied.value = '' }, 1500)
  } catch (e) {
    toastErr(`Could not copy to the clipboard${e instanceof Error && e.message ? `: ${e.message}` : ''} — select the text and copy it manually.`)
  }
}

/* connection */
const connectionOpen = ref(false)
async function onConnectionSaved() {
  connectionOpen.value = false
  await load({ background: true })
}

/* rotate password: replace only the credentials, keep the origin */
const rotateOpen = ref(false)
const rotateUser = ref('')
const rotatePassword = ref('')
const rotateShow = ref(false)
const rotateError = ref<string | null>(null)
watch(rotateOpen, () => {
  // reset on open and on close (cancel / Esc) so the password never lingers
  rotateUser.value = ''
  rotatePassword.value = ''
  rotateShow.value = false
  rotateError.value = null
})
async function submitRotate() {
  rotateError.value = null
  const it = hd.value
  if (!it) return
  const user = rotateUser.value.trim()
  if (!user || !rotatePassword.value) {
    rotateError.value = 'Enter the username and the new password.'
    return
  }
  let saved = false
  await action.run(async () => {
    await consoleApi(`${base()}/${encodeURIComponent(it.hyperdrive_id)}/credential`, {
      method: 'PUT',
      body: { user, password: rotatePassword.value },
    })
    saved = true
  }, { success: 'Credentials updated' })
  if (saved) {
    rotateOpen.value = false
    rotatePassword.value = ''
    await load({ background: true })
  } else {
    rotatePassword.value = ''
    rotateError.value = action.error.value ?? 'Update failed'
  }
}

/* deploy a starter Worker bound to this config */
const deployOpen = ref(false)
const deployName = ref('')
const deployError = ref<string | null>(null)
const deployBlockedReason = computed(() =>
  hd.value && !hd.value.credentialConfigured
    ? 'Set the database credentials first — a Worker cannot bind a config without them.'
    : ''
)
watch(deployOpen, (open) => {
  if (open) { deployName.value = `${hd.value?.name ?? 'hyperdrive'}-worker`.slice(0, 63); deployError.value = null }
})
async function submitDeployWorker() {
  deployError.value = null
  const it = hd.value
  const cell = activeCell.value
  const name = deployName.value.trim()
  if (!it || !cell) return
  if (deployBlockedReason.value) {
    deployError.value = deployBlockedReason.value
    return
  }
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(name)) {
    deployError.value = 'Lowercase letters, digits and dashes; must start with a letter or digit.'
    return
  }
  if (name.startsWith('sys-')) {
    deployError.value = 'The sys- prefix is reserved.'
    return
  }
  const binding = bindingName.value
  let deployed = false
  /** Set when the Worker was created but its first deploy failed. */
  let leftover = ''
  await action.run(async () => {
    const { binding: bindingRef } = await apiHyperdriveBinding(cell, it.hyperdrive_id)
    await apiCreateWorker(cell, it.team_id, name)
    try {
      await apiDeploySource(cell, it.team_id, name, {
        baseVersionId: null,
        compatibilityDate: '2025-01-01',
        mainModule: 'index.js',
        modules: [{ name: 'index.js', type: 'esModule', text: hyperdriveStarterSource(binding) }],
        bindings: [{ name: binding, type: 'HYPERDRIVE', resourceId: bindingRef.resourceId }],
        activate: true,
        publish: true,
      })
    } catch (e) {
      // Don't leave an empty Worker behind: remove the one just created.
      try {
        await apiDeleteWorker(cell, it.team_id, name)
      } catch {
        leftover = name
      }
      throw e
    }
    deployed = true
  }, { success: `deployed ${name}` })
  if (deployed) {
    deployOpen.value = false
    await navigateTo(workerPath({ teamId: it.team_id, name }))
  } else {
    const msg = action.error.value ?? 'Deploy failed'
    deployError.value = leftover
      ? `${msg} — the empty Worker ${leftover} could not be removed; delete it from Workers.`
      : msg
  }
}

/* delete */
const confirmDelete = ref(false)
const boundCount = computed(() => workers.value?.length ?? 0)
/** Bound Workers still loading: the answer decides whether delete is allowed. */
const boundLoading = computed(() => workers.value === null && !workersError.value)
async function submitDelete() {
  const it = hd.value
  if (!it || boundCount.value > 0 || boundLoading.value) return
  let deleted = false
  await action.run(async () => {
    await apiDeleteHyperdrive(activeCell.value, it.hyperdrive_id)
    deleted = true
  }, { success: `config ${it.name} deleted` })
  if (deleted) {
    confirmDelete.value = false
    void router.push('/hyperdrive')
  }
}

watch([activeCell, hname, () => route.query.id], () => {
  connectionOpen.value = false
  rotateOpen.value = false
  deployOpen.value = false
  confirmDelete.value = false
  void load()
}, { immediate: true })

const fmtDate = (s?: string) => (s ? new Date(s).toLocaleString() : '—')
const activeCount = computed(() => workers.value?.filter((w) => w.active).length ?? 0)
</script>

<template><div class="wrap pg-hyperdrive" style="display: flex; flex-direction: column; gap: 18px">
    <div v-if="!activeCell" style="padding: 30px 0">
      <h1 style="font-size: 20px; margin: 0 0 8px">No cell selected</h1>
      <p class="muted" style="font-size: 13.5px">Hyperdrive configs live on a cell — select or add a cell to view <span class="mono">{{ hname }}</span>.</p>
      <NuxtLink class="lnk" to="/hyperdrive" style="font-size: 13.5px">← Back to Hyperdrive</NuxtLink>
    </div>
    <template v-else>
    <p v-if="loadError" role="alert">{{ loadError }} <NuxtLink to="/hyperdrive">Hyperdrive</NuxtLink></p>
    <div v-if="notFound" style="padding: 30px 0">
      <h1 style="font-size: 20px; margin: 0 0 8px">Config not found</h1>
      <p class="muted" style="font-size: 13.5px">No Hyperdrive config named <span class="mono">{{ hname }}</span> on this cell.</p>
      <NuxtLink class="lnk" to="/hyperdrive" style="font-size: 13.5px">← Back to Hyperdrive</NuxtLink>
    </div>
    <UiSkeletonPage v-else-if="!hd && !loadError" :tiles="3" :cards="1" />
    <template v-else-if="hd">
      <div style="display: flex; align-items: flex-end; justify-content: space-between; gap: 16px; flex-wrap: wrap">
        <div style="min-width: 0">
          <div class="gl" style="margin-bottom: 6px; display: flex; gap: 8px; align-items: center"><ResourceBindingChip kind="hd" />Hyperdrive config</div>
          <h1 style="margin: 0; font-size: 26px; font-weight: 600; letter-spacing: -0.03em; font-family: 'Geist Mono', monospace">{{ hd.name }}</h1>
          <p class="muted" style="margin: 6px 0 0; font-size: 13.5px"><span class="mono">{{ hd.hyperdrive_id }}</span> · team <span class="mono" style="color: var(--t2)">{{ hd.team_id }}</span></p>
        </div>
        <div style="display: flex; gap: 8px; flex-wrap: wrap">
          <UiButton variant="secondary" @click="connectionOpen = true"><UiIcon name="key" :size="13" />Edit connection</UiButton>
          <UiButton variant="secondary" @click="rotateOpen = true"><UiIcon name="key" :size="13" />Rotate password</UiButton>
          <UiButton variant="secondary" style="color: var(--err)" @click="confirmDelete = true"><UiIcon name="trash" :size="13" />Delete</UiButton>
        </div>
      </div>

      <UiBanner v-if="!hd.credentialConfigured" tone="warn" icon="warn">
        No database credentials are stored — Workers bound to this config cannot connect until you set them.
        <UiButton size="sm" variant="secondary" style="margin-left: 8px" @click="connectionOpen = true">Set connection</UiButton>
      </UiBanner>

      <div class="hd-metrics">
        <UiMetricCard label="Credentials">
          <template #value><UiBadge :tone="hd.credentialConfigured ? 'ok' : 'warn'">{{ hd.credentialConfigured ? 'configured' : 'missing' }}</UiBadge></template>
          <UiMetricFoot>write-only, delivered to the cell</UiMetricFoot>
        </UiMetricCard>
        <UiMetricCard label="Caching">
          <template #value><UiBadge tone="neu">{{ hd.caching ? 'on (recorded)' : 'off' }}</UiBadge></template>
          <UiMetricFoot>recorded, not yet enforced</UiMetricFoot>
        </UiMetricCard>
        <UiMetricCard label="Bound workers">
          <template #value>{{ workers ? workers.length : '—' }}</template>
          <UiMetricFoot>{{ workers ? `${activeCount} on active version` : workersError ? 'unavailable' : 'loading' }}</UiMetricFoot>
        </UiMetricCard>
        <UiMetricCard label="Created">
          <template #value><span style="font-size: 15px">{{ fmtDate(hd.created_at) }}</span></template>
          <UiMetricFoot>cell {{ hd.cluster_id }}</UiMetricFoot>
        </UiMetricCard>
      </div>

      <section class="card" style="padding: 16px">
        <div class="ch-h"><span class="t">Origin database</span></div>
        <UiKeyValueRow label="Connection" value-class="mono" value-style="overflow-wrap: anywhere"><span :title="originDisplay" class="hd-origin">{{ originDisplay }}</span></UiKeyValueRow>
        <template v-if="target">
          <UiKeyValueRow label="Scheme" value-class="mono">{{ target.scheme }}</UiKeyValueRow>
          <UiKeyValueRow label="Host" value-class="mono">{{ target.host }}</UiKeyValueRow>
          <UiKeyValueRow label="Port" value-class="mono">{{ target.effectivePort }}<span v-if="target.portIsDefault" class="muted" style="font-family: inherit"> (default)</span></UiKeyValueRow>
          <UiKeyValueRow label="Database" value-class="mono">{{ target.database || '—' }}</UiKeyValueRow>
          <UiKeyValueRow label="SSL mode" value-class="mono">{{ target.sslmode ?? 'not set' }}</UiKeyValueRow>
          <UiKeyValueRow label="CA certificate"><span class="muted">{{ target.caConfigured ? 'configured' : 'none' }}</span></UiKeyValueRow>
        </template>
        <UiKeyValueRow label="Credentials">
          <span class="muted">{{ hd.credentialConfigured ? 'Stored encrypted — never shown again.' : 'Not set.' }}</span>
          <UiButton size="sm" variant="secondary" style="margin-left: 10px" @click="connectionOpen = true">Edit connection</UiButton>
          <UiButton size="sm" variant="secondary" style="margin-left: 6px" @click="rotateOpen = true">Rotate password</UiButton>
        </UiKeyValueRow>
      </section>

      <section class="card" style="padding: 16px">
        <div class="ch-h"><span class="t">Connect a Worker</span></div>
        <p class="muted" style="font-size: 13px; margin: 0 0 10px">Add the binding to your Wrangler config and deploy with the <span class="mono">of</span> CLI — <span class="mono">database_tenant</span> names this config. Then read <span class="mono">env.{{ bindingName }}.connectionString</span> with any Postgres driver.</p>
        <div class="hd-snip">
          <div class="hd-snip-h"><span>wrangler.toml</span><UiButton size="sm" variant="secondary" @click="copy('toml', tomlSnippet)">{{ copied === 'toml' ? 'Copied' : 'Copy' }}</UiButton></div>
          <pre class="mono">{{ tomlSnippet }}</pre>
        </div>
        <div class="hd-snip" style="margin-top: 10px">
          <div class="hd-snip-h"><span>src/index.js</span><UiButton size="sm" variant="secondary" @click="copy('code', codeSnippet)">{{ copied === 'code' ? 'Copied' : 'Copy' }}</UiButton></div>
          <pre class="mono">{{ codeSnippet }}</pre>
        </div>
        <div class="hd-connect-foot">
          <span class="muted">{{ deployBlockedReason || 'Or deploy a starter Worker with this binding already attached.' }}</span>
          <UiButton variant="primary" size="sm" :disabled="!!deployBlockedReason" :title="deployBlockedReason || undefined" @click="deployOpen = true"><UiIcon name="plus" :size="13" />Deploy to Worker</UiButton>
        </div>
      </section>

      <section class="card" style="padding: 0">
        <div class="ch-h" style="padding: 14px 16px 0"><span class="t">Bound workers</span></div>
        <table class="tbl">
          <thead><tr><th>Worker</th><th>Team</th><th>Binding</th><th>Version</th></tr></thead>
          <tbody>
            <tr v-if="workersError"><td colspan="4" style="padding: 18px; color: var(--err)">{{ workersError }}</td></tr>
            <UiSkeletonRows v-else-if="!workers" :cols="4" />
            <tr v-else-if="workers.length === 0"><td colspan="4" class="muted" style="padding: 18px">No Worker version binds this config yet.</td></tr>
            <tr v-for="w in workers ?? []" :key="w.workerId">
              <td><div class="nm"><NuxtLink :to="workerPath(w)">{{ w.name }}</NuxtLink></div><div class="sm">{{ w.workerId }}</div></td>
              <td class="mono sm">{{ w.teamId }}</td>
              <td class="mono sm">{{ w.bindingNames.join(', ') || '—' }}</td>
              <td><UiBadge :tone="w.active ? 'ok' : 'neu'">{{ w.active ? 'active' : 'older version' }}</UiBadge></td>
            </tr>
          </tbody>
        </table>
      </section>

      <Teleport to="body">
        <UiDialog :open="deployOpen" width="420px" @close="deployOpen = false">
          <template #title>Deploy to Worker · {{ hd.name }}</template>
          <form class="dlg-body" @submit.prevent="submitDeployWorker">
            <label>Worker name <input v-model="deployName" class="inp mono" autocomplete="off" spellcheck="false" required maxlength="63" autofocus /></label>
            <p class="dlg-hint">Creates a new Worker in team <span class="mono">{{ hd.team_id }}</span> bound as <span class="mono">env.{{ bindingName }}</span>, with a starter that runs <span class="mono">select now()</span>. If the deploy fails, the new Worker is removed again.</p>
            <p v-if="deployError" style="color: var(--err); font-size: 12.5px; margin: 0">{{ deployError }}</p>
            <div class="dlg-acts">
              <UiButton variant="secondary" type="button" @click="deployOpen = false">Cancel</UiButton>
              <UiButton variant="primary" type="submit" :disabled="action.pending.value || !!deployBlockedReason">Deploy</UiButton>
            </div>
          </form>
        </UiDialog>
        <UiDialog :open="rotateOpen" width="420px" @close="rotateOpen = false">
          <template #title>Rotate password · {{ hd.name }}</template>
          <form class="dlg-body" @submit.prevent="submitRotate">
            <label>Username <input v-model="rotateUser" class="inp" autocomplete="off" spellcheck="false" maxlength="128" required autofocus /></label>
            <label>New password
              <span style="display: flex; gap: 6px; align-items: center">
                <input v-model="rotatePassword" class="inp" :type="rotateShow ? 'text' : 'password'" aria-label="New password" autocomplete="new-password" required maxlength="1024" style="flex: 1; min-width: 0" />
                <UiButton size="sm" variant="secondary" type="button" :aria-label="rotateShow ? 'Hide password' : 'Show password'" @click="rotateShow = !rotateShow">{{ rotateShow ? 'Hide' : 'Show' }}</UiButton>
              </span>
            </label>
            <p class="dlg-hint">Replaces only the stored credentials — host, port, database and TLS settings stay as they are. Bound Workers reconnect with the new password on the next render.</p>
            <p v-if="rotateError" style="color: var(--err); font-size: 12.5px; margin: 0">{{ rotateError }}</p>
            <div class="dlg-acts">
              <UiButton variant="secondary" type="button" @click="rotateOpen = false">Cancel</UiButton>
              <UiButton variant="primary" type="submit" :disabled="action.pending.value">Save credentials</UiButton>
            </div>
          </form>
        </UiDialog>
        <UiDialog :open="confirmDelete" width="420px" alert @close="confirmDelete = false">
          <template #title>Delete {{ hd.name }}?</template>
          <div class="dlg-body">
            <template v-if="boundCount > 0">
              <p class="muted" style="font-size: 13px; margin: 0">This config can't be deleted while Worker versions bind it. Remove the binding from {{ boundCount === 1 ? 'this Worker' : `these ${boundCount} Workers` }} (including older versions) first:</p>
              <ul class="hd-bound-list">
                <li v-for="w in workers ?? []" :key="w.workerId"><NuxtLink :to="workerPath(w)" class="mono">{{ w.name }}</NuxtLink> <span class="muted">· {{ w.active ? 'active version' : 'older version' }}</span></li>
              </ul>
            </template>
            <p v-else class="muted" style="font-size: 13px; margin: 0">
              {{ workers ? 'No Worker binds this config.' : workersError ? `Bound Workers unknown (${workersError}) — the delete is refused if any Worker version still binds this config.` : 'Checking bound Workers…' }} This cannot be undone.
            </p>
            <div class="dlg-acts">
              <UiButton variant="secondary" @click="confirmDelete = false">Cancel</UiButton>
              <UiButton variant="primary" style="background: var(--err)" :disabled="action.pending.value || boundCount > 0 || boundLoading" @click="submitDelete">Delete</UiButton>
            </div>
          </div>
        </UiDialog>
      </Teleport>
      <HyperdriveConnectionDialog v-if="connectionOpen" :cell="activeCell" :hyperdrive="hd" @close="connectionOpen = false" @saved="onConnectionSaved" />
    </template>
    </template>
  </div></template>

<style scoped>
.hd-metrics {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 12px;
}
@media (max-width: 900px) {
  .hd-metrics { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
.hd-snip {
  border: 1px solid var(--b1);
  border-radius: 8px;
  background: var(--s1);
  overflow: hidden;
}
.hd-snip-h {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 6px 10px;
  border-bottom: 1px solid var(--b1);
  font-size: 12px;
  color: var(--t2);
}
.hd-connect-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  margin: 14px -16px -16px;
  padding: 12px 16px;
  border-top: 1px solid var(--b1);
  font-size: 13px;
}
.hd-origin {
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.hd-bound-list {
  margin: 0;
  padding-left: 18px;
  font-size: 13px;
  max-height: 180px;
  overflow-y: auto;
}
.hd-snip pre {
  margin: 0;
  padding: 10px 12px;
  font-size: 12px;
  white-space: pre;
  overflow-x: auto;
}
</style>
