<script setup lang="ts">
import { appSource } from '~/utils/appGitSource'
import {
  APPS_PAGE,
  canonicalStandaloneHostname,
  containerStatusTone,
  isInternal,
  standalonePath,
} from '~/utils/standaloneContainers'
/**
 * App (standalone container) detail shell: header (identity, status, public URL or
 * Internal) + tabs. Tabs share state through useStandaloneContainer.
 */
import { useI18n } from '~/composables/useI18n'
const { t }=useI18n()
const route = useRoute()
definePageMeta({ key: (route) => JSON.stringify([(route.params as { name?: string }).name, route.query.team]) })
const name = computed(() => String((route.params as { name?: string }).name))
const { detail, pending, error, notFound, unsupported, refresh } = useStandaloneContainer(name)
const { activeCell, resolving: cellResolving } = useCellSelection()
watch([name, activeCell, () => route.query.team], () => void refresh(), { immediate: true })

const container = computed(() => detail.value?.container ?? null)
const tabs = computed(() =>
  [
    { label: 'Overview', name: 'apps-name', path: '' },
    ...(container.value?.stack?.id
      ? [{ label: t('apps.catalog.stack.servicesTitle'), name: 'apps-name-services', path: '/services' }]
      : []),
    { label: 'Deployments', name: 'apps-name-deployments', path: '/deployments' },
    { label: 'Metrics', name: 'apps-name-metrics', path: '/metrics' },
    { label: 'Logs', name: 'apps-name-logs', path: '/logs' },
    { label: 'Variables', name: 'apps-name-variables', path: '/variables' },
    { label: 'Domains', name: 'apps-name-domains', path: '/domains' },
    { label: t('nav.Security'),name:'apps-name-security',path:'/security'},
    { label: 'Volumes', name: 'apps-name-volumes', path: '/volumes' },
    { label: 'Migration', name: 'apps-name-migration', path: '/migration' },
    { label: 'Settings', name: 'apps-name-settings', path: '/settings' },
  ].map((tab) => ({ ...tab, to: container.value ? standalonePath(container.value, tab.path) : APPS_PAGE }))
)
const host = computed(() => canonicalStandaloneHostname(container.value))
const { copy } = useCopy()
</script>

<template>
  <div class="wrap" style="display: flex; flex-direction: column; gap: 18px">
    <UiSkeletonPage v-if="(pending || cellResolving) && !detail" label="Loading app…" />
    <div v-else-if="unsupported" style="padding: 30px 0">
      <h1 style="font-size: 20px; margin: 0 0 8px">Apps unavailable</h1>
      <p class="muted" style="font-size: 13.5px">Cell <span class="mono">{{ activeCell }}</span> does not support apps yet.</p>
      <NuxtLink class="lnk" :to="APPS_PAGE" style="font-size: 13.5px">← Back to apps</NuxtLink>
    </div>
    <div v-else-if="notFound" style="padding: 30px 0">
      <h1 style="font-size: 20px; margin: 0 0 8px">App not found</h1>
      <p class="muted" style="font-size: 13.5px">No app named <span class="mono">{{ name }}</span> exists on cell <span class="mono">{{ activeCell }}</span>. It may have been deleted.</p>
      <NuxtLink class="lnk" :to="APPS_PAGE" style="font-size: 13.5px">← Back to apps</NuxtLink>
    </div>
    <div v-else-if="error" role="alert" style="padding: 30px 0; color: var(--err); display: flex; flex-wrap: wrap; gap: 10px; align-items: center">
      <span>Could not load this app.</span>
      <span>{{ error }}</span>
      <UiButton variant="secondary" size="sm" :disabled="pending" @click="refresh()">Retry</UiButton>
    </div>
    <template v-else-if="container">
      <div class="wk-head">
        <div style="display: flex; gap: 14px; align-items: center; min-width: 0">
          <span class="pico" style="width: 44px; height: 44px; border-radius: 11px; color: var(--accent)"><UiIcon name="layers" :size="20" /></span>
          <div style="min-width: 0">
            <div style="display: flex; align-items: center; gap: 10px; flex-wrap: wrap">
              <h1 style="margin: 0; font-size: 24px; font-weight: 600; letter-spacing: -0.03em">{{ container.name }}</h1>
              <UiBadge :tone="containerStatusTone(container.status)" dot>{{ container.status }}</UiBadge>
              <UiBadge tone="neu" :data-source="appSource(container)">{{ appSource(container) }}</UiBadge>
              <UiBadge v-if="container.template" tone="info" data-template>{{ container.template.id }} {{ container.template.major }}</UiBadge>
              <UiBadge v-if="isInternal(container.hostnames)" tone="neu" data-internal>Internal</UiBadge>
            </div>
            <div style="font-family: 'Geist Mono', monospace; font-size: 12.5px; color: var(--t3); margin-top: 6px; display: flex; gap: 8px; align-items: center; white-space: nowrap; overflow: hidden">
              <template v-if="host">
                <a :href="`https://${host}`" target="_blank" rel="noopener" style="color: var(--t2); min-width: 0; overflow: hidden; text-overflow: ellipsis" :title="host">{{ host }}</a>
                <UiIconButton icon="copy" label="Copy URL" @click="copy(`https://${host}`)" />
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
