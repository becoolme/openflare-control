<script setup lang="ts">
import { paramText } from '~/utils/routeParam'
/** Cron triggers of the active version. Run history lives in Logs (kind=cron);
 *  this tab shows what is scheduled, when it fires next, how the last run went,
 *  and links into Logs pre-filtered to that schedule. */
definePageMeta({
  nav: 'Workers',
  crumbs: (r) => [{ label: 'workers', to: '/workers' }, { label: paramText(r.params.name), dynamic: true, to: `/workers/${encodeURIComponent(String(r.params.name))}?team=${encodeURIComponent(String(r.query.team ?? ''))}` }, { label: 'cron' }],
})
const route = useRoute()
const name = computed(() => String((route.params as { name?: string }).name))
const { detail, refresh } = useWorkerDetail(name)
const { activeCell } = useCellSelection()

interface Trigger { scheduleId: string; expression: string }
interface LastRun { at: number; outcome: string }

const worker = computed(() => detail.value?.worker ?? null)
const activeVersion = computed(() => {
  const id = worker.value?.activeVersionId
  return id ? detail.value?.versions.find((v) => v.versionId === id) ?? null : null
})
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
const nextRunError = ref<Record<string, string>>({})
const lastRun = ref<Record<string, LastRun>>({})
const loadError = ref('')

let nextRunSeq = 0
async function loadNext(list: Trigger[]) {
  const seq = ++nextRunSeq
  const out: Record<string, string | null> = {}
  const errors: Record<string, string> = {}
  await Promise.all([...new Set(list.map((t) => t.expression))].map(async (expression) => {
    try {
      const { times } = await consoleApi<{ times: string[] }>('/api/v1/cron/preview?expression=' + encodeURIComponent(expression))
      out[expression] = times[0] ?? null
    } catch (e) {
      out[expression] = null
      errors[expression] = e instanceof Error ? e.message : String(e)
    }
  }))
  if (seq !== nextRunSeq) return
  nextRun.value = out
  nextRunError.value = errors
}

async function loadLast() {
  const w = worker.value
  if (!w || !activeCell.value) return
  try {
    const { logs } = await consoleApi<{ logs: { tsMs: number; message: string | null; outcome: string | null }[] }>(
      `/api/v1/cells/${encodeURIComponent(activeCell.value)}/logs?workerId=${encodeURIComponent(w.workerId)}&kind=cron&limit=500`
    )
    const out: Record<string, LastRun> = {}
    // Newest first: the first run-closing record per expression is its last run.
    for (const r of logs) {
      if (!r.outcome) continue
      const expression = /^cron (.*?) scheduled /.exec(r.message ?? '')?.[1]
      if (expression && !out[expression]) out[expression] = { at: r.tsMs, outcome: r.outcome }
    }
    lastRun.value = out
    loadError.value = ''
  } catch (e) {
    loadError.value = e instanceof Error ? e.message : String(e)
  }
}

watch(triggers, (list) => void loadNext(list), { immediate: true })
watch(() => [worker.value?.workerId, activeCell.value], () => void loadLast(), { immediate: true })
onMounted(() => void refresh())

const fmt = (v: string | number | null | undefined) => (v ? new Date(v).toLocaleString() : '—')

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
}
const runs = ref<Record<string, RunState>>({})
const adhocExpression = ref('')
const adhocBusy = ref(false)

function setRun(target: string, state: RunState) {
  runs.value = { ...runs.value, [target]: state }
}

/* A target whose manual run is queued/pending must not enqueue a second
 * one: the button disables and runNow refuses to re-enter. */
const runBusy = (target: string) => {
  const phase = runs.value[target]?.phase
  return phase === 'queued' || phase === 'pending'
}

async function runNow(target: string, body: Record<string, unknown>) {
  const w = worker.value
  const cell = activeCell.value
  if (!w || !cell || runBusy(target)) return
  setRun(target, { phase: 'queued', tone: 'info', message: 'trigger queued — waiting for the cell…' })
  try {
    const { opId } = await consoleApi<{ opId: string }>(
      `/api/v1/cells/${encodeURIComponent(cell)}/teams/${encodeURIComponent(w.teamId)}/workers/${encodeURIComponent(w.name)}/cron/run`,
      { method: 'POST', body }
    )
    const op = await waitForOp(cell, opId, 15_000)
    if (op.status === 'DONE') {
      const outcome = (op.result as { outcome?: unknown } | null)?.outcome
      const text = typeof outcome === 'string' ? outcome : 'ok'
      setRun(target, {
        phase: 'done',
        tone: text === 'ok' ? 'ok' : 'err',
        message: `executed — outcome: ${text}`,
      })
      // the run-closing cron log lands asynchronously; refresh the column.
      setTimeout(() => void loadLast(), 2_000)
    } else if (op.status === 'FAILED') {
      // 'unknown op kind' is what a cell whose runtime predates manual-trigger
      // support acks — say so plainly instead of echoing the wire error.
      const detail = op.error ?? 'unknown error'
      setRun(target, {
        phase: 'failed',
        tone: 'err',
        message:
          detail === 'unknown op kind'
            ? 'execution failed — this cell’s runtime does not support manual cron triggers yet'
            : `execution failed — ${detail}`,
      })
    } else if (op.status === 'EXPIRED') {
      setRun(target, {
        phase: 'expired',
        tone: 'warn',
        message: 'expired before the cell could execute it',
      })
    } else {
      setRun(target, {
        phase: 'pending',
        tone: 'warn',
        message:
          'still queued — the cell did not pick it up. Manual triggers need a cell runtime with CRON_RUN support; unexecuted runs expire 10 minutes after enqueue.',
      })
    }
  } catch (e) {
    setRun(target, {
      phase: 'failed',
      tone: 'err',
      message: e instanceof Error ? e.message : String(e),
    })
  }
}

async function runAdhoc() {
  const expression = adhocExpression.value.trim()
  if (!expression || adhocBusy.value || runBusy('adhoc')) return
  adhocBusy.value = true
  try {
    await runNow('adhoc', { expression })
  } finally {
    adhocBusy.value = false
  }
}
</script>

<template>
  <section class="card" style="padding: 0">
    <div class="card-h">
      <span class="sec-t">Cron triggers</span>
      <span class="mono dim" style="font-size: 12px">{{ triggers.length }} schedule{{ triggers.length === 1 ? '' : 's' }}</span>
      <UiButton class="card-h-acts" variant="secondary" size="sm" :to="logsLink()">View cron events in Logs →</UiButton>
    </div>
    <div v-if="!activeVersion" class="muted" style="padding: 16px">No active version — deploy the worker to schedule cron triggers.</div>
    <div v-else-if="!triggers.length" class="muted" style="padding: 16px">
      The active version has no cron triggers. Add one with Deploy → Version settings → Cron triggers.
    </div>
    <table v-else class="tbl">
      <thead>
        <tr>
          <th style="width: 180px">Schedule</th>
          <th style="width: 160px">Expression</th>
          <th>Next run (UTC schedule)</th>
          <th>Last run</th>
          <th style="width: 1%"><span class="sr-only">Actions</span></th>
        </tr>
      </thead>
      <tbody v-for="t in triggers" :key="t.scheduleId" class="tbl-grp">
          <tr>
            <td class="mono sm">{{ t.scheduleId }}</td>
            <td class="mono sm">{{ t.expression }}</td>
            <td class="mono sm">
              <template v-if="nextRunError[t.expression]"><span :title="nextRunError[t.expression]">unknown</span><UiButton variant="secondary" size="sm" style="margin-left: 8px" @click="loadNext(triggers)">Retry</UiButton></template>
              <template v-else>{{ fmt(nextRun[t.expression]) }}</template>
            </td>
            <td class="sm">
              <span v-if="lastRun[t.expression]" class="inline-row">
                <UiBadge :tone="lastRun[t.expression]!.outcome === 'ok' ? 'ok' : 'err'" dot>{{ lastRun[t.expression]!.outcome }}</UiBadge>
                <span class="mono dim">{{ fmt(lastRun[t.expression]!.at) }}</span>
              </span>
              <span v-else class="dim">never</span>
            </td>
            <td><div class="tbl-acts">
              <UiButton
                variant="secondary"
                size="sm"
                :disabled="runBusy(t.scheduleId)"
                :loading="runs[t.scheduleId]?.phase === 'queued'"
                :aria-label="`Run ${t.scheduleId} now`"
                @click="runNow(t.scheduleId, { scheduleId: t.scheduleId })"
              >Run now</UiButton>
              <UiButton variant="secondary" size="sm" :to="logsLink(t.expression)">View runs →</UiButton>
            </div></td>
          </tr>
          <tr v-if="runs[t.scheduleId]" class="tbl-sub">
            <td colspan="5" class="sm">
              <span class="inline-row">
                <UiBadge :tone="runs[t.scheduleId]!.tone" dot>{{ runs[t.scheduleId]!.phase }}</UiBadge>
                <span class="muted">{{ runs[t.scheduleId]!.message }}</span>
                <NuxtLink v-if="runs[t.scheduleId]!.phase === 'done'" :to="logsLink(t.expression)" class="lnk">view in logs →</NuxtLink>
              </span>
            </td>
          </tr>
      </tbody>
    </table>
    <div v-if="activeVersion" style="padding: 12px 16px; border-top: 1px solid var(--b1)">
      <div class="sm dim" style="margin-bottom: 8px">
        Test <span class="mono">scheduled()</span> once with any expression — a manual run never consumes or blocks the automatic schedule.
      </div>
      <form style="display: flex; flex-wrap: wrap; align-items: center; gap: 8px" @submit.prevent="runAdhoc">
        <input
          v-model="adhocExpression"
          aria-label="Test cron expression"
          placeholder="cron expression, e.g. */5 * * * *"
          class="mono"
          style="flex: 0 1 320px"
        />
        <UiButton variant="secondary" size="sm" type="submit" :disabled="!adhocExpression.trim() || adhocBusy || runBusy('adhoc')" :loading="adhocBusy">Run expression</UiButton>
      </form>
      <div v-if="runs['adhoc']" class="sm inline-row" style="margin-top: 8px">
        <UiBadge :tone="runs['adhoc']!.tone" dot>{{ runs['adhoc']!.phase }}</UiBadge>
        <span class="muted">{{ runs['adhoc']!.message }}</span>
        <NuxtLink v-if="runs['adhoc']!.phase === 'done'" :to="logsLink()" class="lnk">view in logs →</NuxtLink>
      </div>
    </div>
    <div v-if="loadError" role="status" class="sm" style="padding: 8px 16px; color: var(--err)">Last-run lookup failed: {{ loadError }}</div>
  </section>
</template>

