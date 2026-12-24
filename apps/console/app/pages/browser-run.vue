<script setup lang="ts">
import I18nText from '~/components/I18nText.vue'
import { useI18n } from '~/composables/useI18n'
import {
  focusFirstInvalidControl,
  isFieldValidationStatus,
  serverErrorField,
} from '~/utils/formValidation'

definePageMeta({
  nav: 'BrowserRun',
  crumbs: () => [{ label: 'workers', to: '/workers' }, { label: 'browser run' }],
})

const { t } = useI18n()
const { activeCell, resolving: cellResolving } = useCellSelection()
const { activeTeam } = useTeamSelection()
const action = useAction()
const route = useRoute()

const { data, pending, error, refresh } = useLazyAsyncData(
  () => `browser-run:${activeCell.value}`,
  () => (activeCell.value ? apiGetBrowserRun(activeCell.value) : Promise.resolve(null)),
  { watch: [activeCell] }
)
const overview = computed(() => data.value)
const loading = computed(() => Boolean(cellResolving?.value) || (pending.value && !data.value))
const browserWorkers = computed(() => overview.value?.workers ?? [])

/* The attach picker needs every worker, while the overview intentionally
 * lists only workers already carrying a browser binding. */
const allWorkers = ref<WorkerInfo[]>([])
const workersError = ref<string | null>(null)
const workersPending = ref(false)
async function loadAllWorkers(cell: string) {
  allWorkers.value = []
  workersError.value = null
  workersPending.value = Boolean(cell)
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
  } finally {
    if (cell === activeCell.value) workersPending.value = false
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
      ? t('browserRun.error.workerListUnavailable')
      : t('browserRun.error.pickWorker')
    await focusFirstInvalidControl(attachForm.value)
    return
  }
  const binding = bindingName.value.trim()
  if (!bindingNameRe.test(binding)) {
    fieldErrors.bindingName = t('browserRun.error.bindingNameInvalid')
    await focusFirstInvalidControl(attachForm.value)
    return
  }
  const done = await action.run(
    () =>
      apiSetBrowserBinding(activeCell.value, worker.teamId, worker.name, {
        action: 'upsert',
        name: binding,
      }),
    {
      success: () => t('browserRun.attachSuccess', { binding, worker: worker.name }),
    }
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
    { success: () => t('browserRun.removeSuccess', { worker: worker.name }) }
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
const runsPending = ref(false)
let runsSeq = 0
async function refreshRuns() {
  if (!activeCell.value || !activeTeam.value) return
  const cell = activeCell.value
  const team = activeTeam.value
  const seq = ++runsSeq
  runsPending.value = true
  try {
    const runs = (await apiListBrowserRuns(cell, team)).runs
    if (cell !== activeCell.value || team !== activeTeam.value) return
    browserRuns.value = runs
    runsError.value = null
  } catch (e) {
    if (cell !== activeCell.value || team !== activeTeam.value) return
    // Keep previously loaded runs; only record that this refresh failed.
    runsError.value = e instanceof Error ? e.message : String(e)
  } finally {
    if (seq === runsSeq) runsPending.value = false
  }
}
watch(
  [activeCell, activeTeam],
  () => {
    // Runs belong to one cell and team: drop the previous scope's rows.
    browserRuns.value = []
    runsError.value = null
    void refreshRuns()
  },
  { immediate: true }
)
const quickSupported = computed(() => overview.value?.support.quickActions.status === 'supported')
const runnerReady = computed(() =>
  browserWorkers.value.some(
    (worker) => worker.name === overview.value?.runnerName && worker.teamId === activeTeam.value
  )
)

const supportRows = computed(() => {
  const support = overview.value?.support
  if (!support) return []
  return [
    [t('browserRun.support.browserSessions'), support.browserSessions],
    [t('browserRun.support.quickActions'), support.quickActions],
    [t('browserRun.support.runsView'), support.runs],
    [t('browserRun.support.liveSessions'), support.liveSessions],
  ] as const
})
const statusLabel = (status: string) =>
  status === 'supported'
    ? t('browserRun.status.supported')
    : status === 'unavailable'
      ? t('browserRun.status.unavailable')
      : t('browserRun.status.notYet')
const statusTone = (status: string) =>
  status === 'supported' ? 'ok' : status === 'unavailable' ? 'err' : 'neu'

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
        <div class="gl" style="margin-bottom: 6px">{{ t('nav.group.compute') }}</div>
        <h1 style="margin: 0; font-size: 26px; font-weight: 600; letter-spacing: -0.03em">{{
          t('nav.BrowserRun')
        }}</h1>
        <p class="muted" style="margin: 6px 0 0; font-size: 13.5px">
          <I18nText keypath="browserRun.subtitle">
            <template #binding
              ><span class="mono" style="color: var(--t2)">BROWSER</span></template
            >
          </I18nText>
        </p>
      </div>
      <UiButton variant="secondary" :disabled="pending" @click="refresh"
        ><UiIcon name="redo" />{{ t('common.refresh') }}</UiButton
      >
    </div>

    <div
      v-if="overview && !overview.capability"
      class="card"
      style="
        padding: 14px 16px;
        border-color: color-mix(in srgb, var(--warn, #d97706) 45%, var(--b1));
        display: flex;
        gap: 10px;
        align-items: flex-start;
      "
    >
      <UiIcon name="warn" :size="18" />
      <div>
        <div style="font-weight: 600">{{ t('browserRun.capabilityMissingTitle') }}</div>
        <div class="muted" style="font-size: 12.5px; margin-top: 3px">
          <I18nText keypath="browserRun.capabilityMissing">
            <template #capability><span class="mono">capabilities.browser=true</span></template>
          </I18nText>
        </div>
      </div>
    </div>

    <div class="br-metrics">
      <UiMetricCard :label="t('browserRun.metric.capability')">
        <template #value
          ><UiSkeleton v-if="loading" width="56px" height="22px" /><template v-else>{{
            overview?.capability
              ? t('browserRun.capability.ready')
              : overview?.capabilitiesKnown
                ? t('browserRun.capability.off')
                : t('browserRun.capability.unknown')
          }}</template></template
        >
        <UiMetricFoot>{{ activeCell || t('common.noCellSelected') }}</UiMetricFoot>
      </UiMetricCard>
      <UiMetricCard :label="t('browserRun.metric.workers')">
        <template #value
          ><UiSkeleton v-if="loading" width="56px" height="22px" /><template v-else>{{
            overview?.totals.workers ?? 0
          }}</template></template
        >
        <UiMetricFoot>{{ t('browserRun.metric.workersFoot') }}</UiMetricFoot>
      </UiMetricCard>
      <UiMetricCard :label="t('browserRun.metric.bindings')">
        <template #value
          ><UiSkeleton v-if="loading" width="56px" height="22px" /><template v-else>{{
            overview?.totals.bindings ?? 0
          }}</template></template
        >
        <UiMetricFoot>{{ t('browserRun.metric.bindingsFoot') }}</UiMetricFoot>
      </UiMetricCard>
      <UiMetricCard :label="t('browserRun.metric.engine')">
        <template #value
          ><UiSkeleton v-if="loading" width="56px" height="22px" /><template v-else>{{
            overview?.engine ?? '—'
          }}</template></template
        >
        <UiMetricFoot>{{ t('browserRun.metric.engineFoot') }}</UiMetricFoot>
      </UiMetricCard>
    </div>

    <BrowserRunQuickActions
      :cell="activeCell"
      :team="activeTeam"
      :supported="quickSupported"
      :runner-ready="runnerReady"
      :loading="loading"
      @refresh-overview="refresh"
      @refresh-runs="refreshRuns"
    />

    <section class="card" style="padding: 0">
      <div
        style="
          padding: 14px 16px;
          border-bottom: 1px solid var(--b1);
          display: flex;
          justify-content: space-between;
          align-items: center;
        "
      >
        <div>
          <span class="t" style="font-weight: 600">{{ t('browserRun.runs.title') }}</span>
          <div class="muted" style="font-size: 12.5px; margin-top: 2px">{{
            t('browserRun.runs.subtitle')
          }}</div>
        </div>
        <UiButton variant="secondary" size="sm" :loading="runsPending" @click="refreshRuns"
          ><UiIcon name="zap" :size="12" />{{ t('common.refresh') }}</UiButton
        >
      </div>
      <table class="tbl">
        <thead
          ><tr
            ><th>{{ t('browserRun.runs.action') }}</th
            ><th>{{ t('common.status') }}</th
            ><th>{{ t('browserRun.runs.input') }}</th
            ><th>{{ t('browserRun.runs.result') }}</th
            ><th>{{ t('browserRun.runs.error') }}</th></tr
          ></thead
        >
        <tbody>
          <UiSkeletonRows v-if="runsPending && !browserRuns.length" :cols="5" :rows="3" />
          <tr v-else-if="runsError"
            ><td colspan="5" role="alert" style="padding: 16px; color: var(--err)"
              >{{ t('browserRun.runs.loadFailed', { error: runsError }) }}
              <UiButton size="sm" @click="refreshRuns">{{ t('common.retry') }}</UiButton></td
            ></tr
          >
          <tr v-else-if="browserRuns.length === 0"
            ><td colspan="5" class="muted" style="padding: 16px">{{
              t('browserRun.runs.empty')
            }}</td></tr
          >
          <tr v-for="run in browserRuns" :key="run.id">
            <td class="mono">{{ run.action ?? '—' }}</td>
            <td
              ><UiBadge
                :tone="
                  run.status === 'DONE'
                    ? 'ok'
                    : run.status === 'FAILED' || run.status === 'EXPIRED'
                      ? 'err'
                      : 'warn'
                "
                >{{ run.status }}</UiBadge
              ></td
            >
            <td class="muted mono" style="font-size: 12px">{{
              run.input?.type === 'url'
                ? run.input.url
                : run.input?.type === 'html'
                  ? t('browserRun.runs.htmlInput', { count: run.input.bytes })
                  : '—'
            }}</td>
            <td class="muted mono" style="font-size: 12px">{{
              run.result
                ? t('browserRun.runs.resultChars', {
                    type: String(run.result.contentType),
                    count: run.result.bytes,
                  })
                : '—'
            }}</td>
            <td
              class="muted"
              style="font-size: 12px; max-width: 260px; overflow: hidden; text-overflow: ellipsis"
              >{{ run.error ?? '—' }}</td
            >
          </tr>
        </tbody>
      </table>
    </section>

    <section class="card" style="padding: 0">
      <div
        class="ch-h"
        style="
          padding: 14px 16px;
          border-bottom: 1px solid var(--b1);
          display: flex;
          justify-content: space-between;
          gap: 12px;
          align-items: center;
        "
      >
        <div>
          <span class="t" style="font-weight: 600">{{ t('browserRun.attach.title') }}</span>
          <div class="muted" style="font-size: 12.5px; margin-top: 2px">{{
            t('browserRun.attach.subtitle')
          }}</div>
        </div>
      </div>
      <form ref="attachForm" class="br-attach" @submit.prevent="submitAttach">
        <label style="display: flex; flex-direction: column; gap: 6px; font-size: 13px">
          <span class="muted">{{ t('browserRun.attach.worker') }}</span>
          <UiSelect
            id="browser-worker"
            v-model="selectedWorker"
            :aria-invalid="fieldErrors.worker ? 'true' : undefined"
            :aria-describedby="fieldErrors.worker ? 'browser-worker-error' : undefined"
            @change="fieldErrors.worker = ''"
          >
            <option value="" disabled>{{
              workersPending ? t('common.loading') : t('browserRun.attach.selectWorker')
            }}</option>
            <option
              v-for="worker in selectableWorkers"
              :key="worker.workerId"
              :value="worker.workerId"
              >{{ worker.name }} · {{ worker.teamId }}</option
            >
          </UiSelect>
          <span
            v-if="fieldErrors.worker"
            id="browser-worker-error"
            role="alert"
            style="color: var(--err); font-size: 12.5px"
            >{{ fieldErrors.worker }}</span
          >
        </label>
        <label style="display: flex; flex-direction: column; gap: 6px; font-size: 13px">
          <span class="muted">{{ t('browserRun.attach.bindingName') }}</span>
          <input
            id="browser-binding-name"
            v-model="bindingName"
            class="inp"
            placeholder="BROWSER"
            :aria-invalid="fieldErrors.bindingName ? 'true' : undefined"
            :aria-describedby="fieldErrors.bindingName ? 'browser-binding-name-error' : undefined"
            @input="fieldErrors.bindingName = ''"
          />
          <span
            v-if="fieldErrors.bindingName"
            id="browser-binding-name-error"
            role="alert"
            style="color: var(--err); font-size: 12.5px"
            >{{ fieldErrors.bindingName }}</span
          >
        </label>
        <div class="br-attach-submit">
          <span class="muted" aria-hidden="true">&nbsp;</span>
          <UiButton
            variant="primary"
            type="submit"
            :disabled="action.pending.value || !overview?.capability"
          >
            <UiIcon name="plus" />{{
              action.pending.value
                ? t('browserRun.attach.publishing')
                : t('browserRun.attach.submit')
            }}
          </UiButton>
        </div>
        <p
          v-if="workersError"
          role="alert"
          style="grid-column: 1 / -1; color: var(--err); font-size: 12.5px; margin: 0"
          >{{ t('browserRun.attach.workersLoadFailed', { error: workersError }) }}
          <UiButton size="sm" @click="loadAllWorkers(activeCell)">{{
            t('common.retry')
          }}</UiButton></p
        >
        <p
          v-if="formError"
          role="alert"
          style="grid-column: 1 / -1; color: var(--err); font-size: 12.5px; margin: 0"
          >{{ formError }}</p
        >
      </form>
    </section>

    <section class="card" style="padding: 0">
      <div
        class="br-searchbar"
        style="
          display: flex;
          gap: 10px;
          align-items: center;
          padding: 12px 14px;
          border-bottom: 1px solid var(--b1);
        "
      >
        <div class="inp br-search">
          <UiIcon name="search" />
          <input
            v-model="query"
            type="search"
            :placeholder="t('browserRun.filterPlaceholder')"
            :aria-label="t('browserRun.filterAria')"
            style="
              background: none;
              border: none;
              outline: none;
              color: inherit;
              font: inherit;
              width: 100%;
              min-width: 0;
              padding: 7px 0;
            "
          />
        </div>
        <div style="flex: 1"></div>
        <span v-if="overview" class="muted" style="font-size: 12.5px">{{
          t('browserRun.filterCount', {
            shown: filteredWorkers.length,
            total: browserWorkers.length,
          })
        }}</span>
      </div>
      <table class="tbl">
        <thead
          ><tr
            ><th>{{ t('browserRun.table.worker') }}</th
            ><th>{{ t('browserRun.table.binding') }}</th
            ><th>{{ t('common.version') }}</th
            ><th>{{ t('browserRun.table.ingress') }}</th
            ><th style="text-align: right">{{ t('common.actions') }}</th></tr
          ></thead
        >
        <tbody>
          <UiSkeletonRows v-if="loading" :cols="5" :label="t('browserRun.loading')" />
          <tr v-else-if="error"
            ><td colspan="5" style="padding: 18px; color: var(--err)">{{ error.message }}</td></tr
          >
          <tr v-else-if="browserWorkers.length === 0"
            ><td colspan="5" class="muted" style="padding: 18px">{{
              t('browserRun.empty')
            }}</td></tr
          >
          <tr v-for="worker in filteredWorkers" v-else :key="worker.workerId">
            <td>
              <div class="nm"
                ><NuxtLink :to="`/workers/${encodeURIComponent(worker.name)}`">{{
                  worker.name
                }}</NuxtLink></div
              >
              <div class="sm">{{ worker.teamId }}</div>
            </td>
            <td
              ><span
                v-for="binding in worker.bindings"
                :key="binding.name"
                class="pill mono"
                style="margin-right: 6px"
                >{{ binding.name }}</span
              ></td
            >
            <td
              ><span class="mono muted" style="font-size: 12px">{{
                worker.activeVersionId.slice(0, 18)
              }}</span></td
            >
            <td
              ><span class="mono muted" style="font-size: 12px">{{
                worker.hostnames[0] ?? '—'
              }}</span></td
            >
            <td style="text-align: right"
              ><UiButton
                variant="secondary"
                size="sm"
                :disabled="action.pending.value"
                @click="removeTarget = worker"
                ><UiIcon name="trash" :size="12" />{{ t('browserRun.remove') }}</UiButton
              ></td
            >
          </tr>
        </tbody>
      </table>
    </section>

    <div class="br-bottom">
      <section class="card" style="padding: 0">
        <div class="ch-h" style="padding: 14px 16px; border-bottom: 1px solid var(--b1)"
          ><span class="t" style="font-weight: 600">{{
            t('browserRun.semantics.title')
          }}</span></div
        >
        <table class="tbl">
          <thead
            ><tr
              ><th>{{ t('browserRun.semantics.surface') }}</th
              ><th>{{ t('common.status') }}</th
              ><th>{{ t('browserRun.semantics.contract') }}</th></tr
            ></thead
          >
          <tbody>
            <UiSkeletonRows v-if="loading" :rows="4" :cols="3" />
            <tr v-for="[label, row] in loading ? [] : supportRows" :key="label">
              <td style="font-weight: 600">{{ label }}</td>
              <td
                ><UiBadge :tone="statusTone(row.status)">{{ statusLabel(row.status) }}</UiBadge></td
              >
              <td class="muted" style="font-size: 12.5px; line-height: 1.45">{{ row.note }}</td>
            </tr>
          </tbody>
        </table>
      </section>

      <section class="card" style="padding: 16px; display: flex; flex-direction: column; gap: 14px">
        <div>
          <div style="font-weight: 600">{{ t('browserRun.use.title') }}</div>
          <div class="muted" style="font-size: 12.5px; margin-top: 3px">{{
            t('browserRun.use.body')
          }}</div>
        </div>
        <div>
          <div class="muted mono" style="font-size: 11.5px; margin-bottom: 5px">wrangler.toml</div>
          <pre class="codeblock" style="margin: 0"><code>{{ wranglerSnippet }}</code></pre>
        </div>
        <div>
          <div class="muted mono" style="font-size: 11.5px; margin-bottom: 5px">{{
            t('browserRun.use.workerSession')
          }}</div>
          <pre class="codeblock" style="margin: 0"><code>{{ workerSnippet }}</code></pre>
        </div>
        <div>
          <div class="muted mono" style="font-size: 11.5px; margin-bottom: 5px">{{
            t('browserRun.use.deploySourceBinding')
          }}</div>
          <pre class="codeblock" style="margin: 0"><code>{{ restSnippet }}</code></pre>
        </div>
      </section>
    </div>

    <UiDialog
      :open="removeTarget"
      :label="t('browserRun.remove.dialogLabel')"
      width="440px"
      alert
      @close="closeRemoveBinding"
    >
      <template #title>{{
        t('browserRun.remove.title', { worker: removeTarget?.name ?? '' })
      }}</template>
      <div class="dlg-body">
        <p class="muted" style="font-size: 13px; margin: 0">
          <I18nText keypath="browserRun.remove.body">
            <template #bindings
              ><span class="mono">{{
                removeTarget?.bindings.map((b) => b.name).join(', ')
              }}</span></template
            >
          </I18nText>
        </p>
        <div class="dlg-acts">
          <UiButton
            variant="secondary"
            :disabled="action.pending.value"
            @click="closeRemoveBinding"
            >{{ t('common.cancel') }}</UiButton
          >
          <UiButton
            variant="primary"
            style="background: var(--err)"
            :disabled="action.pending.value"
            @click="removeBinding(removeTarget!)"
            >{{
              action.pending.value
                ? t('browserRun.remove.removing')
                : t('browserRun.remove.confirm')
            }}</UiButton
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
  /* Top-aligned, so an error under one field does not move the other. */
  align-items: start;
}
.br-attach-submit {
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 13px;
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
