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
  encrypted?: boolean | null
  uploads: Array<{
    destinationId: string
    name: string
    status: string
    key?: string
    error?: string
  }> | null
  error: string | null
}

const action = useAction()
const { data, pending, error, refresh } = useLazyAsyncData('backups', () =>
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

interface Destination {
  id: string
  name: string
  endpoint: string
  bucket: string
  region: string
  prefix: string
  enabled: boolean
}

const { data: destData, refresh: refreshDests } = useLazyAsyncData('backup-destinations', () =>
  consoleApi<{ destinations: Destination[] }>('/api/v1/backup-destinations')
)
const destinations = computed(() => destData.value?.destinations ?? [])

const destForm = reactive({
  name: '',
  endpoint: '',
  bucket: '',
  accessKey: '',
  secretKey: '',
  region: 'auto',
  prefix: 'openflare-backups',
})
const destError = ref<string | null>(null)
const showDestForm = ref(false)

async function addDestination() {
  destError.value = null
  const done = await action.run(
    () =>
      consoleApi('/api/v1/backup-destinations', {
        method: 'POST',
        body: JSON.stringify({ ...destForm }),
      }),
    { success: 'destination added — the next backup will upload there' }
  )
  if (done !== undefined) {
    Object.assign(destForm, {
      name: '',
      endpoint: '',
      bucket: '',
      accessKey: '',
      secretKey: '',
      region: 'auto',
      prefix: 'openflare-backups',
    })
    showDestForm.value = false
    await refreshDests()
  } else destError.value = action.error.value
}

async function toggleDestination(dest: Destination) {
  await action.run(
    () =>
      consoleApi(`/api/v1/backup-destinations/${encodeURIComponent(dest.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ enabled: !dest.enabled }),
      }),
    { success: dest.enabled ? 'destination disabled' : 'destination enabled' }
  )
  await refreshDests()
}

async function removeDestination(dest: Destination) {
  await action.run(
    () =>
      consoleApi(`/api/v1/backup-destinations/${encodeURIComponent(dest.id)}`, {
        method: 'DELETE',
      }),
    { success: `destination '${dest.name}' removed` }
  )
  await refreshDests()
}

// The newest finished artifact tells whether encryption is configured right
// now; plaintext artifacts retained from before the switch get a softer note
// because they still hold every secret until retention prunes them.
const latestUnencrypted = computed(() => {
  const latest = backups.value.find((job) => job.status === 'done' && job.artifactFile)
  return latest ? latest.encrypted === false : false
})
const retainedUnencrypted = computed(
  () =>
    backups.value.filter((job) => job.status === 'done' && job.artifactFile && !job.encrypted)
      .length
)

const uploadBadge = (job: BackupJob) => {
  const ups = job.uploads ?? []
  if (ups.length === 0) return null
  const failed = ups.filter((u) => u.status === 'failed')
  return { total: ups.length, failed: failed.length, entries: ups }
}

const triggerError = ref<string | null>(null)
async function triggerBackup() {
  triggerError.value = null
  const done = await action.run(
    () =>
      consoleApi('/api/v1/backups', { method: 'POST', body: JSON.stringify({ kind: 'manual' }) }),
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
      <span v-if="triggerError" style="color: var(--err); font-size: 12.5px">{{
        triggerError
      }}</span>
    </div>

    <section
      v-if="latestUnencrypted"
      class="card backup-plaintext-warning"
      role="alert"
      style="padding: 14px 18px; border-color: var(--err)"
    >
      <div style="font-weight: 600; color: var(--err); font-size: 13.5px">
        Backups are not encrypted
      </div>
      <p class="muted" style="margin: 4px 0 0; font-size: 12.5px; max-width: 760px">
        Each archive contains <span class="mono">PLANE_SECRETS_KEY</span>, the signing secret and
        every stored credential, so anyone who reads a backup file or its offsite bucket can
        decrypt all secrets. Generate a key pair offline with
        <span class="mono">age-keygen</span>, set the public key as
        <span class="mono">OPENFLARE_BACKUP_AGE_RECIPIENTS</span> and keep the private key off
        this host — <span class="mono">scripts/restore.sh --identity</span> needs it to restore.
      </p>
    </section>
    <section
      v-else-if="retainedUnencrypted > 0"
      class="card"
      role="status"
      style="padding: 12px 18px; border-color: var(--warn)"
    >
      <p class="muted" style="margin: 0; font-size: 12.5px; max-width: 760px">
        New backups are encrypted, but {{ retainedUnencrypted }} older
        {{ retainedUnencrypted === 1 ? 'artifact is' : 'artifacts are' }} still plaintext and
        {{ retainedUnencrypted === 1 ? 'holds' : 'hold' }} every secret. Delete
        {{ retainedUnencrypted === 1 ? 'it' : 'them' }} here (and any offsite copies) unless you
        need {{ retainedUnencrypted === 1 ? 'it' : 'them' }} for a restore.
      </p>
    </section>

    <section class="card" style="padding: 16px 18px">
      <div
        style="
          display: flex;
          align-items: center;
          justify-content: space-between;
          margin-bottom: 10px;
        "
      >
        <div>
          <h2 style="margin: 0; font-size: 15px; font-weight: 600">Offsite destinations</h2>
          <p class="muted" style="margin: 4px 0 0; font-size: 12.5px">
            Every backup uploads to all enabled destinations. Secret keys are stored encrypted and
            write-only — they never come back through this API.
          </p>
        </div>
        <UiButton variant="secondary" size="sm" @click="showDestForm = !showDestForm">
          {{ showDestForm ? 'Cancel' : 'Add destination' }}
        </UiButton>
      </div>

      <form v-if="showDestForm" class="dest-form" @submit.prevent="addDestination">
        <div class="field span-2">
          <label class="flb" for="dest-endpoint">Endpoint</label>
          <div class="inp"
            ><input
              id="dest-endpoint"
              v-model="destForm.endpoint"
              required
              placeholder="https://<account>.r2.cloudflarestorage.com"
          /></div>
        </div>
        <div class="field">
          <label class="flb" for="dest-name">Name</label>
          <div class="inp"
            ><input id="dest-name" v-model="destForm.name" required placeholder="offsite-r2"
          /></div>
        </div>
        <div class="field">
          <label class="flb" for="dest-bucket">Bucket</label>
          <div class="inp"><input id="dest-bucket" v-model="destForm.bucket" required /></div>
        </div>
        <div class="field">
          <label class="flb" for="dest-access">Access key</label>
          <div class="inp"
            ><input id="dest-access" v-model="destForm.accessKey" required autocomplete="off"
          /></div>
        </div>
        <div class="field">
          <label class="flb" for="dest-secret">Secret key</label>
          <div class="inp"
            ><input
              id="dest-secret"
              v-model="destForm.secretKey"
              required
              type="password"
              autocomplete="new-password"
          /></div>
        </div>
        <div class="field">
          <label class="flb" for="dest-region">Region</label>
          <div class="inp"
            ><input id="dest-region" v-model="destForm.region" placeholder="auto"
          /></div>
        </div>
        <div class="field">
          <label class="flb" for="dest-prefix">Key prefix</label>
          <div class="inp"
            ><input id="dest-prefix" v-model="destForm.prefix" placeholder="openflare-backups"
          /></div>
        </div>
        <div class="dest-actions span-2">
          <UiButton variant="primary" type="submit" :disabled="action.pending.value"
            >Add destination</UiButton
          >
          <span v-if="destError" style="color: var(--err); font-size: 12.5px">{{ destError }}</span>
        </div>
      </form>

      <table v-if="destinations.length > 0" class="tbl">
        <thead>
          <tr
            ><th>Name</th><th>Endpoint</th><th>Bucket</th><th>Enabled</th
            ><th style="text-align: right"></th
          ></tr>
        </thead>
        <tbody>
          <tr v-for="dest in destinations" :key="dest.id">
            <td class="nm" style="font-weight: 500">{{ dest.name }}</td>
            <td class="sm mono">{{ dest.endpoint }}</td>
            <td class="sm mono"
              >{{ dest.bucket }}<span class="muted">/{{ dest.prefix }}</span></td
            >
            <td>
              <button
                class="sm"
                style="cursor: pointer; background: none; border: none; padding: 0"
                @click="toggleDestination(dest)"
              >
                <span class="st" :class="dest.enabled ? 'ok' : ''" style="font-size: 12.5px"
                  ><i></i>{{ dest.enabled ? 'enabled' : 'disabled' }}</span
                >
              </button>
            </td>
            <td style="text-align: right">
              <button
                class="mono"
                style="
                  font-size: 12.5px;
                  color: var(--err);
                  background: none;
                  border: none;
                  cursor: pointer;
                "
                @click="removeDestination(dest)"
                >remove</button
              >
            </td>
          </tr>
        </tbody>
      </table>
      <p v-else class="muted" style="font-size: 12.5px; margin: 0">
        No offsite destinations — backups exist only on this machine's backup volume.
      </p>
    </section>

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
          <UiSkeletonRows v-if="pending && !data" :cols="6" />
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
            <td class="sm mono">
              {{ fmtBytes(job.artifactBytes) }}
              <div
                v-if="job.artifactFile"
                class="sm"
                :style="{ color: job.encrypted ? 'var(--ok)' : 'var(--err)' }"
                :title="job.encrypted ? 'age-encrypted archive' : 'plaintext archive'"
              >
                {{ job.encrypted ? 'encrypted' : 'not encrypted' }}
              </div>
            </td>
            <td class="sm" style="max-width: 260px; word-break: break-all">
              <span v-if="job.error" style="color: var(--err)">{{ job.error }}</span>
              <template v-if="uploadBadge(job)">
                <div v-for="u in uploadBadge(job)!.entries" :key="u.destinationId" class="sm">
                  <span :style="{ color: u.status === 'done' ? 'var(--ok)' : 'var(--err)' }">
                    {{ u.status === 'done' ? '↑' : '✕' }} {{ u.name }}
                  </span>
                  <span v-if="u.error" class="muted" :title="u.error"> — upload failed</span>
                </div>
              </template>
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

<style scoped>
.dest-form {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 14px 16px;
  max-width: 720px;
  margin: 14px 0 18px;
  padding-top: 14px;
  border-top: 1px solid var(--b1);
}
.dest-form .span-2 {
  grid-column: 1 / -1;
}
.dest-actions {
  display: flex;
  align-items: center;
  gap: 12px;
}
@media (max-width: 640px) {
  .dest-form {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
