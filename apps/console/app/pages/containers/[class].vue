<script setup lang="ts">
import { ConsoleApiError } from '../../composables/useConsoleApi'
import { workerPath } from '~/utils/workerPath'
import { containerInstanceLabel, splitContainerImage, type ContainerInstanceType } from '~/utils/containers'

definePageMeta({
  nav: 'Containers',
  crumbs: (r) => [
    { label: 'workers', to: '/workers' },
    { label: 'containers', to: '/containers' },
    { label: decodeURIComponent(String(r.params.class ?? '')) },
  ],
})

interface Declaration {
  className: string
  schedulingPolicy: 'default' | 'durable_object'
  image: string | null
  registryCredential: boolean
  namedImages: { name: string; image: string; registryCredential: boolean }[]
  instance: ContainerInstanceType | null
  maxInstances: number | null
}
interface ContainerDetail {
  container: Declaration & {
    workerId: string
    workerName: string
    teamId: string
    versionId: string
    activatedVersionCreatedAt: string | null
    instances: number | null
  }
  durableObjectClass: { className: string; enableSql: boolean | null }
  history: {
    versionId: string
    status: string
    active: boolean
    createdAt: string | null
    container: Declaration | null
  }[]
}

const route = useRoute()
const { activeCell } = useCellSelection()
const className = computed(() => decodeURIComponent(String(route.params.class ?? '')))
const owner = computed(() => (typeof route.query.workerId === 'string' ? route.query.workerId : ''))
const { data, pending, error } = useLazyAsyncData(
  () => `container:${activeCell.value}:${className.value}:${owner.value}`,
  async () => {
    if (!activeCell.value) return { detail: null, problem: null as null | { status: number; message: string } }
    const cell = encodeURIComponent(activeCell.value)
    const name = encodeURIComponent(className.value)
    const filter = owner.value ? '?workerId=' + encodeURIComponent(owner.value) : ''
    try {
      const detail = await consoleApi<ContainerDetail>(`/api/v1/cells/${cell}/containers/${name}${filter}`)
      return { detail, problem: null }
    } catch (e) {
      // 404: not declared by an active version; 409: several workers declare it.
      if (e instanceof ConsoleApiError && (e.status === 404 || e.status === 409)) {
        return { detail: null, problem: { status: e.status, message: e.message } }
      }
      throw e
    }
  },
  { watch: [activeCell, className, owner] }
)
const detail = computed(() => data.value?.detail ?? null)
const problem = computed(() => data.value?.problem ?? null)
const c = computed(() => detail.value?.container ?? null)

const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : '—')
const imageSummary = (d: Declaration | null) => {
  if (!d) return 'not declared'
  if (d.image) {
    const { name, digest } = splitContainerImage(d.image)
    return digest ? `${name} · sha256:${digest}…` : name
  }
  return `${d.namedImages.length} named image${d.namedImages.length === 1 ? '' : 's'}`
}
</script>

<template>
  <div class="wrap pg-container" style="display: flex; flex-direction: column; gap: 20px">
    <div style="display: flex; align-items: flex-end; justify-content: space-between; gap: 16px">
      <div style="min-width: 0">
        <div class="gl" style="margin-bottom: 6px">Compute · Containers</div>
        <h1 style="margin: 0; font-size: 26px; font-weight: 600; letter-spacing: -0.03em" class="mono">{{ className }}</h1>
        <p v-if="c" class="muted" style="margin: 6px 0 0; font-size: 13.5px">
          Declared by
          <NuxtLink class="wk" :to="workerPath({ teamId: c.teamId, name: c.workerName })">{{ c.workerName }}</NuxtLink>
          <span class="dim"> ({{ c.teamId }})</span> on active version <span class="mono">{{ c.versionId }}</span>.
        </p>
      </div>
      <div style="display: flex; gap: 8px">
        <UiButton v-if="c" :to="workerPath({ teamId: c.teamId, name: c.workerName })" variant="secondary">Worker</UiButton>
        <UiButton v-if="c" :to="`/durable-objects/${encodeURIComponent(c.className)}?workerId=${encodeURIComponent(c.workerId)}`" variant="secondary">Durable Object</UiButton>
        <UiButton to="/containers" variant="secondary"><UiIcon name="chev" :size="13" />All containers</UiButton>
      </div>
    </div>

    <UiSkeletonPage v-if="pending && !data" label="Loading container…" />
    <section v-else-if="error" class="card" style="padding: 16px 18px; color: var(--err)">{{ error.message }}</section>
    <section v-else-if="problem" class="card" style="padding: 16px 18px" role="status" data-problem>
      <div style="font-weight: 600">{{ problem.status === 409 ? 'Several workers declare this class' : 'Container not found' }}</div>
      <p class="muted" style="margin: 6px 0 0; font-size: 13px">
        <template v-if="problem.status === 409">Open it from the <NuxtLink to="/containers">containers list</NuxtLink> to pick the declaring worker.</template>
        <template v-else>No active worker version on <span class="mono">{{ activeCell }}</span> declares <span class="mono">{{ className }}</span> as a container.</template>
      </p>
    </section>

    <template v-else-if="c && detail">
      <div style="display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px">
        <UiMetricCard label="Instance type"><template #value style="font-size: 15px">{{ c.schedulingPolicy === 'durable_object' ? 'per object' : containerInstanceLabel(c.instance) }}</template><UiMetricFoot>{{ c.instance ? 'declared size' : 'runtime default' }}</UiMetricFoot></UiMetricCard>
        <UiMetricCard label="Max instances"><template #value>{{ c.maxInstances ?? '—' }}</template><UiMetricFoot>{{ c.maxInstances == null ? 'no ceiling declared' : 'concurrency ceiling' }}</UiMetricFoot></UiMetricCard>
        <UiMetricCard label="Running instances"><template #value>{{ c.instances ?? '—' }}</template><UiMetricFoot>{{ c.instances == null ? 'not reported yet' : 'reported by the runtime' }}</UiMetricFoot></UiMetricCard>
        <UiMetricCard label="Activated"><template #value style="font-size: 15px">{{ when(c.activatedVersionCreatedAt) }}</template><UiMetricFoot>active version created</UiMetricFoot></UiMetricCard>
      </div>

      <section class="card" style="padding: 16px 18px" aria-label="Declaration">
        <h3 style="margin: 0 0 10px">Declaration</h3>
        <dl class="ctr-dl">
          <dt>Scheduling</dt>
          <dd><UiBadge tone="neu">{{ c.schedulingPolicy === 'durable_object' ? 'durable_object · image chosen per object' : 'default' }}</UiBadge></dd>
          <dt>Durable Object class</dt>
          <dd class="mono">{{ detail.durableObjectClass.className }} <span class="dim">· {{ detail.durableObjectClass.enableSql === false ? 'KV storage' : detail.durableObjectClass.enableSql ? 'SQLite storage' : 'storage unknown' }}</span></dd>
          <template v-if="c.image">
            <dt>Image</dt>
            <dd class="mono" style="overflow-wrap: anywhere" data-image>{{ c.image }}</dd>
            <dt>Registry credential</dt>
            <dd>{{ c.registryCredential ? 'configured' : 'none (public image)' }}</dd>
          </template>
          <dt>Worker</dt>
          <dd><NuxtLink class="wk" :to="workerPath({ teamId: c.teamId, name: c.workerName })">{{ c.workerName }}</NuxtLink> <span class="dim mono">{{ c.workerId }}</span></dd>
        </dl>
      </section>

      <section v-if="c.namedImages.length" class="card" style="padding: 0" aria-label="Named images">
        <div style="padding: 12px 14px; border-bottom: 1px solid var(--b1)"><span class="gl">Named images</span></div>
        <table class="tbl">
          <thead><tr><th>Name</th><th>Image</th><th>Registry credential</th></tr></thead>
          <tbody>
            <tr v-for="i in c.namedImages" :key="i.name" :data-named-image="i.name">
              <td class="mono">{{ i.name }}</td>
              <td class="mono" style="overflow-wrap: anywhere">{{ i.image }}</td>
              <td>{{ i.registryCredential ? 'configured' : 'none' }}</td>
            </tr>
          </tbody>
        </table>
      </section>

      <section class="card" style="padding: 0" aria-label="Version history">
        <div style="display: flex; gap: 10px; align-items: center; padding: 12px 14px; border-bottom: 1px solid var(--b1)">
          <span class="gl">Version history</span>
          <span class="hint">latest {{ detail.history.length }} versions of {{ c.workerName }}</span>
        </div>
        <table class="tbl">
          <thead><tr><th>Version</th><th>Status</th><th>Created</th><th>Image</th><th>Instance type</th><th style="text-align: right">Max</th></tr></thead>
          <tbody>
            <tr v-for="v in detail.history" :key="v.versionId" :data-version="v.versionId">
              <td class="mono">{{ v.versionId }}</td>
              <td><UiBadge :tone="v.active ? 'ok' : 'neu'">{{ v.active ? 'active' : v.status.toLowerCase() }}</UiBadge></td>
              <td class="dim">{{ when(v.createdAt) }}</td>
              <td class="mono" style="overflow-wrap: anywhere">{{ imageSummary(v.container) }}</td>
              <td>{{ v.container ? (v.container.schedulingPolicy === 'durable_object' ? 'per object' : containerInstanceLabel(v.container.instance)) : '—' }}</td>
              <td class="num" style="text-align: right">{{ v.container?.maxInstances ?? '—' }}</td>
            </tr>
          </tbody>
        </table>
      </section>
    </template>
  </div>
</template>

<style scoped>
.ctr-dl { display: grid; grid-template-columns: max-content 1fr; gap: 8px 18px; margin: 0; font-size: 13px }
.ctr-dl dt { color: var(--t3, inherit); opacity: 0.75 }
.ctr-dl dd { margin: 0; min-width: 0 }
</style>
