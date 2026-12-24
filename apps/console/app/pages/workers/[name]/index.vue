<script setup lang="ts">
import { formatSampleInterval, formatTime } from '~/utils/format'
import { paramText } from '~/utils/routeParam'
import { isRoutedHostname } from '~/utils/hostnames'
import { workerPath } from "~/utils/workerPath"
import { projectConsolePath } from '~/utils/projectConsolePath'
import { useI18n } from '~/composables/useI18n'
import { versionNameLabel } from '~/utils/versionLabel'
/** Real overview: live worker facts (versions, bindings, vars, hostnames)
 *  plus the worker's slice of the cell metrics. No demo charts — where a
 *  series backend does not exist yet, the console says so instead of
 *  drawing fake data. */
definePageMeta({
  nav: 'Workers',
  crumbs: (r) => [{ label: 'workers', to: '/workers' }, { label: paramText(r.params.name), dynamic: true }],
})
const route = useRoute()
const { t, locale } = useI18n()
const name = computed(() => String((route.params as { name?: string }).name))
const { detail, pending, refresh } = useWorkerDetail(name)
const { activeCell } = useCellSelection()
const { copy } = useCopy()
onMounted(() => void refresh())

const worker = computed(() => detail.value?.worker ?? null)
const activeVersionLabel = computed(() => {
  const id = worker.value?.activeVersionId
  if (!id) return t('overview.noneActive')
  const version = detail.value?.versions.find((item) => item.versionId === id)
  return version
    ? t('overview.active', {
        version: versionNameLabel({ ...version, isActive: false }, t, locale.value),
      })
    : t('overview.active', { version: id })
})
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
        result.outcome === 'CANCELED'
          ? t('workerSettings.deploymentCanceled')
          : t('workerSettings.cancellationRequested'),
    }
  )
  // refresh even after a rejection: a typed 409 means the job already
  // reached a terminal state and the local view is stale
  await git.refresh()
}

const metricsPath = computed(() => worker.value && activeCell.value ? '/api/v1/cells/' + encodeURIComponent(activeCell.value)
  + '/teams/' + encodeURIComponent(worker.value.teamId) + '/workers/' + encodeURIComponent(worker.value.name) + '/metrics' : '')
const {
  data: workerMetrics,
  pending: metricsPending,
  error: metricsError,
} = useLazyAsyncData(
  () => 'worker-metrics:' + metricsPath.value,
  () => metricsPath.value ? consoleApi<MetricsInfo>(metricsPath.value) : Promise.resolve(null)
)
const metricsUnavailable = computed(
  () => Boolean(metricsError.value) || (!metricsPending.value && !workerMetrics.value)
)
const metricsLoading = computed(() => metricsPending.value && !workerMetrics.value)
/** Runtime-source freshness label, as on the workers list header. */
const metricsFreshness = computed(() => {
  const m = workerMetrics.value
  if (!m?.sampledAt) return null
  const time = formatTime(m.sampledAt)
  return m.sampleIntervalMs
    ? t('workers.foot.asOfEvery', { time, interval: formatSampleInterval(m.sampleIntervalMs) })
    : t('workers.foot.asOf', { time })
})
function hostnameStatusLabel(h: { status?: string | null; routeEnabled?: boolean }) {
  if (h.routeEnabled === false) return t('domainStatus.DISABLED')
  const key = `domainStatus.${h.status ?? ''}`
  const translated = t(key)
  return translated === key ? (h.status ?? '') : translated
}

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
      <UiMetricCard :label="t('overview.requests')" :hint="t('workers.hint.24h')"><template #value><UiSkeleton v-if="metricsLoading" width="56px" height="22px" /><template v-else-if="metricsUnavailable">—</template><UiNum v-else :value="workerMetrics?.requests ?? 0" /></template><UiMetricFoot>{{ metricsUnavailable ? t('common.metricsUnavailable') : metricsLoading ? t('common.loading') : metricsFreshness ? `${t('overview.thisWorker')} · ${metricsFreshness}` : t('overview.thisWorker') }}</UiMetricFoot></UiMetricCard>
      <UiMetricCard :label="t('overview.errors')" :hint="t('workers.hint.24h')"><template #value><UiSkeleton v-if="metricsLoading" width="56px" height="22px" /><template v-else-if="metricsUnavailable">—</template><UiNum v-else :value="workerMetrics?.errors ?? 0" /></template><UiMetricFoot>{{ metricsUnavailable ? t('common.metricsUnavailable') : metricsLoading ? t('common.loading') : errRate ?? t('overview.noTraffic') }}</UiMetricFoot></UiMetricCard>
      <UiMetricCard :label="t('overview.latency')" :hint="t('workers.hint.24h')"><template #value><UiSkeleton v-if="metricsLoading" width="56px" height="22px" /><template v-else-if="metricsUnavailable">—</template><template v-else><UiNum :value="workerMetrics?.latency.p50" kind="duration" /> / <UiNum :value="workerMetrics?.latency.p99" kind="duration" /></template></template><UiMetricFoot>{{ metricsUnavailable ? t('common.metricsUnavailable') : metricsLoading ? t('common.loading') : metricsFreshness ? `${t('workers.foot.wallTime')} · ${metricsFreshness}` : t('workers.foot.wallTime') }}</UiMetricFoot></UiMetricCard>
      <UiMetricCard :label="t('overview.versions')"><template #value>{{ detail?.versions.length ?? 0 }}</template><UiMetricFoot>{{ activeVersionLabel }}</UiMetricFoot></UiMetricCard>
    </div>

    <div style="display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 12px">
      <section class="card" style="padding: 16px">
        <div class="ch-h"><span class="t">{{ t('overview.configuration') }}</span></div>
        <div style="display: flex; flex-direction: column; gap: 8px; font-size: 13px">
          <div class="kv-line"><span class="muted">{{ t('overview.entrypoint') }}</span><span class="mono">{{ worker.entrypoint }}</span></div>
          <div class="kv-line"><span class="muted">{{ t('overview.compatibilityDate') }}</span><span class="mono">{{ worker.compatibilityDate }}</span></div>
          <div class="kv-line"><span class="muted">{{ t('workerEnvironments.project') }}</span><NuxtLink v-if="worker.projectName" :to="projectConsolePath(worker.projectName, worker.teamId, worker.environmentName)" class="mono">{{ worker.projectName }} / {{ worker.environmentName ?? '—' }}</NuxtLink><span v-else class="dim">—</span></div>
          <div class="kv-line"><span class="muted">{{ t('overview.vars') }}</span><span class="num">{{ detail?.vars.length ?? 0 }}</span></div>
          <div class="kv-line"><span class="muted">{{ t('overview.secrets') }}</span><span class="num">{{ detail?.secretKeys.length ?? 0 }}</span></div>
          <div class="kv-line"><span class="muted">{{ t('overview.cache') }}</span><span>{{ detail?.cache?.enabled ? t('overview.enabled') : t('overview.off') }}</span></div>
          <div class="kv-line"><span class="muted">{{ t('overview.team') }}</span><span class="mono">{{ worker.teamId }}</span></div>
        </div>
      </section>
      <section class="card" style="padding: 16px">
        <div class="ch-h"><span class="t">{{ t('overview.hostnames') }}</span><NuxtLink :to="workerPath(worker, '/domains')" class="muted" style="font-size: 12.5px">{{ t('overview.manage') }}</NuxtLink></div>
        <div v-if="(detail?.hostnames.length ?? 0) === 0" class="muted" style="font-size: 13px">{{ t('overview.noHostnames') }}</div>
        <div v-for="h in detail?.hostnames ?? []" :key="h.hostname" style="display: flex; justify-content: space-between; align-items: center; gap: 8px; font-size: 13px; padding: 4px 0">
          <span class="mono" style="display: flex; align-items: center; gap: 6px; min-width: 0">
            <span v-if="!isRoutedHostname(h)" style="min-width: 0; overflow-wrap: anywhere">{{ h.hostname }}</span>
            <a v-else :href="workerUrl(h.hostname)" target="_blank" rel="noopener" style="color: inherit; min-width: 0; overflow-wrap: anywhere">{{ h.hostname }}</a>
            <UiIconButton v-if="isRoutedHostname(h)" icon="copy" :label="t('worker.hostnames.copyUrlAria', { hostname: h.hostname })" @click="copy(workerUrl(h.hostname))" />
          </span>
          <UiBadge :tone="h.routeEnabled === false ? 'neu' : hostnameTone(h.status)" dot>{{ hostnameStatusLabel(h) }}</UiBadge>
        </div>
      </section>
    </div>

    <WorkerLabels :worker="worker" @saved="refresh" />

    <section class="card" style="padding: 16px">
      <div class="ch-h"><span class="t">{{ t('overview.githubDeployment') }}</span><NuxtLink :to="workerPath(worker, '/settings')" class="muted" style="font-size: 12.5px">{{ t('overview.manage') }}</NuxtLink></div>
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
