<script setup lang="ts">
import { paramText } from '~/utils/routeParam'
import { workerContainersPath } from '~/utils/containers'
import { bindingSizeLabel, bindingSizeTitle, type BindingSizeInfo } from '~/utils/bindingSize'
import { useI18n } from '~/composables/useI18n'
import { statusLabel } from '~/utils/statusLabel'

/** Bindings tab: the active version's resource bindings, linked to each
 * resource's detail page where one exists. */
definePageMeta({
  nav: 'Workers',
  crumbs: (r) => [{ label: 'workers', to: '/workers' }, { label: paramText(r.params.name), dynamic: true, to: `/workers/${encodeURIComponent(String(r.params.name))}?team=${encodeURIComponent(String(r.query.team ?? ''))}` }, { label: 'bindings' }],
})
const { t } = useI18n()
const route = useRoute()
const name = computed(() => String((route.params as { name?: string }).name))
const { detail, pending, refresh } = useWorkerDetail(name)
const { activeCell } = useCellSelection()
onMounted(() => void refresh())

const worker = computed(() => detail.value?.worker ?? null)

/* bindings of the active version — falling back to the newest version when
 * nothing is active yet. */
const versions = computed(() => detail.value?.versions ?? [])
const bindingVersion = computed(() => {
  return versions.value.find((v) => v.versionId === worker.value?.activeVersionId) ?? versions.value[0] ?? null
})
const editBindingsTo = computed(() => ({
  path: route.path,
  query: { ...route.query, configure: 'bindings' },
}))
const bindings = computed<BindingInfo[]>(() => bindingVersion.value?.bindings ?? [])
const containerClassNames = computed(() => {
  const declared = bindingVersion.value?.containers
  if (!Array.isArray(declared)) return new Set<string>()
  return new Set(
    declared
      .map((item) => (item && typeof item === 'object' ? (item as { className?: unknown }).className : null))
      .filter((name): name is string => typeof name === 'string')
  )
})

/* resourceId → detail-link resolution. KV/R2/SERVICE key directly; D1 and
 * queue bindings carry generated ids, resolved through the resource lists. */
const { data: d1List, pending: d1Pending, error: d1Error, refresh: refreshD1List } = useLazyAsyncData(
  () => `d1-for-bindings:${activeCell.value}`,
  () =>
    activeCell.value
      ? consoleApi<{ databases: D1DatabaseInfo[] }>(
          `/api/v1/cells/${encodeURIComponent(activeCell.value)}/d1/databases`
        )
      : Promise.resolve(null),
  { watch: [activeCell] }
)
const { data: queueList, pending: queuePending, error: queueError, refresh: refreshQueueList } = useLazyAsyncData(
  () => `queues-for-bindings:${activeCell.value}`,
  () =>
    activeCell.value
      ? consoleApi<{ queues: { queue_id?: string; queueId?: string; name: string }[] }>(
          `/api/v1/cells/${encodeURIComponent(activeCell.value)}/queues`
        )
      : Promise.resolve(null),
  { watch: [activeCell] }
)

/* Size observations are dynamic and live on a companion endpoint, so other
 * Worker tabs and this table's version-resource lookups stay independent. */
const { data: bindingSizeData, pending: sizesPending, error: sizesError, refresh: refreshSizes } = useLazyAsyncData(
  () =>
    `binding-sizes:${activeCell.value}:${name.value}:${bindingVersion.value?.versionId ?? ''}`,
  () =>
    activeCell.value && name.value && bindingVersion.value && worker.value
      ? consoleApi<{ versionId: string | null; sizes: Record<string, BindingSizeInfo> }>(
          `/api/v1/cells/${encodeURIComponent(activeCell.value)}/teams/${encodeURIComponent(worker.value.teamId)}/workers/${encodeURIComponent(name.value)}/bindings/sizes`
        )
      : Promise.resolve(null),
  { watch: [activeCell, name, bindingVersion] }
)
const sizes = computed<Record<string, BindingSizeInfo>>(() => {
  const data = bindingSizeData.value
  if (!data || data.versionId !== bindingVersion.value?.versionId) return {}
  return data.sizes
})
const sizeFor = (b: BindingInfo): BindingSizeInfo | null => sizes.value[b.name] ?? null

/* Loading and failed list lookups must not look like "not found": D1/queue
 * links fall back to plain text, so name the distinguishing state. */
const lookupsFailed = computed(() => Boolean(d1Error.value || queueError.value || sizesError.value))
function listStateFor(b: BindingInfo): 'loading' | 'unavailable' | null {
  if (b.type === 'D1') return d1Pending.value ? 'loading' : d1Error.value ? 'unavailable' : null
  if (b.type === 'QUEUE') return queuePending.value ? 'loading' : queueError.value ? 'unavailable' : null
  return null
}
const listErrorMessageFor = (b: BindingInfo) =>
  b.type === 'D1' ? d1Error.value?.message : b.type === 'QUEUE' ? queueError.value?.message : undefined
function retryLookups() {
  void refreshD1List()
  void refreshQueueList()
  void refreshSizes()
}

function linkFor(b: BindingInfo): string | null {
  switch (b.type) {
    case 'KV':
      return `/kv/${encodeURIComponent(b.resourceId)}`
    case 'D1': {
      const db = (d1List.value?.databases ?? []).find((d) => d.database_id === b.resourceId)
      return db ? `/d1/${encodeURIComponent(db.name)}` : null
    }
    case 'R2':
      return `/r2/${encodeURIComponent(b.resourceId)}/objects`
    case 'QUEUE': {
      const q = (queueList.value?.queues ?? []).find(
        (x) => (x.queue_id ?? x.queueId) === b.resourceId
      )
      return q ? `/queues/${encodeURIComponent(q.name)}` : null
    }
    case 'SERVICE': {
      const wname = b.resourceId.split(':')[1]
      return wname ? `/workers/${encodeURIComponent(wname)}` : null
    }
    case 'DO': {
      const split = b.resourceId.lastIndexOf(':')
      if (split < 1) return null
      const workerId = b.resourceId.slice(0, split)
      const className = b.resourceId.slice(split + 1)
      // A container class this worker declares opens on its Containers tab.
      if (worker.value && workerId === worker.value.workerId && containerClassNames.value.has(className))
        return workerContainersPath(worker.value, className)
      return `/durable-objects/${encodeURIComponent(className)}?workerId=${encodeURIComponent(workerId)}`
    }
    default:
      return null
  }
}
function resourceLabel(b: BindingInfo): string {
  if (b.type === 'D1') {
    const db = (d1List.value?.databases ?? []).find((d) => d.database_id === b.resourceId)
    return db?.name ?? b.resourceId
  }
  if (b.type === 'QUEUE') {
    const q = (queueList.value?.queues ?? []).find(
      (x) => (x.queue_id ?? x.queueId) === b.resourceId
    )
    return q?.name ?? b.resourceId
  }
  if (b.type === 'SERVICE') return b.resourceId.split(':')[1] ?? b.resourceId
  return b.resourceId
}
const permissions = (b: BindingInfo) =>
  statusLabel(
    'permission',
    [b.permissionRead !== false ? 'r' : null, b.permissionWrite !== false ? 'w' : null]
      .filter(Boolean)
      .join('') || 'none'
  )
</script>

<template>
  <UiSkeletonPage v-if="pending && !detail"/>
  <div v-else style="display: flex; flex-direction: column; gap: 16px">
    <section class="card" style="padding: 16px">
      <div class="ch-h bindings-head">
        <div class="bindings-title">
          <span class="t">{{ t('worker.tab.bindings') }}</span>
          <span v-if="bindingVersion" class="muted" style="font-size: 12.5px">{{ t('worker.bindings.onShownVersion', { count: bindings.length }) }}</span>
        </div>
        <div class="bindings-actions">
          <WorkerVersionContext
            :version-id="bindingVersion?.versionId ?? null"
            :active-version-id="worker?.activeVersionId ?? null"
            :has-saved-version="versions.length > 0"
            save-effect="optional"
          />
          <UiButton variant="secondary" size="sm" :to="editBindingsTo">{{ t('worker.bindings.edit') }}</UiButton>
        </div>
      </div>
      <div v-if="lookupsFailed && bindings.length" role="alert" style="color: var(--err); font-size: 12.5px; margin-bottom: 8px">{{ t('worker.bindings.lookupsFailed') }}<UiButton variant="secondary" size="sm" style="margin-left: 10px" @click="retryLookups">{{ t('common.retry') }}</UiButton></div>
      <div v-if="bindings.length === 0" class="muted bindings-empty">
        <span>{{ bindingVersion ? t('worker.bindings.empty') : t('worker.bindings.emptyNoVersion') }}</span>
        <UiButton variant="secondary" size="sm" :to="editBindingsTo">{{ t('worker.bindings.edit') }}</UiButton>
      </div>
      <table v-else class="tbl" style="margin-top: 8px">
        <thead><tr><th>{{ t('common.name') }}</th><th>{{ t('worker.bindings.type') }}</th><th>{{ t('worker.bindings.resource') }}</th><th>{{ t('worker.bindings.size') }}</th><th>{{ t('worker.bindings.perms') }}</th></tr></thead>
        <tbody>
          <tr v-for="b in bindings" :key="b.name">
            <td><div class="nm mono">{{ b.name }}</div></td>
            <td><span class="muted" style="font-size: 12.5px">{{ b.type }}</span></td>
            <td>
              <NuxtLink v-if="linkFor(b)" :to="linkFor(b)!" class="bind-res">{{ resourceLabel(b) }}</NuxtLink>
              <span v-else-if="listStateFor(b) === 'loading'" class="muted inline-row" style="font-size: 12.5px">{{ resourceLabel(b) }} <UiSkeleton width="60px" /></span>
              <span v-else-if="listStateFor(b) === 'unavailable'" class="muted" style="font-size: 12.5px" :title="listErrorMessageFor(b)">{{ resourceLabel(b) }} — {{ t('common.unavailable') }}</span>
              <span v-else class="mono" style="font-size: 12.5px">{{ resourceLabel(b) }}</span>
            </td>
            <td>
              <span v-if="sizeFor(b)" :title="bindingSizeTitle(sizeFor(b), t)">{{ bindingSizeLabel(sizeFor(b)) }}</span>
              <UiSkeleton v-else-if="sizesPending" width="60px" :label="t('worker.bindings.sizeLoading')" />
              <span v-else-if="sizesError" class="muted" style="font-size: 12.5px" :title="sizesError.message">{{ t('common.unavailable') }}</span>
              <span v-else class="muted" style="font-size: 12.5px">—</span>
            </td>
            <td><UiBadge :tone="permissions(b).tone">{{ permissions(b).label }}</UiBadge></td>
          </tr>
        </tbody>
      </table>
    </section>
  </div>
</template>

<style scoped>
.bindings-head {
  flex-wrap: wrap;
}
.bindings-title,
.bindings-actions,
.bindings-empty {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px 12px;
}
.bindings-title {
  min-width: 0;
}
.bindings-actions {
  justify-content: flex-end;
  margin-left: auto;
}
.bindings-empty {
  font-size: 12.5px;
}
.bind-res {
  color: var(--t1);
  font-size: 13px;
  text-decoration: underline;
  text-decoration-color: var(--b2);
  text-underline-offset: 3px;
}
.bind-res:hover {
  text-decoration-color: currentColor;
}
</style>
