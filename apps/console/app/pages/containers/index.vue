<script setup lang="ts">
import { ConsoleApiError } from '../../composables/useConsoleApi'
import { workerPath } from '~/utils/workerPath'
definePageMeta({
  nav: 'Containers',
  crumbs: () => [{ label: 'workers', to: '/workers' }, { label: 'containers' }],
})

interface ContainerRow {
  className: string
  workerId: string
  workerName: string
  teamId: string
  versionId: string
  schedulingPolicy: 'default' | 'durable_object'
  /** Digest-pinned image reference, e.g. registry/app@sha256:… (default policy). */
  image: string | null
  /** Per-instance images selected by the Durable Object (durable_object policy). */
  namedImages: { name: string; image: string }[]
  instance: { vcpuMicros: number; memoryMib: number; diskMb: number } | null
  /** Concurrency ceiling; null when the version leaves it to the runtime. */
  maxInstances: number | null
  /** Live instance count when the runtime reports it. */
  instances: number | null
}

const { activeCell } = useCellSelection()
const { data, pending, error } = await useAsyncData(
  () => `containers:${activeCell.value}`,
  async () => {
    if (!activeCell.value) return { containers: [] as ContainerRow[], supported: true }
    try {
      const res = await consoleApi<{ containers: ContainerRow[] }>(
        `/api/v1/cells/${encodeURIComponent(activeCell.value)}/containers`
      )
      return { containers: res.containers ?? [], supported: true }
    } catch (e) {
      // The control plane predates Containers: say so instead of failing.
      if (e instanceof ConsoleApiError && (e.status === 404 || e.status === 501)) {
        return { containers: [] as ContainerRow[], supported: false }
      }
      throw e
    }
  },
  { watch: [activeCell] }
)

const containers = computed(() => data.value?.containers ?? [])
const supported = computed(() => data.value?.supported !== false)

const query = ref('')
const filtered = computed(() => {
  const q = query.value.trim().toLowerCase()
  if (!q) return containers.value
  return containers.value.filter((c) =>
    [c.className, c.workerName, c.image ?? '', ...c.namedImages.map((i) => i.image)].some((v) =>
      v.toLowerCase().includes(q)
    )
  )
})

const totalInstances = computed(() => {
  if (!supported.value || containers.value.length === 0) return null
  let sum = 0
  for (const c of containers.value) {
    if (c.instances == null) return null
    sum += c.instances
  }
  return sum
})
const totalCeiling = computed(() => {
  if (containers.value.some((c) => c.maxInstances == null)) return null
  return containers.value.reduce((n, c) => n + (c.maxInstances ?? 0), 0)
})

/** `{vcpuMicros:1e6, memoryMib:4096, diskMb:8000}` → "1 vCPU · 4 GiB · 8 GB". */
const instanceLabel = (i: ContainerRow['instance']) => {
  if (!i) return 'default'
  const vcpu = +(i.vcpuMicros / 1_000_000).toFixed(4)
  const mem = i.memoryMib % 1024 === 0 ? `${i.memoryMib / 1024} GiB` : `${i.memoryMib} MiB`
  const disk = i.diskMb % 1000 === 0 ? `${i.diskMb / 1000} GB` : `${i.diskMb} MB`
  return `${vcpu} vCPU · ${mem} · ${disk}`
}

/** `registry/app@sha256:abcdef…` → name plus a short digest. */
const splitImage = (ref: string) => {
  const at = ref.lastIndexOf('@')
  if (at < 0) return { name: ref, digest: '' }
  return { name: ref.slice(0, at), digest: ref.slice(at + 1).replace(/^sha256:/, '').slice(0, 12) }
}
</script>

<template>
  <div class="wrap pg-containers-list" style="display: flex; flex-direction: column; gap: 20px">
    <div style="display: flex; align-items: flex-end; justify-content: space-between; gap: 16px">
      <div>
        <div class="gl" style="margin-bottom: 6px">Compute</div>
        <h1 style="margin: 0; font-size: 26px; font-weight: 600; letter-spacing: -0.03em">Containers</h1>
        <p class="muted" style="margin: 6px 0 0; font-size: 13.5px">
          Digest-pinned images attached to SQLite Durable Object classes. Declare them with
          <code>[[containers]]</code> in the worker's wrangler config.
        </p>
      </div>
      <NuxtLink to="/workers"><UiButton variant="primary"><UiIcon name="plus" />Deploy via a worker</UiButton></NuxtLink>
    </div>

    <div style="display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px">
      <UiMetricCard label="Container classes"><template #value>{{ supported ? containers.length : '—' }}</template><UiMetricFoot>{{ activeCell || 'no cell selected' }}</UiMetricFoot></UiMetricCard>
      <UiMetricCard label="Running instances"><template #value>{{ totalInstances ?? '—' }}</template><UiMetricFoot>{{ totalInstances == null ? 'not reported yet' : 'reported by the runtime' }}</UiMetricFoot></UiMetricCard>
      <UiMetricCard label="Instance ceiling"><template #value>{{ supported ? (totalCeiling ?? '—') : '—' }}</template><UiMetricFoot>{{ totalCeiling == null && supported && containers.length ? 'some classes are unbounded' : 'sum of maxInstances' }}</UiMetricFoot></UiMetricCard>
    </div>

    <section v-if="!supported" class="card" style="padding: 16px 18px" role="status">
      <div style="font-weight: 600">This control plane does not expose containers yet</div>
      <p class="muted" style="margin: 6px 0 0; font-size: 13px">
        The runtime supports Workers Containers, but the plane has no endpoint that lists them.
        Declarations will appear here once the plane is updated.
      </p>
    </section>

    <section v-else class="card" style="padding: 0">
      <div style="display: flex; gap: 10px; align-items: center; padding: 12px 14px; border-bottom: 1px solid var(--b1)">
        <div class="inp" style="width: 280px; display: flex; align-items: center; gap: 8px; padding: 0 10px">
          <UiIcon name="search" />
          <input v-model="query" type="search" placeholder="Filter by class, worker or image…" aria-label="Filter containers" style="background: none; border: none; outline: none; color: inherit; font: inherit; width: 100%; padding: 7px 0" />
        </div>
        <div style="flex: 1"></div>
        <span class="muted" style="font-size: 12.5px">{{ filtered.length }} of {{ containers.length }}</span>
      </div>
      <table class="tbl">
        <thead><tr><th>Class</th><th>Worker</th><th>Image</th><th>Instance type</th><th style="text-align: right">Instances</th><th style="text-align: right">Max</th></tr></thead>
        <tbody>
          <tr v-if="pending && !data"><td colspan="6" class="muted" style="padding: 18px">Loading containers…</td></tr>
          <tr v-else-if="error"><td colspan="6" style="padding: 18px; color: var(--err)">{{ error.message }}</td></tr>
          <tr v-else-if="containers.length === 0"><td colspan="6" class="muted" style="padding: 18px">No containers declared. Add a <code>[[containers]]</code> block to a worker and deploy it.</td></tr>
          <tr v-for="c in filtered" :key="c.workerId + ':' + c.className" :data-container="c.workerId + ':' + c.className">
            <td><div class="nm">{{ c.className }}</div></td>
            <td>
              <NuxtLink class="wk" :to="workerPath({ teamId: c.teamId, name: c.workerName })">{{ c.workerName }}</NuxtLink>
              <div class="sm">{{ c.teamId }}</div>
            </td>
            <td>
              <template v-if="c.image">
                <div class="nm" style="overflow-wrap: anywhere">{{ splitImage(c.image).name }}</div>
                <div v-if="splitImage(c.image).digest" class="sm">sha256:{{ splitImage(c.image).digest }}…</div>
              </template>
              <template v-else>
                <div class="nm">{{ c.namedImages.length }} named image{{ c.namedImages.length === 1 ? '' : 's' }}</div>
                <div class="sm" style="overflow-wrap: anywhere">{{ c.namedImages.map((i) => i.name).join(', ') || 'none' }}</div>
              </template>
            </td>
            <td><UiBadge tone="neu">{{ c.schedulingPolicy === 'durable_object' ? 'per object' : instanceLabel(c.instance) }}</UiBadge></td>
            <td class="num" style="text-align: right">{{ c.instances ?? '—' }}</td>
            <td class="num dim" style="text-align: right">{{ c.maxInstances ?? '—' }}</td>
          </tr>
        </tbody>
      </table>
      <div style="padding: 10px 14px; border-top: 1px solid var(--b1); font-size: 12.5px" class="muted">
        {{ filtered.length }} container class{{ filtered.length === 1 ? '' : 'es' }}
      </div>
    </section>
  </div>
</template>
