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
<template>
  <details @toggle="toggle"
    ><summary>Build events</summary>
    <UiButton size="sm" :disabled="busy" @click="load">Refresh events</UiButton>
    <p v-if="error" role="alert">{{ error }}</p>
    <p v-else-if="!busy && !events.length">No events recorded</p>
    <ol
      ><li v-for="event in events" :key="event.eventId"
        ><time :datetime="event.createdAt">{{ formatGitTimestamp(event.createdAt) }}</time> ·
        {{ event.state }} <span v-if="event.step">· {{ event.step }}</span> {{ event.message }}
        <code v-if="event.logRef">{{ event.logRef }}</code></li
      ></ol
    >
  </details>
  <GitStageLogs :job="job" />
</template>
