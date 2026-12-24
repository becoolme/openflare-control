<script setup lang="ts">
import { nextTick } from 'vue'
import { formatDate } from '~/utils/format'
import I18nText from '~/components/I18nText.vue'
import { paramText } from '~/utils/routeParam'
import { useI18n } from '~/composables/useI18n'
/** Cron triggers of the active version. Run history lives in Logs (kind=cron);
 *  this tab shows what is scheduled, when it fires next, how the last run went,
 *  and links into Logs pre-filtered to that schedule. */
definePageMeta({
  nav: 'Workers',
  crumbs: (r) => [{ label: 'workers', to: '/workers' }, { label: paramText(r.params.name), dynamic: true, to: `/workers/${encodeURIComponent(String(r.params.name))}?team=${encodeURIComponent(String(r.query.team ?? ''))}` }, { label: 'cron' }],
})
const { t, plural } = useI18n()
const route = useRoute()
const name = computed(() => String((route.params as { name?: string }).name))
const { detail, refresh } = useWorkerDetail(name)
const { activeCell } = useCellSelection()

interface Trigger { scheduleId: string; expression: string }
interface LastRun { at: number; outcome: string }

const worker = computed(() => detail.value?.worker ?? null)
const versions = computed(() => detail.value?.versions ?? [])
const activeVersion = computed(() => {
  const id = worker.value?.activeVersionId
  return id ? versions.value.find((v) => v.versionId === id) ?? null : null
})
const editScheduleTo = computed(() => ({
  path: route.path,
  query: { ...route.query, configure: 'crons' },
}))
const triggers = computed<Trigger[]>(() => {
  const crons = activeVersion.value?.crons
  return Array.isArray(crons) ? (crons as Trigger[]) : []
})

/** Logs filtered to cron records; `expression` narrows to the run-closing
 *  record of that schedule ("cron <expr> scheduled <iso>"). */
function logsLink(expression?: string) {
  const w = worker.value
  if (!w) return '/workers'
  const q = expression ? `&q=${encodeURIComponent(`cron ${expression} scheduled`)}` : ''
  return `${workerPath(w, '/logs')}&kind=cron${q}`
}

const nextRun = ref<Record<string, string | null>>({})
/* Per-expression preview failures, kept apart from a genuine "no upcoming
 * run" (null) so a failed lookup reads as unknown, not as no schedule. */
const nextRunError = ref<Record<string, unknown>>({})
const lastRun = ref<Record<string, LastRun>>({})
const loadError = ref<unknown>(null)
/* Until a lookup answers, "never" and "—" would be claims we cannot make. */
const nextRunPending = ref(false)
const lastRunPending = ref(false)

let nextRunSeq = 0
let lastRunSeq = 0
async function loadNext(list: Trigger[]) {
  const seq = ++nextRunSeq
  nextRunPending.value = true
  const out: Record<string, string | null> = {}
  const errors: Record<string, unknown> = {}
  await Promise.all([...new Set(list.map((t) => t.expression))].map(async (expression) => {
    try {
      const { times } = await consoleApi<{ times: string[] }>('/api/v1/cron/preview?expression=' + encodeURIComponent(expression))
      out[expression] = times[0] ?? null
    } catch (e) {
      out[expression] = null
      errors[expression] = e
    }
  }))
  if (seq !== nextRunSeq) return
  nextRun.value = out
  nextRunError.value = errors
  nextRunPending.value = false
}

async function loadLast() {
  const w = worker.value
  if (!w || !activeCell.value) return
  const seq = ++lastRunSeq
  lastRunPending.value = true
  try {
    const { logs } = await consoleApi<{ logs: { tsMs: number; message: string | null; outcome: string | null }[] }>(
      `/api/v1/cells/${encodeURIComponent(activeCell.value)}/logs?workerId=${encodeURIComponent(w.workerId)}&kind=cron&limit=500`
    )
    if (seq !== lastRunSeq) return
    const out: Record<string, LastRun> = {}
    // Newest first: the first run-closing record per expression is its last run.
    for (const r of logs) {
      if (!r.outcome) continue
      const expression = /^cron (.*?) scheduled /.exec(r.message ?? '')?.[1]
      if (expression && !out[expression]) out[expression] = { at: r.tsMs, outcome: r.outcome }
    }
    lastRun.value = out
    loadError.value = null
  } catch (e) {
    if (seq === lastRunSeq) loadError.value = e
  } finally {
    if (seq === lastRunSeq) lastRunPending.value = false
  }
}

watch(triggers, (list) => void loadNext(list), { immediate: true })
watch(() => [worker.value?.workerId, activeCell.value], () => void loadLast(), { immediate: true })
onMounted(() => void refresh())

const fmt = (v: string | number | null | undefined) => (v ? formatDate(v) : '—')

/* ------------------------------------------------------------------ */
/* Run now — manual trigger (test-scheduled).                          */
/*                                                                     */
/* The plane enqueues a CRON_RUN cell op; a cell whose runtime has no  */
/* executor for it never acks, so the poll result is reported exactly  */
/* as it is: queued → executed/failed/expired/still queued. A manual   */
/* run never consumes the automatic schedule's idempotency slot.       */
/* ------------------------------------------------------------------ */

interface RunState {
  phase: 'queued' | 'done' | 'failed' | 'expired' | 'pending'
  tone: 'ok' | 'warn' | 'err' | 'info'
  message: string
  error?: unknown
}
const runs = ref<Record<string, RunState>>({})
const adhocExpression = ref('')
const adhocBusy = ref(false)
/** Inline two-step confirmation for manual production execution. Keys are
 *  namespaced because a user schedule id could otherwise collide with the
 *  ad-hoc form's target. */
const runConfirmation = ref<string | null>(null)
const scheduleConfirmKey = (scheduleId: string) => `schedule:${scheduleId}`
/* Keep the row/form that armed each inline confirmation so keyboard focus can
 * move into Confirm and return to the re-rendered Run control afterwards. A
 * map is needed because another schedule can be armed while one run is in
 * flight; completing that run must not steal the newer confirmation's focus. */
const runFocusScopes = new Map<string, HTMLElement>()
function armRunConfirmation(key: string, event?: Event) {
  if (runBusy(key === 'adhoc' ? 'adhoc' : key.slice('schedule:'.length))) return
  const previous = runConfirmation.value
  if (previous && previous !== key) runFocusScopes.delete(previous)
  const trigger =
    (event?.currentTarget as HTMLElement | null) ??
    (document.activeElement instanceof HTMLElement ? document.activeElement : null)
  const scope = trigger?.closest<HTMLElement>('tr, form')
  if (scope) runFocusScopes.set(key, scope)
  else runFocusScopes.delete(key)
  runConfirmation.value = key
}
watch(runConfirmation, async (key) => {
  if (!key) return
  await nextTick()
  // Only one confirmation is armed at a time, so the document query is a safe
  // fallback if the initiating control itself could not be captured.
  ;(
    runFocusScopes.get(key)?.querySelector<HTMLElement>('[data-test="confirm-cron-run"]') ??
    document.querySelector<HTMLElement>('[data-test="confirm-cron-run"]')
  )?.focus()
})
async function restoreRunFocus(key: string) {
  await nextTick()
  const scope = runFocusScopes.get(key)
  runFocusScopes.delete(key)
  if (!scope?.isConnected || runConfirmation.value) return
  scope.querySelector<HTMLElement>('[data-test="arm-cron-run"]')?.focus()
}
function cancelRunConfirmation() {
  const key = runConfirmation.value
  if (!key) return
  runConfirmation.value = null
  void restoreRunFocus(key)
}
watch(triggers, (list) => {
  const key = runConfirmation.value
  if (!key?.startsWith('schedule:')) return
  const id = key.slice('schedule:'.length)
  if (!list.some((trigger) => trigger.scheduleId === id)) {
    runFocusScopes.delete(key)
    runConfirmation.value = null
  }
})
watch(adhocExpression, () => {
  if (runConfirmation.value === 'adhoc') {
    runFocusScopes.delete('adhoc')
    runConfirmation.value = null
  }
})
watch([() => worker.value?.workerId, activeCell], () => {
  runFocusScopes.clear()
  runConfirmation.value = null
})

function setRun(target: string, state: RunState) {
  runs.value = { ...runs.value, [target]: state }
}

/* A target whose manual run is queued/pending must not enqueue a second
 * one: the button disables and runNow refuses to re-enter. */
const runBusy = (target: string) => {
  const phase = runs.value[target]?.phase
  return phase === 'queued' || phase === 'pending'
}

/* Refresh the last-run column shortly after a manual run succeeds; the
 * closing cron log lands asynchronously. Clear the one-shot timer on unmount
 * so leaving the tab cancels the pending request. */
let lastRunRefresh: ReturnType<typeof setTimeout> | null = null
let unmounted = false
function scheduleLastRunRefresh() {
  if (unmounted) return
  if (lastRunRefresh) clearTimeout(lastRunRefresh)
  lastRunRefresh = setTimeout(() => {
    lastRunRefresh = null
    void loadLast()
  }, 2_000)
}
onBeforeUnmount(() => {
  unmounted = true
  if (lastRunRefresh) clearTimeout(lastRunRefresh)
  lastRunRefresh = null
})

async function runNow(target: string, body: Record<string, unknown>) {
  const w = worker.value
  const cell = activeCell.value
  if (!w || !cell || runBusy(target)) return
  runConfirmation.value = null
  setRun(target, { phase: 'queued', tone: 'info', message: t('worker.cron.run.queued') })
  try {
    const { opId } = await consoleApi<{ opId: string }>(
      `/api/v1/cells/${encodeURIComponent(cell)}/teams/${encodeURIComponent(w.teamId)}/workers/${encodeURIComponent(w.name)}/cron/run`,
      { method: 'POST', body }
    )
    const op = await waitForOp(cell, opId, 15_000)
    if (op.status === 'DONE') {
      const outcome = (op.result as { outcome?: unknown } | null)?.outcome
      const text =
        outcome === 'ok' || typeof outcome !== 'string'
          ? t('worker.cron.run.outcome.ok')
          : outcome
      setRun(target, {
        phase: 'done',
        tone: typeof outcome !== 'string' || outcome === 'ok' ? 'ok' : 'err',
        message: t('worker.cron.run.executed', { outcome: text }),
      })
      // the run-closing cron log lands asynchronously; refresh the column.
      scheduleLastRunRefresh()
    } else if (op.status === 'FAILED') {
      // 'unknown op kind' is what a cell whose runtime predates manual-trigger
      // support acks — say so plainly instead of echoing the wire error.
      const detail = op.error ?? t('worker.cron.run.unknownError')
      setRun(target, {
        phase: 'failed',
        tone: 'err',
        message:
          detail === 'unknown op kind'
            ? t('worker.cron.run.failedUnsupported')
            : t('worker.cron.run.failed', { detail }),
      })
    } else if (op.status === 'EXPIRED') {
      setRun(target, {
        phase: 'expired',
        tone: 'warn',
        message: t('worker.cron.run.expired'),
      })
    } else {
      setRun(target, {
        phase: 'pending',
        tone: 'warn',
        message: t('worker.cron.run.stillQueued'),
      })
    }
  } catch (e) {
    setRun(target, { phase: 'failed', tone: 'err', message: '', error: e })
  }
}

function runAdhoc(event?: SubmitEvent) {
  const expression = adhocExpression.value.trim()
  if (!expression || adhocBusy.value || runBusy('adhoc')) return
  armRunConfirmation('adhoc', event)
}
async function confirmAdhocRun() {
  const expression = adhocExpression.value.trim()
  if (runConfirmation.value !== 'adhoc' || !expression || adhocBusy.value || runBusy('adhoc'))
    return
  adhocBusy.value = true
  try {
    await runNow('adhoc', { expression })
  } finally {
    adhocBusy.value = false
  }
  await restoreRunFocus('adhoc')
}
async function confirmScheduleRun(trigger: Trigger) {
  if (runConfirmation.value !== scheduleConfirmKey(trigger.scheduleId)) return
  const key = scheduleConfirmKey(trigger.scheduleId)
  await runNow(trigger.scheduleId, { scheduleId: trigger.scheduleId })
  await restoreRunFocus(key)
}
</script>

<template>
  <section class="card" style="padding: 0">
    <div class="card-h">
      <span class="sec-t">{{ t('worker.cron.title') }}</span>
      <span v-if="activeVersion" class="mono dim" style="font-size: 12px">{{ plural('worker.cron.schedule', triggers.length) }}</span>
      <WorkerVersionContext
        :version-id="activeVersion?.versionId ?? null"
        :active-version-id="worker?.activeVersionId ?? null"
        :has-saved-version="versions.length > 0"
        save-effect="optional"
      />
      <div class="card-h-acts">
        <UiButton variant="secondary" size="sm" :to="editScheduleTo">{{ t('worker.cron.edit') }}</UiButton>
        <UiButton variant="secondary" size="sm" :to="logsLink()">{{ t('worker.cron.viewInLogs') }}</UiButton>
      </div>
    </div>
    <div v-if="!activeVersion" class="muted cron-empty">
      <span>{{ t('worker.cron.noActiveVersion') }}</span>
      <UiButton variant="secondary" size="sm" :to="editScheduleTo">{{ t('worker.cron.edit') }}</UiButton>
    </div>
    <div v-else-if="!triggers.length" class="muted cron-empty">
      <span>{{ t('worker.cron.noTriggers') }}</span>
      <UiButton variant="secondary" size="sm" :to="editScheduleTo">{{ t('worker.cron.edit') }}</UiButton>
    </div>
    <div v-else class="cron-table-wrap">
    <table class="tbl">
      <thead>
        <tr>
          <th style="width: 180px">{{ t('worker.cron.schedule') }}</th>
          <th style="width: 160px">{{ t('worker.cron.expression') }}</th>
          <th>{{ t('worker.cron.nextRun') }}</th>
          <th>{{ t('worker.cron.lastRun') }}</th>
          <th style="width: 1%"><span class="sr-only">{{ t('common.actions') }}</span></th>
        </tr>
      </thead>
      <tbody v-for="trig in triggers" :key="trig.scheduleId" class="tbl-grp">
          <tr>
            <td class="mono sm">{{ trig.scheduleId }}</td>
            <td class="mono sm">{{ trig.expression }}</td>
            <td class="mono sm">
              <UiErrorInline v-if="nextRunError[trig.expression]" :error="nextRunError[trig.expression]" :retry="() => loadNext(triggers)" />
              <UiSkeleton v-else-if="nextRunPending && !(trig.expression in nextRun)" width="120px" />
              <template v-else>{{ fmt(nextRun[trig.expression]) }}</template>
            </td>
            <td class="sm">
              <span v-if="lastRun[trig.expression]" class="inline-row">
                <UiBadge :tone="lastRun[trig.expression]!.outcome === 'ok' ? 'ok' : 'err'" dot>{{ lastRun[trig.expression]!.outcome }}</UiBadge>
                <span class="mono dim">{{ fmt(lastRun[trig.expression]!.at) }}</span>
              </span>
              <UiSkeleton v-else-if="lastRunPending" width="120px" />
              <span v-else-if="loadError" class="dim">{{ t('common.unavailable') }}</span>
              <span v-else class="dim">{{ t('worker.cron.never') }}</span>
            </td>
            <td><div class="tbl-acts">
              <template v-if="runConfirmation === scheduleConfirmKey(trig.scheduleId)">
                <UiButton
                  variant="secondary"
                  size="sm"
                  class="danger"
                  :disabled="runBusy(trig.scheduleId)"
                  :aria-label="t('worker.cron.confirmRunNowAria', { id: trig.scheduleId })"
                  data-test="confirm-cron-run"
                  aria-describedby="cron-production-run-warning"
                  @click="confirmScheduleRun(trig)"
                  @keydown.esc.prevent="cancelRunConfirmation"
                >{{ t('worker.cron.confirmRunNow') }}</UiButton>
                <UiButton variant="secondary" size="sm" :disabled="runBusy(trig.scheduleId)" @click="cancelRunConfirmation" @keydown.esc.prevent="cancelRunConfirmation">{{ t('common.cancel') }}</UiButton>
              </template>
              <UiButton
                v-else
                variant="secondary"
                size="sm"
                :disabled="runBusy(trig.scheduleId)"
                :loading="runs[trig.scheduleId]?.phase === 'queued'"
                :aria-label="t('worker.cron.runNowAria', { id: trig.scheduleId })"
                data-test="arm-cron-run"
                @click="armRunConfirmation(scheduleConfirmKey(trig.scheduleId), $event)"
              >{{ t('worker.cron.runNow') }}</UiButton>
              <UiButton variant="secondary" size="sm" :to="logsLink(trig.expression)">{{ t('worker.cron.viewRuns') }}</UiButton>
            </div></td>
          </tr>
          <tr v-if="runConfirmation === scheduleConfirmKey(trig.scheduleId)" class="tbl-sub">
            <td colspan="5" class="sm">
              <span class="inline-row cron-status-text">
                <UiBadge tone="warn" dot>{{ t('worker.cron.productionRun') }}</UiBadge>
                <span id="cron-production-run-warning" class="muted">{{ t('worker.cron.productionRunWarning') }}</span>
              </span>
            </td>
          </tr>
          <tr v-if="runs[trig.scheduleId]" class="tbl-sub">
            <td colspan="5" class="sm">
              <span class="inline-row">
                <UiBadge :tone="runs[trig.scheduleId]!.tone" dot>{{ t(`worker.cron.phase.${runs[trig.scheduleId]!.phase}`) }}</UiBadge>
                <UiErrorInline
                  v-if="runs[trig.scheduleId]!.error"
                  :error="runs[trig.scheduleId]!.error"
                />
                <span v-else class="muted">{{ runs[trig.scheduleId]!.message }}</span>
                <NuxtLink v-if="runs[trig.scheduleId]!.phase === 'done'" :to="logsLink(trig.expression)" class="lnk">{{ t('worker.cron.viewInLogsLink') }}</NuxtLink>
              </span>
            </td>
          </tr>
      </tbody>
    </table>
    </div>
    <div v-if="activeVersion" style="padding: 12px 16px; border-top: 1px solid var(--b1)">
      <div class="sm dim cron-adhoc-hint" style="margin-bottom: 8px">
        <I18nText keypath="worker.cron.adhoc">
          <template #schedule><span class="mono">scheduled()</span></template>
        </I18nText>
      </div>
      <form style="display: flex; flex-wrap: wrap; align-items: center; gap: 8px" @submit.prevent="runAdhoc">
        <input
          v-model="adhocExpression"
          :aria-label="t('worker.cron.adhocAria')"
          :placeholder="t('worker.cron.expressionPlaceholder')"
          class="mono"
          style="flex: 0 1 320px"
        />
        <template v-if="runConfirmation === 'adhoc'">
          <span id="cron-production-run-warning" class="sm muted cron-adhoc-confirm">{{ t('worker.cron.productionRunWarning') }}</span>
          <UiButton
            variant="secondary"
            type="button"
            class="danger"
            :disabled="adhocBusy || runBusy('adhoc')"
            :loading="adhocBusy"
            data-test="confirm-cron-run"
            aria-describedby="cron-production-run-warning"
            @click="confirmAdhocRun"
            @keydown.esc.prevent="cancelRunConfirmation"
          >{{ t('worker.cron.confirmRunNow') }}</UiButton>
          <UiButton variant="secondary" type="button" :disabled="adhocBusy" @click="cancelRunConfirmation" @keydown.esc.prevent="cancelRunConfirmation">{{ t('common.cancel') }}</UiButton>
        </template>
        <UiButton v-else variant="secondary" type="submit" data-test="arm-cron-run" :disabled="!adhocExpression.trim() || adhocBusy || runBusy('adhoc')" :loading="adhocBusy">{{ t('worker.cron.runExpression') }}</UiButton>
      </form>
      <div v-if="runs['adhoc']" class="sm inline-row cron-status-text" style="margin-top: 8px">
        <UiBadge :tone="runs['adhoc']!.tone" dot>{{ t(`worker.cron.phase.${runs['adhoc']!.phase}`) }}</UiBadge>
        <UiErrorInline v-if="runs['adhoc']!.error" :error="runs['adhoc']!.error" />
        <span v-else class="muted">{{ runs['adhoc']!.message }}</span>
        <NuxtLink v-if="runs['adhoc']!.phase === 'done'" :to="logsLink()" class="lnk">{{ t('worker.cron.viewInLogsLink') }}</NuxtLink>
      </div>
    </div>
    <div v-if="loadError" class="sm cron-status-text" style="padding: 8px 16px">
      <UiErrorState :error="loadError" :retry="loadLast" />
    </div>
  </section>
</template>

<style scoped>
/* Wide schedule table scrolls inside its own region on narrow viewports so
   the page never widens and the row actions stay reachable. */
.cron-empty {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px 12px;
  padding: 16px;
}
.cron-table-wrap {
  overflow-x: auto;
  max-width: 100%;
}
/* Anchor the sr-only actions label in its header cell: as an absolutely
   positioned descendant of a static cell it would escape the scroll
   region's clipping and stretch the document to the cell's offset. */
.cron-table-wrap th {
  position: relative;
}
/* Multi-line text: override the shared .sm no-wrap style so the hint and
   the run-status / load-error messages (which can carry long server text)
   wrap instead of stretching the whole document past the viewport. */
.cron-adhoc-hint,
.cron-adhoc-confirm,
.cron-status-text {
  white-space: normal;
  overflow-wrap: anywhere;
}
</style>

