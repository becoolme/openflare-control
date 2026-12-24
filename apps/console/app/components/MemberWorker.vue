<script setup lang="ts">
import { nextTick, watch } from 'vue'
import type { DeploySourceInput } from '~/composables/useConsoleApi'
import { useI18n } from '~/composables/useI18n'
import { useDirtyGuard } from '~/composables/useDirtyGuard'

const props = defineProps<{
  cell: string
  team: string
  name: string
  role: 'viewer' | 'deployer' | 'owner'
}>()
const { t } = useI18n()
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
useDirtyGuard(dirty, { contextSensitive: false })
const confirmReload = ref(false)
const confirmPublish = ref(false)
const busy = ref(false)
const uploading = ref(false)
const failure = ref('')
const failureDetail = ref('')
const result = ref('')
// Both confirmation bars leave their trigger buttons mounted, so the
// clicked element can be kept and refocused when the bar goes away.
let reloadTrigger: HTMLElement | null = null
let publishTrigger: HTMLElement | null = null
function eventTrigger(event: MouseEvent) {
  return (
    (event.currentTarget as HTMLElement | null) ??
    (document.activeElement instanceof HTMLElement ? document.activeElement : null)
  )
}
watch(confirmReload, async (armed) => {
  if (!armed) return
  await nextTick()
  document.querySelector<HTMLElement>('[data-test="member-confirm-reload"]')?.focus()
})
watch(confirmPublish, async (armed) => {
  if (!armed) return
  await nextTick()
  document.querySelector<HTMLElement>('[data-test="member-confirm-publish"]')?.focus()
})
async function restoreReloadFocus() {
  await nextTick()
  const trigger = reloadTrigger
  reloadTrigger = null
  if (trigger?.isConnected) trigger.focus()
}
async function restorePublishFocus() {
  await nextTick()
  const trigger = publishTrigger
  publishTrigger = null
  if (trigger?.isConnected) trigger.focus()
}
function cancelReload() {
  if (busy.value || uploading.value) return
  confirmReload.value = false
  void restoreReloadFocus()
}
function cancelPublish() {
  if (busy.value || uploading.value) return
  confirmPublish.value = false
  void restorePublishFocus()
}
function armPublish(event: MouseEvent) {
  publishTrigger = eventTrigger(event)
  confirmPublish.value = true
}
function openOrReload(event?: MouseEvent) {
  if (!modules.value.length || !dirty.value) {
    confirmReload.value = false
    void edit()
    return
  }
  reloadTrigger = event ? eventTrigger(event) : reloadTrigger
  confirmReload.value = true
}
async function edit() {
  const wasArmed = confirmReload.value
  confirmReload.value = false
  confirmPublish.value = false
  publishTrigger = null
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
    failure.value = t('memberWorker.sourceLoadFailed')
    failureDetail.value = e instanceof Error ? e.message : String(e)
  } finally {
    busy.value = false
    if (wasArmed) await restoreReloadFocus()
  }
}
async function deploy() {
  const wasArmed = confirmPublish.value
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
    result.value = t('memberWorker.publishedRevision', { revision: String(response.revision) })
    modules.value = []
    snapshot.value = ''
  } catch (e) {
    failure.value = t('memberWorker.publishFailed')
    failureDetail.value = e instanceof Error ? e.message : String(e)
  } finally {
    busy.value = false
    if (wasArmed) await restorePublishFocus()
  }
}
</script>
<template>
  <section class="card pnl" :aria-label="t('memberWorker.activityAria')">
    <div class="pnl-h">
      <div class="pnl-hd">
        <h2 class="pnl-t">{{ t('memberWorker.recentActivity') }}</h2>
        <p v-if="data" class="pnl-sub"
          ><UiNum :value="data.metrics.requests" /> {{ t('memberWorker.requests') }} ·
          <UiNum :value="data.metrics.errors" /> {{ t('memberWorker.errors') }} ·
          {{ t('memberWorker.lastMinutes', { minutes: data.metrics.windowMs / 60000 }) }}</p
        >
      </div>
      <div class="pnl-acts"
        ><UiButton size="sm" :disabled="pending" @click="refresh()"
          ><UiIcon name="redo" :size="12" /> {{ t('memberWorker.refreshActivity') }}</UiButton
        ></div
      >
    </div>
    <UiBanner v-if="error" tone="err" icon="warn" role="alert">
      <span>{{ t('memberWorker.activityLoadFailed') }} </span>
      <details>
        <summary>{{ t('common.details') }}</summary>
        {{ error.message }}
      </details>
    </UiBanner>
    <template v-else-if="data"
      ><p v-if="!data.logs.length" class="pnl-empty">{{ t('memberWorker.noLogs') }}</p>
      <table v-else class="tbl"
        ><thead
          ><tr
            ><th style="width: 200px">{{ t('common.time') }}</th
            ><th>{{ t('common.message') }}</th></tr
          ></thead
        ><tbody
          ><tr v-for="entry in data.logs" :key="entry.id"
            ><td class="mono">{{ new Date(entry.tsMs).toLocaleString() }}</td
            ><td>{{ entry.message }}</td></tr
          ></tbody
        ></table
      ></template
    >
    <UiSkeleton v-else :lines="4" />
  </section>
  <section
    v-if="role === 'deployer' || role === 'owner'"
    class="card pnl"
    :aria-label="t('memberWorker.sourceAria')"
  >
    <div class="pnl-h">
      <h2 class="pnl-t">{{ t('memberWorker.source') }}</h2>
      <div class="pnl-acts"
        ><UiButton size="sm" :disabled="busy || uploading" @click="openOrReload($event)">{{
          modules.length ? t('memberWorker.reloadSource') : t('memberWorker.openEditor')
        }}</UiButton></div
      >
    </div>
    <div
      v-if="confirmReload"
      class="pnl-note"
      role="group"
      :aria-label="t('memberWorker.confirmReloadAria')"
      @keydown.esc.prevent="cancelReload"
    >
      {{ t('memberWorker.reloadDiscards') }}
      <UiButton
        size="sm"
        class="danger"
        data-test="member-confirm-reload"
        :aria-label="t('memberWorker.confirmReloadAria')"
        :disabled="busy || uploading"
        @click="edit()"
        >{{ t('memberWorker.confirmReload') }}</UiButton
      >
      <UiButton size="sm" :disabled="busy || uploading" @click="cancelReload">{{
        t('common.cancel')
      }}</UiButton>
    </div>
    <fieldset v-if="modules.length" class="pnl-form mw-editor" :disabled="busy || uploading"
      ><label class="control-field"
        >{{ t('memberWorker.module') }}
        <UiSelect v-model="file"
          ><option v-for="m in modules" :key="m.name">{{ m.name }}</option></UiSelect
        ></label
      >
      <label v-if="active && 'text' in active" class="control-field"
        >{{ t('memberWorker.source') }}
        <textarea v-model="active.text" rows="12" spellcheck="false" />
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
        role="group"
        :aria-label="t('memberWorker.confirmPublishAria')"
        @keydown.esc.prevent="cancelPublish"
      >
        {{
          t(
            modules.length === 1
              ? 'memberWorker.confirmPublishOne'
              : 'memberWorker.confirmPublishMany',
            { main, count: modules.length }
          )
        }}
        <UiButton
          variant="primary"
          data-test="member-confirm-publish"
          :aria-label="t('memberWorker.confirmPublishButtonAria', { main })"
          :disabled="busy || uploading"
          @click="deploy()"
          >{{ busy ? t('memberWorker.publishing') : t('memberWorker.confirmPublish') }}</UiButton
        >
        <UiButton :disabled="busy || uploading" @click="cancelPublish">{{
          t('common.cancel')
        }}</UiButton>
      </div>
      <div class="pnl-form-acts"
        ><UiButton variant="primary" :disabled="busy || uploading" @click="armPublish">{{
          busy ? t('memberWorker.publishing') : t('memberWorker.publish')
        }}</UiButton></div
      ></fieldset
    >
    <UiSkeleton v-else-if="busy" :lines="6" />
    <p v-else class="pnl-empty">{{ t('memberWorker.editorEmpty') }}</p>
    <UiBanner v-if="failure" tone="err" icon="warn" role="alert">
      <span>{{ failure }} </span>
      <details v-if="failureDetail">
        <summary>{{ t('common.details') }}</summary>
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
