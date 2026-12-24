<script setup lang="ts">
import type { GitDeploymentJobInfo } from '~/composables/useConsoleApi'
import { useI18n } from '~/composables/useI18n'
import { formatBytes } from '~/utils/format'
type Stage = { stage: string; attempt: number; bytes: number; truncated: boolean }
const { t } = useI18n()
const props = defineProps<
  | { job: GitDeploymentJobInfo; logsBase?: never; poll?: boolean }
  | { job?: never; logsBase: string; poll?: boolean }
>()
const base = computed(() => {
  if (props.logsBase) return props.logsBase
  const j = props.job
  if (!j) return ''
  return (
    '/api/v1/cells/' +
    encodeURIComponent(j.cellId) +
    '/teams/' +
    encodeURIComponent(j.teamId) +
    '/workers/' +
    encodeURIComponent(j.workerName) +
    '/git-deploy/jobs/' +
    encodeURIComponent(j.deploymentId) +
    '/logs'
  )
})
const stages = ref<Stage[]>([])
type StageContent = { stdout: string; stderr: string; truncated: boolean }
const output = ref<StageContent | null>(null)
const selected = ref('')
const operation = computed(() =>
  ['upload', 'deploy', 'verify'].includes(selected.value.split('/')[1] ?? '')
)
const opened = ref(false)
const pending = ref(false)
const error = ref('')
const lastPollError = ref('')
let generation = 0
let pollTimer: ReturnType<typeof setTimeout> | null = null
let disposed = false
async function load(key = '', silent = false) {
  const request = ++generation
  if (!silent) {
    error.value = ''
    output.value = null
    selected.value = key
  }
  if (!opened.value || !base.value) return
  if (!silent) pending.value = true
  try {
    if (key) {
      const [attempt = '', stage = ''] = key.split('/')
      const result = await consoleApi<{ log: StageContent }>(
        base.value + '/' + encodeURIComponent(attempt) + '/' + encodeURIComponent(stage)
      )
      if (generation === request) output.value = result.log
    } else {
      const result = await consoleApi<{ logs: Stage[] }>(base.value)
      if (generation === request) stages.value = result.logs
    }
    // Only a fresh stage list clears the stale notice: a successful
    // stage-content poll must not hide that the list itself failed to refresh.
    if (request === generation && !key) lastPollError.value = ''
  } catch (e) {
    // A silent live refresh keeps the last good stage list/output visible;
    // only a user-triggered load reports the failure in place of the log.
    // Either way the failure is recorded so the retained logs are not
    // mistaken for current ones.
    if (request === generation) {
      if (silent) lastPollError.value = e instanceof Error ? e.message : String(e)
      else error.value = e instanceof Error ? e.message : String(e)
    }
  } finally {
    if (request === generation) pending.value = false
  }
}
function stopPolling() {
  if (pollTimer !== null) {
    clearTimeout(pollTimer)
    pollTimer = null
  }
}
const isHidden = () => typeof document !== 'undefined' && document.hidden
function refreshPolling() {
  return load('', true)
    .then(() => (selected.value ? load(selected.value, true) : undefined))
    .catch(() => undefined)
}
function schedulePolling() {
  stopPolling()
  if (disposed || !props.poll || !opened.value || isHidden()) return
  pollTimer = setTimeout(() => {
    pollTimer = null
    void refreshPolling().then(() => schedulePolling())
  }, 3000)
}
// Pause polling while the tab is hidden; on becoming visible again refresh
// once immediately when the panel is open instead of waiting 3s.
function onVisibilityChange() {
  if (isHidden()) {
    stopPolling()
    return
  }
  if (!disposed && props.poll && opened.value) void refreshPolling().then(() => schedulePolling())
}
if (typeof document !== 'undefined')
  document.addEventListener('visibilitychange', onVisibilityChange)
function toggle(event: Event) {
  opened.value = (event.target as HTMLDetailsElement).open
  if (!opened.value) {
    stages.value = []
    stopPolling()
    return
  }
  void load().then(() => schedulePolling())
}
watch(base, () => {
  stages.value = []
  output.value = null
  void load().then(() => schedulePolling())
})
watch(
  () => props.poll,
  (poll) => {
    if (poll && opened.value) schedulePolling()
    else stopPolling()
  }
)
onBeforeUnmount(() => {
  disposed = true
  stopPolling()
  if (typeof document !== 'undefined')
    document.removeEventListener('visibilitychange', onVisibilityChange)
})
</script>
<template>
  <details class="card gsl" @toggle="toggle"
    ><summary>{{ t('gitStageLogs.title') }}</summary>
    <div v-if="opened" class="gsl-body"
      ><div class="pnl-form control-row"
        ><label class="control-field"
          >{{ t('gitStageLogs.attemptAndStage') }}
          <UiSelect
            :aria-label="t('gitStageLogs.attemptAndStage')"
            :value="selected"
            @change="load(($event.target as HTMLSelectElement).value)"
          >
            <option value="">{{ t('gitStageLogs.selectStage') }}</option><option
              v-for="s in stages"
              :key="s.attempt + '/' + s.stage"
              :value="s.attempt + '/' + s.stage"
              >{{ t('gitStageLogs.attemptLabel', { attempt: s.attempt }) }} · {{ s.stage }} ·
              {{ formatBytes(s.bytes) }}</option
            ></UiSelect
          ></label
        >
        <UiButton size="sm" :disabled="pending" @click="load()"
          ><UiIcon name="redo" :size="12" />{{ t('gitStageLogs.refreshStages') }}</UiButton
        ></div
      >
      <p v-if="lastPollError && !error" role="alert" class="pnl-note"
        >{{ t('gitStageLogs.pollFailed', { error: lastPollError }) }}
        <UiButton size="sm" @click="load()">{{ t('common.retry') }}</UiButton></p
      >
      <p v-if="error" role="alert">{{ error }}</p><UiSkeleton v-else-if="pending" :lines="4" />
      <p v-else-if="!stages.length" class="pnl-empty">{{ t('gitStageLogs.empty') }}</p>
      <div v-else-if="output" class="gsl-out"
        ><p v-if="output.truncated" class="pnl-note">{{ t('gitStageLogs.truncated') }}</p>
        <template v-if="output.stdout"
          ><strong class="gsl-lbl">{{
            operation ? t('gitStageLogs.result') : t('gitStageLogs.stdout')
          }}</strong
          ><pre>{{ output.stdout }}</pre>
        </template>
        <template v-if="output.stderr"
          ><strong class="gsl-lbl">{{
            operation ? t('gitStageLogs.error') : t('gitStageLogs.stderr')
          }}</strong
          ><pre>{{ output.stderr }}</pre>
        </template>
        <p v-if="!output.truncated && !output.stdout && !output.stderr" class="pnl-note">{{
          t('gitStageLogs.noOutput')
        }}</p>
      </div>
    </div>
  </details>
</template>
<style scoped>
.gsl-body,
.gsl-out {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.gsl-lbl {
  color: var(--t2);
  font-size: 12.5px;
  font-weight: 600;
}
pre {
  max-height: 25rem;
  margin: 0;
  padding: 10px 12px;
  overflow: auto;
  border: 1px solid var(--b1);
  border-radius: 8px;
  background: var(--s2);
  font-family: 'Geist Mono', monospace;
  font-size: 12px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
select {
  max-width: 100%;
}
</style>
