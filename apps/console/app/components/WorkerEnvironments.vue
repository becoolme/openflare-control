<script setup lang="ts">
import { useI18n } from '~/composables/useI18n'
import { useDirtyGuard } from '~/composables/useDirtyGuard'
import { workerPath } from '~/utils/workerPath'

const props = defineProps<{ cell: string; team: string; worker: string }>()
const { t } = useI18n()
interface Member {
  cellId: string
  name: string
  environment: string
  activeVersionId: string | null
  bindings: { name: string; type: string; resourceId?: string }[]
  vars: Record<string, string>
  jsonVars: Record<string, unknown> | null
  secretKeys: string[]
  hostnames: string[]
}
const url = computed(
  () =>
    '/api/v1/cells/' +
    encodeURIComponent(props.cell) +
    '/teams/' +
    encodeURIComponent(props.team) +
    '/workers/' +
    encodeURIComponent(props.worker) +
    '/environment'
)
const { data, error, refresh } = useAsyncData(
  () => url.value,
  () =>
    consoleApi<{ project: string | null; environment: string | null; members: Member[] }>(url.value)
)
const project = ref('')
const environment = ref('')
const editing = ref(false)
const environmentDirty = computed(
  () =>
    editing.value &&
    (project.value !== (data.value?.project ?? '') ||
      environment.value !== (data.value?.environment ?? ''))
)
useDirtyGuard(environmentDirty)
const action = useAction()
const { cellId } = useCellSelection()
const router = useRouter()
const confirmUnlink = ref(false)
function cancelEditing() {
  editing.value = false
  confirmUnlink.value = false
}
function edit() {
  // Re-clicking Edit while the form is open must not discard typed edits.
  if (editing.value) return
  confirmUnlink.value = false
  project.value = data.value?.project ?? ''
  environment.value = data.value?.environment ?? ''
  editing.value = true
}
async function save(remove = false) {
  if (remove) confirmUnlink.value = false
  const result = await action.run(() =>
    consoleApi(
      url.value,
      remove
        ? { method: 'DELETE' }
        : { method: 'PUT', body: { project: project.value, environment: environment.value } }
    )
  )
  if (result !== undefined) {
    editing.value = false
    await refresh()
  }
}
async function openMember(member: Member) {
  cellId.value = member.cellId
  await router.push(workerPath({ name: member.name, teamId: props.team }, '/settings'))
}
const other = ref('')
const current = computed(() =>
  data.value?.members.find((m) => m.name === props.worker && m.cellId === props.cell)
)
const peers = computed(
  () => data.value?.members.filter((m) => m.environment !== current.value?.environment) ?? []
)
const comparison = computed(
  () => peers.value.find((m) => m.environment === other.value) ?? peers.value[0]
)
function settings(member: Member) {
  const values = new Map<string, string>()
  for (const b of member.bindings)
    values.set(t('workerEnvironments.bindingRow', { name: b.name }), JSON.stringify(b))
  for (const [k, v] of Object.entries({ ...member.vars, ...member.jsonVars }))
    values.set(t('workerEnvironments.variableRow', { name: k }), JSON.stringify(v))
  for (const key of member.secretKeys)
    values.set(t('workerEnvironments.secretRow', { name: key }), t('workerEnvironments.configured'))
  values.set(t('workerEnvironments.hostnames'), member.hostnames.join(', '))
  return values
}
const diff = computed(() => {
  if (!current.value || !comparison.value) return []
  const a = settings(current.value),
    b = settings(comparison.value)
  return [...new Set([...a.keys(), ...b.keys()])]
    .sort()
    .filter((k) => a.get(k) !== b.get(k))
    .map((key) => ({ key, here: a.get(key) ?? '—', there: b.get(key) ?? '—' }))
})
</script>
<template>
  <section class="card pnl environments" :class="{ 'env-wait': !data }">
    <header class="pnl-h"
      ><h3 class="pnl-t">{{ t('workerEnvironments.title') }}</h3
      ><div class="pnl-acts"
        ><UiButton size="sm" :disabled="editing || !data" @click="edit">{{
          data?.project ? t('jsonEditor.edit') : t('workerEnvironments.assign')
        }}</UiButton></div
      ></header
    >
    <p v-if="error || action.error.value" role="alert"
      >{{ error?.message || action.error.value }}
      <UiButton
        v-if="error"
        variant="secondary"
        size="sm"
        style="margin-left: 10px"
        @click="refresh()"
        >{{ t('common.retry') }}</UiButton
      ></p
    >
    <form v-if="editing" class="pnl-form control-row" @submit.prevent="save()">
      <label class="control-field"
        >{{ t('workerEnvironments.project') }}
        <input
          v-model.trim="project"
          required
          pattern="[a-z0-9][a-z0-9\-]{0,62}"
          placeholder="my-app"
      /></label>
      <label class="control-field"
        >{{ t('workerEnvironments.environment') }}
        <input
          v-model.trim="environment"
          required
          pattern="[a-z0-9][a-z0-9\-]{0,62}"
          placeholder="staging"
      /></label>
      <UiButton type="submit" variant="primary" :disabled="action.pending.value">{{
        t('runtimeSettings.save')
      }}</UiButton><UiButton size="sm" :disabled="action.pending.value" @click="cancelEditing">{{
        t('common.cancel')
      }}</UiButton>
      <template v-if="data?.project && !confirmUnlink">
        <UiButton
          size="sm"
          class="danger env-unlink"
          :disabled="action.pending.value"
          @click="confirmUnlink = true"
          >{{ t('workerEnvironments.unlink') }}</UiButton
        >
      </template>
      <template v-else-if="data?.project">
        <span
          class="pnl-note"
          role="alertdialog"
          :aria-label="t('workerEnvironments.confirmUnlinkAria')"
        >
          {{
            t('workerEnvironments.confirmUnlinkPrompt', {
              project: data.project,
              environment: data.environment ?? '',
            })
          }}
          <UiButton size="sm" class="danger" :disabled="action.pending.value" @click="save(true)">{{
            t('workerEnvironments.confirmUnlink')
          }}</UiButton>
          <UiButton size="sm" :disabled="action.pending.value" @click="confirmUnlink = false">{{
            t('common.cancel')
          }}</UiButton>
        </span>
      </template>
    </form>
    <UiSkeleton v-if="!data && !error" :lines="3" :label="t('workerEnvironments.loading')" />
    <template v-else-if="data?.project">
      <p class="pnl-note">{{ data.project }} / {{ data.environment }}</p>
      <table class="tbl"
        ><thead
          ><tr
            ><th>{{ t('workerEnvironments.environment') }}</th
            ><th>{{ t('secretReferences.worker') }}</th
            ><th>{{ t('common.cell') }}</th
            ><th>{{ t('workerEnvironments.activeVersion') }}</th></tr
          ></thead
        >
        <tbody
          ><tr v-for="m in data.members" :key="m.environment"
            ><td>{{ m.environment }}</td
            ><td
              ><UiButton size="sm" @click="openMember(m)">{{ m.name }}</UiButton></td
            ><td>{{ m.cellId }}</td
            ><td class="mono">{{ m.activeVersionId ?? '—' }}</td></tr
          ></tbody
        >
      </table>
      <details v-if="comparison" class="env-compare"
        ><summary>{{ t('workerEnvironments.compare') }}</summary>
        <div class="env-compare-body">
          <div class="control-row"
            ><label class="control-field"
              >{{ t('workerEnvironments.compareWith') }}
              <UiSelect
                :value="comparison.environment"
                @change="other = ($event.target as HTMLSelectElement).value"
                ><option v-for="m in peers" :key="m.environment">{{
                  m.environment
                }}</option></UiSelect
              ></label
            ></div
          >
          <p v-if="!diff.length" class="pnl-note">{{ t('workerEnvironments.match') }}</p>
          <table v-else class="tbl"
            ><thead
              ><tr
                ><th>{{ t('workerEnvironments.setting') }}</th
                ><th>{{ data.environment }}</th
                ><th>{{ comparison.environment }}</th></tr
              ></thead
            ><tbody
              ><tr v-for="row in diff" :key="row.key"
                ><th scope="row">{{ row.key }}</th
                ><td>{{ row.here }}</td
                ><td>{{ row.there }}</td></tr
              ></tbody
            ></table
          >
        </div>
      </details>
    </template>
  </section>
</template>
<style scoped>
.environments {
  overflow: auto;
}
.environments.env-wait {
  min-height: 96px;
}
.env-unlink {
  margin-left: auto;
}
.env-compare > summary {
  margin-bottom: 12px;
  font-size: 12.5px;
}
.env-compare-body {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.environments td {
  overflow-wrap: anywhere;
}
</style>
