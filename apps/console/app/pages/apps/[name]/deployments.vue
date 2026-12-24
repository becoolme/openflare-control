<script setup lang="ts">
import OperatorSetup from '~/components/OperatorSetup.vue'
import { paramText } from '~/utils/routeParam'
import { useDirtyGuard } from '~/composables/useDirtyGuard'
import GitStageLogs from '~/components/GitStageLogs.vue'
import {
  IMAGE_BUILD_SETTINGS_PATH,
  deploymentImage,
  gitCommitUrl,
  type ContainerRollbackEnvDiff,
  type ContainerRollbackPlan,
  type ImageBuildSettings,
  type StandaloneDeployment,
} from '~/utils/standaloneContainers'
import { appBuildEvidence, appFrameworkLabel } from '~/utils/appBuildDetection'
import { OPERATOR_DOCS } from '~/utils/operatorDocs'
import { useI18n } from '~/composables/useI18n'
definePageMeta({
  nav: 'Apps',
  crumbs: (r) => [{ label: 'apps', to: '/apps' }, { label: paramText(r.params.name), dynamic: true, to: `/apps/${encodeURIComponent(String(r.params.name))}?team=${encodeURIComponent(String(r.query.team ?? ''))}` }, { label: 'deployments' }],
})
const route = useRoute()
const name = computed(() => String((route.params as { name?: string }).name))
const { detail, apiPath, teamId, refresh } = useStandaloneContainer(name)
const { activeCell } = useCellSelection()
const action = useAction()
const { t, locale } = useI18n()

/* Upload deployments are gated by the plane-wide build flag, not by a per-cell
 * capability: read the limits once so the panel can refuse an oversized pack
 * before it sends bytes. */
const {
  data: buildSettings,
  pending: buildSettingsPending,
  error: buildSettingsError,
  refresh: refreshBuildSettings,
} = useLazyAsyncData(
  () => 'image-build-settings:deployments',
  () => consoleApi<ImageBuildSettings>(IMAGE_BUILD_SETTINGS_PATH)
)
const buildsEnabled = computed(() => buildSettings.value?.enabled === true)
const buildsKnown = computed(
  () => !buildSettingsPending.value && !buildSettingsError.value && buildSettings.value != null
)
const uploadBusy = ref(false)
const uploadPackedContext = ref(false)
useDirtyGuard(computed(() => uploadPackedContext.value && !uploadBusy.value))
const auth = useConsoleAuth()
const deployments = ref<StandaloneDeployment[]>([])
const loading = ref(false)
const loadError = ref<string | null>(null)
let seq = 0
async function load() {
  const path = apiPath.value
  if (!path) return
  const mine = ++seq
  loading.value = true
  loadError.value = null
  try {
    const res = await consoleApi<{ deployments: StandaloneDeployment[] }>(`${path}/deployments`)
    if (mine === seq) deployments.value = [...(res.deployments ?? [])].sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''))
  } catch (e) {
    if (mine === seq) loadError.value = e instanceof Error ? e.message : String(e)
  } finally {
    if (mine === seq) loading.value = false
  }
}
watch(apiPath, () => void load(), { immediate: true })
const activeId = computed(() => detail.value?.container.activeDeploymentId ?? deployments.value.find((d) => d.active)?.deploymentId ?? null)

const memberRole = ref<string | null>(null)
const memberRolePending = ref(false)
const memberRoleError = ref<string | null>(null)
let roleSeq = 0
async function loadMemberRole() {
  const mine = ++roleSeq
  memberRole.value = null
  memberRoleError.value = null
  if (auth.legacyBasicAuth.value || auth.principal.value?.kind !== 'member' || !teamId.value) {
    memberRolePending.value = false
    return
  }
  memberRolePending.value = true
  try {
    const res = await consoleApi<{ teams?: { teamId: string; role: string }[] }>('/api/v1/identity/workers')
    if (mine === roleSeq) memberRole.value = res.teams?.find((t) => t.teamId === teamId.value)?.role ?? 'viewer'
  } catch (e) {
    if (mine === roleSeq) memberRoleError.value = e instanceof Error ? e.message : String(e)
  } finally {
    if (mine === roleSeq) memberRolePending.value = false
  }
}
watch(
  // A session refresh can replace the principal object during a retry.
  // Only restart the lookup when the identity or team actually changes.
  [teamId, () => auth.principal.value?.kind, () => auth.principal.value?.login, () => auth.legacyBasicAuth.value],
  () => void loadMemberRole(),
  { immediate: true }
)
const canWrite = computed(() => {
  if (auth.legacyBasicAuth.value) return true
  const principal = auth.principal.value
  if (principal?.kind === 'admin') return true
  if (principal?.kind === 'member') return memberRole.value === 'deployer'
  return false
})

const target = ref<StandaloneDeployment | null>(null)
const rollbackPlan = ref<ContainerRollbackPlan | null>(null)
const rollbackEnvDiff = ref<ContainerRollbackEnvDiff | null>(null)
const rollbackPlanError = ref<string | null>(null)
const rollbackPlanLoading = ref(false)
let rollbackSeq = 0
async function openRollback(d: StandaloneDeployment) {
  const seq = ++rollbackSeq
  target.value = d
  rollbackPlan.value = null
  rollbackEnvDiff.value = null
  rollbackPlanError.value = null
  rollbackPlanLoading.value = true
  try {
    const res = await consoleApi<{ plan: ContainerRollbackPlan; envDiff: ContainerRollbackEnvDiff }>(
      `${apiPath.value}/rollback/${encodeURIComponent(d.deploymentId)}/plan`
    )
    if (seq !== rollbackSeq) return
    rollbackPlan.value = res.plan
    rollbackEnvDiff.value = res.envDiff
  } catch (e) {
    if (seq === rollbackSeq) rollbackPlanError.value = e instanceof Error ? e.message : String(e)
  } finally {
    if (seq === rollbackSeq) rollbackPlanLoading.value = false
  }
}
function retryRollback() {
  if (target.value) void openRollback(target.value)
}
function closeRollback() {
  if (action.pending.value) return
  rollbackSeq++
  target.value = null
  rollbackPlan.value = null
  rollbackEnvDiff.value = null
  rollbackPlanError.value = null
  rollbackPlanLoading.value = false
}
async function rollback() {
  const d = target.value
  const plan = rollbackPlan.value
  const envDiff = rollbackEnvDiff.value
  if (!d || !plan?.rollbackable || !plan.mode || !envDiff) return
  const done = await action.run(
    () =>
      consoleApi(`${apiPath.value}/rollback`, {
        method: 'POST',
        body: {
          deploymentId: d.deploymentId,
          confirmation: {
            activeDeploymentId: plan.activeDeploymentId,
            mode: plan.mode,
            envDiff,
          },
        },
      }),
    { success: t('appDeployments.rollingBackToast', { id: d.deploymentId.slice(0, 18) }) }
  )
  if (done !== undefined) {
    closeRollback()
    await Promise.all([load(), refresh()])
  }
}

type CancelOutcome = 'CANCELED' | 'CANCEL_REQUESTED'
type CancelResponse = { outcome: CancelOutcome }
const cancelOutcomes = ref<Record<string, CancelOutcome>>({})
const RUNNING_BUILD_STATUSES = new Set(['QUEUED', 'PREPARING', 'BUILDING', 'PUSHING'])
const cancellable = (d: StandaloneDeployment) =>
  canWrite.value &&
  deploymentStatus(d) === 'BUILDING' &&
  !!d.buildId &&
  !cancelOutcomes.value[d.deploymentId] &&
  (!d.build?.status || RUNNING_BUILD_STATUSES.has(d.build.status))
async function cancelBuild(d: StandaloneDeployment) {
  if (!cancellable(d)) return
  const result = await action.run(
    () =>
      consoleApi<CancelResponse>(`${apiPath.value}/deployments/${encodeURIComponent(d.deploymentId)}/cancel`, {
        method: 'POST',
      }),
    {
      success: (r) =>
        r.outcome === 'CANCELED' ? t('appDeployments.buildCanceled') : t('appDeployments.cancelRequestedToast'),
    }
  )
  if (result) {
    cancelOutcomes.value = { ...cancelOutcomes.value, [d.deploymentId]: result.outcome }
    await Promise.all([load(), refresh()])
  }
}
const deploymentLogsPath = (d: StandaloneDeployment) =>
  `${apiPath.value}/deployments/${encodeURIComponent(d.deploymentId)}/logs`

const keyList = (keys: string[] | undefined) => (keys?.length ? keys.join(', ') : t('appOverview.none'))
const fmt = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString(locale.value) : '—')

/* Generated builds report the framework, template and evidence the runner
 * detected. The effective Dockerfile is downloaded from the plane, never
 * embedded in the deployment response. */
const generatedBuild = (d: StandaloneDeployment) => d.build?.strategy === 'generated'
const buildTemplateId = (d: StandaloneDeployment) =>
  d.build?.templateId ?? d.build?.detection?.templateId ?? null
const buildFramework = (d: StandaloneDeployment) =>
  appFrameworkLabel(d.build?.framework ?? d.build?.detection?.framework ?? null, t)
const buildEvidence = (d: StandaloneDeployment) =>
  d.build ? appBuildEvidence(d.build, d.build.detection) : []

const downloading = ref<Record<string, boolean>>({})
const downloadErrors = ref<Record<string, string>>({})
const toasts = useToasts()
async function downloadDockerfile(d: StandaloneDeployment) {
  if (downloading.value[d.deploymentId]) return
  downloading.value = { ...downloading.value, [d.deploymentId]: true }
  downloadErrors.value = { ...downloadErrors.value, [d.deploymentId]: '' }
  try {
    await stepUpDownload(
      `${apiPath.value}/deployments/${encodeURIComponent(d.deploymentId)}/dockerfile`,
      'Dockerfile'
    )
    toasts.ok(t('appDeployments.dockerfileDownloaded', { id: d.deploymentId }))
  } catch (e) {
    downloadErrors.value = {
      ...downloadErrors.value,
      [d.deploymentId]: e instanceof Error ? e.message : String(e),
    }
  } finally {
    downloading.value = { ...downloading.value, [d.deploymentId]: false }
  }
}

const CAUSES: Record<string, string> = {
  CREATE: 'appDeployments.cause.created',
  CONTAINER_DEPLOY: 'appDeployments.cause.created',
  CONFIG: 'appDeployments.cause.config',
  UPDATE: 'appDeployments.cause.settings',
  DEPLOY: 'appDeployments.cause.deploy',
  RESTART: 'appDeployments.cause.restart',
  ROLLBACK: 'appDeployments.cause.rollback',
}
const causeLabel = (d: StandaloneDeployment) => {
  if (!d.cause) return d.status ?? '—'
  const key = CAUSES[d.cause]
  return key ? t(key) : d.cause.toLowerCase().replace(/_/g, ' ')
}
const tlsAuditLabel = (d: StandaloneDeployment) => {
  const audit = d.tlsAudit
  if (!audit?.status) return ''
  if (audit.status === 'failed') {
    return audit.hostnames?.some((h) => h.actionRequired)
      ? t('appDeployments.tlsActionRequired')
      : t('appDeployments.tlsFailed')
  }
  return t('appDeployments.tlsStatus', { status: audit.status })
}
const digest = (d: StandaloneDeployment) => {
  const ref = deploymentImage(d)
  if (!ref) return { name: '—', sha: '' }
  const at = ref.lastIndexOf('@')
  return at < 0 ? { name: ref, sha: '' } : { name: ref.slice(0, at), sha: ref.slice(at + 1).replace(/^sha256:/, '').slice(0, 12) }
}
type Tone = 'ok' | 'warn' | 'err' | 'info' | 'vio' | 'org' | 'neu'
const deploymentStatus = (d: StandaloneDeployment) => d.status ?? 'ACTIVE'
const deploymentTone = (status: string): Tone => {
  if (status === 'ACTIVE') return 'ok'
  if (status === 'FAILED') return 'err'
  if (status === 'BUILDING') return 'info'
  if (status === 'CANCELED' || status === 'SUPERSEDED') return 'warn'
  return 'neu'
}
const buildTone = (status: string): Tone => {
  if (status === 'SUCCEEDED') return 'ok'
  if (status === 'FAILED') return 'err'
  if (status === 'CANCELED' || status === 'SUPERSEDED') return 'warn'
  if (status === 'QUEUED') return 'neu'
  return 'info'
}
const sourceLabel = (d: StandaloneDeployment) => d.source ?? 'image'
const shortSha = (sha: string) => sha.slice(0, 12)
const commitUrl = (d: StandaloneDeployment) =>
  d.git ? gitCommitUrl(d.git.provider, d.git.repository, d.git.commitSha) : null
const commitAuthor = (d: StandaloneDeployment) =>
  d.git?.authorLogin ?? d.git?.actorLogin ?? null

const hasRunningBuild = computed(() =>
  deployments.value.some((d) => {
    if (deploymentStatus(d) !== 'BUILDING') return false
    // GitHub creates reserve their first deployment before the runner hands it
    // off to the image-build pipeline. Poll that buildless reservation too;
    // otherwise the first build logs would never appear without a manual reload.
    if (!d.buildId) return true
    return !d.build?.status || RUNNING_BUILD_STATUSES.has(d.build.status)
  })
)
let buildPollTimer: ReturnType<typeof setTimeout> | null = null
let buildPollDisposed = false
function stopBuildPolling() {
  if (buildPollTimer !== null) {
    clearTimeout(buildPollTimer)
    buildPollTimer = null
  }
}
async function pollBuilds() {
  await Promise.allSettled([load()])
  if (!hasRunningBuild.value) await Promise.allSettled([refresh()])
}
const isHidden = () => typeof document !== 'undefined' && document.hidden
function scheduleBuildPoll() {
  if (buildPollDisposed || buildPollTimer !== null || isHidden()) return
  buildPollTimer = setTimeout(() => {
    buildPollTimer = null
    void pollBuilds()
      .catch(() => undefined)
      .then(() => {
        if (!buildPollDisposed && hasRunningBuild.value) scheduleBuildPoll()
      })
  }, 2500)
}
// Pause build polling while the tab is hidden; on becoming visible again
// poll once immediately if a build is still running.
function onBuildVisibilityChange() {
  if (isHidden()) {
    stopBuildPolling()
    return
  }
  if (!buildPollDisposed && hasRunningBuild.value && buildPollTimer === null)
    void pollBuilds()
      .catch(() => undefined)
      .then(() => {
        if (!buildPollDisposed && hasRunningBuild.value) scheduleBuildPoll()
      })
}
if (typeof document !== 'undefined')
  document.addEventListener('visibilitychange', onBuildVisibilityChange)
watch(hasRunningBuild, (running) => {
  stopBuildPolling()
  if (running) scheduleBuildPoll()
})
onBeforeUnmount(() => {
  buildPollDisposed = true
  stopBuildPolling()
  if (typeof document !== 'undefined')
    document.removeEventListener('visibilitychange', onBuildVisibilityChange)
})
</script>

<template>
  <section v-if="activeCell && teamId && (canWrite || memberRolePending || memberRoleError)" class="card csf-sec" data-upload-deploy>
    <div class="ch-h">
      <span class="t">{{ t('appDeployments.uploadTitle') }}</span>
      <UiBadge v-if="buildsKnown" :tone="buildsEnabled ? 'ok' : 'warn'" dot>{{ buildsEnabled ? t('appDeployments.available') : t('appDeployments.disabled') }}</UiBadge>
    </div>
    <p v-if="memberRoleError" role="alert" class="csf-hint" data-member-role-error style="color: var(--err)">
      {{ t('appDeployments.memberRoleError', { error: memberRoleError }) }}
      <UiButton variant="secondary" size="sm" style="margin-left: 10px" :disabled="memberRolePending" @click="loadMemberRole()">{{ t('common.retry') }}</UiButton>
    </p>
    <p v-else-if="memberRolePending" class="csf-hint" role="status" aria-busy="true" data-member-role-checking>{{ t('appDeployments.checkingAccess') }}</p>
    <template v-if="canWrite">
      <div v-if="buildSettingsError" role="alert" data-upload-deploy-error class="csf-hint" style="color: var(--err)">
        {{ t('appDeployments.buildSettingsError', { error: buildSettingsError.message }) }}
        <UiButton variant="secondary" size="sm" style="margin-left: 10px" :disabled="buildSettingsPending" @click="refreshBuildSettings()">{{ t('common.retry') }}</UiButton>
      </div>
      <AppUploadPanel
        v-else-if="buildsEnabled"
        :cell="activeCell"
        :team-id="teamId"
        :app-name="name"
        mode="deploy"
        :max-upload-bytes="buildSettings?.maxUploadBytes"
        @busy-change="uploadBusy = $event"
        @packed-context-change="uploadPackedContext = $event"
        @deployed="load()"
      />
      <p v-else-if="!buildsKnown" class="csf-hint" role="status" aria-busy="true" data-upload-deploy-checking>{{ t('appDeployments.checkingBuilds') }}</p>
      <UiBanner v-else tone="warn" icon="warn" role="status" data-upload-deploy-disabled>
        <OperatorSetup :docs="OPERATOR_DOCS.imageBuilds">
          <p class="muted" style="margin: 0; font-size: 12.5px">
            {{ t('operatorSetup.imageBuildsFlag') }}
          </p>
          <p class="muted" style="margin: 4px 0 0; font-size: 12.5px">
            {{ t('common.operatorEnableCommand') }}
            <span class="mono">install.sh --reconfigure --enable-builds</span>
          </p>
        </OperatorSetup>
      </UiBanner>
    </template>
  </section>
  <section class="card" style="padding: 0">
    <div style="padding: 12px 16px; border-bottom: 1px solid var(--b1)"><span class="sec-t" style="font-size: 14px">{{ t('appDetail.tab.deployments') }}</span><span class="muted" style="font-size: 12px; margin-left: 8px">{{ t('appDeployments.subtitle') }}</span></div>
    <p v-if="loadError" role="alert" style="color: var(--err); font-size: 13px; padding: 12px 16px; margin: 0">{{ loadError }} <UiButton variant="secondary" size="sm" style="margin-left: 10px" :disabled="loading" @click="load()">{{ t('common.retry') }}</UiButton></p>
    <table class="tbl">
      <thead><tr><th>{{ t('appDeployments.deployment') }}</th><th>{{ t('common.status') }}</th><th>{{ t('apps.source') }}</th><th>{{ t('appDeployments.causeHeader') }}</th><th>{{ t('apps.image') }}</th><th>{{ t('common.created') }}</th><th /></tr></thead>
      <tbody>
        <tr v-if="loading && !deployments.length"><td colspan="7" style="padding: 14px 16px"><UiSkeleton :lines="3" :label="t('appDeployments.loading')" /></td></tr>
        <tr v-else-if="!deployments.length && !loadError"><td colspan="7" class="muted" style="padding: 14px 16px">{{ t('appDeployments.empty') }}</td></tr>
        <template v-for="d in deployments" :key="d.deploymentId">
          <tr :data-deployment="d.deploymentId">
            <td class="mono sm">
              {{ d.deploymentId }} <UiBadge v-if="d.deploymentId === activeId" tone="ok">{{ t('appDeployments.active') }}</UiBadge>
              <UiBadge v-if="d.tlsAudit?.status" :tone="d.tlsAudit.status === 'ok' ? 'ok' : d.tlsAudit.status === 'failed' ? 'err' : 'warn'" style="margin-left: 4px">{{ tlsAuditLabel(d) }}</UiBadge>
              <div v-if="d.tlsAudit?.error" class="muted sm" style="max-width: 420px; overflow-wrap: anywhere">{{ d.tlsAudit.error }}</div>
            </td>
            <td class="sm" data-deployment-status>
              <UiBadge :tone="deploymentTone(deploymentStatus(d))" dot>{{ deploymentStatus(d) }}</UiBadge>
              <UiBadge v-if="cancelOutcomes[d.deploymentId] === 'CANCEL_REQUESTED' && deploymentStatus(d) === 'BUILDING'" tone="warn" dot style="margin-left: 4px">{{ t('appDeployments.cancelRequested') }}</UiBadge>
              <div v-if="d.error" role="alert" data-build-error style="color: var(--err); max-width: 280px; overflow-wrap: anywhere">
                <strong v-if="d.error.code">{{ d.error.code }}</strong><span v-if="d.error.code && d.error.message">: </span>{{ d.error.message }}
              </div>
            </td>
            <td class="sm" data-deployment-source>
              <template v-if="d.git">
                <div class="mono" style="overflow-wrap: anywhere">{{ d.git.repository }} · {{ d.git.branch }}</div>
                <div v-if="d.git.commitMessage" data-deployment-commit-message style="max-width: 320px; overflow-wrap: anywhere">{{ d.git.commitMessage }}</div>
                <div class="mono sm muted">
                  {{ t('appDeployments.commit', { sha: shortSha(d.git.commitSha) }) }}
                  <a
                    v-if="commitUrl(d)"
                    data-deployment-commit-link
                    :href="commitUrl(d) ?? undefined"
                    target="_blank"
                    rel="noopener"
                    style="color: inherit; margin-left: 6px"
                    >{{ t('appDeployments.viewCommit') }}</a
                  >
                </div>
                <div v-if="commitAuthor(d)" data-deployment-commit-author class="sm">{{ t('appDeployments.by', { name: commitAuthor(d) ?? '' }) }}</div>
              </template>
              <template v-else>
                {{ sourceLabel(d) }}
                <div v-if="d.sourceRef" class="mono sm" data-source-ref :title="d.sourceRef" style="overflow-wrap: anywhere">{{ t('appDeployments.contextSha', { sha: d.sourceRef }) }}</div>
                <div v-if="d.sourceCommit" class="mono sm muted" :title="d.sourceCommit">{{ t('appDeployments.commit', { sha: shortSha(d.sourceCommit) }) }}</div>
              </template>
              <div v-if="d.build" class="sm" data-build-state>
                {{ t('appDeployments.build') }} <UiBadge :tone="buildTone(d.build.status)" dot>{{ d.build.status }}</UiBadge>
                <span v-if="d.build.strategy" class="dim"> · {{ d.build.strategy }}</span>
                <div class="mono muted sm" :title="d.build.buildId">{{ d.build.buildId }}</div>
              </div>
              <div v-else-if="d.buildId" class="mono muted sm" data-build-state>{{ d.buildId }}</div>
              <div v-if="generatedBuild(d)" class="sm" data-build-detection style="margin-top: 6px">
                <div style="display: inline-flex; align-items: center; gap: 5px; flex-wrap: wrap">
                  <UiBadge tone="vio" dot>{{ t('appDeployments.generated') }}</UiBadge>
                  <span class="mono sm" data-build-template>{{ buildTemplateId(d) ?? t('appDeployments.templatePending') }}</span>
                  <span class="muted sm" data-build-framework>{{ buildFramework(d) }}</span>
                </div>
                <details v-if="buildEvidence(d).length" data-build-evidence style="margin-top: 4px">
                  <summary class="muted sm">{{ t('appDeployments.evidence', { count: buildEvidence(d).length }) }}</summary>
                  <ul style="margin: 4px 0 0; padding-left: 18px; max-width: 380px; overflow-wrap: anywhere">
                    <li v-for="item in buildEvidence(d)" :key="item">{{ item }}</li>
                  </ul>
                </details>
              </div>
            </td>
            <td class="sm">{{ causeLabel(d) }}<div v-if="d.reason" class="muted sm">{{ d.reason }}</div><div v-if="d.preDeployBackups?.length" class="muted sm" data-pre-deploy :title="d.preDeployBackups.map((b) => `${b.volumeId}: ${b.backupId}`).join('\n')">{{ t('appDeployments.preDeployBackups', { statuses: d.preDeployBackups.map((b) => b.status.toLowerCase()).join(', ') }) }}</div></td>
            <td class="mono sm" style="word-break: break-all" :title="deploymentImage(d) ?? undefined">{{ digest(d).name }}<span v-if="digest(d).sha" class="dim"> @{{ digest(d).sha }}</span></td>
            <td class="sm">{{ fmt(d.createdAt) }}<div v-if="d.createdBy" class="muted sm">{{ t('appDeployments.by', { name: d.createdBy }) }}</div></td>
            <td style="text-align: right">
              <div style="display: inline-flex; gap: 6px; flex-wrap: wrap; justify-content: flex-end">
                <UiButton v-if="generatedBuild(d)" variant="secondary" size="sm" :disabled="downloading[d.deploymentId]" @click="downloadDockerfile(d)">{{ downloading[d.deploymentId] ? t('appDeployments.downloading') : t('appDeployments.downloadDockerfile') }}</UiButton>
                <UiButton v-if="cancellable(d)" variant="secondary" size="sm" :disabled="action.pending.value" @click="cancelBuild(d)">{{ t('appDeployments.cancelBuild') }}</UiButton>
                <UiButton v-if="d.deploymentId !== activeId && deploymentStatus(d) === 'ACTIVE'" variant="secondary" size="sm" @click="openRollback(d)">{{ t('appDeployments.rollBack') }}</UiButton>
              </div>
              <div v-if="downloadErrors[d.deploymentId]" role="alert" data-download-error class="sm" style="color: var(--err); max-width: 220px; margin-left: auto; overflow-wrap: anywhere">{{ downloadErrors[d.deploymentId] }}</div>
            </td>
          </tr>
          <tr v-if="d.buildId" :data-build-logs-for="d.deploymentId" class="build-logs-row">
            <td colspan="7" style="padding: 0 12px 12px"><GitStageLogs :logs-base="deploymentLogsPath(d)" /></td>
          </tr>
        </template>
      </tbody>
    </table>
  </section>
  <UiDialog :open="!!target" :label="t('appDeployments.rollBack')" width="420px" :static="action.pending.value" @close="closeRollback">
    <template #title>{{ t('appDeployments.rollbackTitle', { id: target?.deploymentId.slice(0, 18) ?? '' }) }}</template>
    <div class="dlg-body">
      <p v-if="rollbackPlanLoading" class="muted" style="font-size: 13px; margin: 0">{{ t('appDeployments.checkingFrozen') }}</p>
      <p v-else-if="rollbackPlanError" role="alert" style="color: var(--err); font-size: 13px; margin: 0">{{ rollbackPlanError }}</p>
      <template v-else-if="rollbackPlan">
        <p class="muted" style="font-size: 13px; margin: 0">{{ rollbackPlan.explanation }}</p>
        <dl style="font-size: 13px; margin: 0; display: grid; gap: 7px">
          <div><dt class="muted">{{ t('appDeployments.revertedKeys') }}</dt><dd class="mono" style="margin: 2px 0 0">{{ keyList(rollbackEnvDiff?.frozenWins) }}</dd></div>
          <div><dt class="muted">{{ t('appDeployments.restoredKeys') }}</dt><dd class="mono" style="margin: 2px 0 0">{{ keyList(rollbackEnvDiff?.removedSince) }}</dd></div>
          <div><dt class="muted">{{ t('appDeployments.droppedKeys') }}</dt><dd class="mono" style="margin: 2px 0 0">{{ keyList(rollbackEnvDiff?.addedSince) }}</dd></div>
        </dl>
        <p class="muted" style="font-size: 12px; margin: 0">{{ t('appDeployments.keysHint') }}</p>
      </template>
      <div class="dlg-acts">
        <UiButton
          v-if="rollbackPlanError"
          variant="secondary"
          :disabled="rollbackPlanLoading"
          @click="retryRollback"
          >{{ t('common.retry') }}</UiButton
        >
        <UiButton variant="secondary" :disabled="action.pending.value" @click="closeRollback">{{ t('common.cancel') }}</UiButton>
        <UiButton variant="primary" :disabled="action.pending.value || rollbackPlanLoading || !rollbackPlan?.rollbackable" @click="rollback">{{ action.pending.value ? t('appDeployments.rollingBack') : t('appDeployments.rollBack') }}</UiButton>
      </div>
    </div>
  </UiDialog>
</template>

<style scoped>
.build-logs-row > td {
  border-top: 0;
}
.build-logs-row :deep(.gsl) {
  margin: 0;
  border-style: dashed;
  box-shadow: none;
}
</style>
