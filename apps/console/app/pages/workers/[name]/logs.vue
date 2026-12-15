<script setup lang="ts">
/** This worker's logs: the Observability logs explorer locked to the worker,
 *  so the tab has the same Events/Invocations views, invocation drawer and
 *  field filters. Cron and traffic links deep-link into its filters through
 *  the query string (`q`, `level`, `kind`, `since`, `until`, ...). */
import { paramText } from '~/utils/routeParam'
import { useI18n } from '~/composables/useI18n'

definePageMeta({
  nav: 'Workers',
  crumbs: (r) => [
    { label: 'workers', to: '/workers' },
    {
      label: paramText(r.params.name), dynamic: true,
      to: `/workers/${encodeURIComponent(String(r.params.name))}?team=${encodeURIComponent(String(r.query.team ?? ''))}`,
    },
    { label: 'logs' },
  ],
})
const route = useRoute()
const router = useRouter()
const { t } = useI18n()
const name = computed(() => String((route.params as { name?: string }).name))
const { detail, refresh } = useWorkerDetail(name)

onMounted(() => void refresh())
const workerId = computed(() => detail.value?.worker.workerId ?? '')

/** Older links filtered on `outcome=`; the explorer expresses that as a
 *  where clause on the same column. */
watch(
  () => route.query.outcome,
  (outcome) => {
    if (typeof outcome !== 'string') return
    const query = { ...route.query }
    delete query.outcome
    if (outcome && !query.where) query.where = `outcome = ${outcome}`
    void router.replace({ path: route.path, query })
  },
  { immediate: true }
)

/** The same filters across all workers, starting from this one. */
const observabilityLink = computed(() => {
  const query: Record<string, string> = {}
  for (const [key, value] of Object.entries(route.query)) {
    if (key !== 'team' && key !== 'invocation' && typeof value === 'string') query[key] = value
  }
  query.workers = workerId.value
  return { path: '/observability/logs', query }
})
</script>

<template>
  <div class="worker-logs">
    <div v-if="workerId" class="worker-logs-actions">
      <UiButton variant="secondary" size="sm" :to="observabilityLink">{{
        t('logs.openInObservability')
      }}</UiButton>
    </div>
    <ObservabilityLogsExplorer v-if="workerId" :locked-worker-id="workerId" />
    <UiSkeleton v-else :lines="4" height="14px" />
  </div>
</template>

<style scoped>
.worker-logs {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.worker-logs-actions {
  display: flex;
  justify-content: flex-end;
}
</style>
