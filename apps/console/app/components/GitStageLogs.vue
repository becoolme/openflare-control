<script setup lang="ts">
import type { GitDeploymentJobInfo } from '~/composables/useConsoleApi'
type Stage = { stage: string; attempt: number; bytes: number; truncated: boolean }
const props = defineProps<{ job: GitDeploymentJobInfo }>()
const base = computed(() => {
  const j = props.job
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
  if (!opened.value) return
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
  <details @toggle="toggle"
    ><summary>Stage logs</summary>
    <template v-if="opened"
      ><label
        >Attempt and stage
        <select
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
          ></select
        ></label
      >
      <UiButton size="sm" :disabled="pending" @click="load()">Refresh stages</UiButton>
      <p v-if="error" role="alert">{{ error }}</p><p v-else-if="pending">Loading…</p>
      <p v-else-if="!stages.length">No retained stage logs</p>
      <div v-else-if="output"
        ><p v-if="output.truncated">Output exceeded the capture limit.</p>
        <template v-if="output.stdout"
          ><strong>{{ operation ? 'Result' : 'stdout' }}</strong
          ><pre>{{ output.stdout }}</pre>
        </template>
        <template v-if="output.stderr"
          ><strong>{{ operation ? 'Error' : 'stderr' }}</strong
          ><pre>{{ output.stderr }}</pre>
        </template>
        <p v-if="!output.truncated && !output.stdout && !output.stderr">No output</p>
      </div>
    </template>
  </details>
</template>
<style scoped>
pre {
  max-height: 25rem;
  overflow: auto;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
select {
  max-width: 100%;
}
</style>
