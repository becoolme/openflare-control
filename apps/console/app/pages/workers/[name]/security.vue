<script setup lang="ts">
definePageMeta({
  nav: 'Workers',
  crumbs: () => [{ label: 'workers', to: '/workers' }, { label: 'security' }],
})
const route = useRoute()
const name = computed(() => String((route.params as { name?: string }).name))
const { detail } = useWorkerDetail(name)
const target = computed(() => detail.value?.worker)
</script>
<template>
  <EdgeSecurity
    v-if="target"
    :key="target.workerId"
    :team="target.teamId"
    :hostname="String(route.query.host || '')"
    :resource="target.workerId"
  />
</template>
