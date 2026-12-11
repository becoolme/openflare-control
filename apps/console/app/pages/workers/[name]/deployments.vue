<script setup lang="ts">
import { useVisiblePolling } from '~/composables/useVisiblePolling'
import { publicationFailure } from '~/utils/versionDiff'
/** Real deployments: every row is a version on the plane; Activate moves
 *  the worker's active version pointer and republishes. */
definePageMeta({
  nav: 'Workers',
  crumbs: (r) => [{ label: 'workers', to: '/workers' }, { label: decodeURIComponent(String(r.params.name ?? '')), to: `/workers/${encodeURIComponent(String(r.params.name))}?team=${encodeURIComponent(String(r.query.team ?? ''))}` }, { label: 'deployments' }],
})
const route = useRoute()
const name = computed(() => String((route.params as { name?: string }).name))
const { detail, pending, refresh } = useWorkerDetail(name)
const { activeCell } = useCellSelection()
const action = useAction()
onMounted(() => void refresh())

const versions = computed(() =>
  [...(detail.value?.versions ?? [])].sort((a, b) => b.createdAt?.localeCompare?.(a.createdAt ?? '') ?? 0)
)
const activeId = computed(() => detail.value?.worker.activeVersionId ?? null)

/* Compare dialog: what activating `compareWith` would change relative to
 * the active version (or the newest other version when none is active). */
const compareWith = ref<VersionInfo | null>(null)
const compareFrom = computed(() => {
  const target = compareWith.value?.versionId
  if (!target) return null
  if (activeId.value && activeId.value !== target) return activeId.value
  return versions.value.find((v) => v.versionId !== target)?.versionId ?? null
})
async function activateFromCompare() {
  const v = compareWith.value
  compareWith.value = null
  if (v) await activate(v)
}

async function activate(v: VersionInfo) {
  const w = detail.value?.worker
  if (!w) return
  const done = await action.run(
    () =>
      consoleApi(
        `/api/v1/cells/${encodeURIComponent(activeCell.value)}/teams/${encodeURIComponent(w.teamId)}/workers/${encodeURIComponent(w.name)}/versions/${encodeURIComponent(v.versionId)}/activate`,
        { method: 'POST' }
      ),
    { success: `${v.versionId} is now active on ${w.name}` }
  )
  if (done !== undefined) await Promise.all([refresh(), refreshPublications()])
}
const fmtTime = (iso: string | null | undefined) =>
  iso ? new Date(iso).toLocaleString() : '—'

/* Rollout facts are separate from control-plane activation truth: ACTIVE is
 * the worker's active-version pointer, while the publication column reports
 * exactly what the cell acknowledged for the matching publication. */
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
      <span class="sec-t" style="font-size: 14px">Deployments</span>
      <span class="mono dim" style="font-size: 12px">{{ versions.length }} version{{ versions.length === 1 ? '' : 's' }}</span>
      <div style="flex: 1"></div>
      <span class="muted" style="font-size: 12px">activating a version republishes the cell snapshot</span>
    </div>
    <div v-if="rolloutFailure" role="status" aria-label="Rollout status" style="padding: 10px 16px; border-bottom: 1px solid var(--b1); background: color-mix(in srgb, var(--warn, #d97706) 8%, transparent)">
      <div style="font-size: 13px">
        <strong>{{ rolloutFailure.title }}</strong>
        <span v-if="publicationsPending" class="muted" style="font-size: 11.5px; margin-left: 8px">refreshing…</span>
        <span class="muted"> — rev {{ stuckPub!.revision }} ({{ (stuckPub!.cause ?? '').toLowerCase() }})</span>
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
      Publication state unavailable: {{ publicationsError }}
    </div>
    <table class="tbl">
      <thead><tr><th>Version</th><th>Bundle</th><th>Created</th><th>Status</th><th>Publication</th><th></th></tr></thead>
      <tbody>
        <UiSkeletonRows v-if="pending && !detail" :cols="6" />
        <tr v-else-if="versions.length === 0"><td colspan="6" class="muted" style="padding: 16px">No deployments yet — use the Deploy button above.</td></tr>
        <tr v-for="v in versions" :key="v.versionId">
          <td><div class="nm mono">{{ v.versionId }}</div><div v-if="v.changeNote" class="sm">{{ v.changeNote }}</div></td>
          <td class="mono sm">{{ (v.bundleSha256 ?? '').slice(0, 16) || '—' }}…</td>
          <td class="sm">{{ fmtTime(v.createdAt) }}<div v-if="v.createdById" class="muted">{{ v.createdById }}</div></td>
          <td>
            <UiBadge v-if="v.versionId === activeId" tone="ok" dot>ACTIVE</UiBadge>
            <span v-else class="muted sm">inactive</span>
          </td>
          <td class="sm">
            <template v-if="pubByVersion.get(v.versionId)">
              {{ pubByVersion.get(v.versionId)!.ackStatus.toLowerCase() }} · rev {{ pubByVersion.get(v.versionId)!.revision }}
            </template>
            <span v-else-if="publicationsError" class="muted">unavailable</span>
            <span v-else-if="publicationsPending" class="muted">loading…</span>
            <span v-else class="muted">—</span>
          </td>
          <td>
            <div v-if="v.versionId !== activeId" class="tbl-acts">
              <UiButton
                variant="secondary"
                size="sm"
                :disabled="action.pending.value"
                @click="compareWith = v"
              >Review</UiButton>
            </div>
          </td>
        </tr>
      </tbody>
    </table>
    <UiDialog
      :open="compareWith"
      title="Compare versions"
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
          <UiButton variant="secondary" @click="compareWith = null">Close</UiButton>
          <UiButton
            v-if="compareWith && compareWith.versionId !== activeId"
            variant="primary"
            :disabled="action.pending.value"
            @click="activateFromCompare"
          >Activate this version</UiButton>
        </div>
      </div>
    </UiDialog>
    <div v-if="workerPubs.length > 1" style="border-top: 1px solid var(--b1)">
      <div style="padding: 10px 16px 6px; display: flex; align-items: baseline; gap: 8px">
        <span class="sec-t" style="font-size: 13px">Publication history</span>
        <span class="muted sm">latest {{ Math.min(workerPubs.length, 10) }} for {{ activeCell }}</span>
      </div>
      <table class="tbl">
        <thead>
          <tr><th>Revision</th><th>Issued</th><th>Cause</th><th>Status</th><th>Version</th><th>Reason</th></tr>
        </thead>
        <tbody>
          <tr v-for="p in workerPubs.slice(0, 10)" :key="p.revision">
            <td class="mono sm">{{ p.revision }}</td>
            <td class="sm">{{ fmtTime(p.issuedAt) }}</td>
            <td class="sm">{{ (p.cause ?? '—').toLowerCase() }}</td>
            <td class="sm">{{ p.ackStatus.toLowerCase() }}</td>
            <td class="mono sm">{{ p.versionId ?? '—' }}</td>
            <td class="sm">{{ p.ackReason ?? p.ackTenantFailures[0]?.code ?? '—' }}</td>
          </tr>
        </tbody>
      </table>
    </div>
  </section>
</template>
