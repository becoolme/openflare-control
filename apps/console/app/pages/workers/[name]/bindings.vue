<script setup lang="ts">
/** Bindings tab: the active version's resource bindings, linked to each
 * resource's detail page where one exists. */
definePageMeta({
  nav: 'Workers',
  crumbs: (r) => [{ label: 'workers', to: '/workers' }, { label: decodeURIComponent(String(r.params.name ?? '')), to: `/workers/${encodeURIComponent(String(r.params.name))}?team=${encodeURIComponent(String(r.query.team ?? ''))}` }, { label: 'bindings' }],
})
const route = useRoute()
const name = computed(() => String((route.params as { name?: string }).name))
const { detail, pending, refresh } = useWorkerDetail(name)
const { activeCell } = useCellSelection()
onMounted(() => void refresh())

const worker = computed(() => detail.value?.worker ?? null)

/* bindings of the active version — falling back to the newest version when
 * nothing is active yet. */
const bindings = computed<BindingInfo[]>(() => {
  const versions = detail.value?.versions ?? []
  const active = versions.find((v) => v.versionId === worker.value?.activeVersionId)
  return (active ?? versions[0])?.bindings ?? []
})

/* resourceId → detail-link resolution. KV/R2/SERVICE key directly; D1 and
 * queue bindings carry generated ids, resolved through the resource lists. */
const { data: d1List } = await useAsyncData(
  () => `d1-for-bindings:${activeCell.value}`,
  () =>
    activeCell.value
      ? consoleApi<{ databases: D1DatabaseInfo[] }>(
          `/api/v1/cells/${encodeURIComponent(activeCell.value)}/d1/databases`
        )
      : Promise.resolve({ databases: [] }),
  { watch: [activeCell] }
)
const { data: queueList } = await useAsyncData(
  () => `queues-for-bindings:${activeCell.value}`,
  () =>
    activeCell.value
      ? consoleApi<{ queues: { queue_id?: string; queueId?: string; name: string }[] }>(
          `/api/v1/cells/${encodeURIComponent(activeCell.value)}/queues`
        )
      : Promise.resolve({ queues: [] }),
  { watch: [activeCell] }
)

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
  [b.permissionRead !== false ? 'r' : null, b.permissionWrite !== false ? 'w' : null]
    .filter(Boolean)
    .join('')
</script>

<template>
  <div v-if="pending && !detail" class="muted" style="padding: 20px 0">Loading…</div>
  <div v-else style="display: flex; flex-direction: column; gap: 16px">
    <section class="card" style="padding: 16px">
      <div class="ch-h"><span class="t">Bindings</span><span class="muted" style="font-size: 12.5px">{{ bindings.length }} on the active version</span></div>
      <div v-if="bindings.length === 0" class="muted" style="font-size: 12.5px">No bindings on the active version.</div>
      <table v-else class="tbl" style="margin-top: 8px">
        <thead><tr><th>Name</th><th>Type</th><th>Resource</th><th>Perms</th></tr></thead>
        <tbody>
          <tr v-for="b in bindings" :key="b.name">
            <td><div class="nm mono">{{ b.name }}</div></td>
            <td><span class="muted" style="font-size: 12.5px">{{ b.type }}</span></td>
            <td>
              <NuxtLink v-if="linkFor(b)" :to="linkFor(b)!" style="color: var(--accent); font-size: 13px">{{ resourceLabel(b) }}</NuxtLink>
              <span v-else class="mono" style="font-size: 12.5px">{{ resourceLabel(b) }}</span>
            </td>
            <td><span class="muted mono" style="font-size: 12px">{{ permissions(b) }}</span></td>
          </tr>
        </tbody>
      </table>
    </section>
  </div>
</template>
