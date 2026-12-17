<script setup lang="ts">
definePageMeta({
  nav: 'Apps',
  crumbs: () => [{ label: 'apps', to: '/apps' }, { label: 'security' }],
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
