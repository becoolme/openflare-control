<script setup lang="ts">
import { workerPath } from '~/utils/workerPath'
const props = defineProps<{ cell: string; team: string; worker: string }>()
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
const action = useAction()
const { cellId } = useCellSelection()
const router = useRouter()
function edit() {
  project.value = data.value?.project ?? ''
  environment.value = data.value?.environment ?? ''
  editing.value = true
}
async function save(remove = false) {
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
  for (const b of member.bindings) values.set('Binding · ' + b.name, JSON.stringify(b))
  for (const [k, v] of Object.entries({ ...member.vars, ...member.jsonVars }))
    values.set('Variable · ' + k, JSON.stringify(v))
  for (const key of member.secretKeys) values.set('Secret · ' + key, 'Configured')
  values.set('Hostnames', member.hostnames.join(', '))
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
  <section class="card environments" :style="data ? undefined : 'min-height: 96px'">
    <header
      ><h2 class="h2">Project environments</h2
      ><UiButton size="sm" @click="edit">{{
        data?.project ? 'Edit' : 'Assign environment'
      }}</UiButton></header
    >
    <p v-if="error || action.error.value" role="alert">{{
      error?.message || action.error.value
    }}</p>
    <form v-if="editing" class="control-row" @submit.prevent="save()">
      <label class="control-field"
        >Project
        <input
          v-model.trim="project"
          required
          pattern="[a-z0-9][a-z0-9\-]{0,62}"
          placeholder="my-app"
      /></label>
      <label class="control-field"
        >Environment
        <input
          v-model.trim="environment"
          required
          pattern="[a-z0-9][a-z0-9\-]{0,62}"
          placeholder="staging"
      /></label>
      <UiButton type="submit" variant="primary" size="sm" :disabled="action.pending.value"
        >Save</UiButton
      ><UiButton size="sm" @click="editing = false">Cancel</UiButton>
      <UiButton v-if="data?.project" size="sm" :disabled="action.pending.value" @click="save(true)"
        >Unlink Worker</UiButton
      >
    </form>
    <template v-if="data?.project">
      <p>{{ data.project }} / {{ data.environment }}</p>
      <table class="tbl"
        ><thead
          ><tr><th>Environment</th><th>Worker</th><th>Cell</th><th>Active version</th></tr></thead
        >
        <tbody
          ><tr v-for="m in data.members" :key="m.environment"
            ><td>{{ m.environment }}</td
            ><td
              ><UiButton size="sm" @click="openMember(m)">{{ m.name }}</UiButton></td
            ><td>{{ m.cellId }}</td
            ><td>{{ m.activeVersionId ?? '—' }}</td></tr
          ></tbody
        >
      </table>
      <details v-if="comparison"
        ><summary>Compare environments</summary>
        <label
          >Compare with
          <select
            :value="comparison.environment"
            @change="other = ($event.target as HTMLSelectElement).value"
            ><option v-for="m in peers" :key="m.environment">{{ m.environment }}</option></select
          ></label
        >
        <p v-if="!diff.length">Bindings, variables, secret names and domains match.</p>
        <table v-else class="tbl"
          ><thead
            ><tr
              ><th>Setting</th><th>{{ data.environment }}</th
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
      </details>
    </template>
  </section>
</template>
<style scoped>
.environments {
  padding: 16px;
  overflow: auto;
}
.environments header {
  display: flex;
  gap: 8px;
  align-items: center;
  flex-wrap: wrap;
}
.environments header {
  justify-content: space-between;
}
.environments form,
.environments details {
  margin-top: 10px;
}
.environments td {
  overflow-wrap: anywhere;
}
</style>
