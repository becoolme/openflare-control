<script setup lang="ts">
import {
  focusFirstInvalidControl,
  isFieldValidationStatus,
  serverErrorField,
} from '~/utils/formValidation'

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
const workersError = ref<string | null>(null)
async function loadAllWorkers(cell: string) {
  allWorkers.value = []
  workersError.value = null
  if (!cell) return
  try {
    const found = await consoleApi<{ workers: WorkerInfo[] }>(
      `/api/v1/cells/${encodeURIComponent(cell)}/workers`
    )
    if (cell !== activeCell.value) return
    allWorkers.value = found.workers
    const requested = typeof route.query.worker === 'string' ? route.query.worker : ''
    if (requested && !selectedWorker.value) {
      selectedWorker.value =
        allWorkers.value.find((worker) => worker.name === requested)?.workerId ?? ''
    }
  } catch (e) {
    if (cell !== activeCell.value) return
    allWorkers.value = []
    workersError.value = e instanceof Error ? e.message : String(e)
  }
}
watch(activeCell, (cell) => void loadAllWorkers(cell), { immediate: true })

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
const fieldErrors = reactive({ worker: '', bindingName: '' })
const attachForm = ref<HTMLFormElement | null>(null)
const bindingNameRe = /^[A-Za-z_$][A-Za-z0-9_$]*$/
const selectableWorkers = computed(() =>
  allWorkers.value.filter((worker) => worker.status === 'ACTIVE' && worker.activeVersionId)
)

async function submitAttach() {
  formError.value = null
  fieldErrors.worker = ''
  fieldErrors.bindingName = ''
  const worker = allWorkers.value.find((item) => item.workerId === selectedWorker.value)
  if (!worker) {
    fieldErrors.worker = workersError.value
      ? 'Worker list could not be loaded — retry loading workers, then pick one.'
      : 'Pick a deployed worker.'
    await focusFirstInvalidControl(attachForm.value)
    return
  }
  if (!bindingNameRe.test(bindingName.value.trim())) {
    fieldErrors.bindingName =
      'Binding names must be valid JavaScript identifiers, for example BROWSER.'
    await focusFirstInvalidControl(attachForm.value)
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
    return
  }
  const detail = action.errorDetail.value
  const message = action.error.value ?? ''
  const field = serverErrorField(message, [
    ['bindingName', ['bindingname', 'binding name', 'name']],
    ['worker', ['worker']],
  ] as const)
  if (field && isFieldValidationStatus(detail?.status)) fieldErrors[field] = message
  else formError.value = message
  await focusFirstInvalidControl(attachForm.value)
}

const removeTarget = ref<BrowserRunWorkerInfo | null>(null)
function closeRemoveBinding() {
  if (!action.pending.value) removeTarget.value = null
}
async function removeBinding(worker: BrowserRunWorkerInfo) {
  const done = await action.run(
    () =>
      apiSetBrowserBinding(activeCell.value, worker.teamId, worker.name, {
        action: 'remove',
      }),
    { success: `browser binding removed from ${worker.name}` }
  )
  if (done !== undefined) {
    removeTarget.value = null
    await refresh()
  }
}

/* Control-plane Quick Actions live in the dedicated section component; the
 * page supplies the overview-derived capability/provisioning signals and
 * refreshes overview + runs when the component reports mutations. */
const browserRuns = ref<BrowserRunListItem[]>([])
const runsError = ref<string | null>(null)
async function refreshRuns() {
  if (!activeCell.value || !activeTeam.value) return
  const cell = activeCell.value
  const team = activeTeam.value
  try {
    const runs = (await apiListBrowserRuns(cell, team)).runs
    if (cell !== activeCell.value || team !== activeTeam.value) return
    browserRuns.value = runs
    runsError.value = null
  } catch (e) {
    if (cell !== activeCell.value || team !== activeTeam.value) return
    // Keep previously loaded runs; only record that this refresh failed.
    runsError.value = e instanceof Error ? e.message : String(e)
  }
}
watch([activeCell, activeTeam], () => void refreshRuns(), { immediate: true })
const quickSupported = computed(() => overview.value?.support.quickActions.status === 'supported')
const runnerReady = computed(() =>
  browserWorkers.value.some((worker) => worker.name === overview.value?.runnerName && worker.teamId === activeTeam.value)
)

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

    <div class="br-metrics">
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

    <BrowserRunQuickActions
      :cell="activeCell"
      :team="activeTeam"
      :supported="quickSupported"
      :runner-ready="runnerReady"
      :loading="pending && !overview"
      @refresh-overview="refresh"
      @refresh-runs="refreshRuns"
    />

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
          <tr v-if="runsError"><td colspan="5" role="alert" style="padding: 16px; color: var(--err)">Could not load runs: {{ runsError }} <UiButton size="sm" @click="refreshRuns">Retry</UiButton></td></tr>
          <tr v-else-if="browserRuns.length === 0"><td colspan="5" class="muted" style="padding: 16px">No control-plane Browser Run actions yet.</td></tr>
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
      <form ref="attachForm" class="br-attach" @submit.prevent="submitAttach">
        <label style="display: flex; flex-direction: column; gap: 6px; font-size: 13px">
          <span class="muted">Worker</span>
          <UiSelect
            id="browser-worker"
            v-model="selectedWorker"
            :aria-invalid="fieldErrors.worker ? 'true' : undefined"
            :aria-describedby="fieldErrors.worker ? 'browser-worker-error' : undefined"
            @change="fieldErrors.worker = ''"
          >
            <option value="" disabled>Select a deployed worker…</option>
            <option v-for="worker in selectableWorkers" :key="worker.workerId" :value="worker.workerId">{{ worker.name }} · {{ worker.teamId }}</option>
          </UiSelect>
          <span v-if="fieldErrors.worker" id="browser-worker-error" role="alert" style="color: var(--err); font-size: 12.5px">{{ fieldErrors.worker }}</span>
        </label>
        <label style="display: flex; flex-direction: column; gap: 6px; font-size: 13px">
          <span class="muted">Binding name</span>
          <input
            id="browser-binding-name"
            v-model="bindingName"
            class="inp"
            placeholder="BROWSER"
            :aria-invalid="fieldErrors.bindingName ? 'true' : undefined"
            :aria-describedby="fieldErrors.bindingName ? 'browser-binding-name-error' : undefined"
            @input="fieldErrors.bindingName = ''"
          />
          <span v-if="fieldErrors.bindingName" id="browser-binding-name-error" role="alert" style="color: var(--err); font-size: 12.5px">{{ fieldErrors.bindingName }}</span>
        </label>
        <UiButton variant="primary" type="submit" :disabled="action.pending.value || !overview?.capability">
          <UiIcon name="plus" />{{ action.pending.value ? 'Publishing…' : 'Attach binding' }}
        </UiButton>
        <p v-if="workersError" role="alert" style="grid-column: 1 / -1; color: var(--err); font-size: 12.5px; margin: 0">Could not load workers: {{ workersError }} <UiButton size="sm" @click="loadAllWorkers(activeCell)">Retry</UiButton></p>
        <p v-if="formError" role="alert" style="grid-column: 1 / -1; color: var(--err); font-size: 12.5px; margin: 0">{{ formError }}</p>
      </form>
    </section>

    <section class="card" style="padding: 0">
      <div class="br-searchbar" style="display: flex; gap: 10px; align-items: center; padding: 12px 14px; border-bottom: 1px solid var(--b1)">
        <div class="inp br-search">
          <UiIcon name="search" />
          <input v-model="query" type="search" placeholder="Filter by worker or binding…" aria-label="Filter browser workers" style="background: none; border: none; outline: none; color: inherit; font: inherit; width: 100%; min-width: 0; padding: 7px 0" />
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
            <td style="text-align: right"><UiButton variant="secondary" size="sm" :disabled="action.pending.value" @click="removeTarget = worker"><UiIcon name="trash" :size="12" />Remove</UiButton></td>
          </tr>
        </tbody>
      </table>
    </section>

    <div class="br-bottom">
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

    <UiDialog :open="removeTarget" label="Remove browser binding" width="440px" alert @close="closeRemoveBinding">
      <template #title>Remove browser binding from {{ removeTarget?.name }}?</template>
      <div class="dlg-body">
        <p class="muted" style="font-size: 13px; margin: 0">
          A new version without the
          <span class="mono">{{ removeTarget?.bindings.map((b) => b.name).join(', ') }}</span>
          binding will be created, activated and published. Worker code referencing the binding
          will fail.
        </p>
        <div class="dlg-acts">
          <UiButton variant="secondary" :disabled="action.pending.value" @click="closeRemoveBinding">Cancel</UiButton>
          <UiButton
            variant="primary"
            style="background: var(--err)"
            :disabled="action.pending.value"
            @click="removeBinding(removeTarget!)"
            >{{ action.pending.value ? 'Removing…' : 'Remove binding' }}</UiButton
          >
        </div>
      </div>
    </UiDialog>
  </div>
</template>

<style scoped>
.br-metrics {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 12px;
}
.br-attach {
  display: grid;
  grid-template-columns: minmax(0, 1.4fr) minmax(0, 0.8fr) auto;
  gap: 10px;
  padding: 14px 16px;
  align-items: end;
}
.br-attach > * {
  min-width: 0;
}
.br-search {
  width: 280px;
  max-width: 100%;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 10px;
}
.br-searchbar {
  flex-wrap: wrap;
}
.br-bottom {
  display: grid;
  grid-template-columns: minmax(0, 1.15fr) minmax(320px, 0.85fr);
  gap: 12px;
  align-items: start;
}
.br-bottom > * {
  min-width: 0;
}
@media (max-width: 720px) {
  .br-metrics {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .br-attach {
    grid-template-columns: minmax(0, 1fr);
  }
  .br-bottom {
    grid-template-columns: minmax(0, 1fr);
  }
  .br-search {
    width: 100%;
    flex: 1 1 100%;
  }
}
@media (max-width: 420px) {
  .br-metrics {
    grid-template-columns: minmax(0, 1fr);
  }
}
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
