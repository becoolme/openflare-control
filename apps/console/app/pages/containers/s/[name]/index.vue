<script setup lang="ts">
import { containerInstanceLabel } from '~/utils/containers'
import { containerStatusTone, isInternal, standalonePath } from '~/utils/standaloneContainers'
definePageMeta({
  nav: 'Containers',
  crumbs: (r) => [{ label: 'containers', to: '/containers' }, { label: decodeURIComponent(String(r.params.name ?? '')) }],
})
const route = useRoute()
const name = computed(() => String((route.params as { name?: string }).name))
const { detail } = useStandaloneContainer(name)
const c = computed(() => detail.value?.container ?? null)
const dep = computed(() => detail.value?.deployment ?? null)
const fmt = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString() : '—')
</script>

<template>
  <div v-if="c" style="display: flex; flex-direction: column; gap: 16px">
    <UiBanner v-if="c.runsAsRoot" tone="warn" icon="warn" data-warn="root">The image runs as <b>root</b>. Prefer an image with a non-root <span class="mono">USER</span>.</UiBanner>
    <UiBanner v-if="c.readonlyRootfs === false" tone="warn" icon="warn" data-warn="rootfs">The root filesystem is writable. Enable read-only rootfs in Settings unless the image needs it.</UiBanner>

    <div style="display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px">
      <UiMetricCard label="Status"><template #value><UiBadge :tone="containerStatusTone(c.status)" dot>{{ c.status }}</UiBadge></template><UiMetricFoot>{{ dep ? `deployment ${dep.deploymentId.slice(0, 18)}` : 'no deployment yet' }}</UiMetricFoot></UiMetricCard>
      <UiMetricCard label="Replicas"><template #value>{{ c.readyReplicas ?? '—' }} / {{ c.replicas }}</template><UiMetricFoot>ready / desired</UiMetricFoot></UiMetricCard>
      <UiMetricCard label="Instance"><template #value><span class="mono" style="font-size: 14px">{{ containerInstanceLabel(c.instance) }}</span></template><UiMetricFoot>{{ c.diskEnforced === false ? 'disk unlimited (not enforced)' : 'per replica' }}</UiMetricFoot></UiMetricCard>
      <UiMetricCard label="Ports"><template #value>{{ c.ports.length }}</template><UiMetricFoot>{{ c.ports.map((p) => `${p.name}:${p.containerPort}`).join(', ') }}</UiMetricFoot></UiMetricCard>
    </div>

    <div style="display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 12px">
      <section class="card" style="padding: 16px">
        <div class="ch-h"><span class="t">Configuration</span><NuxtLink :to="standalonePath(c, '/settings')" class="muted" style="font-size: 12.5px">edit →</NuxtLink></div>
        <div class="sc-kv">
          <div><span class="muted">Image</span><span class="mono" style="word-break: break-all">{{ c.image }}</span></div>
          <div v-if="dep?.image && dep.image !== c.image"><span class="muted">Running digest</span><span class="mono" style="word-break: break-all">{{ dep.image }}</span></div>
          <div><span class="muted">Project</span><NuxtLink v-if="c.projectName" :to="`/projects/${encodeURIComponent(c.projectName)}?team=${encodeURIComponent(c.teamId)}${c.environmentName ? `&env=${encodeURIComponent(c.environmentName)}` : ''}`" class="mono">{{ c.projectName }} / {{ c.environmentName ?? '—' }}</NuxtLink><span v-else class="dim">—</span></div>
          <div><span class="muted">Restart policy</span><span class="mono">{{ c.restartPolicy }}</span></div>
          <div><span class="muted">Read-only rootfs</span><span>{{ c.readonlyRootfs === false ? 'off' : 'on' }}</span></div>
          <div><span class="muted">Disk</span><span>{{ c.diskEnforced === false ? 'unlimited' : 'quota enforced' }}</span></div>
          <div><span class="muted">Health check</span><span class="mono">{{ c.healthCheck ? `${c.healthCheck.kind} ${c.healthCheck.portName}${c.healthCheck.path ?? ''}` : 'none' }}</span></div>
          <div><span class="muted">Team</span><span class="mono">{{ c.teamId }}</span></div>
          <div><span class="muted">Updated</span><span>{{ fmt(c.updatedAt) }}</span></div>
        </div>
      </section>
      <section class="card" style="padding: 16px">
        <div class="ch-h"><span class="t">Domains</span><NuxtLink :to="standalonePath(c, '/domains')" class="muted" style="font-size: 12.5px">manage →</NuxtLink></div>
        <p v-if="isInternal(c.hostnames)" class="muted" style="font-size: 13px; margin: 0"><UiBadge tone="neu">Internal</UiBadge> No public domain — reachable only inside environment <span class="mono">{{ c.environmentName ?? '—' }}</span>.</p>
        <div v-for="h in c.hostnames ?? []" :key="h" class="mono" style="font-size: 13px; padding: 4px 0"><a :href="`https://${h}`" target="_blank" rel="noopener" style="color: inherit">{{ h }}</a></div>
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
</style>
