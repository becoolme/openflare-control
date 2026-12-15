<script setup lang="ts">
import { paramText } from '~/utils/routeParam'

definePageMeta({
  nav: 'Apps',
  crumbs: (r) => [
    { label: 'apps', to: '/apps' },
    {
      label: paramText(r.params.name), dynamic: true,
      to: `/apps/${encodeURIComponent(String(r.params.name))}?team=${encodeURIComponent(String(r.query.team ?? ''))}`,
    },
    { label: 'migration' },
  ],
})

const route = useRoute()
const name = computed(() => String((route.params as { name?: string }).name))
const { detail, apiPath } = useStandaloneContainer(name)
const { activeCell } = useCellSelection()
const container = computed(() => detail.value?.container ?? null)
</script>

<template>
  <ContainerMigration
    v-if="container && apiPath && activeCell"
    :key="`${activeCell}:${container.containerId}`"
    :api-path="apiPath"
    :cell="activeCell"
    :container="container"
  />
</template>
