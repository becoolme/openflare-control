<script setup lang="ts">
/** D1 Time Travel: read the current bookmark, restore the database to a
 *  timestamp or bookmark, and inspect past restores.
 *
 *  Honesty constraints the UI is built around:
 *  - there is no synchronous read path to a cell: every interaction is a
 *    TIME_TRAVEL op on the database's op ledger, executed whenever a cell
 *    picks it up. Nothing is ever presented as finished before the op acks
 *    DONE; a still-PENDING op means "no cell has executed this yet".
 *  - a dry run is metadata-only and safe — it is the inspection path. Its
 *    outcome's `previousBookmark` is the signed current-head position, so a
 *    dry run aimed at "now" doubles as the current-bookmark read.
 *  - a real restore discards every write after the target from what queries
 *    see. The confirm step requires typing the database name, and the undo
 *    bookmark minted by the restore itself (not the dry run's) is what the
 *    result and the history surface. */
import {
  discardedCommits,
  formatLocalMs,
  formatUtcMs,
  parseTimeTravelOutcome,
  parseTimeTravelPayload,
  parseUtcDatetimeLocal,
  targetText,
  truncateBookmark,
  type TimeTravelOp,
  type TimeTravelOutcome,
  type TimeTravelPayload,
} from '~/utils/d1TimeTravel'
import { ConsoleApiError } from '~/composables/useConsoleApi'
import I18nText from '~/components/I18nText.vue'
import { useI18n } from '~/composables/useI18n'

const props = defineProps<{
  cell: string
  db: { database_id: string; team_id: string; cluster_id: string; name: string }
}>()
const emit = defineEmits<{ restored: [] }>()
const { t, locale } = useI18n()
function modeLabel(mode: string): string {
  if (mode === 'dry run') return t('d1TimeTravel.modeDryRun')
  if (mode === 'restore') return t('d1TimeTravel.modeRestore')
  return mode
}
/** Compact localized age, same buckets as utils/hostnames relativeAge. */
function relativeAge(iso: string, nowMs: number = Date.now()): string {
  const ms = nowMs - new Date(iso).getTime()
  if (!Number.isFinite(ms) || ms < 45_000) return t('d1TimeTravel.justNow')
  if (ms < 90_000) return t('d1db.ago.m', { count: 1 })
  if (ms < 3_600_000) return t('d1db.ago.m', { count: Math.round(ms / 60_000) })
  if (ms < 90_000 * 60 * 24) return t('d1db.ago.h', { count: Math.round(ms / 3_600_000) })
  return t('d1db.ago.d', { count: Math.round(ms / 86_400_000) })
}
const route = useRoute()
const base = computed(
  () =>
    `/api/v1/cells/${encodeURIComponent(props.cell)}/d1/databases/${encodeURIComponent(props.db.database_id)}`
)
const migrationsTo = computed(() => ({
  path: route.path,
  query: { ...route.query, tab: 'migrations' },
}))
const fmtUtc = (iso: string | null | undefined) =>
  iso ? formatUtcMs(new Date(iso).getTime()) : '—'

/* ---------- op ledger: pending gate + restore history ---------- */
const ops = ref<TimeTravelOp[] | null>(null)
const opsError = ref('')
async function loadOps() {
  opsError.value = ''
  try {
    ops.value = (await consoleApi<{ ops: TimeTravelOp[] }>(`${base.value}/ops`)).ops
  } catch (e) {
    opsError.value = e instanceof Error ? e.message : String(e)
  }
}
watch(base, () => void loadOps(), { immediate: true })

const pendingOps = computed(() => (ops.value ?? []).filter((op) => op.status === 'PENDING'))
/** The plane refuses time travel while anything is pending on the database
 *  (a restore discards writes and must never race other work) — gate the
 *  form on the same condition instead of letting users hit the 409. */
const gated = computed(() => pendingOps.value.length > 0)
const gateKeypath = computed(() => {
  const hasMigrations = pendingOps.value.some((op) => op.kind === 'MIGRATIONS_APPLY')
  if (pendingOps.value.length === 1) {
    return hasMigrations ? 'd1TimeTravel.gateOneLink' : 'd1TimeTravel.gateOne'
  }
  return hasMigrations ? 'd1TimeTravel.gateManyLink' : 'd1TimeTravel.gateMany'
})

/* While anything is pending the gate/history are live state: poll the ledger
 *  until it drains (the initial schema query of the detail page is a pending
 *  op too, so a one-shot load would constantly show a stuck gate). */
let gatePoll: ReturnType<typeof setTimeout> | null = null
// Clearing only the pending timer is not enough: a loadOps already in flight
// reschedules from its .finally after disposal. The disposed flag mirrors the
// settings.vue/deployments.vue poll guards so no timer is ever armed again
// once the scope is gone.
let gatePollDisposed = false
const isHidden = () => typeof document !== 'undefined' && document.hidden
function scheduleGatePoll(delay: number) {
  if (gatePoll) {
    clearTimeout(gatePoll)
    gatePoll = null
  }
  if (gatePollDisposed || !gated.value || isHidden()) return
  gatePoll = setTimeout(() => {
    gatePoll = null
    void loadOps().finally(() => scheduleGatePoll(2_500))
  }, delay)
}
// Pause the gate poll while the tab is hidden; on becoming visible again
// refresh once immediately if an op is still pending instead of waiting.
function onGateVisibilityChange() {
  if (isHidden()) {
    if (gatePoll) {
      clearTimeout(gatePoll)
      gatePoll = null
    }
    return
  }
  if (!gatePollDisposed && gated.value) void loadOps().finally(() => scheduleGatePoll(2_500))
}
if (typeof document !== 'undefined')
  document.addEventListener('visibilitychange', onGateVisibilityChange)
watch(
  gated,
  (isGated) => {
    if (gatePoll) {
      clearTimeout(gatePoll)
      gatePoll = null
    }
    // first refresh comes quickly — the common case is a sub-second query op
    if (isGated) scheduleGatePoll(800)
  },
  { immediate: true }
)
onScopeDispose(() => {
  gatePollDisposed = true
  if (gatePoll) clearTimeout(gatePoll)
  if (typeof document !== 'undefined')
    document.removeEventListener('visibilitychange', onGateVisibilityChange)
})

interface HistoryRow {
  op: TimeTravelOp
  mode: 'dry run' | 'restore' | '—'
  payload: ReturnType<typeof parseTimeTravelPayload>
  outcome: ReturnType<typeof parseTimeTravelOutcome>
  target: string
}
const historyRows = computed<HistoryRow[]>(() =>
  (ops.value ?? [])
    .filter((op) => op.kind === 'TIME_TRAVEL')
    .map((op) => {
      const payload = parseTimeTravelPayload(op.payload ?? null)
      const outcome = op.status === 'DONE' ? parseTimeTravelOutcome(op.result) : null
      const mode =
        payload?.dryRun !== undefined
          ? payload.dryRun
            ? 'dry run'
            : 'restore'
          : outcome
            ? outcome.dryRun
              ? 'dry run'
              : 'restore'
            : '—'
      return { op, mode, payload, outcome, target: targetText(payload) }
    })
)

/* ---------- current bookmark ---------- */
const bookmark = ref<string | null>(null)
const bookmarkAtMs = ref<number | null>(null)
const bookmarkError = ref('')
const bookmarkBusy = ref(false)
async function readBookmark() {
  if (bookmarkBusy.value || gated.value) return
  bookmarkBusy.value = true
  bookmarkError.value = ''
  try {
    // A dry run never mutates; aimed at "now" its pre-restore position IS the
    // current head, which is the only signed-bookmark read the runtime offers.
    const run = await runTimeTravel({ atMs: Date.now(), dryRun: true }, 15_000)
    if (run.phase === 'done') {
      if (run.outcome.previousBookmark) {
        bookmark.value = run.outcome.previousBookmark
        bookmarkAtMs.value = Date.now()
      } else {
        bookmarkError.value = t('d1TimeTravel.noSignedBookmark')
      }
    } else if (run.phase === 'failed') {
      bookmarkError.value = run.error
    } else {
      bookmarkError.value = t('d1TimeTravel.readQueued')
    }
  } catch (e) {
    bookmarkError.value = opsPendingError(e)
  } finally {
    bookmarkBusy.value = false
    void loadOps()
  }
}

async function copyBookmark(text: string | null, what: 'bookmark' | 'undo') {
  if (!text) return
  try {
    await navigator.clipboard.writeText(text)
    useToasts().ok(
      what === 'undo' ? t('d1TimeTravel.undoBookmarkCopied') : t('d1TimeTravel.bookmarkCopied')
    )
  } catch {
    useToasts().err(t('d1TimeTravel.copyFailed'))
  }
}

/* ---------- restore form ---------- */
const mode = ref<'timestamp' | 'bookmark'>('timestamp')
const timestampInput = ref('')
const bookmarkInput = ref('')
const targetError = computed(() => {
  if (mode.value === 'timestamp') {
    if (!timestampInput.value) return null // empty is just incomplete, not wrong
    const ms = parseUtcDatetimeLocal(timestampInput.value)
    if (ms === null) return t('d1TimeTravel.invalidTime')
    if (ms > Date.now()) return t('d1TimeTravel.futureTarget')
    return null
  }
  if (bookmarkInput.value.trim().length > 512) return t('d1TimeTravel.bookmarkTooLong')
  return null
})
const targetPayload = computed<TimeTravelPayload | null>(() => {
  if (targetError.value) return null
  if (mode.value === 'timestamp') {
    const ms = parseUtcDatetimeLocal(timestampInput.value)
    return ms === null ? null : { atMs: ms }
  }
  const bm = bookmarkInput.value.trim()
  return bm ? { bookmark: bm } : null
})
/** Local-time hint next to the UTC-pinned picker. */
const timestampLocal = computed(() => {
  const ms = parseUtcDatetimeLocal(timestampInput.value)
  return ms === null ? null : formatLocalMs(ms, locale.value)
})

type Preview =
  | { phase: 'running' }
  | { phase: 'done'; outcome: TimeTravelOutcome }
  | { phase: 'failed'; error: string }
  | { phase: 'queued' }
const preview = ref<Preview | null>(null)
const restored = ref<{ outcome: TimeTravelOutcome } | null>(null)
// editing the target invalidates the preview — it describes the old target
watch([timestampInput, bookmarkInput, mode], () => {
  preview.value = null
  restored.value = null
})

type OpRun =
  | { phase: 'done'; outcome: TimeTravelOutcome }
  | { phase: 'failed'; error: string }
  | { phase: 'queued' }
/** Submit one TIME_TRAVEL op and wait for it. Terminal acks are reported
 *  exactly; a still-pending op after the timeout is `queued`, never success. */
async function runTimeTravel(payload: TimeTravelPayload, timeoutMs: number): Promise<OpRun> {
  const { opId } = await consoleApi<{ opId: string }>(`${base.value}/time-travel`, {
    method: 'POST',
    body: payload,
  })
  const op = await waitForOp(props.cell, opId, timeoutMs)
  if (op.status === 'DONE') {
    const outcome = parseTimeTravelOutcome(op.result)
    if (outcome) return { phase: 'done', outcome }
    return { phase: 'failed', error: t('d1TimeTravel.missingOutcome') }
  }
  if (op.status === 'PENDING') return { phase: 'queued' }
  return {
    phase: 'failed',
    error: op.error ?? t('d1TimeTravel.opStatus', { status: op.status }),
  }
}

/** 409 OF_D1_OPS_PENDING raced the gate: surface the same explanation the
 *  gate shows instead of the raw plane code. */
function opsPendingError(e: unknown): string {
  if (e instanceof ConsoleApiError && e.status === 409) {
    void loadOps()
    return t('d1TimeTravel.opsPending')
  }
  return e instanceof Error ? e.message : String(e)
}

async function runPreview() {
  const payload = targetPayload.value
  if (!payload || preview.value?.phase === 'running' || gated.value) return
  preview.value = { phase: 'running' }
  restored.value = null
  try {
    const run = await runTimeTravel({ ...payload, dryRun: true }, 15_000)
    if (run.phase === 'done') preview.value = { phase: 'done', outcome: run.outcome }
    else if (run.phase === 'failed') preview.value = { phase: 'failed', error: run.error }
    else preview.value = { phase: 'queued' }
  } catch (e) {
    preview.value = { phase: 'failed', error: opsPendingError(e) }
  } finally {
    void loadOps()
  }
}

/* ---------- confirm + restore ---------- */
const confirmOpen = ref(false)
const confirmName = ref('')
const confirmError = ref<string | null>(null)
const restoring = ref(false)
const previewOutcome = computed(() =>
  preview.value?.phase === 'done' ? preview.value.outcome : null
)
const discarded = computed(() =>
  previewOutcome.value ? discardedCommits(previewOutcome.value) : 0
)
function openConfirm() {
  if (preview.value?.phase !== 'done') return
  confirmName.value = ''
  confirmError.value = null
  confirmOpen.value = true
}
async function submitRestore() {
  const payload = targetPayload.value
  if (!payload || restoring.value) return
  restoring.value = true
  confirmError.value = null
  try {
    // a large database rebuilds its image: the op can outlive any reasonable
    // client wait, so a timeout here means "still running", never failure
    const run = await runTimeTravel(payload, 20_000)
    if (run.phase === 'done') {
      confirmOpen.value = false
      restored.value = { outcome: run.outcome }
      preview.value = null
      useToasts().ok(t('d1TimeTravel.restoredToast', { name: props.db.name }))
      emit('restored')
    } else if (run.phase === 'failed') {
      confirmError.value = run.error
    } else {
      confirmOpen.value = false
      preview.value = { phase: 'queued' }
      useToasts().ok(t('d1TimeTravel.restoreQueued'))
    }
  } catch (e) {
    confirmError.value = opsPendingError(e)
  } finally {
    restoring.value = false
    void loadOps()
  }
}
</script>

<template>
  <div class="tt">
    <UiBanner v-if="gated" tone="warn" icon="warn" role="status" data-test="tt-gate">
      <I18nText
        v-if="gateKeypath === 'd1TimeTravel.gateOneLink'"
        keypath="d1TimeTravel.gateOneLink"
      >
        <template #ops>
          <span v-for="(op, i) in pendingOps.slice(0, 4)" :key="op.id" class="mono"
            >{{ i ? ', ' : '' }}{{ op.kind.toLowerCase().replace('_', ' ') }}</span
          >
        </template>
        <template #link
          ><NuxtLink :to="migrationsTo" class="tt-link">{{
            t('d1TimeTravel.migrationsTab')
          }}</NuxtLink></template
        >
      </I18nText>
      <I18nText
        v-else-if="gateKeypath === 'd1TimeTravel.gateManyLink'"
        keypath="d1TimeTravel.gateManyLink"
      >
        <template #ops>
          <span v-for="(op, i) in pendingOps.slice(0, 4)" :key="op.id" class="mono"
            >{{ i ? ', ' : '' }}{{ op.kind.toLowerCase().replace('_', ' ') }}</span
          >
        </template>
        <template #link
          ><NuxtLink :to="migrationsTo" class="tt-link">{{
            t('d1TimeTravel.migrationsTab')
          }}</NuxtLink></template
        >
      </I18nText>
      <I18nText v-else-if="gateKeypath === 'd1TimeTravel.gateOne'" keypath="d1TimeTravel.gateOne">
        <template #ops>
          <span v-for="(op, i) in pendingOps.slice(0, 4)" :key="op.id" class="mono"
            >{{ i ? ', ' : '' }}{{ op.kind.toLowerCase().replace('_', ' ') }}</span
          >
        </template>
      </I18nText>
      <I18nText v-else keypath="d1TimeTravel.gateMany">
        <template #ops>
          <span v-for="(op, i) in pendingOps.slice(0, 4)" :key="op.id" class="mono"
            >{{ i ? ', ' : '' }}{{ op.kind.toLowerCase().replace('_', ' ') }}</span
          >
        </template>
      </I18nText>
    </UiBanner>

    <!-- ============ current bookmark ============ -->
    <section class="card tt-card" :aria-label="t('d1TimeTravel.currentBookmark')">
      <div class="tt-h">
        <span class="sec-t">{{ t('d1TimeTravel.currentBookmark') }}</span>
        <span class="muted">{{ t('d1TimeTravel.currentBookmarkHint') }}</span>
      </div>
      <div class="tt-pad">
        <template v-if="bookmark">
          <div class="tt-bmrow">
            <code class="mono tt-bm" data-test="tt-current-bookmark">{{ bookmark }}</code>
            <UiIconButton
              icon="copy"
              :size="13"
              :label="t('d1TimeTravel.copyCurrentBookmark')"
              @click="copyBookmark(bookmark, 'bookmark')"
            />
            <UiButton
              variant="secondary"
              size="sm"
              :disabled="bookmarkBusy || gated"
              @click="readBookmark"
              ><UiIcon name="redo" :size="12" />{{ t('d1TimeTravel.reread') }}</UiButton
            >
          </div>
          <div class="muted" style="font-size: 12.5px; margin-top: 6px">
            {{
              t('d1TimeTravel.headAsOf', {
                age: bookmarkAtMs ? relativeAge(new Date(bookmarkAtMs).toISOString()) : '—',
              })
            }}
          </div>
        </template>
        <template v-else>
          <p class="muted" style="font-size: 13px; margin: 0 0 10px">
            {{ t('d1TimeTravel.readHint') }}
          </p>
          <UiButton
            variant="secondary"
            size="sm"
            :disabled="bookmarkBusy || gated"
            data-test="tt-read-bookmark"
            @click="readBookmark"
            >{{
              bookmarkBusy ? t('d1TimeTravel.reading') : t('d1TimeTravel.readBookmark')
            }}</UiButton
          >
        </template>
        <div
          v-if="bookmarkError"
          role="status"
          style="color: var(--err); font-size: 12.5px; margin-top: 8px"
          >{{ bookmarkError }}</div
        >
      </div>
    </section>

    <!-- ============ restore ============ -->
    <section class="card tt-card" :aria-label="t('d1TimeTravel.restoreAria')">
      <div class="tt-h">
        <span class="sec-t">{{ t('d1TimeTravel.restoreTitle') }}</span>
        <span class="muted">{{ t('d1TimeTravel.restoreHint') }}</span>
      </div>
      <form class="tt-pad tt-form" @submit.prevent="runPreview">
        <div class="tt-modes" role="radiogroup" :aria-label="t('d1TimeTravel.target')">
          <label class="chk-inline"
            ><input v-model="mode" type="radio" value="timestamp" />
            {{ t('d1TimeTravel.timestamp') }}</label
          >
          <label class="chk-inline"
            ><input v-model="mode" type="radio" value="bookmark" />
            {{ t('d1TimeTravel.bookmark') }}</label
          >
        </div>
        <template v-if="mode === 'timestamp'">
          <label class="inp-grp tt-ts" title="UTC"
            >{{ t('d1TimeTravel.targetUtc')
            }}<input
              v-model="timestampInput"
              type="datetime-local"
              step="1"
              :aria-label="t('d1TimeTravel.targetTimeAria')"
          /></label>
          <div class="muted" style="font-size: 12.5px">
            <template v-if="timestampLocal"
              >{{ t('d1TimeTravel.localTime', { time: timestampLocal }) }} · </template
            >{{ t('d1TimeTravel.timestampHint') }}
          </div>
        </template>
        <template v-else>
          <input
            v-model="bookmarkInput"
            class="inp mono"
            style="max-width: 520px"
            placeholder="0000000000000001-0000000000000060-…"
            :aria-label="t('d1TimeTravel.targetBookmarkAria')"
            spellcheck="false"
            maxlength="512"
          />
          <div class="muted" style="font-size: 12.5px">
            {{ t('d1TimeTravel.bookmarkHint') }}
          </div>
        </template>
        <div v-if="targetError" role="status" style="color: var(--err); font-size: 12.5px">{{
          targetError
        }}</div>
        <div>
          <UiButton
            variant="primary"
            size="sm"
            type="submit"
            :disabled="!targetPayload || gated || preview?.phase === 'running'"
            data-test="tt-preview"
            >{{
              preview?.phase === 'running'
                ? t('d1TimeTravel.runningDryRun')
                : t('d1TimeTravel.previewRestore')
            }}</UiButton
          >
          <span class="muted" style="font-size: 12px; margin-left: 8px">{{
            t('d1TimeTravel.dryRunNote')
          }}</span>
        </div>
      </form>

      <!-- preview outcome -->
      <div v-if="preview" class="tt-pad tt-preview" data-test="tt-preview-result">
        <template v-if="preview.phase === 'done' && previewOutcome">
          <div class="tt-pv-h">
            <UiBadge tone="info" dot>{{ t('d1TimeTravel.modeDryRun') }}</UiBadge>
            <span class="muted" style="font-size: 12.5px">{{
              t('d1TimeTravel.nothingChanged')
            }}</span>
          </div>
          <div class="tt-kv">
            <UiKeyValueRow :label="t('d1TimeTravel.restoresTo')" value-class="mono">{{
              t('d1TimeTravel.restoresToValue', {
                utc: formatUtcMs(previewOutcome.resolvedAtMs),
                local: formatLocalMs(previewOutcome.resolvedAtMs, locale),
                lsn: previewOutcome.resolvedLsn,
              })
            }}</UiKeyValueRow>
            <UiKeyValueRow :label="t('d1TimeTravel.wouldDiscard')" value-class="mono">
              <template v-if="discarded > 0">{{
                t(
                  discarded === 1
                    ? 'd1TimeTravel.commitsAfterOne'
                    : 'd1TimeTravel.commitsAfterMany',
                  { count: discarded }
                )
              }}</template>
              <template v-else>{{ t('d1TimeTravel.discardNothing') }}</template>
            </UiKeyValueRow>
            <UiKeyValueRow
              v-if="previewOutcome.previousBookmark"
              :label="t('d1TimeTravel.undoPosition')"
            >
              <code class="mono" style="font-size: 12px">{{
                truncateBookmark(previewOutcome.previousBookmark)
              }}</code>
              <UiIconButton
                icon="copy"
                :size="12"
                :label="t('d1TimeTravel.copyHeadBookmark')"
                style="width: 22px; height: 22px; margin-left: 6px"
                @click="copyBookmark(previewOutcome.previousBookmark, 'bookmark')"
              />
              <span class="dim" style="font-size: 12px; margin-left: 6px">{{
                t('d1TimeTravel.undoPositionHint')
              }}</span>
            </UiKeyValueRow>
          </div>
          <div style="margin-top: 10px">
            <UiButton
              variant="secondary"
              size="sm"
              class="tt-danger"
              :disabled="gated"
              data-test="tt-open-confirm"
              @click="openConfirm"
              >{{ t('d1TimeTravel.restoreToPoint') }}</UiButton
            >
          </div>
        </template>
        <UiBanner v-else-if="preview.phase === 'failed'" tone="err" icon="warn" role="alert">{{
          t('d1TimeTravel.dryRunFailed', { error: preview.error })
        }}</UiBanner>
        <UiBanner v-else-if="preview.phase === 'queued'" tone="info" icon="clock" role="status">{{
          t('d1TimeTravel.dryRunQueued')
        }}</UiBanner>
      </div>

      <!-- restore result -->
      <div v-if="restored" class="tt-pad tt-preview" data-test="tt-restore-result">
        <div class="tt-pv-h">
          <UiBadge tone="ok" dot>{{ t('d1TimeTravel.restoredBadge') }}</UiBadge>
          <span style="font-size: 13px"
            ><I18nText keypath="d1TimeTravel.nowReflects"
              ><template #time
                ><span class="mono">{{
                  formatUtcMs(restored.outcome.resolvedAtMs)
                }}</span></template
              ></I18nText
            ></span
          >
        </div>
        <UiBanner tone="warn" icon="warn" role="status" style="margin-top: 10px">
          <div style="font-size: 13px">
            <strong>{{ t('d1TimeTravel.undoCopyNow') }}</strong>
            {{ t('d1TimeTravel.undoExplain') }}
          </div>
          <div v-if="restored.outcome.previousBookmark" class="tt-bmrow" style="margin-top: 8px">
            <code class="mono tt-bm" data-test="tt-undo-bookmark">{{
              restored.outcome.previousBookmark
            }}</code>
            <UiIconButton
              icon="copy"
              :size="13"
              :label="t('d1TimeTravel.copyUndoBookmark')"
              @click="copyBookmark(restored.outcome.previousBookmark, 'undo')"
            />
          </div>
          <div v-else class="muted" style="font-size: 12.5px; margin-top: 6px">
            {{ t('d1TimeTravel.noUndoBookmark') }}
          </div>
        </UiBanner>
      </div>
    </section>

    <!-- ============ history ============ -->
    <section class="card tt-card" :aria-label="t('d1TimeTravel.history')">
      <div class="tt-h">
        <span class="sec-t">{{ t('d1TimeTravel.history') }}</span>
        <span class="muted">{{ t('d1TimeTravel.historyHint') }}</span>
        <div style="flex: 1"></div>
        <UiButton variant="secondary" size="sm" @click="loadOps"
          ><UiIcon name="redo" :size="12" />{{ t('d1TimeTravel.refresh') }}</UiButton
        >
      </div>
      <div v-if="opsError" class="tt-pad" style="color: var(--err); font-size: 12.5px">{{
        opsError
      }}</div>
      <UiSkeletonRows v-else-if="!ops" :rows="2" :cols="4" />
      <div v-else-if="historyRows.length === 0" class="muted tt-pad" style="font-size: 13px">{{
        t('d1TimeTravel.historyEmpty')
      }}</div>
      <table v-else class="tbl" data-test="tt-history">
        <thead
          ><tr
            ><th>{{ t('d1TimeTravel.colWhen') }}</th
            ><th>{{ t('d1TimeTravel.colMode') }}</th
            ><th>{{ t('d1TimeTravel.colStatus') }}</th
            ><th>{{ t('d1TimeTravel.colTarget') }}</th
            ><th>{{ t('d1TimeTravel.colDetail') }}</th></tr
          ></thead
        >
        <tbody>
          <tr v-for="row in historyRows" :key="row.op.id">
            <td class="sm" :title="fmtUtc(row.op.createdAt)">{{
              row.op.createdAt ? relativeAge(row.op.createdAt) : '—'
            }}</td>
            <td class="sm">{{ modeLabel(row.mode) }}</td>
            <td
              ><UiBadge
                :tone="
                  row.op.status === 'DONE'
                    ? 'ok'
                    : row.op.status === 'FAILED'
                      ? 'err'
                      : row.op.status === 'PENDING'
                        ? 'warn'
                        : 'neu'
                "
                dot
                >{{ row.op.status }}</UiBadge
              ></td
            >
            <td class="mono sm" :title="row.payload?.bookmark ?? ''">{{ row.target }}</td>
            <td class="sm">
              <template v-if="row.outcome">
                <template v-if="row.outcome.dryRun">{{
                  t('d1TimeTravel.historyDryRun', {
                    count: discardedCommits(row.outcome),
                    time: formatUtcMs(row.outcome.resolvedAtMs),
                  })
                }}</template>
                <template v-else>
                  {{ t('d1TimeTravel.historyDiscarded', { count: discardedCommits(row.outcome) }) }}
                  <template v-if="row.outcome.previousBookmark">
                    · {{ t('d1TimeTravel.undo') }}
                    <code class="mono" :title="row.outcome.previousBookmark">{{
                      truncateBookmark(row.outcome.previousBookmark, 8)
                    }}</code>
                    <UiIconButton
                      icon="copy"
                      :size="11"
                      :label="t('d1TimeTravel.copyUndoBookmark')"
                      style="width: 20px; height: 20px; margin-left: 4px"
                      @click="copyBookmark(row.outcome.previousBookmark, 'undo')"
                    />
                  </template>
                </template>
              </template>
              <span v-else-if="row.op.status === 'FAILED'" style="color: var(--err)">{{
                row.op.error ?? t('d1TimeTravel.failed')
              }}</span>
              <span v-else-if="row.op.status === 'PENDING'" class="muted">{{
                t('d1TimeTravel.waitingForCell')
              }}</span>
              <span v-else class="muted">{{ row.op.error ?? row.op.status.toLowerCase() }}</span>
            </td>
          </tr>
        </tbody>
      </table>
    </section>

    <!-- ============ confirm dialog ============ -->
    <UiDialog
      :open="confirmOpen"
      :label="t('d1TimeTravel.restoreDatabase')"
      width="480px"
      alert
      static
      @close="confirmOpen = false"
    >
      <template #title>{{ t('d1TimeTravel.confirmTitle', { name: db.name }) }}</template>
      <form class="dlg-body" @submit.prevent="submitRestore">
        <p class="muted" style="font-size: 13px; margin: 0">
          <template v-if="previewOutcome">
            <I18nText
              keypath="d1TimeTravel.confirmRewrite"
              :params="{
                discard:
                  discarded > 0
                    ? t(
                        discarded === 1
                          ? 'd1TimeTravel.confirmDiscardOne'
                          : 'd1TimeTravel.confirmDiscardMany',
                        { count: discarded }
                      )
                    : t('d1TimeTravel.confirmDiscardNone'),
              }"
              ><template #time
                ><span class="mono">{{ formatUtcMs(previewOutcome.resolvedAtMs) }}</span></template
              ></I18nText
            >
          </template>
          {{ t('d1TimeTravel.confirmEveryWrite') }}
          <strong>{{ t('d1TimeTravel.confirmNoUndo') }}</strong>
          {{ t('d1TimeTravel.confirmUndoHow') }}
        </p>
        <p class="dlg-hint">{{ t('d1TimeTravel.confirmFenced') }}</p>
        <label
          ><I18nText keypath="d1TimeTravel.typeToConfirm"
            ><template #name
              ><span class="mono">{{ db.name }}</span></template
            ></I18nText
          ><input
            v-model="confirmName"
            class="inp mono"
            autocomplete="off"
            spellcheck="false"
            data-test="tt-confirm-name"
        /></label>
        <p
          v-if="confirmError"
          role="alert"
          style="color: var(--err); font-size: 12.5px; margin: 0"
          >{{ confirmError }}</p
        >
        <div class="dlg-acts">
          <UiButton variant="secondary" type="button" @click="confirmOpen = false">{{
            t('d1TimeTravel.cancel')
          }}</UiButton>
          <UiButton
            variant="primary"
            type="submit"
            style="background: var(--err)"
            :disabled="confirmName !== db.name || restoring"
            data-test="tt-confirm-submit"
            >{{
              restoring ? t('d1TimeTravel.restoring') : t('d1TimeTravel.restoreDatabase')
            }}</UiButton
          >
        </div>
      </form>
    </UiDialog>
  </div>
</template>

<style scoped>
.tt {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.tt-card {
  padding: 0;
}
.tt-h {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 12px 14px;
  border-bottom: 1px solid var(--b1);
  font-size: 12px;
}
.tt-h .sec-t {
  font-size: 14px;
}
.tt-pad {
  padding: 14px;
}
.tt-form {
  display: flex;
  flex-direction: column;
  gap: 10px;
  align-items: flex-start;
}
.tt-modes {
  display: flex;
  gap: 16px;
}
.tt-ts {
  max-width: 320px;
}
.tt-preview {
  border-top: 1px solid var(--b1);
}
.tt-pv-h {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 8px;
}
.tt-kv {
  padding: 0;
}
.tt-bmrow {
  display: flex;
  align-items: center;
  gap: 6px;
}
.tt-bm {
  font-size: 12px;
  word-break: break-all;
  color: var(--t1);
}
.tt-danger:not(:disabled) {
  color: var(--err);
}
.tt-link {
  color: var(--t1);
  text-decoration: underline;
  text-decoration-color: var(--b2);
  text-underline-offset: 3px;
}
</style>
