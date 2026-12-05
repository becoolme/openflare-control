<script setup lang="ts">
import type { StandaloneVolume } from '~/utils/standaloneContainers'
definePageMeta({
  nav: 'Containers',
  crumbs: (r) => [{ label: 'containers', to: '/containers' }, { label: decodeURIComponent(String(r.params.name ?? '')), to: `/containers/s/${encodeURIComponent(String(r.params.name))}?team=${encodeURIComponent(String(r.query.team ?? ''))}` }, { label: 'volumes' }],
})
const route = useRoute()
const name = computed(() => String((route.params as { name?: string }).name))
const { apiPath } = useStandaloneContainer(name)
const volumes = ref<StandaloneVolume[]>([])
const loaded = ref(false)
const loadError = ref<string | null>(null)
watch(
  apiPath,
  async (path) => {
    if (!path) return
    loadError.value = null
    try {
      const res = await consoleApi<{ volumes: StandaloneVolume[] }>(`${path}/volumes`)
      if (path === apiPath.value) volumes.value = res.volumes ?? []
    } catch (e) {
      if (path === apiPath.value) loadError.value = e instanceof Error ? e.message : String(e)
    } finally {
      loaded.value = true
    }
  },
  { immediate: true }
)
const fmtBytes = (n: number | null | undefined) => (n == null ? '—' : n < 1024 ** 2 ? `${(n / 1024).toFixed(1)} KiB` : n < 1024 ** 3 ? `${(n / 1024 ** 2).toFixed(1)} MiB` : `${(n / 1024 ** 3).toFixed(2)} GiB`)
</script>

<template>
  <section class="card" style="padding: 0">
    <div style="padding: 12px 16px; border-bottom: 1px solid var(--b1)"><span class="sec-t" style="font-size: 14px">Volumes</span><span class="muted" style="font-size: 12px; margin-left: 8px">kept when the container is deleted unless you purge them</span></div>
    <p v-if="loadError" role="alert" style="color: var(--err); font-size: 13px; padding: 12px 16px; margin: 0">{{ loadError }}</p>
    <table class="tbl">
      <thead><tr><th>Name</th><th>Mount path</th><th>Size</th><th>Used</th><th>Mode</th></tr></thead>
      <tbody>
        <tr v-if="loaded && !volumes.length && !loadError"><td colspan="5" class="muted" style="padding: 14px 16px">No volumes. Volumes are declared when the container is created.</td></tr>
        <tr v-for="v in volumes" :key="v.volumeId ?? v.name" :data-volume="v.name">
          <td class="mono">{{ v.name }}</td>
          <td class="mono">{{ v.mountPath }}</td>
          <td class="num">{{ v.sizeGb }} GB</td>
          <td class="num">{{ fmtBytes(v.usedBytes) }}</td>
          <td>{{ v.readOnly ? 'read-only' : 'read-write' }}</td>
        </tr>
      </tbody>
    </table>
  </section>
</template>
