<script setup lang="ts">
import { appSource } from '~/utils/appGitSource'
import {
  APPS_PAGE,
  canonicalStandaloneHostname,
  isInternal,
  standalonePath,
} from '~/utils/standaloneContainers'
import { statusLabel } from '~/utils/statusLabel'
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
    { label: t('appDetail.tab.overview'), name: 'apps-name', path: '' },
    ...(container.value?.stack?.id
      ? [{ label: t('apps.catalog.stack.servicesTitle'), name: 'apps-name-services', path: '/services' }]
      : []),
    { label: t('appDetail.tab.deployments'), name: 'apps-name-deployments', path: '/deployments' },
    { label: t('nav.Metrics'), name: 'apps-name-metrics', path: '/metrics' },
    { label: t('nav.Logs'), name: 'apps-name-logs', path: '/logs' },
    { label: t('appDetail.tab.variables'), name: 'apps-name-variables', path: '/variables' },
    { label: t('appDetail.tab.domains'), name: 'apps-name-domains', path: '/domains' },
    { label: t('nav.Security'),name:'apps-name-security',path:'/security'},
    { label: t('appDetail.tab.volumes'), name: 'apps-name-volumes', path: '/volumes' },
    { label: t('appDetail.tab.migration'), name: 'apps-name-migration', path: '/migration' },
    { label: t('nav.Settings'), name: 'apps-name-settings', path: '/settings' },
  ].map((tab) => ({ ...tab, to: container.value ? standalonePath(container.value, tab.path) : APPS_PAGE }))
)
const host = computed(() => canonicalStandaloneHostname(container.value))
const { copy } = useCopy()
</script>

<template>
  <div class="wrap" style="display: flex; flex-direction: column; gap: 18px">
    <UiSkeletonPage v-if="(pending || cellResolving) && !detail" :label="t('appDetail.loading')" />
    <div v-else-if="unsupported" style="padding: 30px 0">
      <h1 style="font-size: 20px; margin: 0 0 8px">{{ t('appDetail.unsupportedTitle') }}</h1>
      <p class="muted" style="font-size: 13.5px"><I18nText keypath="appDetail.unsupportedBody"><template #cell><span class="mono">{{ activeCell }}</span></template></I18nText></p>
      <NuxtLink class="lnk" :to="APPS_PAGE" style="font-size: 13.5px">{{ t('appDetail.backToApps') }}</NuxtLink>
    </div>
    <div v-else-if="notFound" style="padding: 30px 0">
      <h1 style="font-size: 20px; margin: 0 0 8px">{{ t('appDetail.notFoundTitle') }}</h1>
      <p class="muted" style="font-size: 13.5px"><I18nText keypath="appDetail.notFoundBody"><template #name><span class="mono">{{ name }}</span></template><template #cell><span class="mono">{{ activeCell }}</span></template></I18nText></p>
      <NuxtLink class="lnk" :to="APPS_PAGE" style="font-size: 13.5px">{{ t('appDetail.backToApps') }}</NuxtLink>
    </div>
    <div v-else-if="error" role="alert" style="padding: 30px 0; color: var(--err); display: flex; flex-wrap: wrap; gap: 10px; align-items: center">
      <span>{{ t('appDetail.loadError') }}</span>
      <span>{{ error }}</span>
      <UiButton variant="secondary" size="sm" :disabled="pending" @click="refresh()">{{ t('common.retry') }}</UiButton>
    </div>
    <template v-else-if="container">
      <div class="wk-head">
        <div style="display: flex; gap: 14px; align-items: center; min-width: 0">
          <span class="pico" style="width: 44px; height: 44px; border-radius: 11px; color: var(--accent)"><UiIcon name="layers" :size="20" /></span>
          <div style="min-width: 0">
            <div style="display: flex; align-items: center; gap: 10px; flex-wrap: wrap">
              <h1 style="margin: 0; font-size: 24px; font-weight: 600; letter-spacing: -0.03em">{{ container.name }}</h1>
              <UiBadge :tone="statusLabel('app', container.status).tone" dot>{{
                statusLabel('app', container.status).label
              }}</UiBadge>
              <UiBadge tone="neu" :data-source="appSource(container)">{{ appSource(container) }}</UiBadge>
              <UiBadge v-if="container.template" tone="info" data-template>{{ container.template.id }} {{ container.template.major }}</UiBadge>
              <UiBadge v-if="isInternal(container.hostnames)" tone="neu" data-internal>{{ t('apps.internal') }}</UiBadge>
            </div>
            <div style="font-family: 'Geist Mono', monospace; font-size: 12.5px; color: var(--t3); margin-top: 6px; display: flex; gap: 8px; align-items: center; white-space: nowrap; overflow: hidden">
              <template v-if="host">
                <a :href="`https://${host}`" target="_blank" rel="noopener" style="color: var(--t2); min-width: 0; overflow: hidden; text-overflow: ellipsis" :title="host">{{ host }}</a>
                <UiIconButton icon="copy" :label="t('appDetail.copyUrl')" @click="copy(`https://${host}`)" />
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
