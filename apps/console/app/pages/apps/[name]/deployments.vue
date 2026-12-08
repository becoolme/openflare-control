<script setup lang="ts">
import {
  deploymentImage,
  type ContainerRollbackEnvDiff,
  type ContainerRollbackPlan,
  type StandaloneDeployment,
} from '~/utils/standaloneContainers'
definePageMeta({
  nav: 'Apps',
  crumbs: (r) => [{ label: 'apps', to: '/apps' }, { label: decodeURIComponent(String(r.params.name ?? '')), to: `/apps/${encodeURIComponent(String(r.params.name))}?team=${encodeURIComponent(String(r.query.team ?? ''))}` }, { label: 'deployments' }],
})
const route = useRoute()
const name = computed(() => String((route.params as { name?: string }).name))
const { detail, apiPath, refresh } = useStandaloneContainer(name)
const action = useAction()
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

const target = ref<StandaloneDeployment | null>(null)
const rollbackPlan = ref<ContainerRollbackPlan | null>(null)
const rollbackEnvDiff = ref<ContainerRollbackEnvDiff | null>(null)
const rollbackPlanError = ref<string | null>(null)
const rollbackPlanLoading = ref(false)
async function openRollback(d: StandaloneDeployment) {
  target.value = d
  rollbackPlan.value = null
  rollbackEnvDiff.value = null
  rollbackPlanError.value = null
  rollbackPlanLoading.value = true
  try {
    const res = await consoleApi<{ plan: ContainerRollbackPlan; envDiff: ContainerRollbackEnvDiff }>(
      `${apiPath.value}/rollback/${encodeURIComponent(d.deploymentId)}/plan`
    )
    rollbackPlan.value = res.plan
    rollbackEnvDiff.value = res.envDiff
  } catch (e) {
    rollbackPlanError.value = e instanceof Error ? e.message : String(e)
  } finally {
    rollbackPlanLoading.value = false
  }
}
function closeRollback() {
  target.value = null
  rollbackPlan.value = null
  rollbackEnvDiff.value = null
  rollbackPlanError.value = null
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
    { success: `rolling back to ${d.deploymentId.slice(0, 18)}` }
  )
  if (done !== undefined) {
    closeRollback()
    await Promise.all([load(), refresh()])
  }
}
const keyList = (keys: string[] | undefined) => (keys?.length ? keys.join(', ') : 'none')
const fmt = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString() : '—')
const CAUSES: Record<string, string> = {
  CREATE: 'created',
  CONTAINER_DEPLOY: 'created',
  CONFIG: 'config change',
  UPDATE: 'settings change',
  DEPLOY: 'deploy',
  RESTART: 'restart',
  ROLLBACK: 'rollback',
}
const causeLabel = (d: StandaloneDeployment) => (d.cause ? (CAUSES[d.cause] ?? d.cause.toLowerCase().replace(/_/g, ' ')) : d.status ?? '—')
const tlsAuditLabel = (d: StandaloneDeployment) => {
  const audit = d.tlsAudit
  if (!audit?.status) return ''
  if (audit.status === 'failed') {
    return audit.hostnames?.some((h) => h.actionRequired) ? 'TLS action required' : 'TLS failed'
  }
  return `TLS ${audit.status}`
}
const digest = (d: StandaloneDeployment) => {
  const ref = deploymentImage(d)
  if (!ref) return { name: '—', sha: '' }
  const at = ref.lastIndexOf('@')
  return at < 0 ? { name: ref, sha: '' } : { name: ref.slice(0, at), sha: ref.slice(at + 1).replace(/^sha256:/, '').slice(0, 12) }
}
</script>

<template>
  <section class="card" style="padding: 0">
    <div style="padding: 12px 16px; border-bottom: 1px solid var(--b1)"><span class="sec-t" style="font-size: 14px">Deployments</span><span class="muted" style="font-size: 12px; margin-left: 8px">each spec change creates one; roll back to redeploy an earlier spec</span></div>
    <p v-if="loadError" role="alert" style="color: var(--err); font-size: 13px; padding: 12px 16px; margin: 0">{{ loadError }}</p>
    <table class="tbl">
      <thead><tr><th>Deployment</th><th>Cause</th><th>Image</th><th>Created</th><th /></tr></thead>
      <tbody>
        <tr v-if="loading && !deployments.length"><td colspan="5" style="padding: 14px 16px"><UiSkeleton :lines="3" label="Loading deployments…" /></td></tr>
        <tr v-else-if="!deployments.length && !loadError"><td colspan="5" class="muted" style="padding: 14px 16px">No deployments yet.</td></tr>
        <tr v-for="d in deployments" :key="d.deploymentId" :data-deployment="d.deploymentId">
          <td class="mono sm">
            {{ d.deploymentId }} <UiBadge v-if="d.deploymentId === activeId" tone="ok">active</UiBadge>
            <UiBadge v-if="d.tlsAudit?.status" :tone="d.tlsAudit.status === 'ok' ? 'ok' : d.tlsAudit.status === 'failed' ? 'err' : 'warn'" style="margin-left: 4px">{{ tlsAuditLabel(d) }}</UiBadge>
            <div v-if="d.tlsAudit?.error" class="muted sm" style="max-width: 420px; overflow-wrap: anywhere">{{ d.tlsAudit.error }}</div>
          </td>
          <td class="sm">{{ causeLabel(d) }}<div v-if="d.reason" class="muted sm">{{ d.reason }}</div><div v-if="d.preDeployBackups?.length" class="muted sm" data-pre-deploy :title="d.preDeployBackups.map((b) => `${b.volumeId}: ${b.backupId}`).join('\n')">backed up before deploy: {{ d.preDeployBackups.map((b) => b.status.toLowerCase()).join(', ') }}</div></td>
          <td class="mono sm" style="word-break: break-all" :title="deploymentImage(d) ?? undefined">{{ digest(d).name }}<span v-if="digest(d).sha" class="dim"> @{{ digest(d).sha }}</span></td>
          <td class="sm">{{ fmt(d.createdAt) }}<div v-if="d.createdBy" class="muted sm">by {{ d.createdBy }}</div></td>
          <td style="text-align: right"><UiButton v-if="d.deploymentId !== activeId" variant="secondary" size="sm" @click="openRollback(d)">Roll back</UiButton></td>
        </tr>
      </tbody>
    </table>
  </section>
  <UiDialog :open="!!target" label="Roll back" width="420px" @close="closeRollback">
    <template #title>Roll back to {{ target?.deploymentId.slice(0, 18) }}?</template>
    <div class="dlg-body">
      <p v-if="rollbackPlanLoading" class="muted" style="font-size: 13px; margin: 0">Checking the frozen deployment…</p>
      <p v-else-if="rollbackPlanError" role="alert" style="color: var(--err); font-size: 13px; margin: 0">{{ rollbackPlanError }}</p>
      <template v-else-if="rollbackPlan">
        <p class="muted" style="font-size: 13px; margin: 0">{{ rollbackPlan.explanation }}</p>
        <dl style="font-size: 13px; margin: 0; display: grid; gap: 7px">
          <div><dt class="muted">Reverted keys</dt><dd class="mono" style="margin: 2px 0 0">{{ keyList(rollbackEnvDiff?.frozenWins) }}</dd></div>
          <div><dt class="muted">Restored keys</dt><dd class="mono" style="margin: 2px 0 0">{{ keyList(rollbackEnvDiff?.removedSince) }}</dd></div>
          <div><dt class="muted">Dropped keys</dt><dd class="mono" style="margin: 2px 0 0">{{ keyList(rollbackEnvDiff?.addedSince) }}</dd></div>
        </dl>
        <p class="muted" style="font-size: 12px; margin: 0">Only key names are shown. Rolling back restores the frozen values for reverted and restored keys.</p>
      </template>
      <div class="dlg-acts">
        <UiButton variant="secondary" @click="closeRollback">Cancel</UiButton>
        <UiButton variant="primary" :disabled="action.pending.value || rollbackPlanLoading || !rollbackPlan?.rollbackable" @click="rollback">{{ action.pending.value ? 'Rolling back…' : 'Roll back' }}</UiButton>
      </div>
    </div>
  </UiDialog>
</template>
