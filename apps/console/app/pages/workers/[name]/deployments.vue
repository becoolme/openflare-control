<script setup lang="ts">
import { paramText } from '~/utils/routeParam'
import { useVisiblePolling } from '~/composables/useVisiblePolling'
import { publicationFailure } from '~/utils/versionDiff'
import { useI18n } from '~/composables/useI18n'
/** Real deployments: every row is a version on the plane; Activate moves
 *  the worker's active version pointer and republishes. */
definePageMeta({
  nav: 'Workers',
  crumbs: (r) => [{ label: 'workers', to: '/workers' }, { label: paramText(r.params.name), dynamic: true, to: `/workers/${encodeURIComponent(String(r.params.name))}?team=${encodeURIComponent(String(r.query.team ?? ''))}` }, { label: 'deployments' }],
})
const route = useRoute()
const { t } = useI18n()
const name = computed(() => String((route.params as { name?: string }).name))
const { detail, pending, refresh } = useWorkerDetail(name)
const { activeCell } = useCellSelection()
const action = useAction()
onMounted(() => void refresh())

const sortedVersions = computed(() =>
  [...(detail.value?.versions ?? [])].sort((a, b) => b.createdAt?.localeCompare?.(a.createdAt ?? '') ?? 0)
)
const activeId = computed(() => {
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
const previewVersion = ref<string | null>(null)
const compareFrom = computed(() => {
  const target = compareWith.value?.versionId
  if (!target) return null
  if (activeId.value && activeId.value !== target) return activeId.value
  return versions.value.find((v) => v.versionId !== target)?.versionId ?? null
})
function activateFromCompare() {
  const v = compareWith.value
  compareWith.value = null
  if (!v) return
  action.error.value = null
  activateTarget.value = v
}

function cancelActivate() {
  if (action.pending.value) return
  activateTarget.value = null
}

async function confirmActivate() {
  const v = activateTarget.value
  const w = detail.value?.worker
  if (!v || !w || action.pending.value) return
  const done = await action.run(
    () =>
      consoleApi<{ activated?: boolean }>(
        `/api/v1/cells/${encodeURIComponent(activeCell.value)}/teams/${encodeURIComponent(w.teamId)}/workers/${encodeURIComponent(w.name)}/versions/${encodeURIComponent(v.versionId)}/activate`,
        { method: 'POST' }
      ),
    {
      // 202: the cell has not confirmed the switch yet, so do not claim it.
      success: (result) =>
        t(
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
  iso ? new Date(iso).toLocaleString() : '—'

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
      <span class="mono dim" style="font-size: 12px">{{ t('deployments.count', { count: versions.length, noun: versions.length === 1 ? t('deployments.version') : t('deployments.versions') }) }}</span>
      <div style="flex: 1"></div>
      <span class="muted" style="font-size: 12px">{{ t('deployments.note') }}</span>
    </div>
    <div v-if="rolloutFailure" role="status" aria-label="Rollout status" style="padding: 10px 16px; border-bottom: 1px solid var(--b1); background: color-mix(in srgb, var(--warn, #d97706) 8%, transparent)">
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
    <table class="tbl">
      <thead><tr><th>{{ t('common.version') }}</th><th>{{ t('common.bundle') }}</th><th>{{ t('common.created') }}</th><th>{{ t('common.status') }}</th><th>{{ t('common.publication') }}</th><th></th></tr></thead>
      <tbody>
        <UiSkeletonRows v-if="pending && !detail" :cols="6" />
        <tr v-else-if="versions.length === 0"><td colspan="6" class="muted" style="padding: 16px">{{ t('deployments.empty') }}</td></tr>
        <tr v-for="v in versions" :key="v.versionId">
          <td><div class="nm mono">{{ v.versionId }}</div><div v-if="v.changeNote" class="sm">{{ v.changeNote }}</div></td>
          <td class="mono sm">{{ (v.bundleSha256 ?? '').slice(0, 16) || '—' }}…</td>
          <td class="sm">{{ fmtTime(v.createdAt) }}<div v-if="v.createdById" class="muted">{{ v.createdById }}</div></td>
          <td>
            <UiBadge v-if="v.isActive === true" tone="ok" dot>{{ t('deployments.active') }}</UiBadge>
            <span v-else class="muted sm">{{ t('deployments.inactive') }}</span>
          </td>
          <td class="sm">
            <template v-if="pubByVersion.get(v.versionId)">
              {{ pubByVersion.get(v.versionId)!.ackStatus.toLowerCase() }} · rev {{ pubByVersion.get(v.versionId)!.revision }}
            </template>
            <span v-else-if="publicationsError" class="muted">{{ t('common.unavailable') }}</span>
            <UiSkeleton v-else-if="publicationsPending" width="90px" :label="t('deployments.loading')" />
            <span v-else class="muted">—</span>
          </td>
          <td>
            <div class="tbl-acts">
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
      :title="activateTarget ? t('deployments.activateTitle', { version: activateTarget.versionId }) : ''"
      width="440px"
      alert
      :static="action.pending.value"
      @close="cancelActivate"
    >
      <div v-if="activateTarget" class="dlg-body">
        <p style="font-size: 13px; margin: 0">
          {{
            activeId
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
              action.pending.value ? t('deployments.activating') : t('deployments.activate')
            }}</UiButton
          >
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
            <td class="sm">{{ p.ackStatus.toLowerCase() }}</td>
            <td class="mono sm">{{ p.versionId ?? '—' }}</td>
            <td class="sm">{{ p.ackReason ?? p.ackTenantFailures[0]?.code ?? '—' }}</td>
          </tr>
        </tbody>
      </table>
    </div>
  </section>
</template>
