<script setup lang="ts">
import { useI18n } from '~/composables/useI18n'
/** Real storage hub: counts come from the live resource list endpoints,
 *  creation happens on each resource's own page (where the dialogs live). */
definePageMeta({
  crumbs: () => [{ label: 'storage' }],
})
const { t } = useI18n()
const { activeCell, resolving: cellResolving } = useCellSelection()
/* A failed list endpoint is `null` (unavailable), never 0: 0 would be
 * indistinguishable from a genuinely empty resource type. */
const { data, pending, refresh } = useLazyAsyncData(
  () => `storage-hub:${activeCell.value}`,
  async (): Promise<{ kv: number | null; d1: number | null; r2: number | null; queues: number | null; hyperdrive: number | null } | null> => {
    if (!activeCell.value) return null
    const cell = encodeURIComponent(activeCell.value)
    const count = async <T,>(path: string, pick: (r: T) => unknown[]) =>
      consoleApi<T>(path).then((r) => pick(r).length).catch(() => null)
    const [kv, d1, r2, queues, hyperdrive] = await Promise.all([
      count(`/api/v1/cells/${cell}/kv/namespaces`, (r: { namespaces: unknown[] }) => r.namespaces),
      count(`/api/v1/cells/${cell}/d1/databases`, (r: { databases: unknown[] }) => r.databases),
      count(`/api/v1/cells/${cell}/r2/buckets`, (r: { buckets: unknown[] }) => r.buckets),
      count(`/api/v1/cells/${cell}/queues`, (r: { queues: unknown[] }) => r.queues),
      count(`/api/v1/cells/${cell}/hyperdrive`, (r: { hyperdrives: unknown[] }) => r.hyperdrives),
    ])
    return { kv, d1, r2, queues, hyperdrive }
  },
  { watch: [activeCell] }
)
const types = computed((): { key: 'kv' | 'd1' | 'r2' | 'q' | 'hd'; label: string; desc: string; to: string; count: number | null; color: string }[] => [
  { key: 'kv', label: t('nav.KV'), desc: t('storageHub.desc.namespaces'), to: '/kv', count: data.value?.kv ?? null, color: 'var(--info)' },
  { key: 'd1', label: t('nav.D1'), desc: t('storageHub.desc.databases'), to: '/d1', count: data.value?.d1 ?? null, color: 'var(--sky)' },
  { key: 'r2', label: t('nav.R2'), desc: t('storageHub.desc.buckets'), to: '/r2', count: data.value?.r2 ?? null, color: 'var(--org)' },
  { key: 'q', label: t('nav.Queues'), desc: t('storageHub.desc.queues'), to: '/queues', count: data.value?.queues ?? null, color: 'var(--vio)' },
  { key: 'hd', label: t('nav.Hyperdrive'), desc: t('storageHub.desc.configs'), to: '/hyperdrive', count: data.value?.hyperdrive ?? null, color: 'var(--gold)' },
])
const loading = computed(() => Boolean(cellResolving?.value) || (pending.value && !data.value))
const anyUnavailable = computed(() => types.value.some((type) => type.count === null))
</script>

<template><div class="wrap pg-storage" style="display: flex; flex-direction: column; gap: 20px">

    <div style="display: flex; align-items: flex-end; justify-content: space-between; gap: 16px">
      <div>
        <div class="gl" style="margin-bottom: 6px">{{ t('nav.group.storage') }}</div>
        <h1 style="margin: 0; font-size: 26px; font-weight: 600; letter-spacing: -0.03em">{{ t('nav.group.storage') }}</h1>
        <p class="muted" style="margin: 6px 0 0; font-size: 13.5px">{{ t('storageHub.subtitle') }}</p>
      </div>
      <UiButton variant="secondary" size="sm" :disabled="pending" @click="refresh()">{{ t('common.refresh') }}</UiButton>
    </div>

    <p v-if="!activeCell && !cellResolving" role="note" style="color: var(--t2); font-size: 13px; margin: 0">{{ t('storageHub.selectCell') }}</p>
    <p v-else-if="anyUnavailable && data && !cellResolving" role="alert" style="color: var(--err); font-size: 13px; margin: 0">{{ t('storageHub.someUnavailable') }}<UiButton variant="secondary" size="sm" style="margin-left: 10px" :disabled="pending" @click="refresh()">{{ t('common.retry') }}</UiButton></p>

    <div style="display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px">
      <NuxtLink v-for="type in types" :key="type.key" :to="type.to" style="text-decoration: none; color: inherit">
        <div class="card pc" style="cursor: pointer">
          <div class="hd"><span class="nmx">{{ type.label }}</span><ResourceBindingChip :kind="type.key" :label="loading ? '…' : type.count === null ? t('common.unavailable') : String(type.count)" style="margin-left: auto"> {{ type.desc }}</ResourceBindingChip></div>
          <div class="big" :style="{ color: type.color }"><UiSkeleton v-if="loading" width="40px" height="22px" /><template v-else>{{ type.count ?? t('storageHub.countUnavailable') }}</template></div>
          <div class="ft"><span>{{ t('storageHub.open', { label: type.label }) }}</span></div>
        </div>
      </NuxtLink>
      <NuxtLink to="/durable-objects" style="text-decoration: none; color: inherit">
        <div class="card pc" style="cursor: pointer">
          <div class="hd"><span class="nmx">{{ t('nav.DurableObjects') }}</span><ResourceBindingChip kind="do" :label="t('storageHub.code')" style="margin-left: auto"> {{ t('storageHub.fromWorkers') }}</ResourceBindingChip></div>
          <div class="big" style="color: var(--ok)">—</div>
          <div class="ft"><span>{{ t('storageHub.declaredInMigrations') }}</span></div>
        </div>
      </NuxtLink>
    </div>

    <p class="muted" style="font-size: 12.5px; margin: 0">{{ t('storageHub.footer') }}</p>

  </div></template>
