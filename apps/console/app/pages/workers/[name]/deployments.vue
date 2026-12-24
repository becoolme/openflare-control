<script setup lang="ts">
import { formatDate } from '~/utils/format'
import { paramText } from '~/utils/routeParam'
import { useVisiblePolling } from '~/composables/useVisiblePolling'
import { publicationFailure } from '~/utils/versionDiff'
import { versionActorLabel, versionNameLabel } from '~/utils/versionLabel'
import { useI18n } from '~/composables/useI18n'
/** Real deployments: every row is a version on the plane; Activate moves
 *  the worker's active version pointer and republishes. */
definePageMeta({
  nav: 'Workers',
  crumbs: (r) => [{ label: 'workers', to: '/workers' }, { label: paramText(r.params.name), dynamic: true, to: `/workers/${encodeURIComponent(String(r.params.name))}?team=${encodeURIComponent(String(r.query.team ?? ''))}` }, { label: 'deployments' }],
})
const route = useRoute()
const { t, plural, locale } = useI18n()
const name = computed(() => String((route.params as { name?: string }).name))
const { detail, pending, refresh } = useWorkerDetail(name)
const { activeCell } = useCellSelection()
const action = useAction()
onMounted(() => void refresh())

const sortedVersions = computed(() =>
  [...(detail.value?.versions ?? [])].sort((a, b) => b.createdAt?.localeCompare?.(a.createdAt ?? '') ?? 0)
)
const activeId = computed(() => {
  // Every split member is flagged active; the worker pointer names the primary.
  const worker = detail.value?.worker
  if (worker?.trafficSplit?.length && worker.activeVersionId) return worker.activeVersionId
  const explicit = sortedVersions.value.find((version) => version.isActive === true)?.versionId
  if (explicit) return explicit
  if (sortedVersions.value.some((version) => typeof version.isActive === 'boolean')) return null
  const legacy = detail.value?.worker.activeVersionId
  return legacy && sortedVersions.value.some((version) => version.versionId === legacy)
    ? legacy
    : null
})
const versions = computed(() =>
  sortedVersions.value.map((version) => ({
    ...version,
    isActive: version.isActive ?? version.versionId === activeId.value,
  }))
)

/* Compare dialog: what activating `compareWith` would change relative to
 * the active version (or the newest other version when none is active). */
const compareWith = ref<VersionInfo | null>(null)
const activateTarget = ref<VersionInfo | null>(null)
const activateMode = ref<'activate' | 'rollback'>('activate')
const previewVersion = ref<string | null>(null)
const compareFrom = computed(() => {
  const target = compareWith.value?.versionId
  if (!target) return null
  if (activeId.value && activeId.value !== target) return activeId.value
  return versions.value.find((v) => v.versionId !== target)?.versionId ?? null
})
function openActivate(v: VersionInfo) {
  action.error.value = null
  activateMode.value = 'activate'
  activateTarget.value = v
}
function openRollback(v: VersionInfo) {
  if (!activeId.value) return
  action.error.value = null
  activateMode.value = 'rollback'
  activateTarget.value = v
}
function activateFromCompare() {
  const v = compareWith.value
  compareWith.value = null
  if (!v) return
  openActivate(v)
}

function cancelActivate() {
  if (action.pending.value) return
  activateTarget.value = null
}

function publicationLabel(status: string | null | undefined): string {
  switch ((status ?? 'PENDING').toUpperCase()) {
    case 'APPLIED':
      return t('deployments.pubLive')
    case 'PENDING':
      return t('deployments.pubRollingOut')
    case 'ACKED':
      return t('deployments.pubApplying')
    case 'PARTIAL':
      return t('deployments.pubPartial')
    case 'REJECTED':
      return t('deployments.pubRejected')
    case 'SUPERSEDED':
      return t('deployments.pubSuperseded')
    case 'EXPIRED':
      return t('deployments.pubExpired')
    default:
      return t('deployments.pubUnknown')
  }
}

async function confirmActivate() {
  const v = activateTarget.value
  const w = detail.value?.worker
  if (!v || !w || action.pending.value) return
  const mode = activateMode.value
  const done = await action.run(
    () =>
      consoleApi<{ activated?: boolean }>(
        `/api/v1/cells/${encodeURIComponent(activeCell.value)}/teams/${encodeURIComponent(w.teamId)}/workers/${encodeURIComponent(w.name)}/versions/${encodeURIComponent(v.versionId)}/activate`,
        { method: 'POST' }
      ),
    {
      // 202: the cell has not confirmed the switch yet, so do not claim it.
      success: (result) =>
        mode === 'rollback'
          ? result.activated === false
            ? t('deployments.rollbackPending', { version: v.versionId, name: w.name })
            : t('deployments.rolledBack', { version: v.versionId, name: w.name })
          : t(
              result.activated === false ? 'deployments.activationPending' : 'deployments.activated',
              { version: v.versionId, name: w.name }
            ),
    }
  )
  if (done === undefined) return
  activateTarget.value = null
  await Promise.all([refresh(), refreshPublications()])
}
const fmtTime = (iso: string | null | undefined) =>
  iso ? formatDate(iso) : '—'
const versionName = (v: VersionInfo) => versionNameLabel(v, t, locale.value)
const actorName = (id: string) => versionActorLabel(id, t).name

/* Gradual deployments: the persisted weighted set (null = the worker serves
 * one version at 100%). Members all carry isActive on the row; the weights
 * here are the traffic share the cell routes to each. */
const trafficSplit = computed(() => detail.value?.worker.trafficSplit ?? null)
const splitWeight = computed(() => {
  const m = new Map<string, number>()
  for (const entry of trafficSplit.value ?? []) m.set(entry.versionId, entry.percentage)
  return m
})
const primarySplitVersion = computed(() => {
  let best: { versionId: string; percentage: number } | null = null
  for (const entry of trafficSplit.value ?? [])
    if (!best || entry.percentage > best.percentage) best = entry
  return best?.versionId ?? null
})

/* Per-version error rates next to the split weights: the logstore stats
 * aggregation already attributes every invocation outcome to its script
 * version, so one grouped query over the trailing hour yields the canary vs
 * stable comparison without any plane-side addition. Best-effort: the split
 * banner is meaningful without it (no logs yet, logstore offline). */
interface SplitStatsBucket {
  startMs: number
  total: number
  groups: Record<string, number>
}
const splitStats = ref<Map<string, { requests: number; errors: number }> | null>(null)
const splitStatsWindowMs = 3_600_000
async function refreshSplitStats() {
  const split = trafficSplit.value
  const w = detail.value?.worker
  if (!split?.length || !w) {
    splitStats.value = null
    return
  }
  const until = Date.now()
  const encode = (errorsOnly: boolean) => {
    const p = new URLSearchParams({
      team: w.teamId,
      workers: w.workerId,
      kind: 'outcome',
      groupBy: 'scriptVersion',
      since: String(until - splitStatsWindowMs),
      until: String(until),
      interval: String(splitStatsWindowMs),
    })
    if (errorsOnly) p.append('where', 'outcome != ok')
    return p.toString()
  }
  try {
    const [totals, errors] = await Promise.all([
      consoleApi<{ buckets: SplitStatsBucket[] }>(
        `/api/v1/observability/logs/stats?${encode(false)}`
      ),
      consoleApi<{ buckets: SplitStatsBucket[] }>(
        `/api/v1/observability/logs/stats?${encode(true)}`
      ),
    ])
    const sum = (buckets: SplitStatsBucket[]) => {
      const m = new Map<string, number>()
      for (const bucket of buckets ?? [])
        for (const [key, count] of Object.entries(bucket.groups ?? {}))
          m.set(key, (m.get(key) ?? 0) + count)
      return m
    }
    const totalByVersion = sum(totals.buckets)
    const errorsByVersion = sum(errors.buckets)
    const out = new Map<string, { requests: number; errors: number }>()
    for (const entry of split)
      out.set(entry.versionId, {
        requests: totalByVersion.get(entry.versionId) ?? 0,
        errors: errorsByVersion.get(entry.versionId) ?? 0,
      })
    splitStats.value = out
  } catch {
    // ignore: error rates are optional; the split banner shows weights alone when log stats are unavailable.
    splitStats.value = null
  }
}
const splitErrorRate = (versionId: string) => {
  const stat = splitStats.value?.get(versionId)
  if (!stat || stat.requests === 0) return null
  return { rate: (stat.errors / stat.requests) * 100, ...stat }
}
/* Banner rows: weight plus the trailing-hour error rate when the logstore
 * has seen traffic for the version. */
const splitView = computed(() =>
  (trafficSplit.value ?? []).map((entry) => ({
    ...entry,
    errors: splitErrorRate(entry.versionId),
  }))
)
watch(trafficSplit, () => void refreshSplitStats(), { immediate: true })

/* Split editor: one row per weighted member. Opening from an inactive
 * version's row starts a canary split on it (10% suggested, taken off the
 * largest member); opening from the banner adjusts the live weights. */
const splitOpen = ref(false)
const splitEntries = ref<{ versionId: string; percentage: number }[]>([])
const splitSum = computed(() =>
  splitEntries.value.reduce(
    (total, entry) => total + (Number.isInteger(entry.percentage) ? entry.percentage : 0),
    0
  )
)
const splitValid = computed(
  () =>
    splitEntries.value.length >= 2 &&
    splitSum.value === 100 &&
    splitEntries.value.every(
      (entry) => Number.isInteger(entry.percentage) && entry.percentage >= 1 && entry.percentage <= 99
    )
)

function openSplitEditor() {
  if (!trafficSplit.value) return
  splitEntries.value = trafficSplit.value.map((entry) => ({ ...entry }))
  splitOpen.value = true
}

function openSplitFor(v: VersionInfo) {
  const base = trafficSplit.value?.length
    ? trafficSplit.value.map((entry) => ({ ...entry }))
    : activeId.value
      ? [{ versionId: activeId.value, percentage: 100 }]
      : []
  if (base.length === 0) return
  if (base.some((entry) => entry.versionId === v.versionId)) {
    splitEntries.value = base
  } else {
    // Suggest a small canary share off the largest member; the operator can
    // type any distribution — submit is validated against the sum.
    const largest = base.reduce((a, b) => (b.percentage > a.percentage ? b : a))
    const share = Math.min(10, Math.max(1, largest.percentage - 1))
    largest.percentage -= share
    splitEntries.value = [...base, { versionId: v.versionId, percentage: share }]
  }
  splitOpen.value = true
}

async function submitSplit() {
  const w = detail.value?.worker
  if (!w || !splitValid.value) return
  const primary = splitEntries.value.reduce((a, b) => (b.percentage > a.percentage ? b : a))
  // A failure keeps the dialog open with the server error inline (the
  // configuration-mismatch guidance is the actionable part).
  const done = await action.run(
    () =>
      consoleApi<{ activated?: boolean }>(
        `/api/v1/cells/${encodeURIComponent(activeCell.value)}/teams/${encodeURIComponent(w.teamId)}/workers/${encodeURIComponent(w.name)}/versions/${encodeURIComponent(primary.versionId)}/activate`,
        {
          method: 'POST',
          body: {
            strategy: 'percentage',
            versions: splitEntries.value.map((entry) => ({
              versionId: entry.versionId,
              percentage: entry.percentage,
            })),
          },
        }
      ),
    {
      success: (result) =>
        t(result.activated === false ? 'deployments.splitPending' : 'deployments.splitUpdated', {
          name: w.name,
        }),
    }
  )
  if (done === undefined) return
  splitOpen.value = false
  await Promise.all([refresh(), refreshPublications()])
}

/* Rollback out of a split is plain activation of one version — the plane
 * clears the weighted set in the same transaction. It goes through the
 * same confirmation dialog as every other activation. The embedded
 * version list is capped, so the primary may not have a row here;
 * activation only needs the versionId. */
function endSplit() {
  const w = detail.value?.worker
  const primary = primarySplitVersion.value
  if (!w || !primary) return
  openActivate({ versionId: primary } as VersionInfo)
}

/* Rollout facts are separate from control-plane activation truth: the row's
 * isActive flag is the worker's serving selection, while the publication
 * column reports exactly what the cell acknowledged for the matching
 * publication. */
interface Publication {
  revision: number
  ackStatus: string
  cause: string | null
  issuedAt?: string
  workerId: string | null
  versionId: string | null
  ackReason: string | null
  ackTenantFailures: { tenant: string; code: string; detail?: string }[]
}
const publications = ref<Publication[]>([])
const workerPubs = ref<Publication[]>([])
const scope = computed(() => detail.value?.worker.workerId)
const publicationsPending = ref(false)
const publicationsError = ref<string | null>(null)
let publicationsSeq = 0
async function refreshPublications() {
  const cell = activeCell.value
  const seq = ++publicationsSeq
  if (!cell) return
  publicationsPending.value = true
  publicationsError.value = null
  try {
    // consoleApi already unwraps the plane's `{data}` envelope.
    const path = `/api/v1/cells/${encodeURIComponent(cell)}/publications?limit=`
    const [latest, history] = await Promise.all([
      consoleApi<{ publications: Publication[] }>(path + '1'),
      scope.value
        ? consoleApi<{ publications: Publication[] }>(
            path + '50&workerId=' + encodeURIComponent(scope.value)
          )
        : Promise.resolve(null),
    ])
    if (seq !== publicationsSeq) return
    publications.value = latest.publications
    workerPubs.value = history?.publications ?? []
  } catch (e) {
    if (seq !== publicationsSeq) return
    publications.value = []
    publicationsError.value = e instanceof Error ? e.message : String(e)
  } finally {
    if (seq === publicationsSeq) publicationsPending.value = false
  }
}
watch(
  [activeCell, scope],
  () => {
    publications.value = []
    workerPubs.value = []
    void refreshPublications()
  },
  { immediate: true }
)
/* Rollouts are whole-cell and sequential, so the newest publication is the
 * current rollout fact: once one lands APPLIED, every older failure is
 * history. A newer non-APPLIED entry is shown as exactly that — never as a
 * claim about which generation is serving tenant traffic. */
const stuckPub = computed(() => {
  const newest = publications.value[0]
  if (!newest || newest.ackStatus === 'APPLIED' || newest.ackStatus === 'SUPERSEDED') return null
  return newest
})
const rolloutFailure = computed(() =>
  stuckPub.value ? publicationFailure(stuckPub.value) : null
)
const pubByVersion = computed(() => {
  const m = new Map<string, Publication>()
  for (const p of workerPubs.value) if (p.versionId && !m.has(p.versionId)) m.set(p.versionId, p)
  return m
})

/* While a rollout is in a non-final state the facts are moving — poll until
 * the cell resolves it, then stop. Terminal failures stay visible in the
 * banner but do not keep generating requests. */
const publicationPollActive = computed(() =>
  ['PENDING', 'PARTIAL'].includes(stuckPub.value?.ackStatus ?? '')
)
useVisiblePolling(
  () => {
    void refreshPublications()
    void refresh()
  },
  2500,
  publicationPollActive
)
</script>

<template>
  <section class="card" style="padding: 0">
    <div style="display: flex; align-items: center; gap: 10px; padding: 12px 16px; border-bottom: 1px solid var(--b1)">
      <span class="sec-t" style="font-size: 14px">{{ t('deployments.title') }}</span>
      <span class="mono dim" style="font-size: 12px">{{ t('deployments.count', { count: versions.length, noun: plural({ one: 'deployments.version', other: 'deployments.versions' }, versions.length) }) }}</span>
      <div style="flex: 1"></div>
      <span class="muted" style="font-size: 12px">{{ t('deployments.note') }}</span>
    </div>
    <div v-if="rolloutFailure" role="status" :aria-label="t('deployments.rolloutStatus')" style="padding: 10px 16px; border-bottom: 1px solid var(--b1); background: color-mix(in srgb, var(--warn, #d97706) 8%, transparent)">
      <div style="font-size: 13px">
        <strong>{{ rolloutFailure.title }}</strong>
        <span v-if="publicationsPending" class="muted" style="font-size: 11.5px; margin-left: 8px">{{ t('deployments.refreshing') }}</span>
        <span class="muted"> — {{ t('deployments.revision', { revision: stuckPub!.revision, cause: (stuckPub!.cause ?? '').toLowerCase() }) }}</span>
      </div>
      <div class="sm" style="margin-top: 4px">{{ rolloutFailure.detail }}</div>
      <!-- the summary line carries ackReason when the cell sent one; keep the
           first tenant's own error visible too so the operator sees the cause -->
      <pre v-if="stuckPub!.ackReason && stuckPub!.ackTenantFailures?.[0]?.detail" class="mono" style="margin: 6px 0 0; font-size: 11px; white-space: pre-wrap; word-break: break-all; max-height: 120px; overflow: auto; color: var(--warn)">{{ stuckPub!.ackTenantFailures[0].detail }}</pre>
      <div class="muted sm" style="margin-top: 2px">{{ rolloutFailure.next }}</div>
      <ul v-if="(stuckPub!.ackTenantFailures?.length ?? 0) > 1" class="sm" style="margin: 6px 0 0; padding-left: 18px">
        <li v-for="failure in stuckPub!.ackTenantFailures.slice(1, 6)" :key="failure.tenant + failure.code">
          {{ failure.tenant }}: {{ failure.code }}
        </li>
      </ul>
    </div>
    <div
      v-if="publicationsError"
      role="alert"
      style="padding: 10px 16px; border-bottom: 1px solid var(--b1); color: var(--err); font-size: 12.5px"
    >
      {{ t('deployments.unavailable', { error: publicationsError }) }}
    </div>
    <div
      v-if="trafficSplit"
      role="status"
      :aria-label="t('deployments.splitLabel')"
      style="padding: 10px 16px; border-bottom: 1px solid var(--b1); background: color-mix(in srgb, var(--ok, #059669) 7%, transparent)"
    >
      <div style="display: flex; align-items: center; gap: 10px; flex-wrap: wrap">
        <strong style="font-size: 13px">{{ t('deployments.splitTitle') }}</strong>
        <span
          v-for="entry in splitView"
          :key="entry.versionId"
          class="mono"
          style="font-size: 12px"
        >{{ entry.versionId }} · {{ entry.percentage }}%<template v-if="entry.errors"> · <span
          :style="{ color: entry.errors.rate > 5 ? 'var(--err, #dc2626)' : 'inherit' }"
          :title="t('deployments.splitErrorDetail', { errors: entry.errors.errors, requests: entry.errors.requests })"
        >{{ t('deployments.splitErrorRate', { rate: entry.errors.rate.toFixed(1) }) }}</span></template></span>
        <div style="flex: 1"></div>
        <UiButton variant="secondary" size="sm" :disabled="action.pending.value" @click="openSplitEditor">{{ t('deployments.splitAdjust') }}</UiButton>
        <UiButton variant="secondary" size="sm" :disabled="action.pending.value" @click="endSplit">{{ t('deployments.splitEnd') }}</UiButton>
      </div>
      <div style="display: flex; height: 6px; border-radius: 3px; overflow: hidden; margin-top: 8px; background: var(--b1)">
        <div
          v-for="(entry, i) in trafficSplit"
          :key="entry.versionId"
          :style="{ width: entry.percentage + '%', background: i === 0 ? 'var(--ok, #059669)' : 'var(--accent, #2563eb)' }"
        ></div>
      </div>
      <div class="muted sm" style="margin-top: 6px">{{ t('deployments.splitNote') }}</div>
    </div>
    <table class="tbl">
      <thead><tr><th>{{ t('common.version') }}</th><th>{{ t('common.bundle') }}</th><th>{{ t('common.created') }}</th><th>{{ t('common.status') }}</th><th>{{ t('common.publication') }}</th><th></th></tr></thead>
      <tbody>
        <UiSkeletonRows v-if="pending && !detail" :cols="6" />
        <tr v-else-if="versions.length === 0"><td colspan="6" class="muted" style="padding: 16px">{{ t('deployments.empty') }}</td></tr>
        <tr v-for="v in versions" :key="v.versionId">
          <td><div class="nm">{{ versionName(v) || '—' }}</div><div class="sm" style="display: inline-flex; align-items: center; gap: 4px"><span class="mono">{{ v.versionId }}</span><UiCopyButton :text="v.versionId" :label="t('deployments.copyVersionId')" /></div></td>
          <td class="mono sm">{{ (v.bundleSha256 ?? '').slice(0, 16) || '—' }}…</td>
          <td class="sm">{{ fmtTime(v.createdAt) }}<template v-if="v.createdById"><div v-if="actorName(v.createdById) !== v.createdById" class="muted">{{ actorName(v.createdById) }}</div><div class="sm" style="display: inline-flex; align-items: center; gap: 4px"><span class="mono">{{ v.createdById }}</span><UiCopyButton :text="v.createdById" :label="t('deployments.copyCreatorId')" /></div></template></td>
          <td>
            <UiBadge v-if="v.isActive === true" tone="ok" dot>{{ t('deployments.active') }}</UiBadge>
            <span v-if="splitWeight.has(v.versionId)" class="mono sm"> {{ splitWeight.get(v.versionId) }}%</span>
            <span v-else-if="v.isActive !== true" class="muted sm">{{ t('deployments.inactive') }}</span>
          </td>
          <td class="sm">
            <span
              v-if="pubByVersion.get(v.versionId)"
              :title="t('deployments.rev', { revision: pubByVersion.get(v.versionId)!.revision })"
              >{{ publicationLabel(pubByVersion.get(v.versionId)!.ackStatus) }}</span
            >
            <span v-else-if="publicationsError" class="muted">{{ t('common.unavailable') }}</span>
            <UiSkeleton v-else-if="publicationsPending" width="90px" :label="t('deployments.loading')" />
            <span v-else class="muted">—</span>
          </td>
          <td>
            <div class="tbl-acts dep-acts">
              <UiButton
                v-if="v.isActive !== true"
                variant="secondary"
                size="sm"
                :disabled="action.pending.value"
                @click="compareWith = v"
              >{{ t('deployments.review') }}</UiButton>
              <UiButton
                variant="secondary"
                size="sm"
                data-version-preview-open
                @click="previewVersion = v.versionId"
              >{{ t('deployments.preview') }}</UiButton>
              <UiButton
                v-if="v.isActive !== true && activeId"
                variant="secondary"
                size="sm"
                :disabled="action.pending.value"
                @click="openRollback(v)"
              >{{ t('deployments.rollbackAction') }}</UiButton>
              <UiButton
                v-if="v.isActive !== true && activeId"
                variant="secondary"
                size="sm"
                :disabled="action.pending.value"
                @click="openSplitFor(v)"
              >{{ t('deployments.splitStart') }}</UiButton>
            </div>
          </td>
        </tr>
      </tbody>
    </table>
    <UiDialog
      :open="compareWith"
      :title="t('deployments.compareTitle')"
      width="min(880px, 100%)"
      @close="compareWith = null"
    >
      <div class="dlg-body">
        <WorkerVersionDiff
          v-if="compareWith"
          :versions="versions"
          :from="compareFrom"
          :to="compareWith.versionId"
        />
        <div class="dlg-acts">
          <UiButton variant="secondary" @click="compareWith = null">{{ t('common.close') }}</UiButton>
          <UiButton
            v-if="compareWith && compareWith.versionId !== activeId"
            variant="primary"
            :disabled="action.pending.value"
            @click="activateFromCompare"
          >{{ t('deployments.activateVersion') }}</UiButton>
        </div>
      </div>
    </UiDialog>
    <UiDialog
      :open="!!activateTarget"
      :title="
        activateTarget
          ? activateMode === 'rollback'
            ? t('deployments.rollbackTitle', { version: activateTarget.versionId })
            : t('deployments.activateTitle', { version: activateTarget.versionId })
          : ''
      "
      width="440px"
      alert
      :static="action.pending.value"
      @close="cancelActivate"
    >
      <div v-if="activateTarget" class="dlg-body">
        <p style="font-size: 13px; margin: 0">
          {{
            activateMode === 'rollback'
              ? t('deployments.rollbackBody', {
                  version: activateTarget.versionId,
                  current: activeId ?? '',
                })
              : activeId
                ? t('deployments.activateReplaces', {
                    version: activateTarget.versionId,
                    current: activeId,
                  })
                : t('deployments.activateNoCurrent', { version: activateTarget.versionId })
          }}
        </p>
        <p
          v-if="action.error.value"
          role="alert"
          style="color: var(--err); font-size: 12.5px; margin: 0"
        >
          {{ action.error.value }}
        </p>
        <div class="dlg-acts">
          <UiButton
            variant="secondary"
            :disabled="action.pending.value"
            @click="cancelActivate"
            >{{ t('common.cancel') }}</UiButton
          >
          <UiButton
            variant="primary"
            :disabled="action.pending.value"
            @click="confirmActivate"
            >{{
              action.pending.value
                ? activateMode === 'rollback'
                  ? t('deployments.rollingBack')
                  : t('deployments.activating')
                : activateMode === 'rollback'
                  ? t('deployments.rollback')
                  : t('deployments.activate')
            }}</UiButton
          >
        </div>
      </div>
    </UiDialog>
    <UiDialog
      :open="splitOpen"
      :title="t('deployments.splitDialogTitle')"
      width="min(560px, 100%)"
      @close="splitOpen = false"
    >
      <div class="dlg-body">
        <p class="muted sm" style="margin-top: 0">{{ t('deployments.splitDialogNote') }}</p>
        <table class="tbl">
          <thead><tr><th>{{ t('common.version') }}</th><th style="width: 140px">{{ t('deployments.splitPercentage') }}</th></tr></thead>
          <tbody>
            <tr v-for="entry in splitEntries" :key="entry.versionId">
              <td class="mono sm">{{ entry.versionId }}</td>
              <td>
                <input
                  v-model.number="entry.percentage"
                  type="number"
                  min="1"
                  max="99"
                  step="1"
                  class="mono"
                  style="width: 80px"
                  :aria-label="t('deployments.splitPercentage')"
                />
                <span class="muted sm"> %</span>
              </td>
            </tr>
          </tbody>
        </table>
        <div class="sm" style="margin-top: 6px" :style="{ color: splitSum === 100 ? 'var(--ok, #059669)' : 'var(--err, #dc2626)' }">
          {{ t('deployments.splitSum', { sum: splitSum }) }}
        </div>
        <div v-if="action.error.value" role="alert" class="sm" style="margin-top: 6px; color: var(--err, #dc2626)">{{ action.error.value }}</div>
        <div class="dlg-acts">
          <UiButton variant="secondary" @click="splitOpen = false">{{ t('common.cancel') }}</UiButton>
          <UiButton
            variant="primary"
            :disabled="!splitValid || action.pending.value"
            @click="submitSplit"
          >{{ t('deployments.splitApply') }}</UiButton>
        </div>
      </div>
    </UiDialog>
    <WorkerVersionPreview
      v-if="activeCell && detail?.worker"
      :cell="activeCell"
      :team="detail.worker.teamId"
      :worker="detail.worker.name"
      :version-id="previewVersion"
      @close="previewVersion = null"
    />
    <div v-if="workerPubs.length > 1" style="border-top: 1px solid var(--b1)">
      <div style="padding: 10px 16px 6px; display: flex; align-items: baseline; gap: 8px">
        <span class="sec-t" style="font-size: 13px">{{ t('deployments.publicationHistory') }}</span>
        <span class="muted sm">{{ t('deployments.latest', { count: Math.min(workerPubs.length, 10), cell: activeCell }) }}</span>
      </div>
      <table class="tbl">
        <thead>
          <tr><th>{{ t('deployments.revisionColumn') }}</th><th>{{ t('deployments.issued') }}</th><th>{{ t('deployments.cause') }}</th><th>{{ t('common.status') }}</th><th>{{ t('common.version') }}</th><th>{{ t('deployments.reason') }}</th></tr>
        </thead>
        <tbody>
          <tr v-for="p in workerPubs.slice(0, 10)" :key="p.revision">
            <td class="mono sm">{{ p.revision }}</td>
            <td class="sm">{{ fmtTime(p.issuedAt) }}</td>
            <td class="sm">{{ (p.cause ?? '—').toLowerCase() }}</td>
            <td class="sm">{{ publicationLabel(p.ackStatus) }}</td>
            <td class="mono sm">{{ p.versionId ?? '—' }}</td>
            <td class="sm">{{ p.ackReason ?? p.ackTenantFailures[0]?.code ?? '—' }}</td>
          </tr>
        </tbody>
      </table>
    </div>
  </section>
</template>

<style scoped>
.dep-acts {
  flex-wrap: wrap;
  justify-content: flex-end;
  white-space: normal;
}
</style>
