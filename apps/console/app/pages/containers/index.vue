<script setup lang="ts">
import { ConsoleApiError } from '../../composables/useConsoleApi'
import { workerPath } from '~/utils/workerPath'
import { containerInstanceLabel, containerPath, splitContainerImage } from '~/utils/containers'
import {
  containerStatusTone,
  isInternal,
  normalizeStandaloneRow,
  isStandaloneRow,
  standalonePath,
  type ContainerListRow,
  type StandaloneContainerRow,
  type WorkerContainerRow,
} from '~/utils/standaloneContainers'
definePageMeta({
  nav: 'Containers',
  crumbs: () => [{ label: 'workers', to: '/workers' }, { label: 'containers' }],
})

const route = useRoute()
const router = useRouter()
const { activeCell } = useCellSelection()
const { has } = useCellCapabilities()
const standaloneSupported = computed(() => has('standaloneContainers'))

const { data, pending, error } = useLazyAsyncData(
  () => `containers:${activeCell.value}`,
  async () => {
    if (!activeCell.value) return { containers: [] as ContainerListRow[], supported: true }
    try {
      const res = await consoleApi<{ containers: ContainerListRow[] }>(
        `/api/v1/cells/${encodeURIComponent(activeCell.value)}/containers`
      )
      return { containers: (res.containers ?? []).map(normalizeStandaloneRow), supported: true }
    } catch (e) {
      // The control plane predates Containers: say so instead of failing.
      if (e instanceof ConsoleApiError && (e.status === 404 || e.status === 501)) {
        return { containers: [] as ContainerListRow[], supported: false }
      }
      throw e
    }
  },
  { watch: [activeCell] }
)

const containers = computed(() => data.value?.containers ?? [])
const supported = computed(() => data.value?.supported !== false)
const workerRows = computed(() => containers.value.filter((c): c is WorkerContainerRow => !isStandaloneRow(c)))
const standaloneRows = computed(() => containers.value.filter(isStandaloneRow))

type KindFilter = 'all' | 'worker' | 'standalone'
const kind = ref<KindFilter>(
  route.query.kind === 'worker' || route.query.kind === 'standalone' ? route.query.kind : 'all'
)
const project = ref(typeof route.query.project === 'string' ? route.query.project : '')
watch([kind, project], ([k, p]) => {
  const query = { ...route.query, kind: k === 'all' ? undefined : k, project: p || undefined }
  void router.replace({ query })
})
const projects = computed(() =>
  [...new Set(containers.value.map((c) => c.projectName).filter((p): p is string => !!p))].sort()
)

const query = ref('')
function searchable(c: ContainerListRow): string[] {
  if (isStandaloneRow(c)) return [c.name, c.image, c.workerName ?? '', ...c.hostnames]
  return [c.className, c.workerName, c.image ?? '', ...c.namedImages.map((i) => i.image)]
}
const filtered = computed(() => {
  const q = query.value.trim().toLowerCase()
  return containers.value.filter((c) => {
    if (kind.value === 'worker' && isStandaloneRow(c)) return false
    if (kind.value === 'standalone' && !isStandaloneRow(c)) return false
    if (project.value && c.projectName !== project.value) return false
    return !q || searchable(c).some((v) => v.toLowerCase().includes(q))
  })
})

const totalInstances = computed(() => {
  if (!supported.value || workerRows.value.length === 0) return null
  let sum = 0
  for (const c of workerRows.value) {
    if (c.instances == null) return null
    sum += c.instances
  }
  return sum
})
const runningStandalone = computed(
  () => standaloneRows.value.filter((c) => containerStatusTone(c.status) === 'ok').length
)

const rowKey = (c: ContainerListRow) =>
  isStandaloneRow(c) ? `standalone:${c.teamId}:${c.name}` : `${c.workerId}:${c.className}`
const rowName = (c: ContainerListRow) => (isStandaloneRow(c) ? c.name : c.className)
const rowLink = (c: ContainerListRow) => (isStandaloneRow(c) ? standalonePath(c) : containerPath(c))
const rowImage = (c: ContainerListRow) => (isStandaloneRow(c) ? c.image : c.image)
const rowWorker = (c: ContainerListRow) =>
  isStandaloneRow(c)
    ? c.workerName ? { name: c.workerName, to: workerPath({ teamId: c.teamId, name: c.workerName }) } : null
    : { name: c.workerName, to: workerPath({ teamId: c.teamId, name: c.workerName }) }

function updatedLabel(iso: string | null | undefined): string {
  if (!iso) return '—'
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString()
}

const instanceLabel = containerInstanceLabel
const splitImage = splitContainerImage
const standaloneOnly = (c: ContainerListRow): StandaloneContainerRow => c as StandaloneContainerRow
const workerOnly = (c: ContainerListRow): WorkerContainerRow => c as WorkerContainerRow
</script>

<template>
  <div class="wrap pg-containers-list" style="display: flex; flex-direction: column; gap: 20px">
    <div style="display: flex; align-items: flex-end; justify-content: space-between; gap: 16px">
      <div>
        <div class="gl" style="margin-bottom: 6px">Compute</div>
        <h1 style="margin: 0; font-size: 26px; font-weight: 600; letter-spacing: -0.03em">Containers</h1>
        <p class="muted" style="margin: 6px 0 0; font-size: 13.5px">
          Standalone containers run an image as a long-lived service. Worker containers are attached
          to Durable Object classes and declared with <code>[[containers]]</code> in wrangler config.
        </p>
      </div>
      <div style="display: flex; gap: 8px">
        <UiButton v-if="standaloneSupported" variant="secondary" to="/containers/registry-credentials"><UiIcon name="lock" />Registry credentials</UiButton>
        <UiButton v-if="standaloneSupported" variant="primary" to="/containers/new"><UiIcon name="plus" />New container</UiButton>
        <UiButton v-else variant="secondary" to="/workers" title="This cell does not run standalone containers"><UiIcon name="plus" />Deploy via a worker</UiButton>
      </div>
    </div>

    <div style="display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px">
      <UiMetricCard label="Containers"><template #value>{{ supported ? containers.length : '—' }}</template><UiMetricFoot>{{ supported ? `${standaloneRows.length} standalone · ${workerRows.length} worker` : activeCell || 'no cell selected' }}</UiMetricFoot></UiMetricCard>
      <UiMetricCard label="Standalone running"><template #value>{{ supported && standaloneRows.length ? runningStandalone : '—' }}</template><UiMetricFoot>{{ standaloneRows.length ? `of ${standaloneRows.length} standalone` : 'none deployed' }}</UiMetricFoot></UiMetricCard>
      <UiMetricCard label="Worker instances"><template #value>{{ totalInstances ?? '—' }}</template><UiMetricFoot>{{ totalInstances == null ? 'not reported yet' : 'reported by the runtime' }}</UiMetricFoot></UiMetricCard>
    </div>

    <section v-if="!supported" class="card" style="padding: 16px 18px" role="status">
      <div style="font-weight: 600">This control plane does not expose containers yet</div>
      <p class="muted" style="margin: 6px 0 0; font-size: 13px">
        The runtime supports Workers Containers, but the plane has no endpoint that lists them.
        Declarations will appear here once the plane is updated.
      </p>
    </section>

    <section v-else class="card" style="padding: 0">
      <div style="display: flex; gap: 10px; align-items: center; padding: 12px 14px; border-bottom: 1px solid var(--b1); flex-wrap: wrap">
        <UiSegmented aria-label="Container kind">
          <UiSegment :pressed="kind === 'all'" @click="kind = 'all'">All</UiSegment>
          <UiSegment :pressed="kind === 'worker'" @click="kind = 'worker'">Worker</UiSegment>
          <UiSegment :pressed="kind === 'standalone'" @click="kind = 'standalone'">Standalone</UiSegment>
        </UiSegmented>
        <UiSelect v-model="project" aria-label="Project" style="min-width: 160px">
          <option value="">All projects</option>
          <option v-for="p in projects" :key="p" :value="p">{{ p }}</option>
        </UiSelect>
        <div class="inp" style="width: 280px; display: flex; align-items: center; gap: 8px; padding: 0 10px">
          <UiIcon name="search" />
          <input v-model="query" type="search" placeholder="Filter by name, worker or image…" aria-label="Filter containers" style="background: none; border: none; outline: none; color: inherit; font: inherit; width: 100%; padding: 7px 0" />
        </div>
        <div style="flex: 1"></div>
        <span class="muted" style="font-size: 12.5px">{{ filtered.length }} of {{ containers.length }}</span>
      </div>
      <table class="tbl">
        <thead><tr><th>Name</th><th>Kind</th><th>Image</th><th>Status</th><th>Domains</th><th>Worker</th><th>Updated</th></tr></thead>
        <tbody>
          <UiSkeletonRows v-if="pending && !data" :cols="7" label="Loading containers…" />
          <tr v-else-if="error"><td colspan="7" style="padding: 18px; color: var(--err)">{{ error.message }}</td></tr>
          <tr v-else-if="containers.length === 0"><td colspan="7" class="muted" style="padding: 18px">No containers declared. <template v-if="standaloneSupported"><NuxtLink to="/containers/new">Create a standalone container</NuxtLink>, or add</template><template v-else>Add</template> a <code>[[containers]]</code> block to a worker and deploy it.</td></tr>
          <tr v-for="c in filtered" :key="rowKey(c)" :data-container="isStandaloneRow(c) ? undefined : rowKey(c)" :data-standalone="isStandaloneRow(c) ? c.name : undefined">
            <td>
              <NuxtLink class="nm" :to="rowLink(c)">{{ rowName(c) }}</NuxtLink>
              <div v-if="c.projectName" class="sm">{{ c.projectName }}<template v-if="c.environmentName"> / {{ c.environmentName }}</template></div>
            </td>
            <td>
              <UiBadge v-if="isStandaloneRow(c)" tone="vio">Standalone</UiBadge>
              <UiBadge v-else tone="neu" title="Deployed by the worker via wrangler [[containers]]">Worker</UiBadge>
              <div v-if="!isStandaloneRow(c)" class="sm">via wrangler <code>[[containers]]</code></div>
            </td>
            <td>
              <template v-if="rowImage(c)">
                <div class="nm" style="overflow-wrap: anywhere">{{ splitImage(rowImage(c)!).name }}</div>
                <div v-if="splitImage(rowImage(c)!).digest" class="sm">sha256:{{ splitImage(rowImage(c)!).digest }}…</div>
              </template>
              <template v-else>
                <div class="nm">{{ workerOnly(c).namedImages.length }} named image{{ workerOnly(c).namedImages.length === 1 ? '' : 's' }}</div>
                <div class="sm" style="overflow-wrap: anywhere">{{ workerOnly(c).namedImages.map((i) => i.name).join(', ') || 'none' }}</div>
              </template>
              <div v-if="!isStandaloneRow(c)" class="sm">{{ workerOnly(c).schedulingPolicy === 'durable_object' ? 'per object' : instanceLabel(workerOnly(c).instance) }}</div>
            </td>
            <td>
              <UiBadge v-if="isStandaloneRow(c)" :tone="containerStatusTone(c.status)" dot>{{ c.status }}</UiBadge>
              <span v-else class="num">{{ workerOnly(c).instances ?? '—' }} <span class="dim">/ {{ workerOnly(c).maxInstances ?? '—' }} max</span></span>
            </td>
            <td>
              <template v-if="isStandaloneRow(c)">
                <UiBadge v-if="isInternal(c.hostnames)" tone="neu">Internal</UiBadge>
                <div v-for="host in standaloneOnly(c).hostnames" v-else :key="host" class="mono sm" style="overflow-wrap: anywhere">{{ host }}</div>
              </template>
              <span v-else class="dim">via worker</span>
            </td>
            <td>
              <template v-if="rowWorker(c)">
                <NuxtLink class="wk" :to="rowWorker(c)!.to">{{ rowWorker(c)!.name }}</NuxtLink>
                <div class="sm">{{ c.teamId }}</div>
              </template>
              <span v-else class="dim">—</span>
            </td>
            <td class="sm">{{ updatedLabel(c.updatedAt) }}</td>
          </tr>
          <tr v-if="!pending && !error && containers.length > 0 && filtered.length === 0"><td colspan="7" class="muted" style="padding: 18px">No containers match these filters.</td></tr>
        </tbody>
      </table>
      <div style="padding: 10px 14px; border-top: 1px solid var(--b1); font-size: 12.5px" class="muted">
        {{ filtered.length }} container{{ filtered.length === 1 ? '' : 's' }}
      </div>
    </section>
  </div>
</template>
