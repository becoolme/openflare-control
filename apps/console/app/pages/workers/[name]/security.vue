<script setup lang="ts">
import { EDGE_RESOURCE_SECTIONS, type EdgeSection } from '~/composables/useEdgeSecurity'
definePageMeta({
  nav: 'Workers',
  crumbs: () => [{ label: 'workers', to: '/workers' }, { label: 'security' }],
})
const route = useRoute()
const router = useRouter()
const section = computed<EdgeSection>(() => {
  const value = String(route.query.section ?? '')
  return (EDGE_RESOURCE_SECTIONS as readonly string[]).includes(value)
    ? (value as EdgeSection)
    : 'firewall'
})
function pick(next: EdgeSection) {
  void router.replace({
    query: { ...route.query, section: next === 'firewall' ? undefined : next },
  })
}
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
    :section="section"
    @section="pick"
  />
</template>
