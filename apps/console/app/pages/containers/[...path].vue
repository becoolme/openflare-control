<script setup lang="ts">
import { useI18n } from '~/composables/useI18n'
import { ConsoleApiError } from '~/composables/useConsoleApi'
import { workerContainersPath } from '~/utils/containers'
import { isStandaloneRow, type ContainerListRow, type WorkerContainerRow } from '~/utils/standaloneContainers'

/**
 * Old `/containers/*` URLs. The `legacy-containers` middleware redirects the
 * ones that map statically (see `utils/legacyRoutes.ts`). What reaches this
 * page is `/containers/:class`, which needs the plane to find the declaring
 * worker: one worker → its Containers tab; several → a picker; none → not found.
 */
definePageMeta({
  nav: 'Workers',
  middleware: 'legacy-containers',
  crumbs: () => [{ label: 'workers', to: '/workers' }, { label: 'containers' }],
})

const route = useRoute()
const { t } = useI18n()
const { activeCell, resolving: cellResolving } = useCellSelection()
const className = computed(() => {
  const raw = (route.params as { path?: string | string[] }).path
  return (Array.isArray(raw) ? raw : [raw ?? '']).filter(Boolean)[0] ?? ''
})
const owner = computed(() => (typeof route.query.workerId === 'string' ? route.query.workerId : ''))

type Resolved =
  | { state: 'missing' }
  | { state: 'ambiguous'; workers: WorkerContainerRow[] }
  | { state: 'redirect' }

const { data, pending, error, refresh } = useLazyAsyncData(
  () => `legacy-container:${activeCell.value}:${className.value}:${owner.value}`,
  async (): Promise<Resolved | null> => {
    if (!activeCell.value || !className.value) return null
    const cell = encodeURIComponent(activeCell.value)
    const cls = encodeURIComponent(className.value)
    try {
      const filter = owner.value ? `?workerId=${encodeURIComponent(owner.value)}` : ''
      const found = await consoleApi<{ container: { teamId: string; workerName: string } }>(
        `/api/v1/cells/${cell}/containers/${cls}${filter}`
      )
      await navigateTo(
        workerContainersPath({ teamId: found.container.teamId, name: found.container.workerName }, className.value),
        { replace: true }
      )
      return { state: 'redirect' }
    } catch (e) {
      if (e instanceof ConsoleApiError && e.status === 404) return { state: 'missing' }
      if (e instanceof ConsoleApiError && e.status === 409) {
        const list = await consoleApi<{ containers: ContainerListRow[] }>(
          `/api/v1/cells/${cell}/containers?kind=worker`
        )
        const workers = (list.containers ?? []).filter(
          (r): r is WorkerContainerRow => !isStandaloneRow(r) && r.className === className.value
        )
        return { state: 'ambiguous', workers }
      }
      throw e
    }
  },
  { watch: [activeCell, className, owner] }
)
</script>

<template>
  <div class="wrap" style="display: flex; flex-direction: column; gap: 16px" data-legacy-container>
    <section v-if="error" class="card" style="padding: 16px 18px; color: var(--err)" role="alert">{{ error.message }} <UiButton variant="secondary" size="sm" style="margin-left: 10px" :disabled="pending" @click="refresh()">{{ t('common.retry') }}</UiButton></section>
    <section v-else-if="!className || (!activeCell && !cellResolving)" class="card" style="padding: 16px 18px" role="status">
      <div style="font-weight: 600">{{ !className ? t('legacyContainer.noClass') : t('legacyContainer.selectCell') }}</div>
      <p class="muted" style="margin: 6px 0 0; font-size: 13px">
        <I18nText v-if="!className" keypath="legacyContainer.noClassBody">
          <template #workers><NuxtLink to="/workers">{{ t('legacyContainer.workers') }}</NuxtLink></template>
        </I18nText>
        <I18nText v-else keypath="legacyContainer.selectCellBody">
          <template #className><span class="mono">{{ className }}</span></template>
          <template #workers><NuxtLink to="/workers">{{ t('legacyContainer.workers') }}</NuxtLink></template>
        </I18nText>
      </p>
    </section>
    <UiSkeletonPage v-else-if="pending || !data || data.state === 'redirect'" :label="t('legacyContainer.finding')" />
    <section v-else-if="data.state === 'ambiguous'" class="card" style="padding: 16px 18px" role="status" data-problem="409">
      <div style="font-weight: 600">
        <I18nText keypath="legacyContainer.ambiguousTitle">
          <template #className><span class="mono">{{ className }}</span></template>
        </I18nText>
      </div>
      <p class="muted" style="margin: 6px 0 10px; font-size: 13px">{{ t('legacyContainer.ambiguousBody') }}</p>
      <ul style="margin: 0; padding-left: 18px; display: flex; flex-direction: column; gap: 4px">
        <li v-for="w in data.workers" :key="w.workerId">
          <NuxtLink :to="workerContainersPath({ teamId: w.teamId, name: w.workerName }, className)" :data-declaring-worker="w.workerName">{{ w.workerName }}</NuxtLink>
          <span class="dim sm"> {{ w.teamId }}</span>
        </li>
      </ul>
    </section>
    <section v-else class="card" style="padding: 16px 18px" role="status" data-problem="404">
      <div style="font-weight: 600">{{ t('legacyContainer.notFound') }}</div>
      <p class="muted" style="margin: 6px 0 0; font-size: 13px">
        <I18nText keypath="legacyContainer.notFoundBody" :params="{ cell: activeCell || t('legacyContainer.thisCell') }">
          <template #className><span class="mono">{{ className }}</span></template>
          <template #workers><NuxtLink to="/workers">{{ t('legacyContainer.workers') }}</NuxtLink></template>
        </I18nText>
      </p>
    </section>
  </div>
</template>
