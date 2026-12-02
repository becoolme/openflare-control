<script setup lang="ts">
import { workerPath } from '~/utils/workerPath'

const props = defineProps<{ cell: string; team: string; worker: string }>()
const owner = props.team + ':' + props.worker
const base =
  '/api/v1/cells/' +
  encodeURIComponent(props.cell) +
  '/teams/' +
  encodeURIComponent(props.team) +
  '/workers/' +
  encodeURIComponent(props.worker) +
  '/durable-object-classes/migrations'
type ClassRow = {
  workerId: string
  className: string
  enableSql: boolean
  uniqueKey: string | null
}
type Changes = {
  newClasses?: string[]
  newSqliteClasses?: string[]
  deletedClasses?: string[]
  renamedClasses?: { from: string; to: string }[]
  transferredClasses?: { from: string; fromScript: string; to: string }[]
}
type History = {
  id: string
  workerId: string
  changes: Changes
  revision: string
  ackStatus: string | null
  ackReason: string | null
  createdAt: string
}
const mode = ref('Create SQLite class')
const name = ref('')
const source = ref('')
const error = ref('')
const busy = ref(false)
const loading = ref(false)
const status = ref('')
type CatalogRow = Pick<ClassRow, 'workerId' | 'className' | 'enableSql'>
const catalog = ref<CatalogRow[]>([])
const history = ref<History[]>([])
const cursor = ref<string | null>(null)
const preview = ref<{ digest: string; before: ClassRow[]; after: ClassRow[] } | null>(null)
const sourceId = computed(() => source.value.split(':').slice(0, 2).join(':'))
const sourceClass = computed(() => source.value.split(':')[2] ?? '')
const choices = computed(() =>
  catalog.value.filter((c) =>
    mode.value === 'Transfer' ? c.workerId !== owner : c.workerId === owner
  )
)
const changes = computed<Changes>(() => {
  switch (mode.value) {
    case 'Transfer':
      return {
        transferredClasses: [
          {
            from: sourceClass.value,
            to: name.value,
            fromScript: sourceId.value.split(':')[1] ?? '',
          },
        ],
      }
    case 'Rename':
      return { renamedClasses: [{ from: sourceClass.value, to: name.value }] }
    case 'Delete':
      return { deletedClasses: [sourceClass.value] }
    case 'Create KV class':
      return { newClasses: [name.value] }
    default:
      return { newSqliteClasses: [name.value] }
  }
})
const needSource = computed(() => ['Transfer', 'Rename', 'Delete'].includes(mode.value))
const ready = computed(
  () =>
    (!needSource.value || !!sourceClass.value) && (mode.value === 'Delete' || !!name.value.trim())
)
function describe(c: Changes) {
  return [
    ...(c.newSqliteClasses ?? []).map((n) => 'Create SQLite class ' + n),
    ...(c.newClasses ?? []).map((n) => 'Create KV class ' + n),
    ...(c.renamedClasses ?? []).map((r) => 'Rename ' + r.from + ' → ' + r.to),
    ...(c.deletedClasses ?? []).map((n) => 'Delete ' + n),
    ...(c.transferredClasses ?? []).map(
      (r) => 'Transfer ' + r.fromScript + '/' + r.from + ' → ' + r.to
    ),
  ].join(', ')
}
async function readHistory(more = false) {
  const data = await consoleApi<{ migrations: History[]; nextCursor: string | null }>(
    base + (more && cursor.value ? '?before=' + encodeURIComponent(cursor.value) : '')
  )
  history.value = more ? [...history.value, ...data.migrations] : data.migrations
  cursor.value = data.nextCursor
}
async function refresh(more = false) {
  if (loading.value) return
  loading.value = true
  error.value = ''
  try {
    if (more) await readHistory(true)
    else {
      const [data] = await Promise.all([
        consoleApi<{ classes: CatalogRow[] }>(
          '/api/v1/cells/' +
            encodeURIComponent(props.cell) +
            '/durable-object-classes?teamId=' +
            encodeURIComponent(props.team)
        ),
        readHistory(),
      ])
      catalog.value = data.classes
    }
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    loading.value = false
  }
}
watch(mode, () => {
  source.value = ''
  name.value = ''
})
watch(changes, () => {
  preview.value = null
  status.value = ''
  error.value = ''
})
function toggle(event: Event) {
  if ((event.target as HTMLDetailsElement).open) void refresh()
}
async function submit(apply: boolean) {
  if (busy.value || !ready.value || (apply && !preview.value)) return
  busy.value = true
  error.value = ''
  status.value = ''
  try {
    if (!apply) {
      preview.value = await consoleApi<NonNullable<typeof preview.value>>(base + '/preview', {
        method: 'POST',
        body: changes.value,
      })
    } else {
      const result = await consoleApi<{ revision: number | null }>(base, {
        method: 'POST',
        headers: { 'x-preview-digest': preview.value!.digest },
        body: changes.value,
      })
      preview.value = null
      status.value =
        result.revision === null
          ? 'Saved in control plane'
          : 'Submitted · revision ' + result.revision
      await refresh()
    }
  } catch (e) {
    preview.value = null
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <details class="card migrations" @toggle="toggle">
    <summary>Durable Object migrations</summary>
    <fieldset :disabled="busy || loading">
      <label
        >Operation
        <select v-model="mode"
          ><option
            v-for="v in ['Create SQLite class', 'Create KV class', 'Rename', 'Transfer', 'Delete']"
            :key="v"
            >{{ v }}</option
          ></select
        ></label
      >
      <label v-if="needSource"
        >Source class
        <select v-model="source"
          ><option value="" disabled>Select a class</option
          ><option
            v-for="c in choices"
            :key="c.workerId + ':' + c.className"
            :value="c.workerId + ':' + c.className"
            >{{ c.workerId }} / {{ c.className }}</option
          ></select
        ></label
      >
      <label v-if="mode !== 'Delete'"
        >Target class <input v-model.trim="name" maxlength="128"
      /></label>
      <UiButton :disabled="!ready" size="sm" @click="submit(false)">Preview migration</UiButton>
      <div v-if="preview" class="preview">
        <strong>{{ describe(changes) }}</strong>
        <div v-for="(list, label) in { Before: preview.before, After: preview.after }" :key="label">
          {{ label }} · <span v-if="!list.length">No declarations</span>
          <div v-for="c in list" :key="c.workerId + c.className"
            ><code>{{ c.workerId }} / {{ c.className }}</code> ·
            {{ c.enableSql ? 'SQLite' : 'KV' }} ·
            {{ c.uniqueKey ? 'Existing storage key' : 'New storage key' }}</div
          >
        </div>
        <p v-if="mode === 'Delete'"
          >Applying schedules deletion of the class and its stored objects.</p
        >
        <UiButton size="sm" @click="submit(true)">{{
          mode === 'Delete' ? 'Apply deletion' : 'Apply migration'
        }}</UiButton>
      </div>
    </fieldset>
    <p v-if="error" role="alert">{{ error }}</p><p v-if="status" role="status">{{ status }}</p>
    <h3>Migration history</h3>
    <UiButton size="sm" :disabled="busy || loading" @click="refresh()">Refresh history</UiButton>
    <p v-if="!history.length && !loading && !error">No recorded migrations.</p>
    <ul
      ><li v-for="entry in history" :key="entry.id">
        {{ describe(entry.changes) }} · rev {{ entry.revision }} ·
        {{ entry.ackStatus ?? 'No publication' }} · {{ new Date(entry.createdAt).toLocaleString() }}
        <NuxtLink
          v-if="entry.workerId !== owner"
          :to="workerPath({ teamId: team, name: entry.workerId.split(':')[1]! }, '/settings')"
          >{{ entry.workerId }}</NuxtLink
        >
        <span v-if="entry.ackReason">{{ entry.ackReason }}</span>
      </li></ul
    >
    <UiButton v-if="cursor" size="sm" :disabled="busy || loading" @click="refresh(true)"
      >Older migrations</UiButton
    >
  </details>
</template>
<style scoped>
.migrations {
  padding: 14px 16px;
}
fieldset,
.preview {
  display: grid;
  gap: 10px;
  justify-items: start;
  border: 0;
  padding: 10px 0;
}
label {
  display: flex;
  align-items: center;
  gap: 8px;
}
</style>
