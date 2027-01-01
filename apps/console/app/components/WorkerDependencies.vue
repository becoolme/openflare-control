<script setup lang="ts">
import { useI18n } from '~/composables/useI18n'
import { workerPath } from '~/utils/workerPath'

const props = defineProps<{ cell: string; team: string; name: string; version: string | null }>()
const { t } = useI18n()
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
function kindLabel(kind: Dependency['kind']) {
  if (kind === 'SERVICE') return t('workerDependencies.kind.service')
  if (kind === 'DO') return t('workerDependencies.kind.durableObject')
  return t('workerDependencies.kind.workflow')
}
</script>
<template>
  <section class="card pnl" :aria-label="t('workerDependencies.aria')">
    <header class="pnl-h"
      ><h3 class="pnl-t">{{ t('workerDependencies.title') }}</h3
      ><span class="pnl-sub">{{ t('workerDependencies.subtitle') }}</span>
      <div class="pnl-acts"
        ><UiButton size="sm" :disabled="status === 'pending'" @click="refresh()"
          ><UiIcon name="redo" :size="12" />{{ t('common.refresh') }}</UiButton
        ></div
      ></header
    >
    <UiSkeleton
      v-if="!data && (status === 'pending' || status === 'idle')"
      :lines="3"
      :label="t('workerDependencies.loading')"
    />
    <p v-else-if="error" role="alert">{{ error.message }}</p>
    <p v-else-if="!data?.dependencies.length" class="pnl-empty">{{
      t('workerDependencies.empty')
    }}</p>
    <div v-else class="dep-scroll"
      ><table class="tbl"
        ><thead
          ><tr
            ><th>{{ t('workerDependencies.relationship') }}</th
            ><th>{{ t('secretReferences.worker') }}</th
            ><th>{{ t('workerDependencies.type') }}</th
            ><th>{{ t('workerDependencies.binding') }}</th
            ><th>{{ t('workerDependencies.entrypointClass') }}</th></tr
          ></thead
        >
        <tbody
          ><tr
            v-for="d in data.dependencies"
            :key="JSON.stringify([d.direction, d.workerId, d.kind, d.binding])"
          >
            <td>{{
              d.direction === 'inbound'
                ? t('workerDependencies.referencedBy')
                : t('workerDependencies.references')
            }}</td>
            <td
              ><NuxtLink :to="workerPath(d)">{{ d.name }}</NuxtLink>
              <UiBadge v-if="d.status !== 'ACTIVE'" tone="warn" dot>{{ d.status }}</UiBadge></td
            ><td>{{ kindLabel(d.kind) }}</td> <td class="mono">{{ d.binding }}</td><td>{{
              d.entrypoint || t('workerDependencies.defaultEntrypoint')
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
