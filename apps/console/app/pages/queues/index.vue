<script setup lang="ts">
import ConfirmDeleteDialog from '~/components/ConfirmDeleteDialog.vue'
import { useI18n } from '~/composables/useI18n'
import { workerPath } from '~/utils/workerPath'
import type { ConfirmDeleteReference } from '~/utils/confirmDelete'
import { useResourceListFilter } from '~/composables/useResourceListFilter'
import { intInRange } from '~/utils/queueMessage'

definePageMeta({
  nav: 'Queues',
  crumbs: () => [{ label: 'storage', to: '/storage' }, { label: 'queues' }],
})
const { t } = useI18n()
const { activeCell, resolving: cellResolving } = useCellSelection()
const { activeTeam, teams, refresh: refreshTeams } = useTeamSelection()
const action = useAction()
onMounted(() => { if (teams.value.length === 0) void refreshTeams() })

const { data, pending, error, refresh } = useLazyAsyncData(
  () => `queues:${activeCell.value}`,
  () =>
    activeCell.value
      ? consoleApi<{ queues: QueueInfo[] }>(`/api/v1/cells/${encodeURIComponent(activeCell.value)}/queues`)
      : Promise.resolve(null),
  { watch: [activeCell] }
)
const items = computed(() => data.value?.queues ?? [])
type QueueListRow = QueueInfo & { http_dead_letter_queue_id?: string | null }
interface QueueWorkerReference {
  workerId: string
  teamId: string
  name: string
}
interface QueueConsumerReference extends QueueWorkerReference {
  deadLetterQueueId: string | null
}
type QueueDeleteStats = QueueStatsInfo & {
  producerWorkers?: (QueueWorkerReference & { bindings: string[] })[]
  consumerWorkers?: QueueConsumerReference[]
}
const deleteReferences = ref<ConfirmDeleteReference[] | null>(null)
const deleteReferencesError = ref('')
async function loadDeleteReferences(queue: QueueListRow) {
  const cell = activeCell.value
  deleteReferences.value = null
  deleteReferencesError.value = ''
  try {
    const stats = await consoleApi<QueueDeleteStats>(
      `/api/v1/cells/${encodeURIComponent(cell)}/queues/${encodeURIComponent(queue.queue_id)}/stats`
    )
    if (rowMenu.item !== queue || cell !== activeCell.value) return
    const refs: ConfirmDeleteReference[] = []
    for (const worker of stats.producerWorkers ?? []) {
      refs.push({
        key: `producer:${worker.workerId}`,
        label: worker.name,
        to: workerPath(worker),
        detail: [t('confirmDelete.referenceProducer'), ...worker.bindings.map((name) => `env.${name}`)].join(' · '),
      })
    }
    for (const worker of stats.consumerWorkers ?? []) {
      refs.push({
        key: `consumer:${worker.workerId}`,
        label: worker.name,
        to: workerPath(worker),
        detail: t('confirmDelete.referenceConsumer'),
      })
    }
    for (const other of items.value as QueueListRow[]) {
      if (other.http_dead_letter_queue_id === queue.queue_id) {
        refs.push({
          key: `queue:${other.queue_id}`,
          label: other.name,
          to: `/queues/${encodeURIComponent(other.name)}?id=${encodeURIComponent(other.queue_id)}`,
          detail: t('confirmDelete.referenceDeadLetter'),
        })
      }
    }
    deleteReferences.value = refs
  } catch (error) {
    if (rowMenu.item === queue && cell === activeCell.value)
      deleteReferencesError.value = error instanceof Error ? error.message : String(error)
  }
}

const query = useResourceListFilter('queues', activeCell)
const filtered = computed(() => {
  const q = query.value.trim().toLowerCase()
  if (!q) return items.value
  return items.value.filter((it) => String(it.name).toLowerCase().includes(q) || String(it.queue_id).toLowerCase().includes(q))
})

const createOpen = ref(false)
const createName = ref('')
const createRetention = ref<number | ''>('')
const createRetentionValid = computed(
  () => createRetention.value === '' || intInRange(createRetention.value, 60, 1_209_600)
)

const createError = ref<string | null>(null)
async function submitCreate() {
  createError.value = null
  const name = createName.value.trim()
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(name)) {
    createError.value = 'Lowercase letters, digits and dashes.'
    return
  }
  if (!createRetentionValid.value) {
    createError.value = t('queues.retentionRange')
    return
  }
  const retention = createRetention.value
  const done = await action.run(
    () =>
      apiCreateQueue(activeCell.value, activeTeam.value, name, {
        ...(retention === '' ? {} : { messageRetentionPeriodSeconds: retention }),
      }),
    { success: `queue created` }
  )
  if (done !== undefined) {
    createOpen.value = false
    createName.value = ''
    createRetention.value = ''

    await refresh()
  } else createError.value = action.error.value ?? t('queues.createFailed')
}

const rowMenu = reactive<{ open: boolean; x: number; y: number; item: QueueInfo | null }>({ open: false, x: 0, y: 0, item: null })
function openRowMenu(event: MouseEvent, it: QueueInfo) {
  event.preventDefault()
  event.stopPropagation()
  rowMenu.x = Math.min(event.clientX, window.innerWidth - 200)
  rowMenu.y = Math.min(event.clientY, window.innerHeight - 150)
  rowMenu.item = it
  rowMenu.open = true
}
const rowActions = [
  { key: 'open', label: 'Open', icon: 'chev' },
  { key: 'delete', label: 'Delete', icon: 'trash', danger: true },
]
const router = useRouter()
const confirmDelete = ref(false)
function pickRowAction(key: string) {
  const it = rowMenu.item
  rowMenu.open = false
  if (!it) return
  if (key === 'open') void router.push(`/queues/${encodeURIComponent(it.name)}?id=${encodeURIComponent(it.queue_id)}`)
  if (key === 'delete') {
    confirmDelete.value = true
    void loadDeleteReferences(it as QueueListRow)
  }
}
async function submitDelete() {
  const it = rowMenu.item
  if (!it) return
  const done = await action.run(() => apiDeleteQueue(activeCell.value, rowMenu.item!.queue_id), { success: `queue deleted` })
  if (done !== undefined) {
    confirmDelete.value = false
    await refresh()
  }
}
</script>

<template><div class="wrap pg-queues-list" style="display: flex; flex-direction: column; gap: 20px">
    <div style="display: flex; align-items: flex-end; justify-content: space-between; gap: 16px">
      <div>
        <div class="gl" style="margin-bottom: 6px">{{ t('nav.group.storage') }}</div>
        <h1 style="margin: 0; font-size: 26px; font-weight: 600; letter-spacing: -0.03em">{{ t('queues.title') }}</h1>
        <p class="muted" style="margin: 6px 0 0; font-size: 13.5px">{{ t('queues.subtitle') }}</p>
      </div>
      <UiButton variant="primary" @click="createOpen = true"><UiIcon name="plus" />{{ t('queues.create') }}</UiButton>
    </div>

    <section class="card" style="padding: 0">
      <div style="display: flex; gap: 10px; align-items: center; padding: 12px 14px; border-bottom: 1px solid var(--b1)">
        <div class="inp" style="width: 280px; display: flex; align-items: center; gap: 8px; padding: 0 10px">
          <UiIcon name="search" />
          <input v-model="query" type="search" :placeholder="t('queues.filterPlaceholder')" :aria-label="t('queues.filterAria')" style="background: none; border: none; outline: none; color: inherit; font: inherit; width: 100%; padding: 7px 0" />
        </div>
        <div style="flex: 1"></div>
        <span v-if="data && !cellResolving" class="muted" style="font-size: 12.5px">{{ filtered.length }} of {{ items.length }}</span>
      </div>
      <table class="tbl">
        <thead><tr><th>{{ t('queues.table.queue') }}</th><th>{{ t('common.team') }}</th><th>{{ t('queues.table.delay') }}</th><th></th></tr></thead>
        <tbody>
          <UiSkeletonRows v-if="cellResolving || (pending && !data)" :cols="4" />
          <tr v-else-if="error"><td colspan="4" style="padding: 18px; color: var(--err)"><span role="alert">{{ error.message }}</span><UiButton variant="secondary" size="sm" style="margin-left: 10px" :disabled="pending" @click="refresh()">{{ t('common.retry') }}</UiButton></td></tr>
          <tr v-else-if="items.length === 0"><td colspan="4" class="muted" style="padding: 18px">{{ t('queues.empty') }}</td></tr>
          <UiNoMatchesRow v-else-if="filtered.length === 0" :colspan="4" @clear="query = ''" />
          <UiLinkRow v-for="q in filtered" :key="q.queue_id" :to="`/queues/${encodeURIComponent(q.name)}?id=${encodeURIComponent(q.queue_id)}`" @contextmenu="openRowMenu($event, q)">
            <td><div class="nm"><NuxtLink :to="`/queues/${encodeURIComponent(q.name)}?id=${encodeURIComponent(q.queue_id)}`">{{ q.name }}</NuxtLink></div><div class="sm">{{ q.queue_id }}</div></td>
            <td><span class="wk">{{ q.team_id }}</span></td>
            <td class="num">{{ q.delivery_delay_seconds ?? 0 }}s</td>
            <td style="text-align: right"><UiIconButton icon="more" :size="15" :label="t('common.moreActionsFor', { name: q.name })" @click.stop="openRowMenu($event, q)" /></td>
          </UiLinkRow>
        </tbody>
      </table>
    </section>

    <UiDialog :open="createOpen" width="420px" @close="createOpen = false">
      <template #title>{{ t('queues.createTitle') }}</template>
      <form class="dlg-body" @submit.prevent="submitCreate">
            <label>{{ t('queues.queueName') }} <input v-model="createName" class="inp mono" placeholder="my-queue" autofocus /></label>
            <label
              >{{ t('queues.retention') }}
              <input
                v-model.number="createRetention"
                class="inp mono"
                type="number"
                min="60"
                max="1209600"
                step="1"
                :placeholder="t('queues.retentionDefault')"
                :aria-invalid="!createRetentionValid"
            /></label>
            <p class="muted" style="font-size: 12px; margin: 0">{{ t('queues.retentionHint') }}</p>
            <p v-if="!createRetentionValid" class="q-err" style="font-size: 12.5px; margin: 0">{{ t('queues.retentionRange') }}</p>
            <p v-if="createError" style="color: var(--err); font-size: 12.5px; margin: 0">{{ createError }}</p>
            <div class="dlg-acts">
              <UiButton variant="secondary" type="button" @click="createOpen = false">{{ t('common.cancel') }}</UiButton>
              <UiButton variant="primary" type="submit" :disabled="action.pending.value">{{ t('common.create') }}</UiButton>
            </div>
          </form>
    </UiDialog>
    <ConfirmDeleteDialog
      :open="confirmDelete"
      :name="rowMenu.item?.name ?? ''"
      :title="t('queues.deleteTitle', { name: rowMenu.item?.name ?? '' })"
      :body="t('queueDetail.deleteBody')"
      :pending="action.pending.value"
      :error="action.error.value"
      :references="deleteReferences"
      :references-error="deleteReferencesError"
      width="400px"
      @close="confirmDelete = false"
      @confirm="submitDelete"
    />
    <RowMenu v-if="rowMenu.open" :actions="rowActions" :x="rowMenu.x" :y="rowMenu.y" @pick="pickRowAction" @close="rowMenu.open = false" />
  </div></template>
