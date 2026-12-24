<script setup lang="ts">
/** D1 database settings: identity, bound Workers, writer promotion and the
 *  delete danger zone. Promotion is a PROMOTE cell op guarded by the current
 *  writer epoch/LSN so a stale view cannot promote over a newer writer. */
import { apiDeleteD1 } from '../composables/useConsoleApi'
import I18nText from '~/components/I18nText.vue'
import { useI18n } from '~/composables/useI18n'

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
const { t } = useI18n()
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
      useToasts().ok(t('d1Settings.promoted'))
    } else if (op.status === 'PENDING') {
      promoteOpen.value = false
      useToasts().ok(t('d1Settings.promotionQueued'))
    } else {
      promoteError.value = op.error ?? t('d1Settings.opStatus', { status: op.status })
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
    success: t('d1Settings.deleted', { name: props.db.name }),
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
      <div class="d1s-h"
        ><span class="sec-t">{{ t('d1Settings.database') }}</span></div
      >
      <div class="d1s-kv">
        <UiKeyValueRow :label="t('d1Settings.name')" value-class="mono">{{
          db.name
        }}</UiKeyValueRow>
        <UiKeyValueRow
          :label="t('d1Settings.databaseId')"
          value-class="mono"
          :value-title="db.database_id"
          value-wrap
          >{{ db.database_id }}</UiKeyValueRow
        >
        <UiKeyValueRow :label="t('d1Settings.team')" value-class="mono">{{
          db.team_id
        }}</UiKeyValueRow>
        <UiKeyValueRow :label="t('d1Settings.cell')" value-class="mono">{{
          db.cluster_id
        }}</UiKeyValueRow>
      </div>
    </section>

    <section class="card d1s-card" :aria-label="t('d1Settings.boundWorkers')">
      <div class="d1s-h">
        <span class="sec-t">{{ t('d1Settings.boundWorkers') }}</span>
        <span class="muted">{{ t('d1Settings.boundWorkersHint') }}</span>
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
          >{{ t('common.retry') }}</UiButton
        ></div
      >
      <UiSkeletonRows v-else-if="!workers" :rows="2" :cols="4" />
      <div v-else-if="workers.length === 0" class="muted d1s-pad" style="font-size: 13px">{{
        t('d1Settings.noWorkers')
      }}</div>
      <table v-else class="tbl">
        <thead
          ><tr
            ><th>{{ t('d1Settings.colWorker') }}</th
            ><th>{{ t('d1Settings.colTeam') }}</th
            ><th>{{ t('d1Settings.colBinding') }}</th
            ><th>{{ t('d1Settings.colVersion') }}</th></tr
          ></thead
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
                w.active ? t('d1Settings.versionActive') : t('d1Settings.versionOlder')
              }}</UiBadge></td
            >
          </tr>
        </tbody>
      </table>
    </section>

    <section class="card d1s-card" :aria-label="t('d1Settings.writer')">
      <div class="d1s-h">
        <span class="sec-t">{{ t('d1Settings.writer') }}</span>
        <span class="muted">{{ t('d1Settings.writerHint') }}</span>
        <div style="flex: 1"></div>
        <NuxtLink :to="`/d1-writer?db=${encodeURIComponent(db.database_id)}`" class="d1s-link">{{
          t('d1Settings.promotionHistory')
        }}</NuxtLink>
        <UiButton variant="secondary" size="sm" :disabled="!writer" @click="promoteOpen = true">{{
          t('d1Settings.promoteWriter')
        }}</UiButton>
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
          >{{ t('common.retry') }}</UiButton
        ></div
      >
      <UiSkeletonRows v-else-if="writerLoading && !writer" :rows="2" :cols="2" />
      <div v-else-if="!writer" class="muted d1s-pad" style="font-size: 13px" role="status">{{
        t('d1Settings.writerUnavailable')
      }}</div>
      <div v-else class="d1s-kv">
        <UiKeyValueRow :label="t('d1Settings.epoch')" value-class="mono">{{
          writer.epoch
        }}</UiKeyValueRow>
        <UiKeyValueRow
          :label="t('d1Settings.address')"
          value-class="mono"
          :value-title="writer.addr ?? undefined"
          value-wrap
          >{{ writer.addr ?? t('d1Settings.cellDefault') }}</UiKeyValueRow
        >
        <UiKeyValueRow label="LSN" value-class="mono">{{ writer.lsn ?? '—' }}</UiKeyValueRow>
        <UiKeyValueRow :label="t('d1Settings.updated')" value-class="mono">{{
          fmtTime(writer.updatedAt)
        }}</UiKeyValueRow>
        <UiKeyValueRow v-if="lastPromotion" :label="t('d1Settings.lastPromotion')">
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

    <section class="card d1s-card d1s-danger" :aria-label="t('d1Settings.dangerZone')">
      <div class="d1s-h"
        ><span class="sec-t">{{ t('d1Settings.dangerZone') }}</span></div
      >
      <div class="d1s-row">
        <div>
          <div style="font-weight: 600; font-size: 13.5px">
            {{ t('d1Settings.deleteThis') }}
          </div>
          <div class="muted" style="font-size: 12.5px; margin-top: 2px">
            <template v-if="workers?.length">{{
              t(workers.length === 1 ? 'd1Settings.stillBoundOne' : 'd1Settings.stillBoundMany', {
                count: workers.length,
              })
            }}</template>
            <template v-else>{{ t('d1Settings.deleteHint') }}</template>
          </div>
        </div>
        <UiButton
          variant="secondary"
          size="sm"
          class="d1s-del"
          :disabled="!!workers?.length || (!workers && !workersError)"
          @click="openDelete"
          >{{ t('d1Settings.deleteDatabase') }}</UiButton
        >
      </div>
    </section>

    <UiDialog
      :open="promoteOpen"
      :label="t('d1Settings.promoteWriter')"
      width="440px"
      :static="promoting"
      @close="closePromote"
    >
      <template #title>{{ t('d1Settings.promoteWriter') }}</template>
      <form class="dlg-body" @submit.prevent="submitPromote">
        <p class="dlg-hint">
          <I18nText keypath="d1Settings.promoteHintEpoch"
            ><template #epoch
              ><span class="mono">{{ writer?.epoch }}</span></template
            ></I18nText
          >
          <template v-if="writer?.lsn !== null && writer?.lsn !== undefined">
            <I18nText keypath="d1Settings.promoteHintLsn"
              ><template #lsn
                ><span class="mono">{{ writer.lsn }}</span></template
              ></I18nText
            ></template
          >
          {{ t('d1Settings.promoteHintRefused') }}
        </p>
        <label
          >{{ t('d1Settings.reason') }}
          <span class="dim">{{ t('d1Settings.optional') }}</span><input
            v-model="promoteReason"
            class="inp"
            maxlength="200"
            :placeholder="t('d1Settings.reasonPlaceholder')"
        /></label>
        <p v-if="promoteError" style="color: var(--err); font-size: 12.5px; margin: 0">{{
          promoteError
        }}</p>
        <div class="dlg-acts">
          <UiButton variant="secondary" type="button" :disabled="promoting" @click="closePromote">{{
            t('d1Settings.cancel')
          }}</UiButton>
          <UiButton variant="primary" type="submit" :disabled="promoting">{{
            promoting ? t('d1Settings.promoting') : t('d1Settings.promote')
          }}</UiButton>
        </div>
      </form>
    </UiDialog>

    <UiDialog
      :open="deleteOpen"
      :label="t('d1Settings.deleteDatabase')"
      width="420px"
      alert
      :static="action.pending.value"
      @close="closeDelete"
    >
      <template #title>{{ t('d1Settings.deleteTitle', { name: db.name }) }}</template>
      <form class="dlg-body" @submit.prevent="submitDelete">
        <p class="muted" style="font-size: 13px; margin: 0">{{ t('d1Settings.deleteBody') }}</p>
        <label
          ><I18nText keypath="d1Settings.typeToConfirm"
            ><template #name
              ><span class="mono">{{ db.name }}</span></template
            ></I18nText
          ><input v-model="deleteConfirm" class="inp mono" autocomplete="off" spellcheck="false"
        /></label>
        <div class="dlg-acts">
          <UiButton
            variant="secondary"
            type="button"
            :disabled="action.pending.value"
            @click="closeDelete"
            >{{ t('d1Settings.cancel') }}</UiButton
          >
          <UiButton
            variant="primary"
            type="submit"
            style="background: var(--err)"
            :disabled="deleteConfirm !== db.name || action.pending.value"
            >{{
              action.pending.value ? t('d1Settings.deleting') : t('d1Settings.deleteDatabase')
            }}</UiButton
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
