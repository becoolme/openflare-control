<script setup lang="ts">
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
    { label: decodeURIComponent(String(r.params.name ?? '')) },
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
let loadSeq = 0
const base = () => `/api/v1/cells/${encodeURIComponent(activeCell.value)}/hyperdrive`

async function load() {
  const seq = ++loadSeq
  const name = hname.value
  const id = route.query.id
  hd.value = null
  workers.value = null
  workersError.value = ''
  loadError.value = ''
  notFound.value = false
  if (!activeCell.value) return
  try {
    const data = await consoleApi<{ hyperdrives: HyperdriveDetail[] }>(base())
    if (seq !== loadSeq) return
    const matches = data.hyperdrives.filter((h) => h.name === name && (id === undefined || h.hyperdrive_id === id))
    if (matches.length > 1) { loadError.value = 'Several teams have a config with this name — open it from the list.'; return }
    hd.value = matches[0] ?? null
    notFound.value = !hd.value
    if (hd.value) void loadWorkers(seq, hd.value.hyperdrive_id)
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

/** Split the (masked) origin for display; falls back to the raw string. */
const target = computed(() => {
  const origin = hd.value?.origin ?? ''
  try {
    const u = new URL(origin)
    return {
      scheme: u.protocol.replace(/:$/, ''),
      host: u.hostname,
      port: u.port || '5432',
      database: decodeURIComponent(u.pathname.replace(/^\//, '')),
    }
  } catch {
    return null
  }
})

const bindingName = computed(() => (hd.value?.name ?? 'hyperdrive').toUpperCase().replace(/[^A-Z0-9]/g, '_'))
const tomlSnippet = computed(() =>
  `[[hyperdrive]]\nbinding = "${bindingName.value}"\nid = "${hd.value?.hyperdrive_id ?? ''}"`
)
const codeSnippet = computed(() =>
  `import postgres from 'postgres'\n\nexport default {\n  async fetch(request, env) {\n    const sql = postgres(env.${bindingName.value}.connectionString)\n    const rows = await sql\`select now()\`\n    return Response.json(rows)\n  },\n}`
)
const copied = ref('')
async function copy(key: string, text: string) {
  try {
    await navigator.clipboard.writeText(text)
    copied.value = key
    setTimeout(() => { if (copied.value === key) copied.value = '' }, 1500)
  } catch { /* clipboard unavailable */ }
}

/* connection */
const connectionOpen = ref(false)
async function onConnectionSaved() {
  connectionOpen.value = false
  await load()
}

/* deploy a starter Worker bound to this config */
const deployOpen = ref(false)
const deployName = ref('')
const deployError = ref<string | null>(null)
watch(deployOpen, (open) => {
  if (open) { deployName.value = `${hd.value?.name ?? 'hyperdrive'}-worker`.slice(0, 63); deployError.value = null }
})
async function submitDeployWorker() {
  deployError.value = null
  const it = hd.value
  const cell = activeCell.value
  const name = deployName.value.trim()
  if (!it || !cell) return
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(name)) {
    deployError.value = 'Lowercase letters, digits and dashes; must start with a letter or digit.'
    return
  }
  if (name.startsWith('sys-')) {
    deployError.value = 'The sys- prefix is reserved.'
    return
  }
  const deployed = await action.run(async () => {
    const { binding } = await apiHyperdriveBinding(cell, it.hyperdrive_id)
    const { worker } = await apiCreateWorker(cell, it.team_id, name)
    await apiDeploySource(cell, it.team_id, name, {
      baseVersionId: null,
      compatibilityDate: '2025-01-01',
      mainModule: 'index.js',
      modules: [{ name: 'index.js', type: 'esModule', text: hyperdriveStarterSource(bindingName.value) }],
      bindings: [{ name: bindingName.value, type: 'HYPERDRIVE', resourceId: binding.resourceId }],
      activate: true,
      publish: true,
    })
    return worker
  }, { success: `deployed ${name}` })
  if (deployed) {
    deployOpen.value = false
    await navigateTo(workerPath({ teamId: it.team_id, name }))
  } else {
    deployError.value = action.error.value ?? 'Deploy failed'
  }
}

/* delete */
const confirmDelete = ref(false)
async function submitDelete() {
  const it = hd.value
  if (!it) return
  const done = await action.run(() => apiDeleteHyperdrive(activeCell.value, it.hyperdrive_id), { success: `config ${it.name} deleted` })
  if (done !== undefined) void router.push('/hyperdrive')
}

watch([activeCell, hname, () => route.query.id], () => {
  connectionOpen.value = false
  deployOpen.value = false
  confirmDelete.value = false
  void load()
}, { immediate: true })

const fmtDate = (s?: string) => (s ? new Date(s).toLocaleString() : '—')
const activeCount = computed(() => workers.value?.filter((w) => w.active).length ?? 0)
</script>

<template><div class="wrap pg-hyperdrive" style="display: flex; flex-direction: column; gap: 18px">
    <p v-if="loadError" role="alert">{{ loadError }} <NuxtLink to="/hyperdrive">Hyperdrive</NuxtLink></p>
    <div v-if="notFound" style="padding: 30px 0">
      <h1 style="font-size: 20px; margin: 0 0 8px">Config not found</h1>
      <p class="muted" style="font-size: 13.5px">No Hyperdrive config named <span class="mono">{{ hname }}</span> on this cell.</p>
      <NuxtLink to="/hyperdrive" style="color: var(--link); font-size: 13.5px">← Back to Hyperdrive</NuxtLink>
    </div>
    <UiSkeletonPage v-else-if="!hd && !loadError" :tiles="3" :cards="1" />
    <template v-else-if="hd">
      <div style="display: flex; align-items: flex-end; justify-content: space-between; gap: 16px; flex-wrap: wrap">
        <div style="min-width: 0">
          <div class="gl" style="margin-bottom: 6px; display: flex; gap: 8px; align-items: center"><ResourceBindingChip kind="hd" />Hyperdrive config</div>
          <h1 style="margin: 0; font-size: 26px; font-weight: 600; letter-spacing: -0.03em; font-family: 'Geist Mono', monospace">{{ hd.name }}</h1>
          <p class="muted" style="margin: 6px 0 0; font-size: 13.5px"><span class="mono">{{ hd.hyperdrive_id }}</span> · team <span class="mono" style="color: var(--t2)">{{ hd.team_id }}</span></p>
        </div>
        <div style="display: flex; gap: 8px">
          <UiButton variant="secondary" @click="connectionOpen = true"><UiIcon name="key" :size="13" />Edit connection</UiButton>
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
          <template #value><UiBadge :tone="hd.caching ? 'ok' : 'neu'">{{ hd.caching ? 'requested' : 'off' }}</UiBadge></template>
          <UiMetricFoot>query cache setting</UiMetricFoot>
        </UiMetricCard>
        <UiMetricCard label="Bound workers">
          <template #value>{{ workers ? workers.length : '—' }}</template>
          <UiMetricFoot>{{ workers ? `${activeCount} on active version` : 'loading' }}</UiMetricFoot>
        </UiMetricCard>
        <UiMetricCard label="Created">
          <template #value><span style="font-size: 15px">{{ fmtDate(hd.created_at) }}</span></template>
          <UiMetricFoot>cell {{ hd.cluster_id }}</UiMetricFoot>
        </UiMetricCard>
      </div>

      <section class="card" style="padding: 16px">
        <div class="ch-h"><span class="t">Origin database</span></div>
        <UiKeyValueRow label="Connection" value-class="mono" value-style="overflow-wrap: anywhere">{{ hd.origin }}</UiKeyValueRow>
        <template v-if="target">
          <UiKeyValueRow label="Scheme" value-class="mono">{{ target.scheme }}</UiKeyValueRow>
          <UiKeyValueRow label="Host" value-class="mono">{{ target.host }}</UiKeyValueRow>
          <UiKeyValueRow label="Port" value-class="mono">{{ target.port }}</UiKeyValueRow>
          <UiKeyValueRow label="Database" value-class="mono">{{ target.database || '—' }}</UiKeyValueRow>
        </template>
        <UiKeyValueRow label="Credentials">
          <span class="muted">{{ hd.credentialConfigured ? 'Stored encrypted — never shown again.' : 'Not set.' }}</span>
          <UiButton size="sm" variant="secondary" style="margin-left: 10px" @click="connectionOpen = true">Edit connection</UiButton>
        </UiKeyValueRow>
      </section>

      <section class="card" style="padding: 16px">
        <div class="ch-h"><span class="t">Connect a Worker</span></div>
        <p class="muted" style="font-size: 13px; margin: 0 0 10px">Add the binding to your Wrangler config, then read <span class="mono">env.{{ bindingName }}.connectionString</span> with any Postgres driver.</p>
        <div class="hd-snip">
          <div class="hd-snip-h"><span>wrangler.toml</span><UiButton size="sm" variant="secondary" @click="copy('toml', tomlSnippet)">{{ copied === 'toml' ? 'Copied' : 'Copy' }}</UiButton></div>
          <pre class="mono">{{ tomlSnippet }}</pre>
        </div>
        <div class="hd-snip" style="margin-top: 10px">
          <div class="hd-snip-h"><span>src/index.js</span><UiButton size="sm" variant="secondary" @click="copy('code', codeSnippet)">{{ copied === 'code' ? 'Copied' : 'Copy' }}</UiButton></div>
          <pre class="mono">{{ codeSnippet }}</pre>
        </div>
        <div class="hd-connect-foot">
          <span class="muted">Or deploy a starter Worker with this binding already attached.</span>
          <UiButton variant="primary" size="sm" @click="deployOpen = true"><UiIcon name="plus" :size="13" />Deploy to Worker</UiButton>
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
        <div v-if="deployOpen" class="dlg-backdrop" @click.self="deployOpen = false">
          <div class="dlg" role="dialog" style="width: 420px">
            <div style="padding: 16px 18px; border-bottom: 1px solid var(--b1); font-weight: 600">Deploy to Worker · {{ hd.name }}</div>
            <form style="padding: 16px 18px; display: flex; flex-direction: column; gap: 12px" @submit.prevent="submitDeployWorker">
              <input v-model="deployName" placeholder="worker name" autocomplete="off" spellcheck="false" required maxlength="63" autofocus aria-label="Worker name" />
              <p class="muted" style="font-size: 12.5px; margin: 0">Creates a new Worker in team <span class="mono">{{ hd.team_id }}</span> bound as <span class="mono">env.{{ bindingName }}</span>, with a starter that runs <span class="mono">select now()</span>.</p>
              <p v-if="deployError" style="color: var(--err); font-size: 12.5px; margin: 0">{{ deployError }}</p>
              <div style="display: flex; justify-content: flex-end; gap: 8px">
                <UiButton variant="secondary" type="button" @click="deployOpen = false">Cancel</UiButton>
                <UiButton variant="primary" type="submit" :disabled="action.pending.value">Deploy</UiButton>
              </div>
            </form>
          </div>
        </div>
        <div v-if="confirmDelete" class="dlg-backdrop" @click.self="confirmDelete = false">
          <div class="dlg" role="alertdialog" style="width: 400px">
            <div style="padding: 16px 18px; border-bottom: 1px solid var(--b1); font-weight: 600">Delete {{ hd.name }}?</div>
            <div style="padding: 16px 18px; display: flex; flex-direction: column; gap: 12px">
              <p class="muted" style="font-size: 13px; margin: 0">
                <template v-if="workers && workers.length">{{ workers.length }} Worker(s) still bind this config — deletion will be refused until those versions are gone.</template>
                <template v-else>Workers bound to this config lose database connectivity. This cannot be undone.</template>
              </p>
              <div style="display: flex; justify-content: flex-end; gap: 8px">
                <UiButton variant="secondary" @click="confirmDelete = false">Cancel</UiButton>
                <UiButton variant="primary" style="background: var(--err)" :disabled="action.pending.value" @click="submitDelete">Delete</UiButton>
              </div>
            </div>
          </div>
        </div>
      </Teleport>
      <HyperdriveConnectionDialog v-if="connectionOpen" :cell="activeCell" :hyperdrive="hd" @close="connectionOpen = false" @saved="onConnectionSaved" />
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
.hd-snip pre {
  margin: 0;
  padding: 10px 12px;
  font-size: 12px;
  white-space: pre;
  overflow-x: auto;
}
</style>
