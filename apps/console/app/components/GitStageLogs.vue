<script setup lang="ts">
import type { GitDeploymentJobInfo } from '~/composables/useConsoleApi'
import { formatBytes } from '~/utils/format'
type Stage = { stage: string; attempt: number; bytes: number; truncated: boolean }
const props = defineProps<
  { job: GitDeploymentJobInfo; logsBase?: never } | { job?: never; logsBase: string }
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
let generation = 0
async function load(key = '') {
  const request = ++generation
  error.value = ''
  output.value = null
  selected.value = key
  if (!opened.value || !base.value) return
  pending.value = true
  try {
    if (key) {
      const result = await consoleApi<{ log: StageContent }>(base.value + '/' + key)
      if (generation === request) output.value = result.log
    } else {
      const result = await consoleApi<{ logs: Stage[] }>(base.value)
      if (generation === request) stages.value = result.logs
    }
  } catch (e) {
    if (request === generation) error.value = e instanceof Error ? e.message : String(e)
  } finally {
    if (request === generation) pending.value = false
  }
}
function toggle(event: Event) {
  opened.value = (event.target as HTMLDetailsElement).open
  if (!opened.value) stages.value = []
  void load()
}
watch(base, () => {
  stages.value = []
  void load()
})
</script>
<template>
  <details class="card gsl" @toggle="toggle"
    ><summary>Stage logs</summary>
    <div v-if="opened" class="gsl-body"
      ><div class="pnl-form control-row"
        ><label class="control-field"
          >Attempt and stage
          <UiSelect
            aria-label="Attempt and stage"
            :value="selected"
            @change="load(($event.target as HTMLSelectElement).value)"
          >
            <option value="">Select stage</option
            ><option
              v-for="s in stages"
              :key="s.attempt + '/' + s.stage"
              :value="s.attempt + '/' + s.stage"
              >Attempt {{ s.attempt }} · {{ s.stage }} · {{ formatBytes(s.bytes) }}</option
            ></UiSelect
          ></label
        >
        <UiButton size="sm" :disabled="pending" @click="load()"
          ><UiIcon name="redo" :size="12" />Refresh stages</UiButton
        ></div
      >
      <p v-if="error" role="alert">{{ error }}</p><UiSkeleton v-else-if="pending" :lines="4" />
      <p v-else-if="!stages.length" class="pnl-empty">No retained stage logs</p>
      <div v-else-if="output" class="gsl-out"
        ><p v-if="output.truncated" class="pnl-note">Output exceeded the capture limit.</p>
        <template v-if="output.stdout"
          ><strong class="gsl-lbl">{{ operation ? 'Result' : 'stdout' }}</strong
          ><pre>{{ output.stdout }}</pre>
        </template>
        <template v-if="output.stderr"
          ><strong class="gsl-lbl">{{ operation ? 'Error' : 'stderr' }}</strong
          ><pre>{{ output.stderr }}</pre>
        </template>
        <p v-if="!output.truncated && !output.stdout && !output.stderr" class="pnl-note"
          >No output</p
        >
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
