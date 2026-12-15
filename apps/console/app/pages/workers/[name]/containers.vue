<script setup lang="ts">
import { paramText } from '~/utils/routeParam'
import { declaredContainerClasses, workerContainersPath } from '~/utils/containers'

/** Containers tab: the container classes this worker's active version
 *  declares with `[[containers]]`. `?class=` picks one when there are several. */
definePageMeta({
  nav: 'Workers',
  crumbs: (r) => [{ label: 'workers', to: '/workers' }, { label: paramText(r.params.name), dynamic: true, to: `/workers/${encodeURIComponent(String(r.params.name))}?team=${encodeURIComponent(String(r.query.team ?? ''))}` }, { label: 'containers' }],
})
const route = useRoute()
const name = computed(() => String((route.params as { name?: string }).name))
const { detail, pending } = useWorkerDetail(name)
const { activeCell } = useCellSelection()
const { has } = useCellCapabilities()

const worker = computed(() => detail.value?.worker ?? null)
const classes = computed(() => declaredContainerClasses(detail.value))
const selected = computed(() => {
  const wanted = typeof route.query.class === 'string' ? route.query.class : ''
  return classes.value.includes(wanted) ? wanted : (classes.value[0] ?? '')
})
</script>

<template>
  <div style="display: flex; flex-direction: column; gap: 16px" data-worker-containers>
    <UiSkeletonPage v-if="pending && !detail" label="Loading containers…" />
    <section v-else-if="!has('containers')" class="card" style="padding: 16px 18px" role="status">
      <div style="font-weight: 600">Containers are not enabled on this cell</div>
      <p class="muted" style="margin: 6px 0 0; font-size: 13px">Cell <span class="mono">{{ activeCell || '—' }}</span> does not report the containers capability, so container classes declared by this worker do not run here.</p>
    </section>
    <section v-else-if="!classes.length" class="card" style="padding: 16px 18px" role="status" data-no-containers>
      <div style="font-weight: 600">No containers declared</div>
      <p class="muted" style="margin: 6px 0 0; font-size: 13px">The active version of this worker declares no container classes. Add a <code>[[containers]]</code> block to its wrangler config and deploy it.</p>
    </section>
    <template v-else-if="worker">
      <div v-if="classes.length > 1" style="display: flex; gap: 6px; flex-wrap: wrap" role="group" aria-label="Container class">
        <UiButton
          v-for="cls in classes"
          :key="cls"
          size="sm"
          :variant="cls === selected ? 'primary' : 'secondary'"
          :to="workerContainersPath(worker, cls)"
          :aria-current="cls === selected ? 'true' : undefined"
          :data-class-link="cls"
        ><span class="mono">{{ cls }}</span></UiButton>
      </div>
      <WorkerContainerClass :key="selected" :cell="activeCell" :class-name="selected" :worker-id="worker.workerId" />
    </template>
  </div>
</template>
