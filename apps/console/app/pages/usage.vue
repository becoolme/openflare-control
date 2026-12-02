<script setup lang="ts">
import { workerPath } from "~/utils/workerPath"
/** Real usage metering: per-worker aggregates summed from the cell meter
 *  batches the control plane ingests (plane_meter_batches). Entries are
 *  delta windows, so summing over the selected window yields totals without
 *  double counting; a worker with no traffic simply does not appear. */
definePageMeta({
  crumbs: () => [{ label: 'usage' }],
})
const { activeCell } = useCellSelection()
const { activeTeam } = useTeamSelection()
const windowMs = ref(86_400_000)
const windows = [
  { label: '1 hour', ms: 3_600_000 },
  { label: '24 hours', ms: 86_400_000 },
  { label: '7 days', ms: 7 * 86_400_000 },
]

interface UsageWorker {
  workerId: string
  requests: number
  errors: number
  requestBytes: number
  responseBytes: number
  cronInvocations: number
  subrequests: Record<string, number>
}
interface UsageResponse {
  windowMs: number
  workers: UsageWorker[]
  batches: number
  entries: number
  oldestWindow: string | null
  newestWindow: string | null
}

const { data, pending, refresh } = await useAsyncData(
  () => `usage:${activeCell.value}:${windowMs.value}`,
  async (): Promise<UsageResponse | null> => {
    if (!activeCell.value) return null
    const cell = encodeURIComponent(activeCell.value)
    return await consoleApi<UsageResponse>(`/api/v1/cells/${cell}/usage?windowMs=${windowMs.value}`)
  },
  { watch: [activeCell, windowMs] }
)

const workers = computed(() => data.value?.workers ?? [])
const totals = computed(() => ({
  requests: workers.value.reduce((n, w) => n + w.requests, 0),
  errors: workers.value.reduce((n, w) => n + w.errors, 0),
  responseBytes: workers.value.reduce((n, w) => n + w.responseBytes, 0),
  cronInvocations: workers.value.reduce((n, w) => n + w.cronInvocations, 0),
}))
const maxRequests = computed(() => Math.max(1, ...workers.value.map((w) => w.requests)))

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`
}
function fmtInt(n: number): string {
  return n.toLocaleString('en-US')
}
function splitWorker(id: string): { team: string; name: string } {
  const idx = id.indexOf(':')
  return idx < 0 ? { team: '', name: id } : { team: id.slice(0, idx), name: id.slice(idx + 1) }
}
function errorRate(w: UsageWorker): string {
  if (!w.requests) return '—'
  return `${((w.errors / w.requests) * 100).toFixed(1)}%`
}
</script>

<template><div class="wrap pg-usage" style="display: flex; flex-direction: column; gap: 20px">

    <div style="display: flex; align-items: flex-end; justify-content: space-between; gap: 16px; flex-wrap: wrap">
      <div style="min-width: 280px; flex: 1">
        <div class="gl" style="margin-bottom: 6px">Metering</div>
        <h1 style="margin: 0; font-size: 26px; font-weight: 600; letter-spacing: -0.03em">Usage</h1>
        <p class="muted" style="margin: 6px 0 0; font-size: 13.5px">Cell · {{ activeCell }}</p>
      </div>
      <div style="display: flex; gap: 8px; align-items: center; flex: none; white-space: nowrap">
        <button
          v-for="w in windows"
          :key="w.ms"
          class="chip"
          :style="windowMs === w.ms ? 'border-color: var(--acc); color: var(--t1)' : ''"
          style="cursor: pointer; background: none; font: inherit"
          @click="windowMs = w.ms"
        >{{ w.label }}</button>
        <UiButton variant="secondary" size="sm" @click="refresh()">Refresh</UiButton>
      </div>
    </div>

    <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px">
      <UiMetricCard label="Requests"><template #value>{{ pending ? '…' : fmtInt(totals.requests) }}</template></UiMetricCard>
      <UiMetricCard label="Errors" :value-style="totals.errors ? 'color: #FF6B6B' : ''"><template #value>{{ pending ? '…' : fmtInt(totals.errors) }}</template></UiMetricCard>
      <UiMetricCard label="Egress"><template #value>{{ pending ? '…' : fmtBytes(totals.responseBytes) }}</template></UiMetricCard>
      <UiMetricCard label="Cron invocations"><template #value>{{ pending ? '…' : fmtInt(totals.cronInvocations) }}</template></UiMetricCard>
    </div>

    <div class="card">
      <div style="padding: 12px 16px; border-bottom: 1px solid var(--b1); display: flex; align-items: baseline; gap: 10px">
        <span class="sec-t" style="font-size: 14px">Workers</span>
        <span class="mono dim" style="font-size: 12px">{{ workers.length }}</span>
        <span v-if="data" class="muted" style="font-size: 12px; margin-left: auto">
          {{ data.batches }} meter batches · {{ data.entries }} entries<span v-if="data.newestWindow"> · latest {{ new Date(data.newestWindow).toLocaleTimeString() }}</span>
        </span>
      </div>
      <div style="overflow-x: auto"><table class="tbl" style="width: 100%; min-width: 640px">
        <thead>
          <tr><th style="text-align: left">Worker</th><th style="text-align: right">Requests</th><th style="text-align: right">Errors</th><th style="text-align: right">Error rate</th><th style="text-align: right">Req bytes</th><th style="text-align: right">Resp bytes</th><th style="text-align: right">Cron</th><th style="width: 30%"></th></tr>
        </thead>
        <tbody>
          <tr v-if="!pending && workers.length === 0">
            <td colspan="8" class="muted" style="padding: 18px 16px">No metered traffic in this window yet. Meter batches arrive from the cell every few seconds once workers serve requests.</td>
          </tr>
          <tr v-for="w in workers" :key="w.workerId">
            <td>
              <div style="display: flex; flex-direction: column">
                <NuxtLink :to="workerPath({ teamId: splitWorker(w.workerId).team, name: splitWorker(w.workerId).name })" style="color: var(--t1); text-decoration: none; font-weight: 500">{{ splitWorker(w.workerId).name }}</NuxtLink>
                <span class="mono dim" style="font-size: 11.5px">{{ splitWorker(w.workerId).team }}</span>
              </div>
            </td>
            <td class="mono" style="text-align: right">{{ fmtInt(w.requests) }}</td>
            <td class="mono" style="text-align: right" :style="w.errors ? 'color: #FF6B6B' : ''">{{ fmtInt(w.errors) }}</td>
            <td class="mono" style="text-align: right">{{ errorRate(w) }}</td>
            <td class="mono" style="text-align: right">{{ fmtBytes(w.requestBytes) }}</td>
            <td class="mono" style="text-align: right">{{ fmtBytes(w.responseBytes) }}</td>
            <td class="mono" style="text-align: right">{{ fmtInt(w.cronInvocations) }}</td>
            <td>
              <div style="height: 6px; border-radius: 3px; background: var(--b1); overflow: hidden; min-width: 80px">
                <div style="height: 100%; background: var(--acc); border-radius: 3px" :style="{ width: `${Math.max(2, (w.requests / maxRequests) * 100)}%` }"></div>
              </div>
            </td>
          </tr>
        </tbody>
      </table></div>
    </div>

    <TeamMonthlyUsage v-if="activeTeam" :key="activeTeam" :team="activeTeam" can-edit />

  </div></template>
