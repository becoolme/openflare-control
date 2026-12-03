<script setup lang="ts">
import type { DeploySourceInput } from '~/composables/useConsoleApi'
const props = defineProps<{
  cell: string
  team: string
  name: string
  role: 'viewer' | 'deployer'
}>()
const cellPath = '/api/v1/cells/' + encodeURIComponent(props.cell)
const base =
  cellPath +
  '/teams/' +
  encodeURIComponent(props.team) +
  '/workers/' +
  encodeURIComponent(props.name)
const { data, error, refresh, pending } = await useAsyncData('member-status:' + base, async () => {
  const [metrics, events] = await Promise.all([
    consoleApi<{ requests: number; errors: number; windowMs: number }>(base + '/metrics'),
    consoleApi<{ logs: { id: string; tsMs: number; message: string }[] }>(
      cellPath + '/logs?workerId=' + encodeURIComponent(props.team + ':' + props.name) + '&limit=50'
    ),
  ])
  return { metrics, logs: events.logs }
})
const modules = ref<DeploySourceInput['modules']>([])
const main = ref('')
const file = ref('')
const active = computed(() => modules.value.find((m) => m.name === file.value))
const baseline = ref<string | null>(null)
const busy = ref(false)
const uploading = ref(false)
const failure = ref('')
const result = ref('')
async function edit() {
  busy.value = true
  modules.value = []
  failure.value = ''
  result.value = ''
  try {
    const state = await consoleApi<{ activeVersionId: string | null }>(base + '/deployment-state')
    const src = state.activeVersionId
      ? await consoleApi<Pick<DeploySourceInput, 'modules'> & { mainModule: string }>(
          base + '/versions/' + encodeURIComponent(state.activeVersionId) + '/source'
        )
      : {
          mainModule: 'main.js',
          modules: [
            {
              name: 'main.js',
              type: 'esModule' as const,
              text: 'export default { fetch() { return new Response("Hello") } }',
            },
          ],
        }
    baseline.value = state.activeVersionId
    modules.value = src.modules
    main.value = file.value = src.mainModule
  } catch (e) {
    failure.value = e instanceof Error ? e.message : String(e)
  } finally {
    busy.value = false
  }
}
async function deploy() {
  busy.value = true
  failure.value = ''
  try {
    const response = await apiDeploySource(props.cell, props.team, props.name, {
      baseVersionId: baseline.value,
      mainModule: main.value,
      modules: modules.value,
      activate: true,
      publish: true,
    })
    result.value = 'Published revision ' + response.revision
    modules.value = []
  } catch (e) {
    failure.value = e instanceof Error ? e.message : String(e)
  } finally {
    busy.value = false
  }
}
</script>
<template>
  <section class="member-worker">
    <UiButton size="sm" :disabled="pending" @click="refresh()">Refresh activity</UiButton>
    <p v-if="error" role="alert">{{ error.message }}</p>
    <template v-else-if="data"
      ><p
        ><UiNum :value="data.metrics.requests" /> requests ·
        <UiNum :value="data.metrics.errors" /> errors · last
        {{ data.metrics.windowMs / 60000 }} min</p
      >
      <h2>Recent logs</h2><p v-if="!data.logs.length">No log entries</p>
      <table v-else class="tbl"
        ><thead
          ><tr><th>Time</th><th>Message</th></tr></thead
        ><tbody
          ><tr v-for="entry in data.logs" :key="entry.id"
            ><td>{{ new Date(entry.tsMs).toLocaleString() }}</td
            ><td>{{ entry.message }}</td></tr
          ></tbody
        ></table
      ></template
    >
    <template v-if="role === 'deployer'"
      ><UiButton :disabled="busy || uploading" @click="edit()">Open source editor</UiButton>
      <fieldset v-if="modules.length" :disabled="busy || uploading"
        ><label
          >Module
          <select v-model="file"
            ><option v-for="m in modules" :key="m.name">{{ m.name }}</option></select
          ></label
        >
        <label v-if="active && 'text' in active"
          >Source <textarea v-model="active.text" rows="12" spellcheck="false" />
        </label>
        <WorkerModules
          v-model="modules"
          v-model:main="main"
          v-model:selected="file"
          v-model:loading="uploading"
        />
        <UiButton @click="deploy()">Publish source</UiButton></fieldset
      >
      <p v-if="failure" role="alert">{{ failure }}</p><p v-if="result" role="status">{{
        result
      }}</p>
    </template>
  </section>
</template>
<style scoped>
.member-worker {
  width: 100%;
  display: grid;
  gap: 12px;
  justify-items: start;
}
fieldset {
  width: 100%;
  border: 0;
  display: grid;
  gap: 10px;
  padding: 0;
}
textarea {
  width: 100%;
  display: block;
  font: inherit;
  font-family: monospace;
}
td {
  overflow-wrap: anywhere;
}
</style>
