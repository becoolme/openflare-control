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
const { data, error, refresh, pending } = useLazyAsyncData('member-status:' + base, async () => {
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
const snapshot = ref('')
const dirty = computed(
  () =>
    modules.value.length > 0 &&
    JSON.stringify({ modules: modules.value, main: main.value }) !== snapshot.value
)
const confirmReload = ref(false)
const confirmPublish = ref(false)
const busy = ref(false)
const uploading = ref(false)
const failure = ref('')
const failureDetail = ref('')
const result = ref('')
function openOrReload() {
  if (!modules.value.length || !dirty.value) {
    confirmReload.value = false
    void edit()
    return
  }
  confirmReload.value = true
}
async function edit() {
  confirmReload.value = false
  confirmPublish.value = false
  busy.value = true
  modules.value = []
  snapshot.value = ''
  failure.value = ''
  failureDetail.value = ''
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
    snapshot.value = JSON.stringify({ modules: modules.value, main: main.value })
  } catch (e) {
    failure.value =
      'Could not load the source — try opening the source editor again. If it keeps failing, check the worker’s cell is reachable, then escalate with the detail below.'
    failureDetail.value = e instanceof Error ? e.message : String(e)
  } finally {
    busy.value = false
  }
}
async function deploy() {
  confirmPublish.value = false
  busy.value = true
  failure.value = ''
  failureDetail.value = ''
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
    snapshot.value = ''
  } catch (e) {
    failure.value =
      'Publish failed — your edits are kept. Fix the error and publish again, or re-open the source editor to reload the active version.'
    failureDetail.value = e instanceof Error ? e.message : String(e)
  } finally {
    busy.value = false
  }
}
</script>
<template>
  <section class="card pnl" aria-label="Worker activity">
    <div class="pnl-h">
      <div class="pnl-hd">
        <h2 class="pnl-t">Recent activity</h2>
        <p v-if="data" class="pnl-sub"
          ><UiNum :value="data.metrics.requests" /> requests ·
          <UiNum :value="data.metrics.errors" /> errors · last
          {{ data.metrics.windowMs / 60000 }} min</p
        >
      </div>
      <div class="pnl-acts"
        ><UiButton size="sm" :disabled="pending" @click="refresh()"
          ><UiIcon name="redo" :size="12" /> Refresh activity</UiButton
        ></div
      >
    </div>
    <UiBanner v-if="error" tone="err" icon="warn" role="alert">
      <span>Could not load activity — try Refresh. </span>
      <details>
        <summary>Details</summary>
        {{ error.message }}
      </details>
    </UiBanner>
    <template v-else-if="data"
      ><p v-if="!data.logs.length" class="pnl-empty">No log entries</p>
      <table v-else class="tbl"
        ><thead
          ><tr><th style="width: 200px">Time</th><th>Message</th></tr></thead
        ><tbody
          ><tr v-for="entry in data.logs" :key="entry.id"
            ><td class="mono">{{ new Date(entry.tsMs).toLocaleString() }}</td
            ><td>{{ entry.message }}</td></tr
          ></tbody
        ></table
      ></template
    >
  </section>
  <section v-if="role === 'deployer'" class="card pnl" aria-label="Worker source">
    <div class="pnl-h">
      <h2 class="pnl-t">Source</h2>
      <div class="pnl-acts"
        ><UiButton size="sm" :disabled="busy || uploading" @click="openOrReload()">{{
          modules.length ? 'Reload source' : 'Open source editor'
        }}</UiButton></div
      >
    </div>
    <div
      v-if="confirmReload"
      class="pnl-note"
      role="alertdialog"
      aria-label="Confirm reload source"
    >
      Reloading discards your unsaved source edits.
      <UiButton size="sm" class="danger" :disabled="busy || uploading" @click="edit()"
        >Confirm reload</UiButton
      >
      <UiButton size="sm" :disabled="busy || uploading" @click="confirmReload = false"
        >Cancel</UiButton
      >
    </div>
    <fieldset v-if="modules.length" class="pnl-form mw-editor" :disabled="busy || uploading"
      ><label class="control-field"
        >Module
        <UiSelect v-model="file"
          ><option v-for="m in modules" :key="m.name">{{ m.name }}</option></UiSelect
        ></label
      >
      <label v-if="active && 'text' in active" class="control-field"
        >Source <textarea v-model="active.text" rows="12" spellcheck="false" />
      </label>
      <WorkerModules
        v-model="modules"
        v-model:main="main"
        v-model:selected="file"
        v-model:loading="uploading"
      />
      <div
        v-if="confirmPublish"
        class="pnl-note"
        role="alertdialog"
        aria-label="Confirm publish source"
      >
        Publish {{ main }} ({{ modules.length }} module{{ modules.length === 1 ? '' : 's' }})? This
        deploys and activates it on the live Worker.
        <UiButton variant="primary" :disabled="busy || uploading" @click="deploy()">{{
          busy ? 'Publishing…' : 'Confirm publish'
        }}</UiButton>
        <UiButton :disabled="busy || uploading" @click="confirmPublish = false">Cancel</UiButton>
      </div>
      <div class="pnl-form-acts"
        ><UiButton variant="primary" :disabled="busy || uploading" @click="confirmPublish = true">{{
          busy ? 'Publishing…' : 'Publish source'
        }}</UiButton></div
      ></fieldset
    >
    <p v-else class="pnl-empty">Open the source editor to load the active modules.</p>
    <UiBanner v-if="failure" tone="err" icon="warn" role="alert">
      <span>{{ failure }} </span>
      <details v-if="failureDetail">
        <summary>Details</summary>
        {{ failureDetail }}
      </details>
    </UiBanner>
    <p v-if="result" class="pnl-note" role="status">{{ result }}</p>
  </section>
</template>
<style scoped>
.mw-editor {
  display: grid;
  gap: 12px;
  margin: 0;
  min-width: 0;
}
.mw-editor select,
.mw-editor textarea {
  width: 100%;
}
textarea {
  display: block;
  font-family: 'Geist Mono', monospace;
  font-size: 12.5px;
}
td {
  overflow-wrap: anywhere;
}
</style>
