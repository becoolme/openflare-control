<script setup lang="ts">
import { EDGE_RESOURCE_SECTIONS, type EdgeSection } from '~/composables/useEdgeSecurity'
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
    :section="section"
    @section="pick"
  />
</template>
