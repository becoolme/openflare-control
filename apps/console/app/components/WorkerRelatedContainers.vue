<script setup lang="ts">
import { useI18n } from '~/composables/useI18n'
import { workerContainersPath } from '~/utils/containers'
import {
  APPS_PAGE,
  isStandaloneRow,
  standalonePath,
  type ContainerListRow,
} from '~/utils/standaloneContainers'
import { statusLabel } from '~/utils/statusLabel'
/** Worker Overview card: container classes the Worker declares (linking to
 *  its Containers tab) plus apps it is linked to. Hidden when there are none. */
const props = defineProps<{ cell: string; team: string; name: string; workerId: string }>()
const { has } = useCellCapabilities()
const { t } = useI18n()
const rows = ref<ContainerListRow[]>([])
const pending = ref(false)
const error = ref('')
const hasApps = computed(() => rows.value.some(isStandaloneRow))
async function loadRelated() {
  const { cell, team, name } = props
  rows.value = []
  error.value = ''
  pending.value = false
  if (!cell || !(has('containers') || has('standaloneContainers'))) return
  pending.value = true
  try {
    const res = await consoleApi<{ containers: ContainerListRow[] }>(
      `/api/v1/cells/${encodeURIComponent(cell)}/containers`
    )
    if (cell !== props.cell || name !== props.name) return
    rows.value = (res.containers ?? []).filter((r) =>
      isStandaloneRow(r)
        ? r.teamId === team && r.workerName === name
        : r.workerId === props.workerId
    )
  } catch (e) {
    if (cell !== props.cell || name !== props.name) return
    rows.value = []
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    if (cell === props.cell && name === props.name) pending.value = false
  }
}
watch(
  () => [props.cell, props.team, props.name] as const,
  () => void loadRelated(),
  {
    immediate: true,
  }
)
</script>

<template>
  <section v-if="error" class="card" style="padding: 16px" data-related-containers-error>
    <div class="ch-h"
      ><span class="t">{{ t('workerRelatedContainers.title') }}</span></div
    >
    <p class="muted" role="alert" style="font-size: 12.5px; margin: 4px 0 0">
      {{ t('workerRelatedContainers.loadError', { error }) }}
      <UiButton size="sm" @click="loadRelated">{{ t('common.retry') }}</UiButton>
    </p>
  </section>
  <UiSkeleton v-else-if="pending && !rows.length" :lines="2" />
  <section v-else-if="rows.length" class="card" style="padding: 16px" data-related-containers>
    <div class="ch-h"
      ><span class="t">{{ t('workerRelatedContainers.title') }}</span
      ><NuxtLink v-if="hasApps" :to="APPS_PAGE" class="muted" style="font-size: 12.5px">{{
        t('workerRelatedContainers.allApps')
      }}</NuxtLink></div
    >
    <div
      v-for="r in rows"
      :key="isStandaloneRow(r) ? `s:${r.name}` : `w:${r.className}`"
      style="
        display: flex;
        justify-content: space-between;
        gap: 8px;
        padding: 4px 0;
        font-size: 13px;
      "
    >
      <NuxtLink
        v-if="isStandaloneRow(r)"
        :to="standalonePath(r)"
        class="mono"
        style="color: inherit"
        ><UiIcon name="layers" :size="12" /> {{ r.name }}</NuxtLink
      >
      <NuxtLink
        v-else
        :to="workerContainersPath({ teamId: team, name }, r.className)"
        class="mono"
        style="color: inherit"
        ><UiIcon name="layers" :size="12" /> {{ r.className }}</NuxtLink
      >
      <span style="display: flex; gap: 6px">
        <UiBadge :tone="isStandaloneRow(r) ? 'vio' : 'info'">{{
          isStandaloneRow(r)
            ? t('workerRelatedContainers.kindApp')
            : t('workerRelatedContainers.kindWorker')
        }}</UiBadge>
        <UiBadge v-if="isStandaloneRow(r)" :tone="statusLabel('app', r.status).tone" dot>{{
          statusLabel('app', r.status).label
        }}</UiBadge>
      </span>
    </div>
  </section>
</template>
