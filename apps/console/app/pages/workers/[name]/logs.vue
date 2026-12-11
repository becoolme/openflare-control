<script setup lang="ts">
definePageMeta({
  nav: 'Workers',
  crumbs: (r) => [
    { label: 'workers', to: '/workers' },
    {
      label: decodeURIComponent(String(r.params.name ?? '')),
      to: `/workers/${encodeURIComponent(String(r.params.name))}?team=${encodeURIComponent(String(r.query.team ?? ''))}`,
    },
    { label: 'logs' },
  ],
})
const route = useRoute()
const name = computed(() => String((route.params as { name?: string }).name))
const { detail, refresh } = useWorkerDetail(name)
onMounted(() => void refresh())
const workerId = computed(() => detail.value?.worker.workerId ?? '')
</script>

<template>
  <section style="display:flex;flex-direction:column;gap:14px">
    <div style="display:flex;justify-content:flex-end"><UiButton v-if="workerId" variant="secondary" size="sm" :to="`/observability/logs?workers=${encodeURIComponent(workerId)}`">Open in Observability</UiButton></div>
    <ObservabilityLogsExplorer v-if="workerId" :locked-worker-id="workerId" />
    <UiSkeleton v-else width="100%" height="240px" />
  </section>
</template>
