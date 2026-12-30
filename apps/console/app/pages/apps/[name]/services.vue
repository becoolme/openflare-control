<script setup lang="ts">
import { useI18n } from '~/composables/useI18n'
import { primaryFirst } from '~/utils/appStacks'
import { paramText } from '~/utils/routeParam'
import {
  isStandaloneRow,
  normalizeStandaloneRow,
  standalonePath,
  type ContainerListRow,
} from '~/utils/standaloneContainers'
import { statusLabel } from '~/utils/statusLabel'

definePageMeta({
  nav: 'Apps',
  crumbs: (r) => [
    { label: 'apps', to: '/apps' },
    {
      label: paramText(r.params.name),
      dynamic: true,
      to: `/apps/${encodeURIComponent(String(r.params.name))}?team=${encodeURIComponent(String(r.query.team ?? ''))}`,
    },
    { label: 'Services' },
  ],
})

const { t } = useI18n()
const route = useRoute()
const name = computed(() => paramText(route.params.name))
const { detail } = useStandaloneContainer(name)
const { activeCell } = useCellSelection()
const current = computed(() => detail.value?.container)
const { data, pending, error, refresh } = useLazyAsyncData(
  () =>
    JSON.stringify([
      'app-services',
      activeCell.value,
      current.value?.teamId,
      current.value?.stack?.id,
    ]),
  async () => {
    const cell = activeCell.value
    const team = current.value?.teamId
    const id = current.value?.stack?.id
    if (!cell || !team || !id) return []
    const res = await consoleApi<{ containers: ContainerListRow[] }>(
      `/api/v1/cells/${encodeURIComponent(cell)}/containers?kind=standalone&teamId=${encodeURIComponent(team)}`
    )
    return res.containers
      .filter(isStandaloneRow)
      .filter((row) => row.teamId === team && row.stack?.id === id)
      .map(normalizeStandaloneRow)
      .sort(primaryFirst)
  }
)
</script>

<template>
  <div class="services">
    <section class="card">
      <p v-if="error" class="pnl-empty" role="alert">
        {{ error.message }}
        <UiButton size="sm" @click="refresh()">{{ t('common.retry') }}</UiButton>
      </p>
      <p v-else-if="pending && !data" class="pnl-empty">{{ t('common.loading') }}</p>
      <p v-else-if="!data?.length" class="pnl-empty">{{ t('apps.noMatches') }}</p>
      <table v-else class="tbl">
        <thead>
          <tr>
            <th>{{ t('common.name') }}</th>
            <th>{{ t('common.status') }}</th>
            <th>{{ t('apps.domains') }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="service in data" :key="service.name" :data-service="service.stack?.serviceKey">
            <td>
              <strong v-if="service.name === name" aria-current="page">{{ service.name }}</strong>
              <NuxtLink v-else class="nm" :to="standalonePath(service)">{{ service.name }}</NuxtLink>
              <div class="sm"
                >{{ service.stack?.serviceKey
                }}<template v-if="service.stack?.primary">
                  · {{ t('apps.catalog.stack.primary') }}</template
                ></div
              >
            </td>
            <td
              ><UiBadge :tone="statusLabel('app', service.status).tone" dot>{{
                statusLabel('app', service.status).label
              }}</UiBadge></td
            >
            <td>
              <span v-if="!service.hostnames.length" class="sm">{{ t('apps.internal') }}</span>
              <div v-for="host in service.hostnames" :key="host" class="mono sm">{{ host }}</div>
            </td>
          </tr>
        </tbody>
      </table>
    </section>
    <AppStackSharedValues
      v-if="current?.stack"
      :cell="activeCell"
      :team="current.teamId"
      :stack-id="current.stack.id"
      @rotated="refresh()"
    />
  </div>
</template>

<style scoped>
.services {
  display: grid;
  gap: 20px;
}
</style>
