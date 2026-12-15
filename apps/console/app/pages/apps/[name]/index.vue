<script setup lang="ts">
import { paramText } from '~/utils/routeParam'
import { containerInstanceLabel } from '~/utils/containers'
import { containerStatusTone, isInternal, standalonePath } from '~/utils/standaloneContainers'
definePageMeta({
  nav: 'Apps',
  crumbs: (r) => [{ label: 'apps', to: '/apps' }, { label: paramText(r.params.name), dynamic: true }],
})
const route = useRoute()
const name = computed(() => String((route.params as { name?: string }).name))
const { detail, apiPath, refresh } = useStandaloneContainer(name)
const c = computed(() => detail.value?.container ?? null)
const runtime = computed(() => c.value?.runtime ?? null)
const instances = computed(() => runtime.value?.instances ?? [])
const fmt = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString() : '—')
const short = (id: string | null | undefined) => (id ? id.slice(0, 18) : '—')
/** Templates ship database images that need a writable rootfs. */
const rootfsWarning = computed(() => c.value?.readonlyRootfs === false && !c.value.template)
const instanceTone = (state: string) => containerStatusTone(state === 'exited' ? 'failed' : state)
const domainTone = (status: string | undefined) => (status === 'VERIFIED' || status === 'ACTIVE' ? 'ok' : status === 'PENDING' ? 'warn' : 'neu')

// The runtime report trails a spec change by a few seconds; poll while the
// cell has not converged so the page settles without a manual refresh. The
// chain pauses while the tab is hidden and resumes once on visibility return.
let timer: ReturnType<typeof setTimeout> | undefined
let disposed = false
let pollInFlight = false
const isHidden = () => typeof document !== 'undefined' && document.hidden
const converged = computed(() => {
  const r = runtime.value
  const ctr = c.value
  if (!ctr) return true
  if (!r) return false
  return r.deploymentId === ctr.activeDeploymentId && (r.readyReplicas ?? 0) >= ctr.replicas
})
function clearPollTimer() {
  clearTimeout(timer)
  timer = undefined
}
function schedulePoll(delay = 5000) {
  clearPollTimer()
  if (disposed || converged.value || isHidden()) return
  timer = setTimeout(() => void runPoll(), delay)
}
function runPoll() {
  if (disposed || converged.value || isHidden() || pollInFlight) return
  pollInFlight = true
  void refresh().finally(() => {
    pollInFlight = false
    // An in-flight refresh at unmount must not reschedule the chain.
    if (!disposed && !converged.value) schedulePoll()
  })
}
function onVisibilityChange() {
  if (isHidden()) {
    clearPollTimer()
    return
  }
  if (!disposed && !converged.value) runPoll()
}
if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibilityChange)
watch(
  converged,
  (ok) => {
    if (ok) {
      clearPollTimer()
      return
    }
    schedulePoll()
  },
  { immediate: true }
)
onBeforeUnmount(() => {
  disposed = true
  clearPollTimer()
  if (typeof document !== 'undefined')
    document.removeEventListener('visibilitychange', onVisibilityChange)
})
</script>

<template>
  <div v-if="c" style="display: flex; flex-direction: column; gap: 16px">
    <UiBanner v-if="runtime?.error" tone="err" icon="warn" data-warn="runtime">{{ runtime.error }}</UiBanner>
    <UiBanner v-if="rootfsWarning" tone="warn" icon="warn" data-warn="rootfs">The root filesystem is writable. Enable read-only rootfs in Settings unless the image needs it.</UiBanner>

    <div class="sc-cards">
      <UiMetricCard label="Status"><template #value><UiBadge :tone="containerStatusTone(c.status)" dot>{{ c.status }}</UiBadge></template><UiMetricFoot>{{ c.activeDeploymentId ? `deployment ${short(c.activeDeploymentId)}` : 'no deployment yet' }}</UiMetricFoot></UiMetricCard>
      <UiMetricCard label="Replicas"><template #value><span data-replicas>{{ c.readyReplicas ?? '—' }} / {{ c.replicas }}</span></template><UiMetricFoot>{{ runtime ? `ready / desired · reported ${fmt(runtime.observedAt)}` : 'waiting for the cell to report' }}</UiMetricFoot></UiMetricCard>
      <UiMetricCard label="Instance"><template #value><span class="mono" style="font-size: 14px">{{ containerInstanceLabel(c.instance) }}</span></template></UiMetricCard>
      <UiMetricCard label="Ports"><template #value>{{ c.ports.length }}</template><UiMetricFoot>{{ c.ports.map((p) => `${p.name}:${p.containerPort}/${p.protocol ?? 'http'}`).join(', ') || 'none' }}</UiMetricFoot></UiMetricCard>
    </div>

    <StandalonePublicAccess v-if="apiPath" :container="c" :api-path="apiPath" @changed="refresh" />

    <section class="card" style="padding: 0" data-instances>
      <div class="ch-h" style="padding: 12px 16px; margin: 0; border-bottom: 1px solid var(--b1)"><span class="t">Instances</span><NuxtLink :to="standalonePath(c, '/logs')" class="muted" style="font-size: 12.5px">logs →</NuxtLink></div>
      <p v-if="!instances.length" class="muted" style="font-size: 13px; padding: 14px 16px; margin: 0">{{ runtime ? 'No instance is running.' : 'The cell has not reported this app yet. Instances appear a few seconds after a deployment.' }}</p>
      <table v-else class="tbl">
        <thead><tr><th>Instance</th><th>State</th><th>Restarts</th><th>Started</th><th>Last exit</th></tr></thead>
        <tbody>
          <tr v-for="i in instances" :key="i.id" :data-instance="i.id">
            <td class="mono sm">{{ i.id }}</td>
            <td><UiBadge :tone="instanceTone(i.state)" dot>{{ i.state }}</UiBadge></td>
            <td class="num">{{ i.restarts ?? 0 }}</td>
            <td class="sm">{{ fmt(i.startedAt) }}</td>
            <td class="sm mono">{{ i.lastExit ? `${i.lastExit.code ?? '?'}${i.lastExit.reason ? ` · ${i.lastExit.reason}` : ''}` : '—' }}</td>
          </tr>
        </tbody>
      </table>
    </section>

    <div class="sc-two">
      <section class="card" style="padding: 16px">
        <div class="ch-h"><span class="t">Configuration</span><NuxtLink :to="standalonePath(c, '/settings')" class="muted" style="font-size: 12.5px">edit →</NuxtLink></div>
        <div class="sc-kv">
          <div><span class="muted">Image</span><span class="mono" style="word-break: break-all">{{ c.image }}</span></div>
          <div v-if="c.imageDigest && c.imageDigest !== c.image"><span class="muted">Running digest</span><span class="mono" style="word-break: break-all" :title="c.imageDigest">{{ c.imageDigest.replace(/^.*@/, '').slice(0, 19) }}…</span></div>
          <div v-if="c.template"><span class="muted">Template</span><span class="mono">{{ c.template.id }} {{ c.template.major }}</span></div>
          <div><span class="muted">Project</span><NuxtLink v-if="c.projectName" :to="`/projects/${encodeURIComponent(c.projectName)}?team=${encodeURIComponent(c.teamId)}${c.environmentName ? `&env=${encodeURIComponent(c.environmentName)}` : ''}`" class="mono">{{ c.projectName }} / {{ c.environmentName ?? '—' }}</NuxtLink><span v-else class="dim">—</span></div>
          <div><span class="muted">Restart policy</span><span class="mono">{{ c.restartPolicy }}</span></div>
          <div><span class="muted">Stop timeout</span><span class="mono">{{ c.stopTimeoutSecs != null ? `${c.stopTimeoutSecs}s` : 'cell default' }}</span></div>
          <div><span class="muted">Read-only rootfs</span><span>{{ c.readonlyRootfs ? 'on' : 'off' }}</span></div>
          <div><span class="muted">Health check</span><span class="mono">{{ c.healthCheck ? `${c.healthCheck.kind} ${c.healthCheck.portName}${c.healthCheck.kind === 'http' ? c.healthCheck.path ?? '/' : ''}` : 'none' }}</span></div>
          <div><span class="muted">Volumes</span><NuxtLink :to="standalonePath(c, '/volumes')" class="mono">{{ (c.volumes ?? []).map((v) => `${v.name} → ${v.mountPath}`).join(', ') || 'none' }}</NuxtLink></div>
          <div><span class="muted">Team</span><span class="mono">{{ c.teamId }}</span></div>
          <div><span class="muted">Created</span><span>{{ fmt(c.createdAt) }}</span></div>
          <div><span class="muted">Updated</span><span>{{ fmt(c.updatedAt) }}</span></div>
        </div>
      </section>
      <section class="card" style="padding: 16px">
        <div class="ch-h"><span class="t">Domains</span><NuxtLink :to="standalonePath(c, '/domains')" class="muted" style="font-size: 12.5px">manage →</NuxtLink></div>
        <p v-if="isInternal(c.hostnames)" class="muted" style="font-size: 13px; margin: 0"><UiBadge tone="neu">Internal</UiBadge> No public domain — reachable only inside environment <span class="mono">{{ c.environmentName ?? '—' }}</span>.</p>
        <div v-for="d in c.domains ?? []" :key="d.hostname" class="mono" style="font-size: 13px; padding: 4px 0; display: flex; justify-content: space-between; gap: 8px">
          <a :href="`https://${d.hostname}`" target="_blank" rel="noopener" style="color: inherit; overflow-wrap: anywhere">{{ d.hostname }}</a>
          <UiBadge v-if="d.status" :tone="domainTone(d.status)">{{ d.status.toLowerCase() }}</UiBadge>
        </div>
      </section>
    </div>
  </div>
</template>

<style>
.sc-kv {
  display: flex;
  flex-direction: column;
  gap: 8px;
  font-size: 13px;
}
.sc-kv > div {
  display: flex;
  justify-content: space-between;
  gap: 16px;
}
.sc-kv > div > :last-child {
  text-align: right;
  min-width: 0;
}
.sc-cards {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 12px;
}
.sc-two {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  gap: 12px;
}
@media (max-width: 900px) {
  .sc-cards {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .sc-two {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
