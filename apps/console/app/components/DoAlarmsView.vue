<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { relativeTime, shortId, type AlarmData } from '~/utils/durableObjects'

const props = defineProps<{
  activeCell: string
  data: AlarmData | null
  pending: boolean
  error: string | null
}>()
const emit = defineEmits<{ refresh: [] }>()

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
const fmt = (v: number | string) => new Date(v).toLocaleString()

const copied = ref('')
async function copy(text: string) {
  try {
    await navigator.clipboard.writeText(text)
    copied.value = text
    setTimeout(() => copied.value === text && (copied.value = ''), 1500)
  } catch {
    copied.value = ''
    useToasts().err('Copy failed — clipboard unavailable. Select the id and copy it manually.')
  }
}
</script>

<template>
  <div class="wrap pg-durable-objects do-page">
    <div class="do-head">
      <div>
        <div class="gl" style="margin-bottom: 6px">Durable Objects</div>
        <h1 style="margin: 0; font-size: 26px; font-weight: 600; letter-spacing: -0.03em">
          Alarm index
        </h1>
        <p class="muted" style="margin: 6px 0 0; font-size: 13.5px">
          Cell-reported earliest alarms and classes whose scan could not be trusted.
        </p>
      </div>
      <div class="do-acts">
        <UiButton to="/durable-objects" variant="secondary" size="sm">All classes</UiButton>
        <UiButton variant="secondary" size="sm" :disabled="props.pending" @click="emit('refresh')"
          >Refresh</UiButton
        >
      </div>
    </div>

    <UiError v-if="props.error" :message="props.error" />
    <div v-else-if="!props.activeCell" class="card" style="padding: 18px">Select a cell.</div>
    <div v-else-if="props.pending && !props.data" class="card" style="padding: 18px"
      ><UiSkeleton :lines="4"
    /></div>
    <div v-else-if="!props.data" class="card" style="padding: 18px">
      No alarm snapshot reported by this cell yet. The cell controller pushes one every collection
      interval.
    </div>
    <template v-else>
      <div class="do-metrics">
        <UiMetricCard label="Known alarms">
          <template #value>{{ props.data.snapshot.entries.length }}</template>
        </UiMetricCard>
        <UiMetricCard label="Observed classes">
          <template #value>{{ props.data.snapshot.observed.length }}</template>
        </UiMetricCard>
        <UiMetricCard label="Unknown classes">
          <template #value>{{ props.data.snapshot.unknown.length }}</template>
        </UiMetricCard>
        <UiMetricCard label="Truncated classes">
          <template #value>{{ props.data.snapshot.truncated.length }}</template>
        </UiMetricCard>
      </div>
      <div class="muted" style="font-size: 12.5px">
        Snapshot updated {{ props.data.updatedAt ? fmt(props.data.updatedAt) : '—' }}
      </div>

      <section class="card" style="padding: 16px 18px">
        <div class="ch-h do-alarm-h">
          <span class="t">Earliest alarms</span>
          <span class="v"
            >{{ entries.length }}{{ entries.length !== total ? ` of ${total}` : '' }}</span
          >
          <div style="flex: 1"></div>
          <label class="do-filter"
            >Worker
            <select v-model="workerFilter" aria-label="Filter by worker" @change="classFilter = ''">
              <option value="">All workers</option>
              <option v-for="w in workers" :key="w" :value="w">{{ w }}</option>
            </select></label
          >
          <label class="do-filter"
            >Class
            <select v-model="classFilter" aria-label="Filter by class key">
              <option value="">All classes</option>
              <option v-for="k in classKeys" :key="k" :value="k">{{ shortId(k) }}</option>
            </select></label
          >
        </div>
        <div class="do-scroll">
          <table class="tbl rg">
            <thead>
              <tr>
                <th>fires</th>
                <th>tenant</th>
                <th>worker</th>
                <th>class key</th>
                <th>object</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="entries.length === 0">
                <td colspan="5" class="muted">
                  {{ total ? 'No alarms match the filters.' : 'No pending alarms.' }}
                </td>
              </tr>
              <tr
                v-for="e in entries"
                :key="`${e.tenantId}:${e.workerId}:${e.classKey}:${e.objectId}`"
              >
                <td class="mono" :title="fmt(e.atMs)"
                  >{{ relativeTime(e.atMs, now) }} <div class="sm muted">{{ fmt(e.atMs) }}</div></td
                >
                <td>{{ e.tenantId }}</td>
                <td class="mono">{{ e.workerId }}</td>
                <td class="mono dim"
                  ><span class="do-id" :title="e.classKey">{{ shortId(e.classKey) }}</span
                  ><button
                    type="button"
                    class="do-copy"
                    :aria-label="`Copy class key ${e.classKey}`"
                    @click="copy(e.classKey)"
                    >{{ copied === e.classKey ? 'copied' : 'copy' }}</button
                  ></td
                >
                <td class="mono dim"
                  ><span class="do-id" :title="e.objectId">{{ shortId(e.objectId) }}</span
                  ><button
                    type="button"
                    class="do-copy"
                    :aria-label="`Copy object id ${e.objectId}`"
                    @click="copy(e.objectId)"
                    >{{ copied === e.objectId ? 'copied' : 'copy' }}</button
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
        <div class="ch-h"><span class="t">Unsafe classes</span></div>
        <div
          v-for="c in props.data.snapshot.unknown"
          :key="`u:${c.tenantId}:${c.classKey}`"
          class="mig"
        >
          <UiBadge tone="err">unknown</UiBadge>
          <span class="mono" :title="c.classKey">
            {{ c.tenantId }} / {{ c.workerId }} / {{ shortId(c.classKey) }}
          </span>
        </div>
        <div
          v-for="c in props.data.snapshot.truncated"
          :key="`t:${c.tenantId}:${c.classKey}`"
          class="mig"
        >
          <UiBadge tone="warn">truncated</UiBadge>
          <span class="mono" :title="c.classKey">
            {{ c.tenantId }} / {{ c.workerId }} / {{ shortId(c.classKey) }}
          </span>
        </div>
      </section>
    </template>
  </div>
</template>
