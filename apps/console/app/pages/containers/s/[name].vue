<script setup lang="ts">
import { containerStatusTone, isInternal, standalonePath } from '~/utils/standaloneContainers'
/**
 * Standalone container detail shell: header (identity, status, public URL or
 * Internal) + tabs. Tabs share state through useStandaloneContainer.
 */
const route = useRoute()
definePageMeta({ key: (route) => JSON.stringify([(route.params as { name?: string }).name, route.query.team]) })
const name = computed(() => String((route.params as { name?: string }).name))
const { detail, pending, error, notFound, unsupported, refresh } = useStandaloneContainer(name)
const { activeCell } = useCellSelection()
watch([name, activeCell, () => route.query.team], () => void refresh(), { immediate: true })

const container = computed(() => detail.value?.container ?? null)
const tabs = computed(() =>
  [
    { label: 'Overview', name: 'containers-s-name', path: '' },
    { label: 'Deployments', name: 'containers-s-name-deployments', path: '/deployments' },
    { label: 'Metrics', name: 'containers-s-name-metrics', path: '/metrics' },
    { label: 'Logs', name: 'containers-s-name-logs', path: '/logs' },
    { label: 'Variables', name: 'containers-s-name-variables', path: '/variables' },
    { label: 'Domains', name: 'containers-s-name-domains', path: '/domains' },
    { label: 'Volumes', name: 'containers-s-name-volumes', path: '/volumes' },
    { label: 'Settings', name: 'containers-s-name-settings', path: '/settings' },
  ].map((tab) => ({ ...tab, to: container.value ? standalonePath(container.value, tab.path) : '/containers' }))
)
const host = computed(() => container.value?.hostnames?.[0] ?? null)
const { copy } = useCopy()
</script>

<template>
  <div class="wrap" style="display: flex; flex-direction: column; gap: 18px">
    <UiSkeletonPage v-if="pending && !detail" label="Loading container…" />
    <div v-else-if="unsupported" style="padding: 30px 0">
      <h1 style="font-size: 20px; margin: 0 0 8px">Standalone containers unavailable</h1>
      <p class="muted" style="font-size: 13.5px">Cell <span class="mono">{{ activeCell }}</span> does not support standalone containers yet.</p>
      <NuxtLink class="lnk" to="/containers" style="font-size: 13.5px">← Back to containers</NuxtLink>
    </div>
    <div v-else-if="notFound" style="padding: 30px 0">
      <h1 style="font-size: 20px; margin: 0 0 8px">Container not found</h1>
      <p class="muted" style="font-size: 13.5px">No container named <span class="mono">{{ name }}</span> exists on cell <span class="mono">{{ activeCell }}</span>. It may have been deleted.</p>
      <NuxtLink class="lnk" to="/containers" style="font-size: 13.5px">← Back to containers</NuxtLink>
    </div>
    <div v-else-if="error" role="alert" style="padding: 30px 0; color: var(--err)">{{ error }}</div>
    <template v-else-if="container">
      <div class="wk-head">
        <div style="display: flex; gap: 14px; align-items: center; min-width: 0">
          <span class="pico" style="width: 44px; height: 44px; border-radius: 11px; color: var(--accent)"><UiIcon name="layers" :size="20" /></span>
          <div style="min-width: 0">
            <div style="display: flex; align-items: center; gap: 10px; flex-wrap: wrap">
              <h1 style="margin: 0; font-size: 24px; font-weight: 600; letter-spacing: -0.03em">{{ container.name }}</h1>
              <UiBadge :tone="containerStatusTone(container.status)" dot>{{ container.status }}</UiBadge>
              <UiBadge tone="vio">standalone</UiBadge>
              <UiBadge v-if="container.template" tone="info" data-template>{{ container.template.id }} {{ container.template.major }}</UiBadge>
              <UiBadge v-if="isInternal(container.hostnames)" tone="neu" data-internal>Internal</UiBadge>
            </div>
            <div style="font-family: 'Geist Mono', monospace; font-size: 12.5px; color: var(--t3); margin-top: 6px; display: flex; gap: 8px; align-items: center; white-space: nowrap; overflow: hidden">
              <template v-if="host">
                <a :href="`https://${host}`" target="_blank" rel="noopener" style="color: var(--t2)">{{ host }}</a>
                <UiIconButton icon="copy" :size="12" label="Copy URL" style="width: 22px; height: 22px" @click="copy(`https://${host}`)" />
                <span class="dim">·</span>
              </template>
              <span style="overflow: hidden; text-overflow: ellipsis">{{ container.image }}</span>
            </div>
          </div>
        </div>
        <UiTabs><UiTab v-for="tab in tabs" :key="tab.label" :to="tab.to" :active="tab.name === route.name" :aria-current="tab.name === route.name ? 'page' : undefined">{{ tab.label }}</UiTab></UiTabs>
      </div>
      <NuxtPage :key="`${activeCell}:${container.containerId}`" />
    </template>
  </div>
</template>
