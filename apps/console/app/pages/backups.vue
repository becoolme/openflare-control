<script setup lang="ts">
definePageMeta({
  nav: 'Backups',
  crumbs: () => [{ label: 'backups' }],
})

interface BackupJob {
  id: string
  kind: string
  status: string
  requestedAt: string | null
  finishedAt: string | null
  artifactFile: string | null
  artifactBytes: number | null
  artifactSha256: string | null
  error: string | null
}

const action = useAction()
const { data, pending, error, refresh } = await useAsyncData('backups', () =>
  consoleApi<{ backups: BackupJob[] }>('/api/v1/backups')
)
const backups = computed(() => data.value?.backups ?? [])

// While any job is active the page polls — backup progress should appear
// without a manual refresh.
let pollTimer: ReturnType<typeof setInterval> | null = null
onMounted(() => {
  pollTimer = setInterval(() => {
    if (backups.value.some((b) => b.status === 'pending' || b.status === 'running')) {
      void refresh()
    }
  }, 3000)
})
onUnmounted(() => {
  if (pollTimer) clearInterval(pollTimer)
})

const fmtDate = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString() : '—')
const fmtBytes = (n: number | null) => {
  if (n === null || n === undefined) return '—'
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KiB`
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MiB`
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GiB`
}

const triggerError = ref<string | null>(null)
async function triggerBackup() {
  triggerError.value = null
  const done = await action.run(
    () => consoleApi('/api/v1/backups', { method: 'POST', body: JSON.stringify({ kind: 'manual' }) }),
    { success: 'backup job enqueued' }
  )
  if (done !== undefined) await refresh()
  else triggerError.value = action.error.value
}

function downloadUrl(job: BackupJob) {
  return `/api/v1/backups/${encodeURIComponent(job.id)}/download`
}
</script>

<template>
  <div class="wrap pg-backups" style="display: flex; flex-direction: column; gap: 20px">
    <div>
      <div class="gl" style="margin-bottom: 6px">Infrastructure</div>
      <h1 style="margin: 0; font-size: 26px; font-weight: 600; letter-spacing: -0.03em">Backups</h1>
      <p class="muted" style="margin: 6px 0 0; font-size: 13.5px; max-width: 720px">
        Control-plane restore points: the postgres database, worker bundle/asset stores, and the
        installer state (secrets and configuration). Scheduled daily by default with retention
        pruning; an automatic snapshot also precedes every console-driven update. Restore with
        <span class="mono" style="color: var(--t2)">scripts/restore.sh</span> — cell-local data
        (KV/D1/R2) is not part of this backup scope.
      </p>
    </div>

    <div style="display: flex; align-items: center; gap: 12px">
      <UiButton variant="primary" :disabled="action.pending.value" @click="triggerBackup">
        Back up now
      </UiButton>
      <span v-if="triggerError" style="color: var(--err); font-size: 12.5px">{{ triggerError }}</span>
    </div>

    <section class="card" style="padding: 0">
      <table class="tbl">
        <thead>
          <tr>
            <th>Created</th>
            <th>Kind</th>
            <th>Status</th>
            <th>Size</th>
            <th>Error</th>
            <th style="text-align: right"></th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="pending">
            <td colspan="6" class="muted" style="padding: 18px">Loading…</td>
          </tr>
          <tr v-else-if="error">
            <td colspan="6" style="padding: 18px; color: var(--err)">{{ error.message }}</td>
          </tr>
          <tr v-else-if="backups.length === 0">
            <td colspan="6" class="muted" style="padding: 18px">
              No backups yet. The first scheduled backup runs shortly after installation.
            </td>
          </tr>
          <tr v-for="job in backups" v-else :key="job.id">
            <td>
              <div class="nm" style="font-weight: 500">{{ fmtDate(job.requestedAt) }}</div>
              <div class="sm mono">{{ job.id }}</div>
            </td>
            <td class="sm">{{ job.kind }}</td>
            <td>
              <span
                class="st"
                :class="job.status === 'done' ? 'ok' : job.status === 'failed' ? 'err' : ''"
                style="font-size: 12.5px"
                ><i></i>{{ job.status }}</span
              >
            </td>
            <td class="sm mono">{{ fmtBytes(job.artifactBytes) }}</td>
            <td class="sm" style="max-width: 260px; word-break: break-all; color: var(--err)">
              {{ job.error ?? '' }}
            </td>
            <td style="text-align: right">
              <a
                v-if="job.status === 'done' && job.artifactFile"
                :href="downloadUrl(job)"
                class="mono"
                style="font-size: 12.5px"
                download
                >download</a
              >
              <span v-else class="muted" style="font-size: 12.5px">—</span>
            </td>
          </tr>
        </tbody>
      </table>
    </section>
  </div>
</template>
