<script setup lang="ts">
import { paramText } from '~/utils/routeParam'
definePageMeta({
  nav: 'Apps',
  crumbs: (r) => [
    { label: 'apps', to: '/apps' },
    {
      label: paramText(r.params.name),
      dynamic: true,
      to: `/apps/${encodeURIComponent(String(r.params.name))}?team=${encodeURIComponent(String(r.query.team ?? ''))}`,
    },
    { label: 'security' },
  ],
})
const route = useRoute()
const name = computed(() => String((route.params as { name?: string }).name))
const { detail } = useStandaloneContainer(name)
const target = computed(() => detail.value?.container)
</script>
<template>
  <EdgeSecurity
    v-if="target"
    :key="target.containerId"
    :team="target.teamId"
    :domains="target.domains"
    :hostname="String(route.query.host || '')"
    :resource="target.containerId"
  />
</template>
