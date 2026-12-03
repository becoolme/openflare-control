<script setup lang="ts">
import type { GitDeploymentJobInfo } from '~/composables/useConsoleApi'
import { formatGitTimestamp } from '~/utils/gitDeploy'
interface JobEvent {
  eventId: number
  createdAt: string
  state: string
  step: string
  message: string | null
  logRef: string | null
}
const props = defineProps<{ job: GitDeploymentJobInfo }>()
const events = ref<JobEvent[]>([])
const expanded = ref(false)
const error = ref('')
const busy = ref(false)
let generation = 0
async function load() {
  const request = ++generation
  if (!expanded.value) return
  const { cellId, teamId, workerName, deploymentId } = props.job
  busy.value = true
  error.value = ''
  try {
    const base =
      '/api/v1/cells/' +
      encodeURIComponent(cellId) +
      '/teams/' +
      encodeURIComponent(teamId) +
      '/workers/' +
      encodeURIComponent(workerName)
    const data = await consoleApi<{ events: JobEvent[] }>(
      base + '/git-deploy/jobs/' + encodeURIComponent(deploymentId)
    )
    if (request === generation) events.value = data.events
  } catch (e) {
    if (request === generation) error.value = e instanceof Error ? e.message : String(e)
  } finally {
    if (request === generation) busy.value = false
  }
}
function toggle(event: Event) {
  expanded.value = (event.target as HTMLDetailsElement).open
  if (expanded.value) void load()
}
watch(
  () => props.job.status,
  () => {
    if (expanded.value) void load()
  }
)
</script>
<script lang="ts">
function eventTone(state: string): 'ok' | 'warn' | 'err' | 'info' | 'neu' {
  const s = state.toUpperCase()
  if (s.includes('FAIL') || s.includes('ERROR')) return 'err'
  if (s.includes('CANCEL')) return 'warn'
  if (s.includes('SUCCE') || s === 'DONE' || s === 'LIVE') return 'ok'
  if (s.includes('RUN') || s.includes('QUEUE') || s.includes('BUILD')) return 'info'
  return 'neu'
}
</script>
<template>
  <details class="card gde" @toggle="toggle"
    ><summary>Build events</summary>
    <div class="gde-body">
      <div class="pnl-h"
        ><div class="pnl-acts"
          ><UiButton size="sm" :disabled="busy" @click="load"
            ><UiIcon name="redo" :size="12" />Refresh events</UiButton
          ></div
        ></div
      >
      <p v-if="error" role="alert">{{ error }}</p>
      <p v-else-if="!busy && !events.length" class="pnl-empty">No events recorded</p>
      <ol class="gde-list"
        ><li v-for="event in events" :key="event.eventId"
          ><time class="gde-time" :datetime="event.createdAt">{{
            formatGitTimestamp(event.createdAt)
          }}</time>
          <UiBadge :tone="eventTone(event.state)" dot>{{ event.state }}</UiBadge>
          <span v-if="event.step" class="pnl-sub">· {{ event.step }}</span> {{ event.message }}
          <code v-if="event.logRef">{{ event.logRef }}</code></li
        ></ol
      >
    </div>
  </details>
  <GitStageLogs :job="job" />
</template>
<style scoped>
.gde {
  padding: 10px 14px;
}
.gde-body {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.gde-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin: 0;
  padding: 0;
  list-style: none;
  color: var(--t2);
  font-size: 13px;
}
.gde-time {
  margin-right: 6px;
  color: var(--t3);
  font-size: 12.5px;
}
</style>
