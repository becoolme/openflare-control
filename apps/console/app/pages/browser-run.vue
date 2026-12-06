<script setup lang="ts">
definePageMeta({
  nav: 'BrowserRun',
  crumbs: () => [{ label: 'workers', to: '/workers' }, { label: 'browser run' }],
})

const { activeCell } = useCellSelection()
const { activeTeam } = useTeamSelection()
const action = useAction()
const route = useRoute()

const { data, pending, error, refresh } = await useAsyncData(
  () => `browser-run:${activeCell.value}`,
  () => (activeCell.value ? apiGetBrowserRun(activeCell.value) : Promise.resolve(null)),
  { watch: [activeCell] }
)
const overview = computed(() => data.value)
const browserWorkers = computed(() => overview.value?.workers ?? [])

/* The attach picker needs every worker, while the overview intentionally
 * lists only workers already carrying a browser binding. */
const allWorkers = ref<WorkerInfo[]>([])
watch(
  activeCell,
  async (cell) => {
    allWorkers.value = []
    if (!cell) return
    try {
      const found = await consoleApi<{ workers: WorkerInfo[] }>(
        `/api/v1/cells/${encodeURIComponent(cell)}/workers`
      )
      allWorkers.value = found.workers
      const requested = typeof route.query.worker === 'string' ? route.query.worker : ''
      if (requested && !selectedWorker.value) {
        selectedWorker.value =
          allWorkers.value.find((worker) => worker.name === requested)?.workerId ?? ''
      }
    } catch {
      allWorkers.value = []
    }
  },
  { immediate: true }
)

const query = ref('')
const filteredWorkers = computed(() => {
  const q = query.value.trim().toLowerCase()
  if (!q) return browserWorkers.value
  return browserWorkers.value.filter(
    (worker) =>
      worker.name.toLowerCase().includes(q) ||
      worker.teamId.toLowerCase().includes(q) ||
      worker.bindings.some((binding) => binding.name.toLowerCase().includes(q))
  )
})

const selectedWorker = ref('')
const bindingName = ref('BROWSER')
const formError = ref<string | null>(null)
const bindingNameRe = /^[A-Za-z_$][A-Za-z0-9_$]*$/
const selectableWorkers = computed(() =>
  allWorkers.value.filter((worker) => worker.status === 'ACTIVE' && worker.activeVersionId)
)

async function submitAttach() {
  formError.value = null
  const worker = allWorkers.value.find((item) => item.workerId === selectedWorker.value)
  if (!worker) {
    formError.value = 'Pick a deployed worker.'
    return
  }
  if (!bindingNameRe.test(bindingName.value.trim())) {
    formError.value = 'Binding names must be valid JavaScript identifiers, for example BROWSER.'
    return
  }
  const done = await action.run(
    () =>
      apiSetBrowserBinding(activeCell.value, worker.teamId, worker.name, {
        action: 'upsert',
        name: bindingName.value.trim(),
      }),
    { success: `browser binding ${bindingName.value.trim()} attached to ${worker.name}` }
  )
  if (done !== undefined) {
    bindingName.value = 'BROWSER'
    await refresh()
  }
}

async function removeBinding(worker: BrowserRunWorkerInfo) {
  const done = await action.run(
    () =>
      apiSetBrowserBinding(activeCell.value, worker.teamId, worker.name, {
        action: 'remove',
      }),
    { success: `browser binding removed from ${worker.name}` }
  )
  if (done !== undefined) await refresh()
}

/* Control-plane Quick Actions MVP. Execution is truthful end-to-end: plane
 * enqueues BROWSER_RUN, cell-controller enters tenant ingress, and the
 * managed runner uses the tenant's own BROWSER binding. */
const quickAction = ref<'content' | 'screenshot' | 'pdf'>('content')
const browserRuns = ref<BrowserRunListItem[]>([])
async function refreshRuns() {
  if (!activeCell.value || !activeTeam.value) return
  try {
    browserRuns.value = (await apiListBrowserRuns(activeCell.value, activeTeam.value)).runs
  } catch {
    browserRuns.value = []
  }
}
watch([activeCell, activeTeam], () => void refreshRuns(), { immediate: true })
const quickUrl = ref('https://example.com')
const quickHtml = ref('')
const quickError = ref<string | null>(null)
const quickStatus = ref<string | null>(null)
const quickResult = ref<BrowserRunQuickActionResult | null>(null)
const quickSupported = computed(() => overview.value?.support.quickActions.status === 'supported')
const runnerReady = computed(() =>
  browserWorkers.value.some((worker) => worker.name === overview.value?.runnerName && worker.teamId === activeTeam.value)
)
async function provisionRunner() {
  quickError.value = null
  if (!activeCell.value || !activeTeam.value) {
    quickError.value = 'No cell or team selected.'
    return
  }
  const done = await action.run(() => apiProvisionBrowserRunRunner(activeCell.value, activeTeam.value), {
    success: 'Browser Run runner deployed',
  })
  if (done !== undefined) await refresh()
}
function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(reader.error ?? new Error('artifact decode failed'))
    reader.onload = () => {
      const dataUrl = typeof reader.result === 'string' ? reader.result : ''
      resolve(dataUrl.slice(dataUrl.indexOf(',') + 1))
    }
    reader.readAsDataURL(blob)
  })
}

async function runQuickAction() {
  quickError.value = null
  quickStatus.value = null
  quickResult.value = null
  if (!activeCell.value || !activeTeam.value) {
    quickError.value = 'No cell or team selected.'
    return
  }
  const html = quickHtml.value.trim()
  const input: Record<string, unknown> = html
    ? { html }
    : { url: quickUrl.value.trim() || 'https://example.com' }
  const started = await action.run(
    () => apiRunBrowserQuickAction(activeCell.value, activeTeam.value, quickAction.value, input),
  )
  if (started === undefined) return
  quickStatus.value = 'PENDING'
  try {
    const op = await waitForOp(activeCell.value, started.opId, 30_000)
    quickStatus.value = op.status
    if (op.status === 'DONE') {
      const result = (op.result ?? {}) as BrowserRunQuickActionResult
      if (!result.body && result.bodyRef?.opId && result.contentType) {
        const blob = await apiDownloadBrowserRunArtifact(
          activeCell.value,
          activeTeam.value,
          result.bodyRef.opId
        )
        if (result.contentType === 'text/html') {
          result.body = await blob.text()
          result.encoding = 'utf8'
        } else {
          result.body = await blobToBase64(blob)
          result.encoding = 'base64'
        }
      }
      quickResult.value = result
    } else {
      quickError.value = op.error || `Browser Run action ended as ${op.status}`
    }
  } catch (e) {
    quickStatus.value = null
    quickError.value = e instanceof Error ? e.message : String(e)
  }
  await refreshRuns()
}
const quickResultDataUrl = computed(() => {
  const result = quickResult.value
  if (!result?.body || result.encoding !== 'base64' || !result.contentType) return null
  return `data:${result.contentType};base64,${result.body}`
})

const supportRows = computed(() => {
  const support = overview.value?.support
  if (!support) return []
  return [
    ['Browser sessions', support.browserSessions],
    ['Quick Actions', support.quickActions],
    ['Runs view', support.runs],
    ['Live sessions', support.liveSessions],
  ] as const
})
const statusLabel = (status: string) =>
  status === 'supported' ? 'Supported' : status === 'unavailable' ? 'Unavailable' : 'Not yet'
const statusTone = (status: string) => (status === 'supported' ? 'ok' : status === 'unavailable' ? 'err' : 'neu')

const wranglerSnippet = `# wrangler.toml — Cloudflare Browser Run shape
[browser]
binding = "BROWSER"`
const workerSnippet = `import puppeteer from "@cloudflare/puppeteer"

export default {
  async fetch(request, env) {
    const browser = await puppeteer.launch(env.BROWSER)
    const page = await browser.newPage()
    await page.goto("https://example.com")
    const title = await page.title()
    await browser.close()
    return Response.json({ title })
  },
}`
const restSnippet = `# OpenFlare control-plane binding record
{
  "type": "BROWSER",
  "name": "BROWSER",
  "resourceId": "browser",
  "permissionRead": true,
  "permissionWrite": true
}`
</script>

<template>
  <div class="wrap pg-browser-run" style="display: flex; flex-direction: column; gap: 20px">
    <div style="display: flex; align-items: flex-end; justify-content: space-between; gap: 16px">
      <div>
        <div class="gl" style="margin-bottom: 6px">Compute</div>
        <h1 style="margin: 0; font-size: 26px; font-weight: 600; letter-spacing: -0.03em">Browser Run</h1>
        <p class="muted" style="margin: 6px 0 0; font-size: 13.5px">
          Cloudflare-aligned browser automation for Workers: attach the singleton
          <span class="mono" style="color: var(--t2)">BROWSER</span> binding, then drive sessions with Puppeteer, Playwright-style CDP clients, or raw CDP.
        </p>
      </div>
      <UiButton variant="secondary" :disabled="pending" @click="refresh"><UiIcon name="redo" />Refresh</UiButton>
    </div>

    <div
      v-if="overview && !overview.capability"
      class="card"
      style="padding: 14px 16px; border-color: color-mix(in srgb, var(--warn, #d97706) 45%, var(--b1)); display: flex; gap: 10px; align-items: flex-start"
    >
      <UiIcon name="warn" :size="18" />
      <div>
        <div style="font-weight: 600">This cell has not reported the browser capability</div>
        <div class="muted" style="font-size: 12.5px; margin-top: 3px">
          Deploys carrying a BROWSER binding fail closed until the cell runtime advertises
          <span class="mono">capabilities.browser=true</span>. The all-in-one runtime ships the kitesurf browser engine; older cell images may not.
        </div>
      </div>
    </div>

    <div style="display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px">
      <UiMetricCard label="Browser capability">
        <template #value>{{ overview?.capability ? 'Ready' : overview?.capabilitiesKnown ? 'Off' : 'Unknown' }}</template>
        <UiMetricFoot>{{ activeCell || 'no cell selected' }}</UiMetricFoot>
      </UiMetricCard>
      <UiMetricCard label="Workers with browser">
        <template #value>{{ overview?.totals.workers ?? 0 }}</template>
        <UiMetricFoot>serving versions</UiMetricFoot>
      </UiMetricCard>
      <UiMetricCard label="Browser bindings">
        <template #value>{{ overview?.totals.bindings ?? 0 }}</template>
        <UiMetricFoot>singleton per worker</UiMetricFoot>
      </UiMetricCard>
      <UiMetricCard label="Engine">
        <template #value>{{ overview?.engine ?? '—' }}</template>
        <UiMetricFoot>tenant-isolated browser core</UiMetricFoot>
      </UiMetricCard>
    </div>

    <section class="card" style="padding: 0">
      <div style="padding: 14px 16px; border-bottom: 1px solid var(--b1); display: flex; justify-content: space-between; gap: 12px; align-items: center">
        <div>
          <span class="t" style="font-weight: 600">Quick Actions</span>
          <div class="muted" style="font-size: 12.5px; margin-top: 2px">
            MVP control-plane execution through the tenant-local runner bridge. Actions: <span class="mono">content</span>, <span class="mono">screenshot</span>, <span class="mono">pdf</span>.
          </div>
        </div>
        <UiButton variant="secondary" :disabled="action.pending.value || !overview?.capability" @click="provisionRunner">
          <UiIcon name="zap" />{{ runnerReady ? 'Redeploy runner' : 'Enable runner' }}
        </UiButton>
      </div>
      <div v-if="!quickSupported" class="muted" style="padding: 12px 16px; font-size: 12.5px; border-bottom: 1px solid var(--b1)">
        This cell has not reported <span class="mono">browserRun</span> yet. Deploy the new cell image before executing control-plane actions; older cells fail closed.
      </div>
      <form style="display: grid; grid-template-columns: 170px minmax(220px, 1fr) auto; gap: 10px; padding: 14px 16px; align-items: end" @submit.prevent="runQuickAction">
        <label style="display: flex; flex-direction: column; gap: 6px; font-size: 13px">
          <span class="muted">Action</span>
          <select v-model="quickAction" class="inp" style="padding: 8px 10px; background: var(--s1); color: inherit; font: inherit; border: none; outline: none">
            <option value="content">content</option>
            <option value="screenshot">screenshot</option>
            <option value="pdf">pdf</option>
          </select>
        </label>
        <label style="display: flex; flex-direction: column; gap: 6px; font-size: 13px">
          <span class="muted">URL</span>
          <input v-model="quickUrl" class="inp" style="padding: 8px 10px; background: none; border: none; outline: none; color: inherit; font: inherit" placeholder="https://example.com" :disabled="Boolean(quickHtml.trim())" />
        </label>
        <UiButton variant="primary" type="submit" :disabled="action.pending.value || !quickSupported">
          <UiIcon name="zap" />{{ action.pending.value ? 'Running…' : 'Run action' }}
        </UiButton>
        <label style="grid-column: 1 / -1; display: flex; flex-direction: column; gap: 6px; font-size: 13px">
          <span class="muted">Optional HTML input — when present it replaces URL</span>
          <textarea v-model="quickHtml" rows="3" class="inp" style="padding: 8px 10px; background: var(--s1); color: inherit; font: inherit; border: none; outline: none; resize: vertical" placeholder="<h1>Hello Browser Run</h1>"></textarea>
        </label>
        <div class="muted" style="grid-column: 1 / -1; font-size: 12.5px">
          <span v-if="quickStatus">Op status: <span class="mono">{{ quickStatus }}</span></span>
          <span v-else-if="runnerReady">Runner is provisioned for team <span class="mono">{{ activeTeam }}</span>.</span>
          <span v-else>Enable the runner once per team before executing actions.</span>
        </div>
        <p v-if="quickError" style="grid-column: 1 / -1; color: var(--err); font-size: 12.5px; margin: 0">{{ quickError }}</p>
      </form>
      <div v-if="quickResult" style="border-top: 1px solid var(--b1); padding: 14px 16px">
        <div class="muted" style="font-size: 12.5px; margin-bottom: 8px">
          Result · <span class="mono">{{ quickResult.contentType }}</span> · <span class="mono">{{ quickResult.encoding }}</span>
        </div>
        <img v-if="quickResult.contentType?.startsWith('image/') && quickResultDataUrl" :src="quickResultDataUrl" alt="Browser Run screenshot" style="max-width: 100%; border: 1px solid var(--b1); border-radius: 8px" />
        <a v-else-if="quickResult.contentType === 'application/pdf' && quickResultDataUrl" :href="quickResultDataUrl" download="browser-run.pdf">Download generated PDF</a>
        <pre v-else class="mono" style="white-space: pre-wrap; word-break: break-word; max-height: 260px; overflow: auto; background: var(--s1); padding: 12px; border-radius: 8px">{{ quickResult.body }}</pre>
      </div>
    </section>

    <section class="card" style="padding: 0">
      <div style="padding: 14px 16px; border-bottom: 1px solid var(--b1); display: flex; justify-content: space-between; align-items: center">
        <div>
          <span class="t" style="font-weight: 600">Runs</span>
          <div class="muted" style="font-size: 12.5px; margin-top: 2px">Recent control-plane Quick Action operations for this team. User-initiated CDP sessions are not included yet.</div>
        </div>
        <UiButton variant="secondary" size="sm" @click="refreshRuns"><UiIcon name="zap" :size="12" />Refresh</UiButton>
      </div>
      <table class="tbl">
        <thead><tr><th>Action</th><th>Status</th><th>Input</th><th>Result</th><th>Error</th></tr></thead>
        <tbody>
          <tr v-if="browserRuns.length === 0"><td colspan="5" class="muted" style="padding: 16px">No control-plane Browser Run actions yet.</td></tr>
          <tr v-for="run in browserRuns" :key="run.id">
            <td class="mono">{{ run.action ?? '—' }}</td>
            <td><UiBadge :tone="run.status === 'DONE' ? 'ok' : run.status === 'FAILED' || run.status === 'EXPIRED' ? 'err' : 'warn'">{{ run.status }}</UiBadge></td>
            <td class="muted mono" style="font-size: 12px">{{ run.input?.type === 'url' ? run.input.url : run.input?.type === 'html' ? `html · ${run.input.bytes} chars` : '—' }}</td>
            <td class="muted mono" style="font-size: 12px">{{ run.result ? `${run.result.contentType} · ${run.result.bytes} chars` : '—' }}</td>
            <td class="muted" style="font-size: 12px; max-width: 260px; overflow: hidden; text-overflow: ellipsis">{{ run.error ?? '—' }}</td>
          </tr>
        </tbody>
      </table>
    </section>

    <section class="card" style="padding: 0">
      <div class="ch-h" style="padding: 14px 16px; border-bottom: 1px solid var(--b1); display: flex; justify-content: space-between; gap: 12px; align-items: center">
        <div>
          <span class="t" style="font-weight: 600">Attach Browser Run</span>
          <div class="muted" style="font-size: 12.5px; margin-top: 2px">Creates a new version from the worker's immutable bundle, changes only the binding surface, activates it and publishes the cell.</div>
        </div>
      </div>
      <form style="display: grid; grid-template-columns: minmax(220px, 1.4fr) minmax(180px, 0.8fr) auto; gap: 10px; padding: 14px 16px; align-items: end" @submit.prevent="submitAttach">
        <label style="display: flex; flex-direction: column; gap: 6px; font-size: 13px">
          <span class="muted">Worker</span>
          <select v-model="selectedWorker" class="inp" style="padding: 8px 10px; background: var(--s1); color: inherit; font: inherit; border: none; outline: none">
            <option value="" disabled>Select a deployed worker…</option>
            <option v-for="worker in selectableWorkers" :key="worker.workerId" :value="worker.workerId">{{ worker.name }} · {{ worker.teamId }}</option>
          </select>
        </label>
        <label style="display: flex; flex-direction: column; gap: 6px; font-size: 13px">
          <span class="muted">Binding name</span>
          <input v-model="bindingName" class="inp" style="padding: 8px 10px; background: none; border: none; outline: none; color: inherit; font: inherit" placeholder="BROWSER" />
        </label>
        <UiButton variant="primary" type="submit" :disabled="action.pending.value || !overview?.capability">
          <UiIcon name="plus" />{{ action.pending.value ? 'Publishing…' : 'Attach binding' }}
        </UiButton>
        <p v-if="formError" style="grid-column: 1 / -1; color: var(--err); font-size: 12.5px; margin: 0">{{ formError }}</p>
      </form>
    </section>

    <section class="card" style="padding: 0">
      <div style="display: flex; gap: 10px; align-items: center; padding: 12px 14px; border-bottom: 1px solid var(--b1)">
        <div class="inp" style="width: 280px; display: flex; align-items: center; gap: 8px; padding: 0 10px">
          <UiIcon name="search" />
          <input v-model="query" type="search" placeholder="Filter by worker or binding…" aria-label="Filter browser workers" style="background: none; border: none; outline: none; color: inherit; font: inherit; width: 100%; padding: 7px 0" />
        </div>
        <div style="flex: 1"></div>
        <span class="muted" style="font-size: 12.5px">{{ filteredWorkers.length }} of {{ browserWorkers.length }}</span>
      </div>
      <table class="tbl">
        <thead><tr><th>Worker</th><th>Binding</th><th>Version</th><th>Ingress</th><th style="text-align: right">Actions</th></tr></thead>
        <tbody>
          <tr v-if="pending && !overview"><td colspan="5" class="muted" style="padding: 18px">Loading Browser Run state…</td></tr>
          <tr v-else-if="error"><td colspan="5" style="padding: 18px; color: var(--err)">{{ error.message }}</td></tr>
          <tr v-else-if="browserWorkers.length === 0"><td colspan="5" class="muted" style="padding: 18px">No workers carry a browser binding yet. Attach one above to start a Browser Run session.</td></tr>
          <tr v-for="worker in filteredWorkers" v-else :key="worker.workerId">
            <td>
              <div class="nm"><NuxtLink :to="`/workers/${encodeURIComponent(worker.name)}`">{{ worker.name }}</NuxtLink></div>
              <div class="sm">{{ worker.teamId }}</div>
            </td>
            <td><span v-for="binding in worker.bindings" :key="binding.name" class="pill mono" style="margin-right: 6px">{{ binding.name }}</span></td>
            <td><span class="mono muted" style="font-size: 12px">{{ worker.activeVersionId.slice(0, 18) }}</span></td>
            <td><span class="mono muted" style="font-size: 12px">{{ worker.hostnames[0] ?? '—' }}</span></td>
            <td style="text-align: right"><UiButton variant="secondary" size="sm" :disabled="action.pending.value" @click="removeBinding(worker)"><UiIcon name="trash" :size="12" />Remove</UiButton></td>
          </tr>
        </tbody>
      </table>
    </section>

    <div style="display: grid; grid-template-columns: minmax(0, 1.15fr) minmax(320px, 0.85fr); gap: 12px; align-items: start">
      <section class="card" style="padding: 0">
        <div class="ch-h" style="padding: 14px 16px; border-bottom: 1px solid var(--b1)"><span class="t" style="font-weight: 600">Cloudflare Browser Run semantics</span></div>
        <table class="tbl">
          <thead><tr><th>Surface</th><th>Status</th><th>Contract</th></tr></thead>
          <tbody>
            <tr v-for="[label, row] in supportRows" :key="label">
              <td style="font-weight: 600">{{ label }}</td>
              <td><UiBadge :tone="statusTone(row.status)">{{ statusLabel(row.status) }}</UiBadge></td>
              <td class="muted" style="font-size: 12.5px; line-height: 1.45">{{ row.note }}</td>
            </tr>
          </tbody>
        </table>
      </section>

      <section class="card" style="padding: 16px; display: flex; flex-direction: column; gap: 14px">
        <div>
          <div style="font-weight: 600">Use the binding</div>
          <div class="muted" style="font-size: 12.5px; margin-top: 3px">The binding shape matches Cloudflare Browser Run. In OpenFlare source-deploys the same record is represented explicitly; npm packages such as @cloudflare/puppeteer must be bundled before upload, while raw CDP can use the binding directly.</div>
        </div>
        <div>
          <div class="muted mono" style="font-size: 11.5px; margin-bottom: 5px">wrangler.toml</div>
          <pre class="codeblock" style="margin: 0"><code>{{ wranglerSnippet }}</code></pre>
        </div>
        <div>
          <div class="muted mono" style="font-size: 11.5px; margin-bottom: 5px">Worker session</div>
          <pre class="codeblock" style="margin: 0"><code>{{ workerSnippet }}</code></pre>
        </div>
        <div>
          <div class="muted mono" style="font-size: 11.5px; margin-bottom: 5px">deploy-source binding</div>
          <pre class="codeblock" style="margin: 0"><code>{{ restSnippet }}</code></pre>
        </div>
      </section>
    </div>
  </div>
</template>

<style scoped>
.codeblock {
  overflow: auto;
  padding: 10px 12px;
  border: 1px solid var(--b1);
  border-radius: 8px;
  background: var(--s2);
  color: var(--t2);
  font-size: 12px;
  line-height: 1.5;
}
</style>
