<script setup lang="ts">
definePageMeta({
  nav: 'Containers',
  crumbs: (r) => [{ label: 'containers', to: '/containers' }, { label: decodeURIComponent(String(r.params.name ?? '')), to: `/containers/s/${encodeURIComponent(String(r.params.name))}?team=${encodeURIComponent(String(r.query.team ?? ''))}` }, { label: 'variables' }],
})
const route = useRoute()
const name = computed(() => String((route.params as { name?: string }).name))
const { detail, apiPath, refresh } = useStandaloneContainer(name)
</script>

<template>
  <div style="display: flex; flex-direction: column; gap: 16px">
    <EnvVarsSecrets
      v-if="detail && apiPath"
      :path="apiPath"
      :vars="detail.vars ?? []"
      :secret-keys="detail.secretKeys ?? []"
      :file-secret-keys="detail.fileSecretKeys ?? []"
      file-secrets
      vars-hint="container environment — changes roll out a new deployment"
      @changed="refresh"
    />
  </div>
</template>
