<script setup lang="ts">
/** D1 database settings: identity, bound Workers, writer promotion and the
 *  delete danger zone. Promotion is a PROMOTE cell op guarded by the current
 *  writer epoch/LSN so a stale view cannot promote over a newer writer. */
import { apiDeleteD1 } from '../composables/useConsoleApi'

export interface D1BoundWorker {
  workerId: string
  name: string
  teamId: string
  active: boolean
  bindingNames: string[]
}
interface WriterState {
  epoch: number
  addr: string | null
  lsn: number | null
  updatedAt: string | null
}
interface PromotionRow {
  id: string
  seq: number
  status: string
  error: string | null
  created_at?: string
}

const props = defineProps<{
  cell: string
  db: { database_id: string; team_id: string; cluster_id: string; name: string }
  workers: D1BoundWorker[] | null
  workersError: string
}>()
const emit = defineEmits<{ deleted: []; retryWorkers: [] }>()
const action = useAction()
const base = computed(
  () =>
    `/api/v1/cells/${encodeURIComponent(props.cell)}/d1/databases/${encodeURIComponent(props.db.database_id)}`
)

/* ---------- writer ---------- */
const writer = ref<WriterState | null>(null)
const lastPromotion = ref<PromotionRow | null>(null)
const writerError = ref('')
const writerLoading = ref(true)
let writerSeq = 0
async function loadWriter() {
  const mine = ++writerSeq
  const forBase = base.value
  writerLoading.value = true
  writerError.value = ''
  try {
    const d = await consoleApi<{ writer: WriterState; promotions: PromotionRow[] }>(
      `${forBase}/promotions`
    )
    if (mine !== writerSeq || forBase !== base.value) return
    writer.value = d.writer
    lastPromotion.value = d.promotions[0] ?? null
  } catch (e) {
    if (mine === writerSeq && forBase === base.value)
      writerError.value = e instanceof Error ? e.message : String(e)
  } finally {
    if (mine === writerSeq) writerLoading.value = false
  }
}
watch(
  base,
  () => {
    // A different database must not keep showing the previous writer.
    writer.value = null
    lastPromotion.value = null
    void loadWriter()
  },
  { immediate: true }
)

const promoteOpen = ref(false)
const promoteReason = ref('')
const promoteError = ref<string | null>(null)
const promoting = ref(false)
function closePromote() {
  if (!promoting.value) promoteOpen.value = false
}
async function submitPromote() {
  if (!writer.value) return
  promoteError.value = null
  promoting.value = true
  try {
    const body: Record<string, unknown> = {}
    // guard against a writer change since this view loaded; only possible once an LSN is known
    if (writer.value.lsn !== null && writer.value.epoch >= 1) {
      body.expectedEpoch = writer.value.epoch
      body.expectedLsn = writer.value.lsn
    }
    if (promoteReason.value.trim()) body.reason = promoteReason.value.trim()
    const { opId } = await consoleApi<{ opId: string }>(`${base.value}/promote`, {
      method: 'POST',
      body,
    })
    const op = await waitForOp(props.cell, opId, 15_000)
    if (op.status === 'DONE') {
      promoteOpen.value = false
      promoteReason.value = ''
      useToasts().ok('writer promoted')
    } else if (op.status === 'PENDING') {
      promoteOpen.value = false
      useToasts().ok('promotion queued — waiting for the cell')
    } else {
      promoteError.value = op.error ?? `op ${op.status}`
    }
    await loadWriter()
  } catch (e) {
    promoteError.value = e instanceof Error ? e.message : String(e)
  } finally {
    promoting.value = false
  }
}

/* ---------- delete ---------- */
const deleteOpen = ref(false)
const deleteConfirm = ref('')
function openDelete() {
  deleteConfirm.value = ''
  deleteOpen.value = true
}
function closeDelete() {
  if (!action.pending.value) deleteOpen.value = false
}
async function submitDelete() {
  const done = await action.run(() => apiDeleteD1(props.cell, props.db.database_id), {
    success: `database ${props.db.name} deleted`,
  })
  if (done !== undefined) {
    deleteOpen.value = false
    emit('deleted')
  }
}
const fmtTime = (iso: string | null | undefined) =>
  iso ? new Date(iso).toISOString().replace('T', ' ').slice(0, 19) + ' UTC' : '—'
</script>

<template>
  <div class="d1s">
    <section class="card d1s-card">
      <div class="d1s-h"><span class="sec-t">Database</span></div>
      <div class="d1s-kv">
        <UiKeyValueRow label="Name" value-class="mono">{{ db.name }}</UiKeyValueRow>
        <UiKeyValueRow
          label="Database ID"
          value-class="mono"
          :value-title="db.database_id"
          value-wrap
          >{{ db.database_id }}</UiKeyValueRow
        >
        <UiKeyValueRow label="Team" value-class="mono">{{ db.team_id }}</UiKeyValueRow>
        <UiKeyValueRow label="Cell" value-class="mono">{{ db.cluster_id }}</UiKeyValueRow>
      </div>
    </section>

    <section class="card d1s-card" aria-label="Bound Workers">
      <div class="d1s-h">
        <span class="sec-t">Bound Workers</span>
        <span class="muted">Worker versions with a D1 binding to this database</span>
      </div>
      <div
        v-if="workersError"
        class="d1s-pad"
        role="alert"
        style="color: var(--err); font-size: 12.5px"
        >{{ workersError }}
        <UiButton
          variant="secondary"
          size="sm"
          style="margin-left: 10px"
          @click="emit('retryWorkers')"
          >Retry</UiButton
        ></div
      >
      <UiSkeletonRows v-else-if="!workers" :rows="2" :cols="4" />
      <div v-else-if="workers.length === 0" class="muted d1s-pad" style="font-size: 13px"
        >No Worker binds this database.</div
      >
      <table v-else class="tbl">
        <thead
          ><tr><th>Worker</th><th>Team</th><th>Binding</th><th>Version</th></tr></thead
        >
        <tbody>
          <tr v-for="w in workers" :key="w.workerId">
            <td
              ><div class="nm"
                ><NuxtLink :to="workerPath(w)">{{ w.name }}</NuxtLink></div
              ><div class="sm">{{ w.workerId }}</div></td
            >
            <td class="mono sm">{{ w.teamId }}</td>
            <td class="mono sm">{{ w.bindingNames.map((n) => `env.${n}`).join(', ') || '—' }}</td>
            <td
              ><UiBadge :tone="w.active ? 'ok' : 'neu'">{{
                w.active ? 'active' : 'older version'
              }}</UiBadge></td
            >
          </tr>
        </tbody>
      </table>
    </section>

    <section class="card d1s-card" aria-label="Writer">
      <div class="d1s-h">
        <span class="sec-t">Writer</span>
        <span class="muted"
          >The replica that accepts writes; promotion moves it with a new epoch</span
        >
        <div style="flex: 1"></div>
        <NuxtLink :to="`/d1-writer?db=${encodeURIComponent(db.database_id)}`" class="d1s-link"
          >Promotion history</NuxtLink
        >
        <UiButton variant="secondary" size="sm" :disabled="!writer" @click="promoteOpen = true"
          >Promote writer</UiButton
        >
      </div>
      <div
        v-if="writerError"
        class="d1s-pad"
        role="alert"
        style="color: var(--err); font-size: 12.5px"
        >{{ writerError }}
        <UiButton
          variant="secondary"
          size="sm"
          style="margin-left: 10px"
          :disabled="writerLoading"
          @click="loadWriter"
          >Retry</UiButton
        ></div
      >
      <UiSkeletonRows v-else-if="writerLoading && !writer" :rows="2" :cols="2" />
      <div v-else-if="!writer" class="muted d1s-pad" style="font-size: 13px" role="status"
        >Writer state unavailable.</div
      >
      <div v-else class="d1s-kv">
        <UiKeyValueRow label="Epoch" value-class="mono">{{ writer.epoch }}</UiKeyValueRow>
        <UiKeyValueRow
          label="Address"
          value-class="mono"
          :value-title="writer.addr ?? undefined"
          value-wrap
          >{{ writer.addr ?? 'cell default' }}</UiKeyValueRow
        >
        <UiKeyValueRow label="LSN" value-class="mono">{{ writer.lsn ?? '—' }}</UiKeyValueRow>
        <UiKeyValueRow label="Updated" value-class="mono">{{
          fmtTime(writer.updatedAt)
        }}</UiKeyValueRow>
        <UiKeyValueRow v-if="lastPromotion" label="Last promotion">
          <UiBadge
            :tone="
              lastPromotion.status === 'DONE'
                ? 'ok'
                : lastPromotion.status === 'FAILED'
                  ? 'err'
                  : 'neu'
            "
            >{{ lastPromotion.status }}</UiBadge
          >
          <span class="mono dim" style="margin-left: 8px">{{
            fmtTime(lastPromotion.created_at)
          }}</span>
        </UiKeyValueRow>
      </div>
    </section>

    <section class="card d1s-card d1s-danger" aria-label="Danger zone">
      <div class="d1s-h"><span class="sec-t">Danger zone</span></div>
      <div class="d1s-row">
        <div>
          <div style="font-weight: 600; font-size: 13.5px">Delete this database</div>
          <div class="muted" style="font-size: 12.5px; margin-top: 2px">
            <template v-if="workers?.length"
              >{{ workers.length }} Worker{{ workers.length === 1 ? '' : 's' }} still bind{{
                workers.length === 1 ? 's' : ''
              }}
              it — remove the binding before deleting.</template
            >
            <template v-else>Drops the SQLite file on the cell. This cannot be undone.</template>
          </div>
        </div>
        <UiButton
          variant="secondary"
          size="sm"
          class="d1s-del"
          :disabled="!!workers?.length || (!workers && !workersError)"
          @click="openDelete"
          >Delete database</UiButton
        >
      </div>
    </section>

    <UiDialog
      :open="promoteOpen"
      label="Promote writer"
      width="440px"
      :static="promoting"
      @close="closePromote"
    >
      <template #title>Promote writer</template>
      <form class="dlg-body" @submit.prevent="submitPromote">
        <p class="dlg-hint">
          Queues a PROMOTE op that bumps the writer epoch from
          <span class="mono">{{ writer?.epoch }}</span>.
          <template v-if="writer?.lsn !== null && writer?.lsn !== undefined"
            >It only applies if the writer is still at LSN
            <span class="mono">{{ writer.lsn }}</span>.</template
          >
          Refused while other operations on this database are pending.
        </p>
        <label
          >Reason <span class="dim">(optional)</span
          ><input
            v-model="promoteReason"
            class="inp"
            maxlength="200"
            placeholder="planned failover"
        /></label>
        <p v-if="promoteError" style="color: var(--err); font-size: 12.5px; margin: 0">{{
          promoteError
        }}</p>
        <div class="dlg-acts">
          <UiButton variant="secondary" type="button" :disabled="promoting" @click="closePromote"
            >Cancel</UiButton
          >
          <UiButton variant="primary" type="submit" :disabled="promoting">{{
            promoting ? 'Promoting…' : 'Promote'
          }}</UiButton>
        </div>
      </form>
    </UiDialog>

    <UiDialog
      :open="deleteOpen"
      label="Delete database"
      width="420px"
      alert
      :static="action.pending.value"
      @close="closeDelete"
    >
      <template #title>Delete {{ db.name }}?</template>
      <form class="dlg-body" @submit.prevent="submitDelete">
        <p class="muted" style="font-size: 13px; margin: 0"
          >All tables and data are dropped on the cell. This cannot be undone.</p
        >
        <label
          >Type <span class="mono">{{ db.name }}</span> to confirm<input
            v-model="deleteConfirm"
            class="inp mono"
            autocomplete="off"
            spellcheck="false"
        /></label>
        <div class="dlg-acts">
          <UiButton
            variant="secondary"
            type="button"
            :disabled="action.pending.value"
            @click="closeDelete"
            >Cancel</UiButton
          >
          <UiButton
            variant="primary"
            type="submit"
            style="background: var(--err)"
            :disabled="deleteConfirm !== db.name || action.pending.value"
            >{{ action.pending.value ? 'Deleting…' : 'Delete database' }}</UiButton
          >
        </div>
      </form>
    </UiDialog>
  </div>
</template>

<style scoped>
.d1s {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.d1s-card {
  padding: 0;
}
.d1s-h {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 12px 14px;
  border-bottom: 1px solid var(--b1);
  font-size: 12px;
}
.d1s-h .sec-t {
  font-size: 14px;
}
.d1s-kv {
  padding: 6px 14px 10px;
}
.d1s-pad {
  padding: 14px;
}
.d1s-link {
  color: var(--t1);
  text-decoration: underline;
  text-decoration-color: var(--b2);
  text-underline-offset: 3px;
  font-size: 12.5px;
}
.d1s-danger {
  border-color: color-mix(in srgb, var(--err) 35%, var(--b1));
}
.d1s-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 14px;
}
.d1s-del:not(:disabled) {
  color: var(--err);
}
</style>
