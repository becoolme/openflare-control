<script setup lang="ts">
import { formatDate } from '~/utils/format'
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useI18n } from '~/composables/useI18n'
import { useCopy } from '~/composables/useCopy'
import {
  relativeTimeParts,
  shortId,
  type AlarmData,
  type RelativeTimePart,
} from '~/utils/durableObjects'

const props = defineProps<{
  activeCell: string
  data: AlarmData | null
  pending: boolean
  error: string | null
}>()
const emit = defineEmits<{ refresh: [] }>()
const { t } = useI18n()
function relativeText(value: RelativeTimePart) {
  const direction = value.direction === 'future' ? 'in' : 'ago'
  return t(`doClass.time.${direction}.${value.unit}`, { count: value.count })
}

const now = ref(Date.now())
let clock: ReturnType<typeof setInterval> | undefined
onMounted(() => {
  clock = setInterval(() => (now.value = Date.now()), 15_000)
})
onBeforeUnmount(() => clearInterval(clock))

const workerFilter = ref('')
const classFilter = ref('')
const workers = computed(() =>
  [...new Set((props.data?.snapshot.entries ?? []).map((e) => e.workerId))].sort()
)
const classKeys = computed(() =>
  [
    ...new Set(
      (props.data?.snapshot.entries ?? [])
        .filter((e) => !workerFilter.value || e.workerId === workerFilter.value)
        .map((e) => e.classKey)
    ),
  ].sort()
)
const entries = computed(() =>
  [...(props.data?.snapshot.entries ?? [])]
    .filter(
      (e) =>
        (!workerFilter.value || e.workerId === workerFilter.value) &&
        (!classFilter.value || e.classKey === classFilter.value)
    )
    .sort((a, b) => a.atMs - b.atMs)
)
const total = computed(() => props.data?.snapshot.entries.length ?? 0)
const fmt = (v: number | string) => formatDate(v)

const copied = ref('')
const { copy: copyToClipboard } = useCopy()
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
      <div>
        <div class="gl" style="margin-bottom: 6px">{{ t('doList.title') }}</div>
        <h1 style="margin: 0; font-size: 26px; font-weight: 600; letter-spacing: -0.03em">
          {{ t('doAlarms.title') }}
        </h1>
        <p class="muted" style="margin: 6px 0 0; font-size: 13.5px">
          {{ t('doAlarms.subtitle') }}
        </p>
      </div>
      <div class="do-acts">
        <UiButton to="/durable-objects" variant="secondary" size="sm">{{
          t('doClass.allClasses')
        }}</UiButton>
        <UiButton
          variant="secondary"
          size="sm"
          :disabled="props.pending"
          @click="emit('refresh')"
          >{{ t('common.refresh') }}</UiButton
        >
      </div>
    </div>

    <UiError v-if="props.error" :message="props.error" />
    <div v-else-if="!props.activeCell" class="card" style="padding: 18px">{{
      t('doClass.selectCell')
    }}</div>
    <div v-else-if="props.pending && !props.data" class="card" style="padding: 18px"
      ><UiSkeleton :lines="4"
    /></div>
    <div v-else-if="!props.data" class="card" style="padding: 18px">
      {{ t('doAlarms.noSnapshot') }}
    </div>
    <template v-else>
      <div class="do-metrics">
        <UiMetricCard :label="t('doAlarms.knownAlarms')">
          <template #value>{{ props.data.snapshot.entries.length }}</template>
        </UiMetricCard>
        <UiMetricCard :label="t('doAlarms.observedClasses')">
          <template #value>{{ props.data.snapshot.observed.length }}</template>
        </UiMetricCard>
        <UiMetricCard :label="t('doAlarms.unknownClasses')">
          <template #value>{{ props.data.snapshot.unknown.length }}</template>
        </UiMetricCard>
        <UiMetricCard :label="t('doAlarms.truncatedClasses')">
          <template #value>{{ props.data.snapshot.truncated.length }}</template>
        </UiMetricCard>
      </div>
      <div class="muted" style="font-size: 12.5px">
        {{
          t('doAlarms.snapshotUpdated', {
            time: props.data.updatedAt ? fmt(props.data.updatedAt) : '—',
          })
        }}
      </div>

      <section class="card" style="padding: 16px 18px">
        <div class="ch-h do-alarm-h">
          <span class="t">{{ t('doAlarms.earliestAlarms') }}</span>
          <span class="v">{{
            entries.length !== total
              ? t('doList.filteredCount', { filtered: entries.length, total })
              : entries.length
          }}</span>
          <div style="flex: 1"></div>
          <label class="do-filter"
            >{{ t('secretReferences.worker') }}
            <select
              v-model="workerFilter"
              :aria-label="t('doAlarms.filterByWorker')"
              @change="classFilter = ''"
            >
              <option value="">{{ t('doAlarms.allWorkers') }}</option>
              <option v-for="w in workers" :key="w" :value="w">{{ w }}</option>
            </select></label
          >
          <label class="do-filter"
            >{{ t('doList.class') }}
            <select v-model="classFilter" :aria-label="t('doAlarms.filterByClassKey')">
              <option value="">{{ t('doClass.allClasses') }}</option>
              <option v-for="k in classKeys" :key="k" :value="k">{{ shortId(k) }}</option>
            </select></label
          >
        </div>
        <div class="do-scroll">
          <table class="tbl rg">
            <thead>
              <tr>
                <th>{{ t('doAlarms.col.fires') }}</th>
                <th>{{ t('doAlarms.col.tenant') }}</th>
                <th>{{ t('doAlarms.col.worker') }}</th>
                <th>{{ t('doAlarms.col.classKey') }}</th>
                <th>{{ t('doAlarms.col.object') }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="entries.length === 0">
                <td colspan="5" class="muted">
                  {{ total ? t('doAlarms.noMatch') : t('doAlarms.noPending') }}
                </td>
              </tr>
              <tr
                v-for="e in entries"
                :key="`${e.tenantId}:${e.workerId}:${e.classKey}:${e.objectId}`"
              >
                <td class="mono" :title="fmt(e.atMs)"
                  >{{ relativeText(relativeTimeParts(e.atMs, now)) }}
                  <div class="sm muted">{{ fmt(e.atMs) }}</div></td
                >
                <td>{{ e.tenantId }}</td>
                <td class="mono">{{ e.workerId }}</td>
                <td class="mono dim"
                  ><span class="do-id" :title="e.classKey">{{ shortId(e.classKey) }}</span
                  ><button
                    type="button"
                    class="do-copy"
                    :aria-label="t('doAlarms.copyClassKey', { id: e.classKey })"
                    @click="copy(e.classKey)"
                    >{{ copied === e.classKey ? t('doClass.copied') : t('doClass.copy') }}</button
                  ></td
                >
                <td class="mono dim"
                  ><span class="do-id" :title="e.objectId">{{ shortId(e.objectId) }}</span
                  ><button
                    type="button"
                    class="do-copy"
                    :aria-label="t('doClass.copyObjectId', { id: e.objectId })"
                    @click="copy(e.objectId)"
                    >{{ copied === e.objectId ? t('doClass.copied') : t('doClass.copy') }}</button
                  ></td
                >
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <section
        v-if="props.data.snapshot.unknown.length || props.data.snapshot.truncated.length"
        class="card"
        style="padding: 16px 18px"
      >
        <div class="ch-h"
          ><span class="t">{{ t('doAlarms.unsafeClasses') }}</span></div
        >
        <div
          v-for="c in props.data.snapshot.unknown"
          :key="`u:${c.tenantId}:${c.classKey}`"
          class="mig"
        >
          <UiBadge tone="err">{{ t('doAlarms.badgeUnknown') }}</UiBadge>
          <span class="mono" :title="c.classKey">
            {{ c.tenantId }} / {{ c.workerId }} / {{ shortId(c.classKey) }}
          </span>
        </div>
        <div
          v-for="c in props.data.snapshot.truncated"
          :key="`t:${c.tenantId}:${c.classKey}`"
          class="mig"
        >
          <UiBadge tone="warn">{{ t('doAlarms.badgeTruncated') }}</UiBadge>
          <span class="mono" :title="c.classKey">
            {{ c.tenantId }} / {{ c.workerId }} / {{ shortId(c.classKey) }}
          </span>
        </div>
      </section>
    </template>
  </div>
</template>
