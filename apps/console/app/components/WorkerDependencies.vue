<script setup lang="ts">
import { workerPath } from '~/utils/workerPath'
const props = defineProps<{ cell: string; team: string; name: string; version: string | null }>()
interface Dependency {
  direction: 'inbound' | 'outbound'
  workerId: string
  name: string
  teamId: string
  status: string
  kind: 'SERVICE' | 'DO' | 'WORKFLOW'
  binding: string
  entrypoint: string | null
  versionId: string | null
}
const path = computed(
  () =>
    '/api/v1/cells/' +
    encodeURIComponent(props.cell) +
    '/teams/' +
    encodeURIComponent(props.team) +
    '/workers/' +
    encodeURIComponent(props.name) +
    '/dependencies'
)
const { data, error, status, refresh } = useLazyAsyncData(
  () => path.value,
  () => consoleApi<{ dependencies: Dependency[] }>(path.value),
  { server: false, watch: [() => props.version] }
)
const kinds = { SERVICE: 'Service', DO: 'Durable Object', WORKFLOW: 'Workflow' }
</script>
<template>
  <section class="card pnl" aria-label="Worker dependencies">
    <header class="pnl-h"
      ><h3 class="pnl-t">Worker dependencies</h3
      ><span class="pnl-sub">Cross-Worker bindings in both directions</span>
      <div class="pnl-acts"
        ><UiButton size="sm" :disabled="status === 'pending'" @click="refresh()"
          ><UiIcon name="redo" :size="12" />Refresh</UiButton
        ></div
      ></header
    >
    <UiSkeleton
      v-if="!data && (status === 'pending' || status === 'idle')"
      :lines="3"
      label="Loading dependencies…"
    />
    <p v-else-if="error" role="alert">{{ error.message }}</p>
    <p v-else-if="!data?.dependencies.length" class="pnl-empty"
      >No cross-Worker references. References appear when service, Durable Object or workflow
      bindings to other workers are configured.</p
    >
    <div v-else class="dep-scroll"
      ><table class="tbl"
        ><thead
          ><tr
            ><th>Relationship</th><th>Worker</th><th>Type</th><th>Binding</th
            ><th>Entrypoint / class</th></tr
          ></thead
        >
        <tbody
          ><tr
            v-for="d in data.dependencies"
            :key="JSON.stringify([d.direction, d.workerId, d.kind, d.binding])"
          >
            <td>{{ d.direction === 'inbound' ? 'Referenced by' : 'References' }}</td>
            <td
              ><NuxtLink :to="workerPath(d)">{{ d.name }}</NuxtLink>
              <UiBadge v-if="d.status !== 'ACTIVE'" tone="warn" dot>{{ d.status }}</UiBadge></td
            ><td>{{ kinds[d.kind] }}</td> <td class="mono">{{ d.binding }}</td><td>{{
              d.entrypoint || 'default'
            }}</td>
          </tr></tbody
        ></table
      ></div
    >
  </section>
</template>
<style scoped>
.dep-scroll {
  overflow-x: auto;
}
</style>
