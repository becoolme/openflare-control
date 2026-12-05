<script setup lang="ts">
import type { MetricAlert } from '../composables/useConsoleApi'

/**
 * Firing metric alerts, polled every 60s. Any error (a 403 for a non-admin
 * API key included) leaves the banner hidden: it is advisory, never a blocker.
 */
const POLL_MS = 60_000
const alerts = ref<MetricAlert[]>([])
const open = ref(false)
let timer: ReturnType<typeof setInterval> | undefined
let stopped = false

async function poll() {
  try {
    const res = await metricAlerts('firing')
    if (!stopped) alerts.value = res.alerts.filter((a) => a.state === 'firing')
  } catch {
    if (!stopped) alerts.value = []
  }
}
onMounted(() => {
  void poll()
  timer = setInterval(() => void poll(), POLL_MS)
})
onBeforeUnmount(() => {
  stopped = true
  if (timer) clearInterval(timer)
})

const summary = (a: MetricAlert) => `${a.rule} · ${a.subject}`
const since = (a: MetricAlert) => new Date(a.startedAt).toLocaleString()
</script>

<template>
  <div v-if="alerts.length" class="mab" data-alert-banner role="status">
    <button
      type="button"
      class="mab-bar"
      data-alert-toggle
      :aria-expanded="open"
      @click="open = !open"
    >
      <UiIcon name="warn" :size="15" />
      <b>{{ alerts.length }} firing {{ alerts.length === 1 ? 'alert' : 'alerts' }}</b>
      <span class="mab-first">{{ summary(alerts[0]!) }}</span>
    </button>
    <ul v-if="open" class="mab-list" data-alert-list>
      <li v-for="a in alerts" :key="`${a.rule}:${a.subject}`" data-alert-item>
        <span class="mono">{{ summary(a) }}</span>
        <span class="dim">since {{ since(a) }}</span>
      </li>
    </ul>
  </div>
</template>

<style scoped>
.mab {
  margin: 12px 32px 0;
  border: 1px solid color-mix(in srgb, var(--err, #d64545) 45%, transparent);
  border-radius: 8px;
  background: color-mix(in srgb, var(--err, #d64545) 10%, transparent);
  font-size: 13px;
}
.mab-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 8px 12px;
  border: 0;
  background: none;
  color: var(--err, #d64545);
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.mab-first {
  color: var(--t1);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.mab-list {
  margin: 0;
  padding: 4px 12px 10px 35px;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.mab-list li {
  display: flex;
  gap: 10px;
  flex-wrap: wrap;
}
</style>
