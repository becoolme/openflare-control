<script setup lang="ts">
import { formatDate } from '~/utils/format'
import I18nText from '~/components/I18nText.vue'
import { useI18n } from '~/composables/useI18n'
import { useCopy } from '~/composables/useCopy'
import { useVisiblePolling } from '~/composables/useVisiblePolling'
import { paramText } from '~/utils/routeParam'
import { workerPath } from '~/utils/workerPath'
import {
  errorMessage,
  reportedAlarms,
  relativeTimeParts,
  shortId,
  splitWorkerId,
  type AlarmData,
  type RelativeTimePart,
  type DoBindingRef,
  type DoDeclaration,
} from '~/utils/durableObjects'
import type { DoStatsInfo, InstanceListInfo } from '../../composables/useConsoleApi'

definePageMeta({
  nav: 'DurableObjects',
  crumbs: (r) => [
    { label: 'storage', to: '/storage' },
    { label: 'durable objects', to: '/durable-objects' },
    { label: paramText(r.params.class), dynamic: true },
  ],
})

/** The stats route also lists the declaring Workers and the bindings targeting the class. */
type ClassStats = DoStatsInfo & { declarations?: DoDeclaration[]; bindingRefs?: DoBindingRef[] }
type ClassMeta = {
  className: string
  uniqueKey: string
  enableSql: boolean
  transferFromWorkerId: string | null
}

const { t, plural } = useI18n()
const { copy: copyToClipboard } = useCopy()
const route = useRoute()
const { activeCell, resolving: cellResolving } = useCellSelection()
const { caps: cellCapabilities, resolving: cellCapabilitiesResolving } = useCellCapabilities()
const className = computed(() => paramText(route.params.class))
const queryOwner = computed(() =>
  typeof route.query.workerId === 'string' ? route.query.workerId : ''
)
const base = computed(
  () =>
    `/api/v1/cells/${encodeURIComponent(activeCell.value)}/durable-objects/${encodeURIComponent(className.value)}`
)
const filter = computed(() =>
  queryOwner.value ? '?workerId=' + encodeURIComponent(queryOwner.value) : ''
)
const key = computed(() => `${activeCell.value}:${className.value}:${queryOwner.value}`)

/* Stats and instances load independently: one failing never blanks the other. */
const statsQ = useLazyAsyncData(
  () => `do-class-stats:${key.value}`,
  async () =>
    activeCell.value ? consoleApi<ClassStats>(`${base.value}/stats${filter.value}`) : null,
  { watch: [activeCell, className, queryOwner] }
)
const instancesQ = useLazyAsyncData(
  () => `do-class-instances:${key.value}`,
  async () =>
    activeCell.value
      ? consoleApi<InstanceListInfo>(`${base.value}/instances${filter.value}`)
      : null,
  { watch: [activeCell, className, queryOwner] }
)
const stats = computed(() => statsQ.data.value ?? null)
const instances = computed(() => instancesQ.data.value ?? null)

/* Which Worker's class is this? The query pins it; otherwise only an unambiguous declaration. */
/** No answer yet: "none" and "pick a worker" would both be guesses. */
const statsLoading = computed(
  () => (statsQ.pending.value || cellResolving?.value === true) && !stats.value
)
const gaugesLoading = computed(
  () => statsLoading.value || (instancesQ.pending.value && !instances.value)
)
const declarations = computed(() => stats.value?.declarations ?? [])
const owner = computed(
  () => queryOwner.value || (declarations.value.length === 1 ? declarations.value[0]!.workerId : '')
)
const ownerRef = computed(() => (owner.value ? splitWorkerId(owner.value) : null))
const ambiguous = computed(() => !queryOwner.value && declarations.value.length > 1)
const ownerInactive = computed(() =>
  declarations.value.some((d) => d.workerId === owner.value && !d.active)
)
const inactiveDeclarations = computed(() => declarations.value.filter((d) => !d.active))
const bindingRefs = computed(() =>
  (stats.value?.bindingRefs ?? []).filter((b) => !owner.value || b.classWorkerId === owner.value)
)

const metaQ = useLazyAsyncData(
  () => `do-class-meta:${activeCell.value}:${className.value}:${owner.value}`,
  async () => {
    if (!activeCell.value || !ownerRef.value) return null
    const w = ownerRef.value
    const data = await consoleApi<{ classes: ClassMeta[] }>(
      `/api/v1/cells/${encodeURIComponent(activeCell.value)}/teams/${encodeURIComponent(w.teamId)}/workers/${encodeURIComponent(w.name)}/durable-object-classes`
    )
    return data.classes.find((c) => c.className === className.value) ?? null
  },
  { watch: [activeCell, className, owner] }
)
const meta = computed(() => metaQ.data.value ?? null)
const metaLoading = computed(
  () => !meta.value && (owner.value ? metaQ.pending.value : statsLoading.value)
)
/** null while the cell list/capability bits are still resolving: absence must
 * never flash as unsupported before the cell's first answer. */
const preDeploySupported = computed(() =>
  cellCapabilitiesResolving.value ? null : cellCapabilities.value?.doPreDeployRestore === true
)

/* Alarm entries are keyed by the class's storage unique key (cell report `class_key`). */
const alarmsQ = useLazyAsyncData(
  () => `do-class-alarms:${activeCell.value}`,
  async () => {
    if (!activeCell.value) return null
    return reportedAlarms(
      await consoleApi<AlarmData>(`/api/v1/cells/${encodeURIComponent(activeCell.value)}/do-alarms`)
    )
  },
  { watch: [activeCell] }
)
const classAlarms = computed(() => {
  const uk = meta.value?.uniqueKey
  if (!uk || !alarmsQ.data.value) return null
  return alarmsQ.data.value.snapshot.entries
    .filter((e) => e.classKey === uk && e.workerId === owner.value)
    .sort((a, b) => a.atMs - b.atMs)
})
const alarmScanUnsafe = computed(() => {
  const uk = meta.value?.uniqueKey
  const s = alarmsQ.data.value?.snapshot
  if (!uk || !s) return ''
  if (s.unknown.some((c) => c.classKey === uk)) return 'unknown'
  if (s.truncated.some((c) => c.classKey === uk)) return 'truncated'
  return ''
})

/* Refresh + optional auto-refresh. */
const refreshKey = ref(0)
const refreshing = computed(
  () => statsQ.pending.value || instancesQ.pending.value || alarmsQ.pending.value
)
async function refreshAll() {
  refreshKey.value++
  await Promise.all([statsQ.refresh(), instancesQ.refresh(), metaQ.refresh(), alarmsQ.refresh()])
}
const auto = ref(false)
const now = ref(Date.now())
let clock: ReturnType<typeof setInterval> | undefined
// Auto-refresh pauses while the tab is hidden and refreshes once on return.
useVisiblePolling(() => refreshAll(), 30_000, auto)
onMounted(() => {
  clock = setInterval(() => (now.value = Date.now()), 15_000)
})
onBeforeUnmount(() => {
  clearInterval(clock)
})

const sampledAt = computed(() => instances.value?.sampledAt ?? stats.value?.sampledAt ?? null)
const sampled = computed(() =>
  sampledAt.value ? formatDate(sampledAt.value) : t('doClass.waiting')
)
const instanceCount = computed(
  () =>
    stats.value?.instances ?? (instances.value?.waiting ? null : (instances.value?.total ?? null))
)
const storageBytes = computed(
  () =>
    stats.value?.storageBytes ??
    (instances.value?.waiting ? null : (instances.value?.storageBytes ?? null))
)

/* Instances table: prefix filter, sort, client paging. */
const PAGE = 50
const prefix = ref('')
const sort = ref<'id' | 'bytes-desc' | 'bytes-asc'>('id')
const shown = ref(PAGE)
watch([prefix, sort, instances], () => (shown.value = PAGE))
const instanceRows = computed(() => {
  const p = prefix.value.trim()
  const list = (instances.value?.instances ?? []).filter((i) => !p || i.id.startsWith(p))
  if (sort.value === 'bytes-desc') return [...list].sort((a, b) => b.bytes - a.bytes)
  if (sort.value === 'bytes-asc') return [...list].sort((a, b) => a.bytes - b.bytes)
  return list
})
const visibleRows = computed(() => instanceRows.value.slice(0, shown.value))

const workerLink = (id: string) => {
  const w = splitWorkerId(id)
  return w ? workerPath(w, '/settings') : undefined
}
const pickPath = (workerId: string) =>
  `/durable-objects/${encodeURIComponent(className.value)}?workerId=${encodeURIComponent(workerId)}`
const historyPath = computed(
  () => `${base.value}/stats${owner.value ? '?workerId=' + encodeURIComponent(owner.value) : ''}`
)

function relativeText(value: RelativeTimePart) {
  const direction = value.direction === 'future' ? 'in' : 'ago'
  return t(`doClass.time.${direction}.${value.unit}`, { count: value.count })
}

const copied = ref('')
async function copy(text: string) {
  if (!(await copyToClipboard(text))) {
    copied.value = ''
    return
  }
  copied.value = text
  setTimeout(() => copied.value === text && (copied.value = ''), 1500)
}
</script>

<template>
  <div class="wrap pg-durable-objects do-page">
    <div class="do-head">
      <div style="min-width: 0">
        <div class="gl" style="margin-bottom: 6px; display: flex; gap: 8px; align-items: center">
          <ResourceBindingChip kind="do" />{{ t('doClass.eyebrow') }}
        </div>
        <h1
          style="
            margin: 0;
            font-size: 26px;
            font-weight: 600;
            letter-spacing: -0.03em;
            overflow-wrap: anywhere;
          "
          class="mono"
          >{{ className }}</h1
        >
        <p class="muted" style="margin: 6px 0 0; font-size: 13.5px">
          <I18nText keypath="doClass.subtitle">
            <template #dir><span class="mono">localDisk</span></template>
          </I18nText>
          <span v-if="stats">{{
            t('doClass.workersBindings', {
              workers: plural('doClass.workerCount', stats.workers),
              bindings: plural('doClass.bindingCount', stats.bindings),
            })
          }}</span>
        </p>
      </div>
      <div class="do-acts">
        <label class="do-filter" :title="t('doClass.autoRefreshTitle')"
          ><input v-model="auto" type="checkbox" /> {{ t('doClass.autoRefresh') }}</label
        >
        <UiButton variant="secondary" :disabled="refreshing" @click="refreshAll()"
          ><UiIcon name="redo" :size="13" />{{ t('common.refresh') }}</UiButton
        >
        <UiButton v-if="ownerRef" :to="workerPath(ownerRef, '/settings')" variant="secondary">{{
          t('doClass.workerSettings')
        }}</UiButton>
        <UiButton to="/do-alarms" variant="secondary"
          ><UiIcon name="clock" :size="13" />{{ t('doList.alarms') }}</UiButton
        >
        <UiButton to="/durable-objects" variant="secondary"
          ><UiIcon name="chev" :size="13" />{{ t('doClass.allClasses') }}</UiButton
        >
      </div>
    </div>

    <UiBanner v-if="ambiguous" tone="warn" icon="warn">
      <div>
        {{ t('doClass.ambiguous', { className, count: declarations.length }) }}
        <span class="do-chips">
          <NuxtLink
            v-for="d in declarations"
            :key="d.workerId"
            :to="pickPath(d.workerId)"
            class="wk"
            >{{
              d.active
                ? d.workerId
                : t('doClass.inactiveWorker', { worker: d.workerId })
            }}</NuxtLink
          >
        </span>
      </div>
    </UiBanner>
    <UiBanner
      v-if="ownerInactive || (!owner && inactiveDeclarations.length)"
      tone="warn"
      icon="warn"
    >
      <div>
        {{ t('doClass.workerInactive') }}
      </div>
    </UiBanner>
    <UiError
      v-if="statsQ.error.value"
      :message="t('doClass.statsError', { error: errorMessage(statsQ.error.value) })"
    />

    <div class="do-metrics">
      <UiMetricCard :label="t('doList.instances')"
        ><template #value><UiSkeleton v-if="gaugesLoading && instanceCount === null" width="56px" height="22px" /><UiNum v-else :value="instanceCount" /></template
        ><UiMetricFoot>{{
          instances?.truncated ? t('doClass.truncatedList') : t('doClass.reportedObjects')
        }}</UiMetricFoot></UiMetricCard
      >
      <UiMetricCard :label="t('doList.storage')"
        ><template #value><UiSkeleton v-if="gaugesLoading && storageBytes === null" width="56px" height="22px" /><UiNum v-else :value="storageBytes" kind="bytes" /></template
        ><UiMetricFoot>{{ t('doClass.storageFoot') }}</UiMetricFoot></UiMetricCard
      >
      <UiMetricCard :label="t('doList.sampled')"
        ><template #value
          ><UiSkeleton v-if="gaugesLoading && !sampledAt" width="120px" height="22px" /><span
            v-else
            style="font-size: 15px"
            >{{ sampled }}</span
          ></template
        ><UiMetricFoot>{{ t('doClass.sampledFoot') }}</UiMetricFoot></UiMetricCard
      >
    </div>

    <section class="card" style="padding: 16px 18px">
      <div class="ch-h"
        ><span class="t">{{ t('doList.class') }}</span></div
      >
      <dl class="do-facts">
        <dt>{{ t('doClass.declaredBy') }}</dt>
        <dd>
          <UiSkeleton v-if="statsLoading" width="140px" />
          <span v-else-if="!declarations.length" class="muted">—</span>
          <span v-else class="do-chips">
            <template v-for="d in declarations" :key="d.workerId">
              <NuxtLink v-if="workerLink(d.workerId)" :to="workerLink(d.workerId)!" class="wk">{{
                d.workerId
              }}</NuxtLink><span v-else class="wk">{{ d.workerId }}</span>
              <UiBadge v-if="!d.active" tone="warn">inactive</UiBadge>
            </template>
          </span>
        </dd>
        <dt>{{ t('doList.storageBackend') }}</dt>
        <dd>
          <template v-if="meta">{{ meta.enableSql ? 'SQLite' : 'KV' }}</template>
          <UiSkeleton v-else-if="metaLoading" width="80px" />
          <span v-else class="muted">{{ owner ? '—' : t('doClass.pickWorker') }}</span>
        </dd>
        <dt>{{ t('doClass.uniqueKey') }}</dt>
        <dd class="mono">
          <template v-if="meta"
            ><span class="do-id" :title="meta.uniqueKey">{{ meta.uniqueKey }}</span
            ><button
              type="button"
              class="do-copy"
              :aria-label="t('doClass.copyUniqueKey', { id: meta.uniqueKey })"
              @click="copy(meta.uniqueKey)"
              >{{ copied === meta.uniqueKey ? t('doClass.copied') : t('doClass.copy') }}</button
            ></template
          >
          <UiSkeleton v-else-if="metaLoading" width="220px" />
          <span v-else class="muted">—</span>
        </dd>
        <template v-if="meta?.transferFromWorkerId">
          <dt>{{ t('doClass.transferredFrom') }}</dt>
          <dd
            ><NuxtLink
              v-if="workerLink(meta.transferFromWorkerId)"
              :to="workerLink(meta.transferFromWorkerId)!"
              class="wk"
              >{{ meta.transferFromWorkerId }}</NuxtLink
            ><span v-else class="wk">{{ meta.transferFromWorkerId }}</span></dd
          >
        </template>
        <dt>{{ t('doList.bindings') }}</dt>
        <dd>
          <UiSkeleton v-if="statsLoading" width="180px" />
          <span v-else-if="!bindingRefs.length" class="muted">{{ t('doClass.noActiveBindings') }}</span>
          <span v-else class="do-chips">
            <span v-for="b in bindingRefs" :key="b.workerId + ':' + b.name" class="wk"
              ><span class="mono">{{ b.name }}</span> ·
              <NuxtLink v-if="workerLink(b.workerId)" :to="workerLink(b.workerId)!">{{
                b.workerId
              }}</NuxtLink><template v-else>{{ b.workerId }}</template></span
            >
          </span>
        </dd>
      </dl>
      <UiError
        v-if="metaQ.error.value"
        :message="t('doClass.classDetailsError', { error: errorMessage(metaQ.error.value) })"
      />
    </section>

    <DoUsageMetrics
      v-if="activeCell && owner"
      :path="historyPath"
      :refresh-key="String(refreshKey)"
    />
    <ResourceMetricHistory
      v-if="activeCell && owner"
      kind="do"
      :path="historyPath"
      :refresh-key="String(refreshKey)"
    />
    <UiBanner v-if="instances?.waiting" tone="info" icon="info">
      <div>{{ t('doClass.noInstanceReport') }}</div>
    </UiBanner>

    <section class="card" style="padding: 0">
      <div class="do-bar">
        <span class="gl">{{ t('doList.instances') }}</span>
        <span v-if="instances" class="mono dim"
          >{{ instances?.instances.length ?? 0 }} of {{ instances?.total ?? 0 }}</span
        >
        <div style="flex: 1"></div>
        <div class="do-tools">
          <input
            v-model.trim="prefix"
            type="search"
            :placeholder="t('doClass.idPrefix')"
            :aria-label="t('doClass.filterInstances')"
          />
          <select v-model="sort" :aria-label="t('doClass.sortInstances')">
            <option value="id">{{ t('doClass.sortId') }}</option>
            <option value="bytes-desc">{{ t('doClass.largestFirst') }}</option>
            <option value="bytes-asc">{{ t('doClass.smallestFirst') }}</option>
          </select>
        </div>
      </div>
      <UiBanner v-if="instances?.truncated" tone="warn" icon="warn" style="margin: 12px 14px 0">
        <div>{{
          t('doClass.truncatedBanner', {
            shown: instances.instances.length,
            total: instances.total,
          })
        }}</div>
      </UiBanner>
      <div class="do-scroll">
        <table class="tbl">
          <thead
            ><tr
              ><th>{{ t('doClass.instanceId') }}</th
              ><th>{{ t('secretReferences.worker') }}</th
              ><th style="text-align: right">{{ t('doClass.bytes') }}</th></tr
            ></thead
          >
          <tbody>
            <UiSkeletonRows
              v-if="(instancesQ.pending.value || cellResolving) && !instances"
              :cols="3"
              :label="t('doClass.loadingInstances')"
            />
            <tr v-else-if="instancesQ.error.value"
              ><td colspan="3" style="padding: 18px; color: var(--err)" role="alert">{{
                t('doClass.instancesLoadError', { error: errorMessage(instancesQ.error.value) })
              }}</td></tr
            >
            <tr v-else-if="!activeCell"
              ><td colspan="3" class="muted" style="padding: 18px">{{
                t('doClass.selectCell')
              }}</td></tr
            >
            <tr v-else-if="instances?.waiting"
              ><td colspan="3" class="muted" style="padding: 18px">{{
                t('doClass.waitingFirstReport')
              }}</td></tr
            >
            <tr v-else-if="!instances?.instances.length"
              ><td colspan="3" class="muted" style="padding: 18px">{{
                t('doClass.noInstances')
              }}</td></tr
            >
            <tr v-else-if="!instanceRows.length"
              ><td colspan="3" class="muted" style="padding: 18px">{{
                t('doClass.noPrefixMatch', { prefix })
              }}</td></tr
            >
            <tr v-for="i in visibleRows" :key="i.workerId + i.id">
              <td class="mono" style="font-size: 12.5px"
                ><span class="do-id" :title="i.id">{{ shortId(i.id) }}</span
                ><button
                  type="button"
                  class="do-copy"
                  :aria-label="t('doClass.copyInstanceId', { id: i.id })"
                  @click="copy(i.id)"
                  >{{ copied === i.id ? t('doClass.copied') : t('doClass.copy') }}</button
                ></td
              >
              <td
                ><NuxtLink v-if="workerLink(i.workerId)" :to="workerLink(i.workerId)!" class="wk">{{
                  i.workerId
                }}</NuxtLink
                ><span v-else class="wk">{{ i.workerId }}</span></td
              >
              <td class="num" style="text-align: right"><UiNum :value="i.bytes" kind="bytes" /></td>
            </tr>
          </tbody>
        </table>
      </div>
      <div v-if="instanceRows.length > PAGE || stats?.note" class="do-foot muted">
        <span v-if="instanceRows.length > PAGE">{{
          t('doClass.showingCount', { shown: visibleRows.length, total: instanceRows.length })
        }}</span>
        <UiButton
          v-if="visibleRows.length < instanceRows.length"
          size="sm"
          variant="secondary"
          @click="shown += PAGE"
          >{{ t('doClass.showMore') }}</UiButton
        >
        <div style="flex: 1"></div>
        <span class="hint">{{ stats?.note }}</span>
      </div>
    </section>

    <section class="card" style="padding: 16px 18px" :aria-label="t('doClass.pendingAlarms')">
      <div class="ch-h do-alarm-h">
        <span class="t">{{ t('doClass.pendingAlarms') }}</span>
        <span v-if="classAlarms" class="v">{{ classAlarms.length }}</span>
        <div style="flex: 1"></div>
        <NuxtLink to="/do-alarms" class="hint">{{ t('doClass.cellAlarmIndex') }}</NuxtLink>
      </div>
      <UiError
        v-if="alarmsQ.error.value"
        :message="t('doClass.alarmsError', { error: errorMessage(alarmsQ.error.value) })"
      />
      <UiSkeleton
        v-else-if="statsLoading || metaLoading || (alarmsQ.pending.value && !alarmsQ.data.value)"
        :lines="2"
      />
      <p v-else-if="!owner" class="muted" style="margin: 0; font-size: 13px">{{
        t('doClass.pickDeclaringWorker')
      }}</p>
      <p
        v-else-if="!alarmsQ.data.value"
        class="muted"
        style="margin: 0; font-size: 13px"
        >{{ t('doClass.noAlarmSnapshot') }}</p
      >
      <p v-else-if="!classAlarms" class="muted" style="margin: 0; font-size: 13px">{{
        t('common.unavailable')
      }}</p>
      <template v-else>
        <UiBanner v-if="alarmScanUnsafe" tone="warn" icon="warn">
          <div>{{ t('doClass.alarmScanUnsafe', { state: alarmScanUnsafe }) }}</div>
        </UiBanner>
        <p v-if="!classAlarms.length" class="muted" style="margin: 0; font-size: 13px">{{
          t('doClass.noPendingAlarms')
        }}</p>
        <ul v-else class="do-alarm-list">
          <li v-for="a in classAlarms" :key="a.objectId">
            <span class="mono" :title="formatDate(a.atMs)">{{
              relativeText(relativeTimeParts(a.atMs, now))
            }}</span>
            <span class="mono dim"
              ><span class="do-id" :title="a.objectId">{{ shortId(a.objectId) }}</span
              ><button
                type="button"
                class="do-copy"
                :aria-label="t('doClass.copyObjectId', { id: a.objectId })"
                @click="copy(a.objectId)"
                >{{ copied === a.objectId ? t('doClass.copied') : t('doClass.copy') }}</button
              ></span
            >
          </li>
        </ul>
      </template>
    </section>

    <DoPreDeploySnapshots
      v-if="activeCell && ownerRef && meta"
      :key="`pre-deploy-${activeCell}:${owner}:${className}`"
      :cell="activeCell"
      :team="ownerRef.teamId"
      :worker="ownerRef.name"
      :class-name="className"
      :supported="preDeploySupported"
      @restored="refreshAll"
    />
    <DoMigrations
      v-if="activeCell && ownerRef && meta"
      :key="`${activeCell}:${owner}:${className}`"
      :cell="activeCell"
      :team="ownerRef.teamId"
      :worker="ownerRef.name"
      :focus-class="className"
    />
  </div>
</template>
