<script setup lang="ts">
import { useI18n } from '~/composables/useI18n'
import { paramText } from '~/utils/routeParam'
import type { StandaloneVolume } from '~/utils/standaloneContainers'
import {
  backupStatusTone,
  policySummary,
  volumeBackupStatusLabel,
  type BackupableVolume,
} from '~/utils/volumeBackups'
definePageMeta({
  nav: 'Apps',
  crumbs: (r) => [
    { label: 'apps', to: '/apps' },
    {
      label: paramText(r.params.name),
      dynamic: true,
      to: `/apps/${encodeURIComponent(String(r.params.name))}?team=${encodeURIComponent(String(r.query.team ?? ''))}`,
    },
    { label: 'volumes' },
  ],
})
const route = useRoute()
const { t, locale } = useI18n()
const name = computed(() => String((route.params as { name?: string }).name))
const { apiPath } = useStandaloneContainer(name)
const volumes = ref<StandaloneVolume[]>([])
const loaded = ref(false)
const loadError = ref<string | null>(null)
const loadedPath = ref('')
async function load() {
  const path = apiPath.value
  if (!path) return
  // A different app must not keep showing the previous app's volumes.
  if (path !== loadedPath.value) volumes.value = []
  loaded.value = false
  loadError.value = null
  try {
    const res = await consoleApi<{ volumes: StandaloneVolume[] }>(`${path}/volumes`)
    if (path === apiPath.value) volumes.value = res.volumes ?? []
  } catch (e) {
    if (path === apiPath.value) loadError.value = e instanceof Error ? e.message : String(e)
  } finally {
    if (path === apiPath.value) {
      loaded.value = true
      loadedPath.value = path
    }
  }
}
watch(apiPath, () => void load(), { immediate: true })
// Backup policy and last backup per volume (Backups → Apps). Best-effort:
// an API key without backups:read just hides the columns' data.
const backups = ref<Map<string, BackupableVolume>>(new Map())
const backupsLoaded = ref(false)
const backupsError = ref<string | null>(null)
const backupsPending = ref(false)
let backupsSeq = 0
watch(
  volumes,
  async (list) => {
    if (!list.some((v) => v.volumeId)) return
    const seq = ++backupsSeq
    backupsLoaded.value = false
    backupsError.value = null
    backupsPending.value = true
    try {
      const res = await consoleApi<{ volumes: BackupableVolume[] }>('/api/v1/backups/volumes')
      if (seq !== backupsSeq) return
      backups.value = new Map((res.volumes ?? []).map((b) => [b.volumeId, b]))
      backupsLoaded.value = true
    } catch (e) {
      if (seq !== backupsSeq) return
      backups.value = new Map()
      backupsLoaded.value = false
      backupsError.value = e instanceof Error ? e.message : String(e)
    } finally {
      if (seq === backupsSeq) backupsPending.value = false
    }
  },
  { immediate: true }
)
const backupOf = (v: StandaloneVolume) => (v.volumeId ? backups.value.get(v.volumeId) : undefined)
const fmtDate = (iso: string | null | undefined) =>
  iso ? new Date(iso).toLocaleString(locale.value) : '—'
const fmtBytes = (n: number | null | undefined) => {
  if (n == null) return '—'
  const [divisor, digits, unit]: [number, number, string] =
    n < 1024 ** 2 ? [1024, 1, 'KiB'] : n < 1024 ** 3 ? [1024 ** 2, 1, 'MiB'] : [1024 ** 3, 2, 'GiB']
  return `${(n / divisor).toLocaleString(locale.value, {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
    useGrouping: false,
  })} ${unit}`
}
</script>

<template>
  <section class="card" style="padding: 0">
    <div style="padding: 12px 16px; border-bottom: 1px solid var(--b1)">
      <span class="sec-t" style="font-size: 14px">{{ t('appVolumes.title') }}</span
      ><span class="muted" style="font-size: 12px; margin-left: 8px">{{
        t('appVolumes.retainedHint')
      }}</span
      ><span class="muted" style="font-size: 12px; margin-left: 8px">{{
        t('appVolumes.readOnlyHint')
      }}</span
      ><NuxtLink to="/backups?tab=apps" class="sm" style="float: right" data-backups-link>{{
        t('appVolumes.manageBackups')
      }}</NuxtLink>
    </div>
    <p
      v-if="loadError"
      role="alert"
      style="color: var(--err); font-size: 13px; padding: 12px 16px; margin: 0"
    >
      {{ loadError }}
      <UiButton
        variant="secondary"
        size="sm"
        style="margin-left: 10px"
        :disabled="!loaded"
        @click="load()"
        >{{ t('common.retry') }}</UiButton
      >
    </p>
    <table class="tbl">
      <thead>
        <tr>
          <th>{{ t('appVolumes.col.name') }}</th>
          <th>{{ t('appVolumes.col.mountPath') }}</th>
          <th>{{ t('appVolumes.col.size') }}</th>
          <th>{{ t('appVolumes.col.used') }}</th>
          <th>{{ t('appVolumes.col.mode') }}</th>
          <th>{{ t('appVolumes.col.backupPolicy') }}</th>
          <th>{{ t('appVolumes.col.lastBackup') }}</th>
        </tr>
      </thead>
      <tbody>
        <tr v-if="!loaded && !loadError">
          <td colspan="7" class="muted" style="padding: 14px 16px">
            <UiSkeleton :lines="1" :label="t('appVolumes.loading')" />
          </td>
        </tr>
        <tr v-else-if="loaded && !volumes.length && !loadError">
          <td colspan="7" class="muted" style="padding: 14px 16px">{{ t('appVolumes.empty') }}</td>
        </tr>
        <tr v-for="v in volumes" :key="v.volumeId ?? v.name" :data-volume="v.name">
          <td class="mono">{{ v.name }}</td>
          <td class="mono">{{ v.mountPath }}</td>
          <td class="num">{{ t('appVolumes.sizeGb', { size: v.sizeGb }) }}</td>
          <td class="num">{{ fmtBytes(v.usedBytes) }}</td>
          <td>{{ v.readOnly ? t('appVolumes.mode.readOnly') : t('appVolumes.mode.readWrite') }}</td>
          <td class="sm" data-backup-policy :title="backupsError ?? undefined">
            <UiSkeleton v-if="backupsPending && v.volumeId && !backupOf(v)" width="90px" />
            <template v-else>{{
              backupOf(v)
                ? policySummary(backupOf(v)!.policy, t)
                : backupsLoaded
                  ? '—'
                  : t('appVolumes.unavailable')
            }}</template>
          </td>
          <td class="sm" data-backup-last>
            <template v-if="backupOf(v)?.lastBackup">
              <span
                class="st"
                :class="backupStatusTone(backupOf(v)!.lastBackup!.status)"
                style="font-size: 12px"
                ><i></i>{{ volumeBackupStatusLabel(backupOf(v)!.lastBackup!.status, t) }}</span
              >
              <span class="muted">
                {{ fmtDate(backupOf(v)!.lastBackup!.finishedAt ?? backupOf(v)!.lastBackup!.createdAt) }}</span
              >
              <div
                v-if="backupOf(v)!.lastBackup!.errorCode"
                class="mono"
                style="color: var(--err); font-size: 11.5px"
              >
                {{ backupOf(v)!.lastBackup!.errorCode }}
              </div>
            </template>
            <UiSkeleton v-else-if="backupsPending && v.volumeId && !backupOf(v)" width="90px" />
            <span v-else-if="!backupsLoaded" class="muted" :title="backupsError ?? undefined">{{
              t('appVolumes.unavailable')
            }}</span>
            <span v-else class="muted">{{ t('appVolumes.never') }}</span>
          </td>
        </tr>
      </tbody>
    </table>
  </section>
</template>
