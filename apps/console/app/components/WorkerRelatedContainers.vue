<script setup lang="ts">
import { workerContainersPath } from '~/utils/containers'
import {
  APPS_PAGE,
  containerStatusTone,
  isStandaloneRow,
  standalonePath,
  type ContainerListRow,
} from '~/utils/standaloneContainers'
/** Worker Overview card: container classes the Worker declares (linking to
 *  its Containers tab) plus apps it is linked to. Hidden when there are none. */
const props = defineProps<{ cell: string; team: string; name: string; workerId: string }>()
const { has } = useCellCapabilities()
const rows = ref<ContainerListRow[]>([])
const hasApps = computed(() => rows.value.some(isStandaloneRow))
watch(
  () => [props.cell, props.team, props.name] as const,
  async ([cell, team, name]) => {
    rows.value = []
    if (!cell || !(has('containers') || has('standaloneContainers'))) return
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
    } catch {
      rows.value = []
    }
  },
  { immediate: true }
)
</script>

<template>
  <section v-if="rows.length" class="card" style="padding: 16px" data-related-containers>
    <div class="ch-h"
      ><span class="t">Related containers</span
      ><NuxtLink v-if="hasApps" :to="APPS_PAGE" class="muted" style="font-size: 12.5px"
        >all apps →</NuxtLink
      ></div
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
          isStandaloneRow(r) ? 'app' : 'worker'
        }}</UiBadge>
        <UiBadge v-if="isStandaloneRow(r)" :tone="containerStatusTone(r.status)" dot>{{
          r.status
        }}</UiBadge>
      </span>
    </div>
  </section>
</template>
