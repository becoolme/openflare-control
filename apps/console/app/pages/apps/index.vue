<script setup lang="ts">
import { ConsoleApiError } from '../../composables/useConsoleApi'
import { useI18n } from '~/composables/useI18n'
import { splitContainerImage } from '~/utils/containers'
import { REGISTRY_CREDENTIALS_PAGE } from '~/utils/registryCredentials'
import { appSource, type AppSource } from '~/utils/appGitSource'
import { groupApps } from '~/utils/appStacks'
import { statusLabel } from '~/utils/statusLabel'
import {
  NEW_APP_PAGE,
  isInternal,
  isStandaloneRow,
  normalizeStandaloneRow,
  standalonePath,
  type ContainerListRow,
  type StandaloneContainerRow,
} from '~/utils/standaloneContainers'
/** Apps: standalone, long-running services on the active cell. Containers a
 *  worker declares with `[[containers]]` live on that worker's Containers tab. */
definePageMeta({
  nav: 'Apps',
  crumbs: () => [{ label: 'apps' }],
})

const { t } = useI18n()
const route = useRoute()
const router = useRouter()
const { activeCell, resolving: cellResolving } = useCellSelection()
const { has, resolving: capsResolving } = useCellCapabilities()
const available = computed(() => has('standaloneContainers'))

const { data, pending, error, refresh } = useLazyAsyncData(
  () => `apps:${activeCell.value}`,
  async () => {
    if (!activeCell.value) return null
    try {
      const res = await consoleApi<{ containers: ContainerListRow[] }>(
        `/api/v1/cells/${encodeURIComponent(activeCell.value)}/containers?kind=standalone`
      )
      // A plane that ignores `kind` still answers with worker rows mixed in.
      const apps = (res.containers ?? []).map(normalizeStandaloneRow).filter(isStandaloneRow)
      return { apps, supported: true }
    } catch (e) {
      // The control plane predates containers: say so instead of failing.
      if (e instanceof ConsoleApiError && (e.status === 404 || e.status === 501)) {
        return { apps: [] as StandaloneContainerRow[], supported: false }
      }
      throw e
    }
  },
  { watch: [activeCell] }
)

/** Cell, its capabilities or the list itself are still on their way. */
const loading = computed(
  () =>
    Boolean(cellResolving?.value) ||
    Boolean(capsResolving?.value) ||
    (pending.value && !data.value)
)
const apps = computed(() => data.value?.apps ?? [])
const supported = computed(() => data.value?.supported !== false)

const project = ref(typeof route.query.project === 'string' ? route.query.project : '')
watch(project, (p) => void router.replace({ query: { ...route.query, project: p || undefined } }))
const projects = computed(() =>
  [...new Set(apps.value.map((c) => c.projectName).filter((p): p is string => !!p))].sort()
)

const query = ref('')
const filtered = computed(() => {
  const q = query.value.trim().toLowerCase()
  return apps.value.filter((c) => {
    if (project.value && c.projectName !== project.value) return false
    const sourceText = c.git ? [c.git.repository, c.git.branch] : []
    return (
      !q ||
      [c.name, c.image, c.stack?.source, c.stack?.serviceKey, ...c.hostnames, ...sourceText].some(
        (v) => v?.toLowerCase().includes(q)
      )
    )
  })
})
const groups = computed(() => groupApps(filtered.value))
const collapsed = ref(new Set<string>())
watch([activeCell, project, query], () => collapsed.value.clear())
function toggleStack(key: string) {
  if (collapsed.value.has(key)) collapsed.value.delete(key)
  else collapsed.value.add(key)
}

const running = computed(
  () => apps.value.filter((c) => statusLabel('app', c.status).tone === 'ok').length
)
const withDomains = computed(() => apps.value.filter((c) => !isInternal(c.hostnames)).length)

const sourceLabel = (source: AppSource) => (source === 'image' ? t('apps.image') : 'GitHub')
function updatedLabel(iso: string | null | undefined): string {
  if (!iso) return '—'
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString()
}
const splitImage = splitContainerImage
</script>

<template>
  <div class="wrap pg-apps-list" style="display: flex; flex-direction: column; gap: 20px">
    <div
      style="
        display: flex;
        align-items: flex-end;
        justify-content: space-between;
        gap: 16px;
        flex-wrap: wrap;
      "
    >
      <div>
        <div class="gl" style="margin-bottom: 6px">{{ t('apps.compute') }}</div>
        <h1 style="margin: 0; font-size: 26px; font-weight: 600; letter-spacing: -0.03em">{{
          t('apps.title')
        }}</h1>
        <p class="muted" style="margin: 6px 0 0; font-size: 13.5px">
          {{ t('apps.subtitleBefore') }} <code>[[containers]]</code> {{ t('apps.subtitleAfter') }}
        </p>
      </div>
      <div v-if="available" style="display: flex; gap: 8px">
        <UiButton variant="secondary" :to="REGISTRY_CREDENTIALS_PAGE"
          ><UiIcon name="lock" />{{ t('apps.registryCredentials') }}</UiButton
        >
        <UiButton variant="primary" :to="NEW_APP_PAGE"
          ><UiIcon name="plus" />{{ t('apps.newApp') }}</UiButton
        >
      </div>
    </div>

    <section
      v-if="!available && !loading"
      class="card"
      style="padding: 16px 18px"
      role="status"
      data-apps-unavailable
    >
      <div style="font-weight: 600">{{ t('apps.unavailableTitle') }}</div>
      <p class="muted" style="margin: 6px 0 0; font-size: 13px">
        {{ t('apps.unavailableBefore') }} <span class="mono">{{ activeCell || '—' }}</span>
        {{ t('apps.unavailableMiddle') }}
        <NuxtLink to="/workers">{{ t('apps.workersLink') }}</NuxtLink>
        {{ t('apps.unavailableAfter') }} <code>[[containers]]</code>{{ t('apps.unavailableEnd') }}
      </p>
      <p class="muted" style="margin: 6px 0 0; font-size: 13px" data-enable-standalone-command>
        {{ t('common.operatorEnableCommand') }}
        <span class="mono">install.sh --reconfigure --enable-containers --enable-standalone-containers</span>
      </p>
    </section>

    <section v-else-if="!supported && !loading" class="card" style="padding: 16px 18px" role="status">
      <div style="font-weight: 600">{{ t('apps.unsupportedTitle') }}</div>
      <p class="muted" style="margin: 6px 0 0; font-size: 13px">{{ t('apps.unsupportedBody') }}</p>
    </section>

    <section
      v-else-if="!loading && !pending && !error && apps.length === 0"
      class="card"
      style="padding: 32px 24px; text-align: center"
      data-apps-empty
    >
      <div style="font-weight: 600; font-size: 15px">{{ t('apps.emptyTitle') }}</div>
      <p class="muted" style="margin: 6px auto 16px; font-size: 13px; max-width: 460px">
        {{ t('apps.emptyBody', { cell: activeCell || t('apps.thisCell') }) }}
      </p>
      <UiButton variant="primary" :to="NEW_APP_PAGE"
        ><UiIcon name="plus" />{{ t('apps.newApp') }}</UiButton
      >
    </section>

    <template v-else>
      <div style="display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px">
        <UiMetricCard :label="t('apps.title')"
          ><template #value><UiSkeleton v-if="loading" width="40px" height="22px" /><template v-else>{{ apps.length }}</template></template
          ><UiMetricFoot>{{ activeCell || t('common.noCellSelected') }}</UiMetricFoot></UiMetricCard
        >
        <UiMetricCard :label="t('apps.running')"
          ><template #value><UiSkeleton v-if="loading" width="40px" height="22px" /><template v-else>{{ apps.length ? running : '—' }}</template></template
          ><UiMetricFoot>{{
            loading
              ? t('common.loading')
              : apps.length
                ? t('apps.ofTotal', { total: apps.length })
                : t('apps.noneDeployed')
          }}</UiMetricFoot></UiMetricCard
        >
        <UiMetricCard :label="t('apps.public')"
          ><template #value><UiSkeleton v-if="loading" width="40px" height="22px" /><template v-else>{{ apps.length ? withDomains : '—' }}</template></template
          ><UiMetricFoot>{{ t('apps.withDomain') }}</UiMetricFoot></UiMetricCard
        >
      </div>

      <section class="card" style="padding: 0">
        <div
          style="
            display: flex;
            gap: 10px;
            align-items: center;
            padding: 12px 14px;
            border-bottom: 1px solid var(--b1);
            flex-wrap: wrap;
          "
        >
          <UiSelect v-model="project" :aria-label="t('apps.project')" style="min-width: 160px">
            <option value="">{{ t('apps.allProjects') }}</option>
            <option v-for="p in projects" :key="p" :value="p">{{ p }}</option>
          </UiSelect>
          <div
            class="inp"
            style="
              width: 280px;
              max-width: 100%;
              display: flex;
              align-items: center;
              gap: 8px;
              padding: 0 10px;
            "
          >
            <UiIcon name="search" />
            <input
              v-model="query"
              type="search"
              :placeholder="t('apps.filterPlaceholder')"
              :aria-label="t('apps.filterAria')"
              style="
                background: none;
                border: none;
                outline: none;
                color: inherit;
                font: inherit;
                width: 100%;
                padding: 7px 0;
              "
            />
          </div>
          <div style="flex: 1"></div>
          <span v-if="!loading" class="muted" style="font-size: 12.5px">{{
            t('apps.filteredCount', { filtered: filtered.length, total: apps.length })
          }}</span>
        </div>
        <table class="tbl">
          <thead
            ><tr
              ><th>{{ t('common.name') }}</th
              ><th>{{ t('apps.source') }}</th
              ><th>{{ t('apps.image') }}</th
              ><th>{{ t('common.status') }}</th
              ><th>{{ t('apps.domains') }}</th
              ><th>{{ t('apps.updated') }}</th></tr
            ></thead
          >
          <tbody>
            <UiSkeletonRows v-if="loading" :cols="6" :label="t('apps.loading')" />
            <tr v-else-if="error"
              ><td colspan="6" role="alert" style="padding: 18px; color: var(--err)"
                >{{ error.message }}
                <UiButton size="sm" :disabled="pending" @click="refresh()">{{ t('common.retry') }}</UiButton></td
              ></tr
            >
            <template v-for="group in groups" :key="group.key">
              <tr v-if="group.title" class="stack-heading">
                <td colspan="6">
                  <button
                    type="button"
                    :aria-expanded="!collapsed.has(group.key)"
                    @click="toggleStack(group.key)"
                  >
                    <UiIcon :name="collapsed.has(group.key) ? 'chevr' : 'chev'" :size="14" />
                    <span class="nm">{{ group.title }}</span>
                    <span class="sm">{{
                      t('apps.catalog.stack.badge', { count: group.members.length })
                    }}</span>
                    <UiBadge v-if="group.status" :tone="statusLabel('app', group.status).tone" dot>{{
                      statusLabel('app', group.status).label
                    }}</UiBadge>
                  </button>
                </td>
              </tr>
              <tr
                v-for="c in collapsed.has(group.key) ? [] : group.members"
                :key="`${c.teamId}:${c.name}`"
                :data-app="c.name"
                :data-standalone="c.name"
              >
                <td :class="{ 'stack-member': group.title }">
                  <NuxtLink class="nm" :to="standalonePath(c)">{{
                    group.title ? c.stack?.serviceKey : c.name
                  }}</NuxtLink>
                  <span v-if="group.title && c.name !== c.stack?.serviceKey" class="sm">
                    · {{ c.name }}</span
                  >
                  <div v-if="c.projectName" class="sm"
                    >{{ c.projectName
                    }}<template v-if="c.environmentName"> / {{ c.environmentName }}</template></div
                  >
                </td>
                <td data-app-source :data-source="appSource(c)">
                  <template v-if="c.git">
                    <NuxtLink
                      class="mono sm"
                      :to="standalonePath(c, '/settings')"
                      style="display: block; overflow-wrap: anywhere"
                      >{{ c.git.repository }} · {{ c.git.branch }}</NuxtLink
                    >
                    <UiBadge
                      :tone="statusLabel('app', c.git.status).tone"
                      dot
                      style="margin-top: 3px"
                      >{{ statusLabel('app', c.git.status).label }}</UiBadge
                    >
                  </template>
                  <UiBadge v-else tone="neu">{{ sourceLabel(appSource(c)) }}</UiBadge>
                </td>
                <td>
                  <template v-if="c.image">
                    <div class="nm" style="overflow-wrap: anywhere">{{
                      splitImage(c.image).name
                    }}</div>
                    <div v-if="splitImage(c.image).digest" class="sm"
                      >sha256:{{ splitImage(c.image).digest }}…</div
                    >
                  </template>
                  <span v-else class="dim">—</span>
                </td>
                <td
                  ><UiBadge :tone="statusLabel('app', c.status).tone" dot>{{
                    statusLabel('app', c.status).label
                  }}</UiBadge></td
                >
                <td>
                  <UiBadge v-if="isInternal(c.hostnames)" tone="neu">{{
                    t('apps.internal')
                  }}</UiBadge>
                  <div
                    v-for="host in c.hostnames"
                    v-else
                    :key="host"
                    class="mono sm"
                    style="overflow-wrap: anywhere"
                    >{{ host }}</div
                  >
                </td>
                <td class="sm">{{ updatedLabel(c.updatedAt) }}</td>
              </tr>
            </template>
            <tr v-if="!pending && !error && apps.length > 0 && filtered.length === 0"
              ><td colspan="6" class="muted" style="padding: 18px">{{
                t('apps.noMatches')
              }}</td></tr
            >
          </tbody>
        </table>
        <div
          v-if="!loading"
          style="padding: 10px 14px; border-top: 1px solid var(--b1); font-size: 12.5px"
          class="muted"
        >
          {{
            t(filtered.length === 1 ? 'apps.footerCountOne' : 'apps.footerCountMany', {
              count: filtered.length,
            })
          }}
        </div>
      </section>
    </template>
  </div>
</template>

<style scoped>
.stack-heading button {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  border: 0;
  background: none;
  padding: 0;
  color: inherit;
  font: inherit;
  font-weight: 600;
  cursor: pointer;
}
.tbl td.stack-member {
  padding-left: 36px;
}
</style>
