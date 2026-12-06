<script setup lang="ts">
import { isRoutedHostname } from '~/utils/hostnames'
import { workerPath } from "~/utils/workerPath"
/** Real overview: live worker facts (versions, bindings, vars, hostnames)
 *  plus the worker's slice of the cell metrics. No demo charts — where a
 *  series backend does not exist yet, the console says so instead of
 *  drawing fake data. */
definePageMeta({
  nav: 'Workers',
  crumbs: (r) => [{ label: 'workers', to: '/workers' }, { label: decodeURIComponent(String(r.params.name ?? '')) }],
})
const route = useRoute()
const name = computed(() => String((route.params as { name?: string }).name))
const { detail, pending, refresh } = useWorkerDetail(name)
const { activeCell } = useCellSelection()
const { copy } = useCopy()
onMounted(() => void refresh())

const worker = computed(() => detail.value?.worker ?? null)
const git = useWorkerGitDeploy(worker)
const gitUnavailable = computed(
  () =>
    git.unavailable.value ||
    (!git.error.value &&
      git.installations.value.length === 0 &&
      git.connections.value.length === 0)
)
const gitAction = useAction()
async function cancelGitJob() {
  const current = worker.value
  const job = git.latestJob.value
  if (!current || !job) return
  await gitAction.run(
    () =>
      apiGitCancelDeploymentJob(activeCell.value, current.teamId, current.name, job.deploymentId),
    {
      success: (result) =>
        result.outcome === 'CANCELED' ? 'Deployment canceled' : 'Cancellation requested',
    }
  )
  // refresh even after a rejection: a typed 409 means the job already
  // reached a terminal state and the local view is stale
  await git.refresh()
}

const metricsPath = computed(() => worker.value && activeCell.value ? '/api/v1/cells/' + encodeURIComponent(activeCell.value)
  + '/teams/' + encodeURIComponent(worker.value.teamId) + '/workers/' + encodeURIComponent(worker.value.name) + '/metrics' : '')
const { data: workerMetrics, error: metricsError } = useLazyAsyncData(
  () => 'worker-metrics:' + metricsPath.value,
  () => metricsPath.value ? consoleApi<MetricsInfo>(metricsPath.value) : Promise.resolve(null)
)
const metricsUnavailable = computed(() => Boolean(metricsError.value))
const errRate = computed(() => {
  const m = workerMetrics.value
  if (!m || !m.requests) return null
  return ((m.errors / m.requests) * 100).toFixed(2) + '%'
})
</script>

<template>
  <UiSkeletonPage v-if="pending && !detail"/>
  <div v-else-if="worker" style="display: flex; flex-direction: column; gap: 16px">

    <div style="display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px">
      <UiMetricCard label="Requests" hint="24h"><template #value><template v-if="metricsUnavailable">—</template><UiNum v-else :value="workerMetrics?.requests ?? 0" /></template><UiMetricFoot>{{ metricsUnavailable ? 'metrics unavailable' : 'this worker' }}</UiMetricFoot></UiMetricCard>
      <UiMetricCard label="Errors" hint="24h"><template #value><template v-if="metricsUnavailable">—</template><UiNum v-else :value="workerMetrics?.errors ?? 0" /></template><UiMetricFoot>{{ metricsUnavailable ? 'metrics unavailable' : errRate ?? 'no traffic yet' }}</UiMetricFoot></UiMetricCard>
      <UiMetricCard label="p50 / p99" hint="24h"><template #value><template v-if="metricsUnavailable">—</template><template v-else><UiNum :value="workerMetrics?.latency.p50" kind="duration" /> / <UiNum :value="workerMetrics?.latency.p99" kind="duration" /></template></template><UiMetricFoot>{{ metricsUnavailable ? 'metrics unavailable' : 'worker wall time' }}</UiMetricFoot></UiMetricCard>
      <UiMetricCard label="Versions"><template #value>{{ detail?.versions.length ?? 0 }}</template><UiMetricFoot>{{ worker.activeVersionId ? `active ${worker.activeVersionId.slice(0, 24)}` : 'none active' }}</UiMetricFoot></UiMetricCard>
    </div>

    <div style="display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 12px">
      <section class="card" style="padding: 16px">
        <div class="ch-h"><span class="t">Configuration</span></div>
        <div style="display: flex; flex-direction: column; gap: 8px; font-size: 13px">
          <div style="display: flex; justify-content: space-between"><span class="muted">Entrypoint</span><span class="mono">{{ worker.entrypoint }}</span></div>
          <div style="display: flex; justify-content: space-between"><span class="muted">Compatibility date</span><span class="mono">{{ worker.compatibilityDate }}</span></div>
          <div style="display: flex; justify-content: space-between"><span class="muted">Vars</span><span class="num">{{ detail?.vars.length ?? 0 }}</span></div>
          <div style="display: flex; justify-content: space-between"><span class="muted">Secrets</span><span class="num">{{ detail?.secretKeys.length ?? 0 }}</span></div>
          <div style="display: flex; justify-content: space-between"><span class="muted">Cache</span><span>{{ detail?.cache?.enabled ? 'enabled' : 'off' }}</span></div>
          <div style="display: flex; justify-content: space-between"><span class="muted">Team</span><span class="mono">{{ worker.teamId }}</span></div>
        </div>
      </section>
      <section class="card" style="padding: 16px">
        <div class="ch-h"><span class="t">Hostnames</span><NuxtLink :to="workerPath(worker, '/domains')" class="muted" style="font-size: 12.5px">manage →</NuxtLink></div>
        <div v-if="(detail?.hostnames.length ?? 0) === 0" class="muted" style="font-size: 13px">No hostnames — the worker is unreachable from the ingress.</div>
        <div v-for="h in detail?.hostnames ?? []" :key="h.hostname" style="display: flex; justify-content: space-between; align-items: center; font-size: 13px; padding: 4px 0">
          <span class="mono" style="display: flex; align-items: center; gap: 6px; min-width: 0">
            <span v-if="!isRoutedHostname(h)">{{ h.hostname }}</span>
            <a v-else :href="workerUrl(h.hostname)" target="_blank" rel="noopener" style="color: inherit">{{ h.hostname }}</a>
            <UiIconButton v-if="isRoutedHostname(h)" icon="copy" :size="12" :label="`Copy ${h.hostname} URL`" style="width: 22px; height: 22px" @click="copy(workerUrl(h.hostname))" />
          </span>
          <UiBadge :tone="h.routeEnabled === false ? 'neu' : hostnameTone(h.status)" dot>{{ h.routeEnabled === false ? 'DISABLED' : h.status }}</UiBadge>
        </div>
      </section>
    </div>

    <section class="card" style="padding: 16px">
      <div class="ch-h"><span class="t">GitHub deployment</span><NuxtLink :to="workerPath(worker, '/settings')" class="muted" style="font-size: 12.5px">manage →</NuxtLink></div>
      <UiSkeleton v-if="git.pending.value && !git.latestJob.value" :lines="2" />
      <GitDeploymentSummary
        v-else
        :job="git.latestJob.value"
        :unavailable="gitUnavailable"
        :error="git.error.value"
        :pending="gitAction.pending.value"
        @cancel="cancelGitJob"
      />
      <div
        v-if="gitAction.error.value"
        role="alert"
        style="margin-top: 8px; color: var(--err); font-size: 12.5px"
      >
        {{ gitAction.error.value }}
        <span
          v-if="gitAction.errorDetail.value?.code"
          class="mono dim"
          style="margin-left: 6px; font-size: 11px"
        >
          {{ gitAction.errorDetail.value.code }}
        </span>
      </div>
    </section>

    <WorkerRelatedContainers :cell="activeCell" :team="worker.teamId" :name="worker.name" :worker-id="worker.workerId" />
    <WorkerDependencies :cell="activeCell" :team="worker.teamId" :name="worker.name" :version="worker.activeVersionId" />
    <WorkerTrafficSeries :cell="activeCell" :team="worker.teamId" :worker="worker.name" />

  </div>
</template>
