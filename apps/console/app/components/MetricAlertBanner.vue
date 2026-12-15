<script setup lang="ts">
import type { MetricAlert } from '../composables/useConsoleApi'
import { useI18n } from '~/composables/useI18n'
import { alertRuleLabel, alertValue, sinceLabel } from '../utils/metricAlerts'

/**
 * Firing metric alerts, polled every 60s. Any error (a 403 for a non-admin
 * API key included) leaves the banner hidden: it is advisory, never a blocker.
 */
const { t } = useI18n()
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

const route = useRoute()
const onAlertsPage = computed(() => route.path === '/alerts')
const ruleLabel = (a: MetricAlert) => alertRuleLabel(a, null, t)
const valueLabel = (a: MetricAlert) => alertValue(a, t)
const startedLabel = (a: MetricAlert) => sinceLabel(a.startedAt, Date.now(), t)
const summary = (a: MetricAlert) => `${ruleLabel(a)} · ${a.subject}`
</script>

<template>
  <div v-if="alerts.length" class="mab" data-alert-banner role="status">
    <div class="mab-row">
      <button
        type="button"
        class="mab-bar"
        data-alert-toggle
        :aria-expanded="open"
        @click="open = !open"
      >
        <UiIcon name="warn" :size="15" class="mab-ic" />
        <b class="mab-count">{{
          alerts.length === 1
            ? t('metricAlerts.firingOne', { count: alerts.length })
            : t('metricAlerts.firingMany', { count: alerts.length })
        }}</b>
        <span class="mab-first">{{ summary(alerts[0]!) }}</span>
        <UiIcon name="chev" :size="14" class="mab-chev" :class="{ up: open }" />
      </button>
      <NuxtLink v-if="!onAlertsPage" to="/alerts" class="mab-link">{{
        t('metricAlerts.viewAlerts')
      }}</NuxtLink>
    </div>
    <ul v-if="open" class="mab-list" data-alert-list>
      <li v-for="a in alerts" :key="`${a.rule}:${a.subject}`" data-alert-item>
        <span class="mab-rule">{{ ruleLabel(a) }}</span>
        <span class="mono mab-subj">{{ a.subject }}</span>
        <span v-if="valueLabel(a)" class="mono mab-meta">{{ valueLabel(a) }}</span>
        <span class="mab-meta" :title="new Date(a.startedAt).toLocaleString()">{{
          t('metricAlerts.since', { time: startedLabel(a) })
        }}</span>
      </li>
    </ul>
  </div>
</template>

<style scoped>
.mab {
  margin: 12px 32px 0;
  max-width: 1536px;
  border: 1px solid color-mix(in srgb, var(--err) 45%, transparent);
  border-radius: 8px;
  background: color-mix(in srgb, var(--err) 10%, transparent);
  font-size: 13px;
}
.mab-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding-right: 12px;
}
.mab-bar {
  display: flex;
  flex: 1;
  align-items: center;
  gap: 8px;
  min-width: 0;
  padding: 8px 12px;
  border: 0;
  background: none;
  color: var(--t1);
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.mab-ic,
.mab-count {
  flex: none;
  color: var(--err);
  white-space: nowrap;
}
.mab-first {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.mab-chev {
  flex: none;
  margin-left: auto;
  color: var(--t3);
  transition: transform 0.15s;
}
.mab-chev.up {
  transform: rotate(180deg);
}
.mab-link {
  flex: none;
  color: var(--t1);
  font-weight: 500;
  text-decoration: underline;
  text-decoration-color: var(--b2);
  text-underline-offset: 2px;
  white-space: nowrap;
}
.mab-link:hover {
  text-decoration-color: currentColor;
}
.mab-list {
  margin: 0;
  padding: 2px 12px 10px 35px;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.mab-list li {
  display: flex;
  gap: 4px 10px;
  flex-wrap: wrap;
  align-items: baseline;
}
.mab-rule {
  font-weight: 500;
}
.mab-subj {
  min-width: 0;
  word-break: break-all;
}
.mab-meta {
  color: var(--t3);
}
@media (max-width: 900px) {
  .mab {
    margin: 12px 16px 0;
  }
  .mab-first {
    display: none;
  }
  .mab-list {
    padding-left: 12px;
  }
}
</style>
