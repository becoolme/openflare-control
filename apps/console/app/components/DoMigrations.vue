<script setup lang="ts">
import { useI18n } from '~/composables/useI18n'
import { workerPath } from '~/utils/workerPath'

const { t } = useI18n()
const props = defineProps<{
  cell: string
  team: string
  worker: string
  /** Class detail page: lock to deleting this class and show only its history. */
  focusClass?: string
}>()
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
const mode = ref(props.focusClass ? 'Delete' : 'Create SQLite class')
const name = ref('')
const source = ref(props.focusClass ? owner + ':' + props.focusClass : '')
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
/** Does a migration touch `cls` (as created, deleted, renamed or transferred class)? */
function touches(c: Changes, cls: string) {
  return (
    !!c.newClasses?.includes(cls) ||
    !!c.newSqliteClasses?.includes(cls) ||
    !!c.deletedClasses?.includes(cls) ||
    !!c.renamedClasses?.some((r) => r.from === cls || r.to === cls) ||
    !!c.transferredClasses?.some((r) => r.from === cls || r.to === cls)
  )
}
const shownHistory = computed(() =>
  props.focusClass
    ? history.value.filter((h) => touches(h.changes, props.focusClass!))
    : history.value
)
/* Deleting a class drops its stored objects: require typing the class name first. */
const confirmOpen = ref(false)
const confirmText = ref('')
function requestApply() {
  if (mode.value !== 'Delete') return void submit(true)
  confirmText.value = ''
  confirmOpen.value = true
}
async function confirmApply() {
  if (confirmText.value !== sourceClass.value) return
  confirmOpen.value = false
  await submit(true)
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
const operationDrafts: Record<string, { source: string; name: string }> = {}
watch(mode, (next, previous) => {
  operationDrafts[previous] = { source: source.value, name: name.value }
  const draft = operationDrafts[next]
  source.value = draft?.source ?? ''
  name.value = draft?.name ?? ''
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
    <summary
      ><span>{{ focusClass ? 'Migrations & deletion' : 'Durable Object migrations' }}</span
      ><span class="pnl-sub">{{
        focusClass
          ? 'Migration history of this class; delete it'
          : 'Create, rename, transfer or delete classes'
      }}</span></summary
    >
    <div class="dm-body">
      <fieldset class="pnl-form control-row dm-form" :disabled="busy || loading">
        <span v-if="focusClass" class="control-field dm-focus"
          >Delete class <code>{{ focusClass }}</code> declared by <code>{{ owner }}</code></span
        >
        <label v-if="!focusClass" class="control-field"
          >Operation
          <UiSelect v-model="mode"
            ><option
              v-for="v in [
                'Create SQLite class',
                'Create KV class',
                'Rename',
                'Transfer',
                'Delete',
              ]"
              :key="v"
              >{{ v }}</option
            ></UiSelect
          ></label
        >
        <label v-if="needSource && !focusClass" class="control-field"
          >Source class
          <UiSelect v-model="source"
            ><option value="" disabled>{{
              loading && !choices.length ? t('common.loading') : 'Select a class'
            }}</option
            ><option
              v-for="c in choices"
              :key="c.workerId + ':' + c.className"
              :value="c.workerId + ':' + c.className"
              >{{ c.workerId }} / {{ c.className }}</option
            ></UiSelect
          ></label
        >
        <label v-if="mode !== 'Delete'" class="control-field"
          >Target class <input v-model.trim="name" maxlength="64"
        /></label>
        <UiButton variant="primary" :disabled="!ready" @click="submit(false)">{{
          focusClass ? 'Preview deletion' : 'Preview migration'
        }}</UiButton>
        <div v-if="preview" class="preview">
          <strong>{{ describe(changes) }}</strong>
          <div
            v-for="(list, label) in { Before: preview.before, After: preview.after }"
            :key="label"
            class="dm-state"
          >
            {{ label }} · <span v-if="!list.length" class="pnl-sub">No declarations</span>
            <div v-for="c in list" :key="c.workerId + c.className"
              ><code>{{ c.workerId }} / {{ c.className }}</code> ·
              {{ c.enableSql ? 'SQLite' : 'KV' }} ·
              {{ c.uniqueKey ? 'Existing storage key' : 'New storage key' }}</div
            >
          </div>
          <p v-if="mode === 'Delete'" class="pnl-note"
            >Applying schedules deletion of the class and its stored objects.</p
          >
          <UiButton size="sm" :class="{ danger: mode === 'Delete' }" @click="requestApply()">{{
            mode === 'Delete' ? 'Apply deletion' : 'Apply migration'
          }}</UiButton>
        </div>
      </fieldset>
      <p v-if="error" role="alert">{{ error }}</p><p v-if="status" class="pnl-note" role="status">{{
        status
      }}</p>
      <div class="pnl-h dm-history">
        <h3 class="pnl-t">Migration history</h3>
        <div class="pnl-acts"
          ><UiButton size="sm" :disabled="busy || loading" @click="refresh()"
            >Refresh history</UiButton
          ></div
        >
      </div>
      <UiSkeleton v-if="loading && !shownHistory.length" :lines="3" />
      <p v-else-if="!shownHistory.length && !error" class="pnl-empty"
        >No recorded migrations{{ focusClass && history.length ? ' for this class' : '' }}.</p
      >
      <ul v-if="shownHistory.length" class="dm-list"
        ><li v-for="entry in shownHistory" :key="entry.id">
          {{ describe(entry.changes) }} · rev {{ entry.revision }} ·
          <UiBadge tone="neu">{{ entry.ackStatus ?? 'No publication' }}</UiBadge> ·
          {{ new Date(entry.createdAt).toLocaleString() }}
          <NuxtLink
            v-if="entry.workerId !== owner"
            :to="workerPath({ teamId: team, name: entry.workerId.split(':')[1]! }, '/settings')"
            >{{ entry.workerId }}</NuxtLink
          >
          <span v-if="entry.ackReason" class="pnl-sub">{{ entry.ackReason }}</span>
        </li></ul
      >
      <div v-if="cursor" class="dm-more"
        ><UiButton size="sm" :disabled="busy" :loading="loading" @click="refresh(true)"
          >Older migrations</UiButton
        ></div
      >
    </div>
    <UiDialog
      :open="confirmOpen"
      width="min(440px, 100%)"
      alert
      static
      :label="`Delete ${sourceClass}`"
      @close="confirmOpen = false"
    >
      <template #title>Delete {{ sourceClass }}?</template>
      <form class="dlg-body" @submit.prevent="confirmApply">
        <p class="muted" style="font-size: 13px; margin: 0"
          >The class and every stored object of it are scheduled for deletion. This cannot be
          undone. Type <code>{{ sourceClass }}</code> to confirm.</p
        >
        <input
          v-model="confirmText"
          class="inp"
          aria-label="Type the class name to confirm"
          autocomplete="off"
          spellcheck="false"
        />
        <div class="dlg-acts">
          <UiButton variant="secondary" type="button" @click="confirmOpen = false">Cancel</UiButton>
          <UiButton
            variant="primary"
            type="submit"
            class="danger"
            :disabled="busy || confirmText !== sourceClass"
            >Delete class</UiButton
          >
        </div>
      </form>
    </UiDialog>
  </details>
</template>
<style scoped>
.dm-body {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.dm-focus {
  align-self: center;
  color: var(--t2);
  font-size: 13px;
}
.dm-form {
  min-width: 0;
  margin: 0;
}
.preview {
  display: grid;
  flex-basis: 100%;
  gap: 8px;
  justify-items: start;
  padding-top: 10px;
  border-top: 1px solid var(--b1);
}
.dm-state {
  color: var(--t2);
  font-size: 12.5px;
}
.dm-history {
  padding-top: 14px;
  border-top: 1px solid var(--b1);
}
.dm-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin: 0;
  padding: 0;
  list-style: none;
  color: var(--t2);
  font-size: 13px;
}
.dm-list li {
  padding-bottom: 8px;
  border-bottom: 1px solid var(--b1);
}
.dm-list li:last-child {
  padding-bottom: 0;
  border-bottom: 0;
}
.dm-more {
  display: flex;
  justify-content: center;
}
</style>
