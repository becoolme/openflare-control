<script setup lang="ts">
import { useI18n } from '~/composables/useI18n'
import { paramText } from '~/utils/routeParam'
definePageMeta({
  nav: 'Apps',
  crumbs: (r) => [{ label: 'apps', to: '/apps' }, { label: paramText(r.params.name), dynamic: true, to: `/apps/${encodeURIComponent(String(r.params.name))}?team=${encodeURIComponent(String(r.query.team ?? ''))}` }, { label: 'variables' }],
})
const { t } = useI18n()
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
      :vars-hint="t('envVars.containerHint')"
      @changed="refresh"
    />
  </div>
</template>
