<script setup lang="ts">
import type { GitDeploymentJobInfo } from '~/composables/useConsoleApi'
import { useI18n } from '~/composables/useI18n'
import { formatGitTimestamp } from '~/utils/gitDeploy'
interface JobEvent {
  eventId: number
  createdAt: string
  state: string
  step: string
  message: string | null
  logRef: string | null
}
interface JobCommitStatus {
  statusId: string
  context: string
  state: string
  description: string
  status: string
  attempts: number
  maxAttempts: number
  lastError: string | null
  lastStatusCode: number | null
}
interface JobCommitStatusSummary {
  total: number
  pending: number
  sending: number
  delivered: number
  failed: number
}
const props = defineProps<{ job: GitDeploymentJobInfo }>()
const { t } = useI18n()
const events = ref<JobEvent[]>([])
const commitStatuses = ref<JobCommitStatus[]>([])
const commitStatusSummary = ref<JobCommitStatusSummary | null>(null)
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
    const data = await consoleApi<{
      events: JobEvent[]
      commitStatuses?: JobCommitStatus[]
      commitStatusSummary?: JobCommitStatusSummary
    }>(base + '/git-deploy/jobs/' + encodeURIComponent(deploymentId))
    if (request === generation) {
      events.value = data.events
      commitStatuses.value = data.commitStatuses ?? []
      commitStatusSummary.value = data.commitStatusSummary ?? null
    }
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
    ><summary>{{ t('gitDeployments.buildEvents') }}</summary>
    <div class="gde-body">
      <div class="pnl-acts gde-acts">
        <UiButton size="sm" :loading="busy" @click="load"
          ><UiIcon name="redo" :size="12" />{{ t('gitDeployments.refreshEvents') }}</UiButton
        >
      </div>
      <p v-if="error" role="alert">{{ error }}</p>
      <UiSkeleton
        v-else-if="busy && !events.length"
        :lines="3"
        :label="t('gitDeployments.loadingEvents')"
      />
      <p v-else-if="!busy && !events.length" class="pnl-empty">{{
        t('gitDeployments.noEvents')
      }}</p>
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
      <div v-if="commitStatusSummary && commitStatusSummary.total" class="gde-statuses">
        <div class="muted" style="font-size: 12px">
          {{
            t('gitDeployments.commitStatusSummary', {
              delivered: commitStatusSummary.delivered,
              queued: commitStatusSummary.pending + commitStatusSummary.sending,
            })
          }}
          <span
            v-if="commitStatusSummary.failed"
            style="color: var(--err); font-weight: 600"
            role="alert"
          >
            · {{ t('gitDeployments.failedCount', { count: commitStatusSummary.failed }) }}</span
          >
        </div>
        <ul class="gde-status-list">
          <li v-for="status in commitStatuses" :key="status.statusId">
            <UiBadge
              :tone="
                status.status === 'failed' ? 'err' : status.status === 'delivered' ? 'ok' : 'info'
              "
              dot
              >{{ status.status }}</UiBadge
            >
            <code>{{ status.context }}</code>
            <span>{{ status.state }} · {{ status.description }}</span>
            <span v-if="status.attempts" class="pnl-sub"
              >·
              {{
                t('gitDeployments.attemptCount', {
                  attempt: status.attempts,
                  max: status.maxAttempts,
                })
              }}</span
            >
            <span v-if="status.lastError" style="color: var(--err)">
              · {{ status.lastError }}
            </span>
          </li>
        </ul>
      </div>
    </div>
  </details>
  <GitStageLogs :job="job" />
</template>
<style scoped>
.gde-body {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.gde-acts {
  justify-content: flex-end;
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
.gde-statuses {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-top: 8px;
  border-top: 1px solid var(--b1);
}
.gde-status-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin: 0;
  padding: 0;
  list-style: none;
  color: var(--t2);
  font-size: 12.5px;
}
</style>
