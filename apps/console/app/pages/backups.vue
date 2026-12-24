<script setup lang="ts">
import I18nText from '~/components/I18nText.vue'
import { useVisiblePolling } from '~/composables/useVisiblePolling'
import { useI18n } from '~/composables/useI18n'
import { useCopy } from '~/composables/useCopy'
import { useDirtyGuard } from '~/composables/useDirtyGuard'
import { sameVersionValue } from '~/utils/versionDiff'
import {
  focusFirstInvalidControl,
  isFieldValidationStatus,
  serverErrorField,
} from '~/utils/formValidation'
definePageMeta({
  nav: 'Backups',
  crumbs: () => [{ label: 'backups' }],
})

const { t } = useI18n()
const { copy } = useCopy()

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

const route = useRoute()
type BackupTab = 'system' | 'apps' | 'destinations'
const tab = computed<BackupTab>(() =>
  route.query.tab === 'apps' || route.query.tab === 'destinations' ? route.query.tab : 'system'
)
const TABS = computed<{ key: BackupTab; label: string }[]>(() => [
  { key: 'system', label: t('backups.tab.system') },
  { key: 'apps', label: t('backups.tab.apps') },
  { key: 'destinations', label: t('backups.tab.destinations') },
])

const action = useAction()
const { data, pending, error, refresh } = useLazyAsyncData('backups', () =>
  consoleApi<{ backups: BackupJob[] }>('/api/v1/backups')
)
const backups = computed(() => data.value?.backups ?? [])

// While any job is active the page polls — backup progress should appear
// without a manual refresh. Hidden or finished job lists do not poll.
const backupsActive = computed(() =>
  backups.value.some((b) => b.status === 'pending' || b.status === 'running')
)
useVisiblePolling(() => refresh(), 3000, backupsActive)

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
  accessKey: string
  region: string
  prefix: string
  enabled: boolean
}

const {
  data: destData,
  pending: destPending,
  error: destFetchError,
  refresh: refreshDests,
} = useLazyAsyncData('backup-destinations', () =>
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
const destFieldErrors = reactive({
  endpoint: '',
  name: '',
  bucket: '',
  accessKey: '',
  secretKey: '',
  region: '',
  prefix: '',
})
const destFormEl = ref<HTMLFormElement | null>(null)
const showDestForm = ref(false)
const editingDest = ref<Destination | null>(null)

const emptyDestForm = () => ({
  name: '',
  endpoint: '',
  bucket: '',
  accessKey: '',
  secretKey: '',
  region: 'auto',
  prefix: 'openflare-backups',
})

function snapshotDestForm() {
  return { ...destForm }
}
const destFormBaseline = ref(snapshotDestForm())
const destFormDirty = computed(
  () => showDestForm.value && !sameVersionValue(destForm, destFormBaseline.value)
)
useDirtyGuard(destFormDirty, { contextSensitive: false })

function clearDestFieldErrors() {
  for (const field of Object.keys(destFieldErrors) as (keyof typeof destFieldErrors)[])
    destFieldErrors[field] = ''
}

function openAddDestination() {
  editingDest.value = null
  Object.assign(destForm, emptyDestForm())
  destFormBaseline.value = snapshotDestForm()
  destError.value = null
  clearDestFieldErrors()
  showDestForm.value = true
}

/** Populate the create form from an existing destination. The secret key is
 *  write-only and never returned by the API, so it stays blank in edit mode:
 *  blank means unchanged (see submitDestForm). */
function openEditDestination(dest: Destination) {
  editingDest.value = dest
  Object.assign(destForm, {
    name: dest.name,
    endpoint: dest.endpoint,
    bucket: dest.bucket,
    accessKey: dest.accessKey ?? '',
    secretKey: '',
    region: dest.region,
    prefix: dest.prefix,
  })
  destFormBaseline.value = snapshotDestForm()
  destError.value = null
  clearDestFieldErrors()
  showDestForm.value = true
}

function closeDestForm() {
  showDestForm.value = false
  editingDest.value = null
  destForm.secretKey = ''
}

function validateDestForm(): boolean {
  clearDestFieldErrors()
  const editing = editingDest.value
  const endpointUnchanged = editing !== null && destForm.endpoint === editing.endpoint
  if (endpointUnchanged) {
    // Masked legacy userinfo is display-only; submitDestForm omits the
    // unchanged endpoint rather than sending the mask back.
  } else if (!destForm.endpoint.trim()) destFieldErrors.endpoint = 'Endpoint is required.'
  else if (destForm.endpoint.trim().length > 300)
    destFieldErrors.endpoint = 'Endpoint must be at most 300 characters.'
  else {
    try {
      const url = new URL(destForm.endpoint.trim())
      if (url.protocol !== 'https:' && url.protocol !== 'http:')
        destFieldErrors.endpoint = 'Endpoint must be an http or https URL.'
      else if (url.username || url.password)
        destFieldErrors.endpoint =
          'Endpoint must not embed credentials — put them in accessKey/secretKey.'
      else if (url.search || url.hash)
        destFieldErrors.endpoint = 'Endpoint must not carry a query string or fragment.'
    } catch {
      destFieldErrors.endpoint = 'Endpoint must be a valid URL.'
    }
  }
  if (!destForm.name.trim()) destFieldErrors.name = 'Name is required.'
  else if (destForm.name.trim().length > 80) destFieldErrors.name = 'Name must be at most 80 characters.'
  if (!destForm.bucket.trim()) destFieldErrors.bucket = 'Bucket is required.'
  else if (destForm.bucket.trim().length > 120)
    destFieldErrors.bucket = 'Bucket must be at most 120 characters.'
  if (!destForm.accessKey.trim()) destFieldErrors.accessKey = 'Access key is required.'
  else if (destForm.accessKey.trim().length > 200)
    destFieldErrors.accessKey = 'Access key must be at most 200 characters.'
  if (!editing && !destForm.secretKey) destFieldErrors.secretKey = 'Secret key is required.'
  else if (destForm.secretKey.length > 200)
    destFieldErrors.secretKey = 'Secret key must be at most 200 characters.'
  if (destForm.region.trim().length > 60)
    destFieldErrors.region = 'Region must be at most 60 characters.'
  if (destForm.prefix.length > 200) destFieldErrors.prefix = 'Key prefix must be at most 200 characters.'
  return Object.values(destFieldErrors).every((message) => !message)
}

async function destinationServerError() {
  const detail = action.errorDetail.value
  const message = action.error.value ?? ''
  const field = serverErrorField(message, [
    ['endpoint', ['endpoint']],
    ['accessKey', ['accesskey', 'access key']],
    ['secretKey', ['secretkey', 'secret key']],
    ['bucket', ['bucket']],
    ['region', ['region']],
    ['prefix', ['prefix']],
    ['name', ['name']],
  ] as const)
  if (field && isFieldValidationStatus(detail?.status)) destFieldErrors[field] = message
  else destError.value = message
  await focusFirstInvalidControl(destFormEl.value)
}

async function submitDestForm() {
  destError.value = null
  if (!validateDestForm()) {
    await focusFirstInvalidControl(destFormEl.value)
    return
  }
  const editing = editingDest.value
  if (!editing) {
    const done = await action.run(
      () =>
        consoleApi('/api/v1/backup-destinations', {
          method: 'POST',
          body: JSON.stringify({ ...destForm }),
        }),
      { success: t('backups.destinationAdded') }
    )
    if (done !== undefined) {
      Object.assign(destForm, emptyDestForm())
      closeDestForm()
      await refreshDests()
    } else await destinationServerError()
    return
  }
  // Send only the fields that changed. In particular an unchanged endpoint is
  // not re-submitted: the API masks any legacy userinfo in it, and sending the
  // masked value back would be rejected (or worse, stored).
  const body: Record<string, string> = {}
  if (destForm.name !== editing.name) body.name = destForm.name
  if (destForm.endpoint !== editing.endpoint) body.endpoint = destForm.endpoint
  if (destForm.bucket !== editing.bucket) body.bucket = destForm.bucket
  if (destForm.accessKey !== (editing.accessKey ?? '')) body.accessKey = destForm.accessKey
  if (destForm.region !== editing.region) body.region = destForm.region
  if (destForm.prefix !== editing.prefix) body.prefix = destForm.prefix
  if (destForm.secretKey) body.secretKey = destForm.secretKey
  if (Object.keys(body).length === 0) {
    destError.value = t('backups.noChanges')
    return
  }
  const done = await action.run(
    () =>
      consoleApi(`/api/v1/backup-destinations/${encodeURIComponent(editing.id)}`, {
        method: 'PATCH',
        body: JSON.stringify(body),
      }),
    { success: t('backups.destinationUpdated', { name: destForm.name }) }
  )
  if (done !== undefined) {
    Object.assign(destForm, emptyDestForm())
    closeDestForm()
    await refreshDests()
  } else await destinationServerError()
}

async function toggleDestination(dest: Destination) {
  await action.run(
    () =>
      consoleApi(`/api/v1/backup-destinations/${encodeURIComponent(dest.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ enabled: !dest.enabled }),
      }),
    { success: dest.enabled ? t('backups.destinationDisabled') : t('backups.destinationEnabled') }
  )
  await refreshDests()
}

const removeTarget = ref<Destination | null>(null)
function closeRemoveDestination() {
  if (!action.pending.value) removeTarget.value = null
}
async function removeDestination(dest: Destination) {
  const done = await action.run(
    () =>
      consoleApi(`/api/v1/backup-destinations/${encodeURIComponent(dest.id)}`, {
        method: 'DELETE',
      }),
    { success: t('backups.destinationRemoved', { name: dest.name }) }
  )
  if (done !== undefined) {
    removeTarget.value = null
    if (editingDest.value?.id === dest.id) closeDestForm()
    await refreshDests()
  }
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
    { success: t('backups.jobEnqueued') }
  )
  if (done !== undefined) await refresh()
  else triggerError.value = action.error.value
}

function copyArtifactSha(job: BackupJob) {
  if (job.artifactSha256) void copy(job.artifactSha256)
}

function downloadUrl(job: BackupJob) {
  return `/api/v1/backups/${encodeURIComponent(job.id)}/download`
}

// Downloading a backup is a step-up action: a plain download link cannot
// carry the confirmation, so it goes through stepUpDownload.
const downloadingId = ref<BackupJob['id'] | null>(null)
async function download(job: BackupJob) {
  triggerError.value = null
  downloadingId.value = job.id
  try {
    const name = job.artifactFile?.split('/').pop() || `backup-${job.id}`
    await stepUpDownload(downloadUrl(job), name)
  } catch (e) {
    triggerError.value = e instanceof Error ? e.message : String(e)
  } finally {
    downloadingId.value = null
  }
}
</script>

<template>
  <div class="wrap pg-backups" style="display: flex; flex-direction: column; gap: 20px">
    <div class="pg-head">
      <div>
        <div class="gl" style="margin-bottom: 6px">{{ t('backups.infrastructure') }}</div>
        <h1 style="margin: 0; font-size: 26px; font-weight: 600; letter-spacing: -0.03em">{{
          t('backups.title')
        }}</h1>
        <p class="muted" style="margin: 6px 0 0; font-size: 13.5px; max-width: 720px">
          <span style="display: block; margin-bottom: 4px">{{ t('backups.subtitle') }}</span>
          <template v-if="tab === 'system'">
            <I18nText keypath="backups.systemIntro">
              <template #script
                ><span class="mono" style="color: var(--t2)">scripts/restore.sh --sha256</span></template
              >
            </I18nText>
          </template>
          <template v-else-if="tab === 'destinations'">
            {{ t('backups.destinationsIntro') }}
          </template>
          <template v-else>
            <I18nText keypath="backups.appsIntro">
              <template #script
                ><span class="mono" style="color: var(--t2)">scripts/restore-volume.sh</span></template
              >
            </I18nText>
          </template>
        </p>
      </div>
      <UiButton
        v-if="tab === 'system'"
        variant="primary"
        :loading="action.pending.value"
        @click="triggerBackup"
      >
        {{ t('backups.backUpNow') }}
      </UiButton>
    </div>
    <UiTabs
      ><UiTab
        v-for="t in TABS"
        :key="t.key"
        :to="{ query: { ...route.query, tab: t.key } }"
        :active="tab === t.key"
        :aria-current="tab === t.key ? 'page' : undefined"
        >{{ t.label }}</UiTab
      ></UiTabs
    >
    <VolumeBackups v-if="tab === 'apps'" />
    <template v-else-if="tab === 'destinations'">
      <section class="card pnl">
        <header class="pnl-h">
          <div class="pnl-hd">
            <h2 class="pnl-t">{{ t('backups.offsiteDestinations') }}</h2>
            <p class="pnl-sub">
              {{ t('backups.secretKeysHint') }}
            </p>
          </div>
          <div v-if="!showDestForm" class="pnl-acts">
            <UiButton variant="secondary" size="sm" @click="openAddDestination">
              <UiIcon name="plus" :size="12" />{{ t('backups.addDestination') }}
            </UiButton>
          </div>
        </header>

        <form
          v-if="showDestForm"
          ref="destFormEl"
          class="pnl-form pnl-grid"
          novalidate
          @submit.prevent="submitDestForm"
        >
          <label class="control-field span-all"
            >{{ t('backups.endpoint') }}
            <input
              id="backup-dest-endpoint"
              v-model="destForm.endpoint"
              class="inp mono"
              required
              placeholder="https://<account>.r2.cloudflarestorage.com"
              :aria-invalid="destFieldErrors.endpoint ? 'true' : undefined"
              :aria-describedby="
                destFieldErrors.endpoint ? 'backup-dest-endpoint-error' : undefined
              "
              @input="destFieldErrors.endpoint = ''"
            />
            <span
              v-if="destFieldErrors.endpoint"
              id="backup-dest-endpoint-error"
              role="alert"
              class="csf-error"
              >{{ destFieldErrors.endpoint }}</span
            >
          </label>
          <label class="control-field"
            >{{ t('workerContainerClass.name') }}
            <input
              id="backup-dest-name"
              v-model="destForm.name"
              class="inp"
              required
              maxlength="80"
              placeholder="offsite-r2"
              :aria-invalid="destFieldErrors.name ? 'true' : undefined"
              :aria-describedby="destFieldErrors.name ? 'backup-dest-name-error' : undefined"
              @input="destFieldErrors.name = ''"
            />
            <span
              v-if="destFieldErrors.name"
              id="backup-dest-name-error"
              role="alert"
              class="csf-error"
              >{{ destFieldErrors.name }}</span
            >
          </label>
          <label class="control-field"
            >{{ t('backups.bucket') }}
            <input
              id="backup-dest-bucket"
              v-model="destForm.bucket"
              class="inp mono"
              required
              maxlength="120"
              :aria-invalid="destFieldErrors.bucket ? 'true' : undefined"
              :aria-describedby="destFieldErrors.bucket ? 'backup-dest-bucket-error' : undefined"
              @input="destFieldErrors.bucket = ''"
            />
            <span
              v-if="destFieldErrors.bucket"
              id="backup-dest-bucket-error"
              role="alert"
              class="csf-error"
              >{{ destFieldErrors.bucket }}</span
            >
          </label>
          <label class="control-field"
            >{{ t('backups.accessKey') }}
            <input
              id="backup-dest-access-key"
              v-model="destForm.accessKey"
              class="inp mono"
              required
              maxlength="200"
              autocomplete="off"
              :aria-invalid="destFieldErrors.accessKey ? 'true' : undefined"
              :aria-describedby="
                destFieldErrors.accessKey ? 'backup-dest-access-key-error' : undefined
              "
              @input="destFieldErrors.accessKey = ''"
            />
            <span
              v-if="destFieldErrors.accessKey"
              id="backup-dest-access-key-error"
              role="alert"
              class="csf-error"
              >{{ destFieldErrors.accessKey }}</span
            >
          </label>
          <label class="control-field"
            >{{ t('backups.secretKey') }}
            <input
              id="backup-dest-secret-key"
              v-model="destForm.secretKey"
              class="inp"
              :required="editingDest === null"
              type="password"
              maxlength="200"
              autocomplete="new-password"
              :aria-label="t('backups.secretKey')"
              :aria-invalid="destFieldErrors.secretKey ? 'true' : undefined"
              :aria-describedby="
                destFieldErrors.secretKey ? 'backup-dest-secret-key-error' : undefined
              "
              @input="destFieldErrors.secretKey = ''"
            />
            <span
              v-if="destFieldErrors.secretKey"
              id="backup-dest-secret-key-error"
              role="alert"
              class="csf-error"
              >{{ destFieldErrors.secretKey }}</span
            >
            <span v-if="editingDest" class="csf-hint">{{ t('backups.keepSecretKeyHint') }}</span>
          </label>
          <label class="control-field"
            >{{ t('backups.region') }}
            <input
              id="backup-dest-region"
              v-model="destForm.region"
              class="inp mono"
              maxlength="60"
              placeholder="auto"
              :aria-invalid="destFieldErrors.region ? 'true' : undefined"
              :aria-describedby="destFieldErrors.region ? 'backup-dest-region-error' : undefined"
              @input="destFieldErrors.region = ''"
            />
            <span
              v-if="destFieldErrors.region"
              id="backup-dest-region-error"
              role="alert"
              class="csf-error"
              >{{ destFieldErrors.region }}</span
            >
          </label>
          <label class="control-field"
            >{{ t('backups.keyPrefix') }}
            <input
              id="backup-dest-prefix"
              v-model="destForm.prefix"
              class="inp mono"
              maxlength="200"
              placeholder="openflare-backups"
              :aria-invalid="destFieldErrors.prefix ? 'true' : undefined"
              :aria-describedby="destFieldErrors.prefix ? 'backup-dest-prefix-error' : undefined"
              @input="destFieldErrors.prefix = ''"
            />
            <span
              v-if="destFieldErrors.prefix"
              id="backup-dest-prefix-error"
              role="alert"
              class="csf-error"
              >{{ destFieldErrors.prefix }}</span
            >
          </label>
          <div class="pnl-form-acts span-all">
            <span v-if="destError" role="alert">{{ destError }}</span>
            <UiButton size="sm" @click="closeDestForm">{{ t('common.cancel') }}</UiButton>
            <UiButton variant="primary" size="sm" type="submit" :disabled="action.pending.value">{{
              editingDest ? t('backups.saveChanges') : t('backups.addDestination')
            }}</UiButton>
          </div>
        </form>

        <div
          v-if="destFetchError"
          role="alert"
          style="display: flex; align-items: center; gap: 10px; flex-wrap: wrap; color: var(--err)"
        >
          <span>{{ t('backups.destinationsLoadFailed', { error: destFetchError.message }) }}</span>
          <UiButton size="sm" variant="secondary" :loading="destPending" @click="refreshDests()">{{
            t('common.retry')
          }}</UiButton>
        </div>
        <UiSkeleton
          v-else-if="destPending && !destData"
          :lines="3"
          :label="t('backups.loadingDestinations')"
        />
        <table v-if="destinations.length > 0" class="tbl">
          <thead>
            <tr
              ><th>{{ t('workerContainerClass.name') }}</th
              ><th>{{ t('backups.endpoint') }}</th
              ><th>{{ t('backups.bucket') }}</th
              ><th>{{ t('common.status') }}</th
              ><th style="text-align: right"></th
            ></tr>
          </thead>
          <tbody>
            <tr v-for="dest in destinations" :key="dest.id" data-destination-row>
              <td
                ><span class="nm">{{ dest.name }}</span></td
              >
              <td class="sm mono">{{ dest.endpoint }}</td>
              <td class="sm mono"
                >{{ dest.bucket }}<span class="muted">/{{ dest.prefix }}</span></td
              >
              <td>
                <button
                  type="button"
                  class="st-toggle"
                  :title="
                    dest.enabled ? t('backups.disableDestination') : t('backups.enableDestination')
                  "
                  :aria-label="
                    dest.enabled
                      ? t('backups.disableDestinationAria', { name: dest.name })
                      : t('backups.enableDestinationAria', { name: dest.name })
                  "
                  :disabled="action.pending.value"
                  @click="toggleDestination(dest)"
                >
                  <span class="st" :class="dest.enabled ? 'ok' : ''"
                    ><i></i>{{ dest.enabled ? t('backups.enabled') : t('backups.disabled') }}</span
                  >
                </button>
              </td>
              <td style="text-align: right">
                <UiButton
                  size="sm"
                  :aria-label="t('backups.editDestinationAria', { name: dest.name })"
                  @click="openEditDestination(dest)"
                  >{{ t('jsonEditor.edit') }}</UiButton
                >
                <UiButton
                  size="sm"
                  class="danger"
                  :disabled="action.pending.value"
                  :aria-label="t('backups.removeDestinationAria', { name: dest.name })"
                  @click="removeTarget = dest"
                  >{{ t('jsonEditor.remove') }}</UiButton
                >
              </td>
            </tr>
          </tbody>
        </table>
        <p
          v-else-if="!showDestForm && !destPending && !destFetchError && destData"
          class="pnl-empty"
        >
          {{ t('backups.noDestinations') }}
        </p>
      </section>
      <UiDialog
        :open="removeTarget"
        :label="t('backups.removeDestination')"
        width="440px"
        alert
        @close="closeRemoveDestination"
      >
        <template #title>{{
          t('backups.removeDestinationTitle', { name: removeTarget?.name ?? '' })
        }}</template>
        <div class="dlg-body">
          <p class="muted" style="font-size: 13px; margin: 0">
            {{ t('backups.removeDestinationBody') }}
          </p>
          <div class="dlg-acts">
            <UiButton
              variant="secondary"
              :disabled="action.pending.value"
              @click="closeRemoveDestination"
              >{{ t('common.cancel') }}</UiButton
            >
            <UiButton
              variant="primary"
              style="background: var(--err)"
              :disabled="action.pending.value"
              @click="removeDestination(removeTarget!)"
              >{{
                action.pending.value ? t('backups.removing') : t('backups.removeDestination')
              }}</UiButton
            >
          </div>
        </div>
      </UiDialog>
    </template>
    <template v-else>
      <BackupSystemSettings />
      <UiBanner v-if="triggerError" tone="err" icon="warn">{{ triggerError }}</UiBanner>

      <section
        v-if="latestUnencrypted"
        class="card backup-plaintext-warning"
        role="alert"
        style="padding: 14px 18px; border-color: var(--err)"
      >
        <div style="font-weight: 600; color: var(--err); font-size: 13.5px">
          {{ t('backups.notEncryptedTitle') }}
        </div>
        <p class="muted" style="margin: 4px 0 0; font-size: 12.5px; max-width: 760px">
          <I18nText keypath="backups.plaintextWarning">
            <template #secrets><span class="mono">PLANE_SECRETS_KEY</span></template>
            <template #ageKeygen><span class="mono">age-keygen</span></template>
            <template #recipient
              ><span class="mono">OPENFLARE_BACKUP_AGE_RECIPIENTS</span></template
            >
            <template #restoreScript
              ><span class="mono">scripts/restore.sh --identity</span></template
            >
          </I18nText>
        </p>
      </section>
      <section
        v-else-if="retainedUnencrypted > 0"
        class="card"
        role="status"
        style="padding: 12px 18px; border-color: var(--warn)"
      >
        <p class="muted" style="margin: 0; font-size: 12.5px; max-width: 760px">
          {{
            t(
              retainedUnencrypted === 1
                ? 'backups.retainedPlaintextOne'
                : 'backups.retainedPlaintextMany',
              { count: retainedUnencrypted }
            )
          }}
        </p>
      </section>

      <section class="card" style="padding: 0">
        <table class="tbl">
          <thead>
            <tr>
              <th>{{ t('workerContainerClass.created') }}</th>
              <th>{{ t('ops.kind') }}</th>
              <th>{{ t('common.status') }}</th>
              <th>{{ t('backups.size') }}</th>
              <th>{{ t('ops.error') }}</th>
              <th style="text-align: right"></th>
            </tr>
          </thead>
          <tbody>
            <UiSkeletonRows v-if="pending && !data" :cols="6" />
            <tr v-else-if="error">
              <td colspan="6" style="padding: 18px; color: var(--err)">
                <span role="alert">{{ error.message }}</span>
                <UiButton
                  variant="secondary"
                  size="sm"
                  style="margin-left: 10px"
                  :disabled="pending"
                  @click="refresh()"
                  >{{ t('common.retry') }}</UiButton
                >
              </td>
            </tr>
            <tr v-else-if="backups.length === 0">
              <td colspan="6" class="muted" style="padding: 18px">
                {{ t('backups.empty') }}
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
                  :title="
                    job.encrypted ? t('backups.ageEncryptedArchive') : t('backups.plaintextArchive')
                  "
                >
                  {{ job.encrypted ? t('backups.encrypted') : t('backups.notEncrypted') }}
                </div>
                <div
                  v-if="job.artifactSha256"
                  class="sm mono"
                  style="display: flex; align-items: center; gap: 3px"
                  :title="t('backups.restoreSha', { sha: job.artifactSha256 })"
                >
                  <span>sha256 {{ job.artifactSha256.slice(0, 12) }}…</span>
                  <UiIconButton
                    icon="copy"
                    :size="11"
                    :label="t('backups.copyArtifactSha')"
                    @click="copyArtifactSha(job)"
                  />
                </div>
              </td>
              <td class="sm bk-err-cell">
                <div v-if="job.error" class="bk-err" :title="job.error" data-backup-error>
                  {{ job.error }}
                </div>
                <template v-if="uploadBadge(job)">
                  <div v-for="u in uploadBadge(job)!.entries" :key="u.destinationId" class="sm">
                    <span :style="{ color: u.status === 'done' ? 'var(--ok)' : 'var(--err)' }">
                      {{ u.status === 'done' ? '↑' : '✕' }} {{ u.name }}
                    </span>
                    <span v-if="u.error" class="muted" :title="u.error">
                      — {{ t('backups.uploadFailed') }}</span
                    >
                  </div>
                </template>
              </td>
              <td style="text-align: right">
                <UiButton
                  v-if="job.status === 'done' && job.artifactFile"
                  size="sm"
                  :loading="downloadingId === job.id"
                  :disabled="downloadingId !== null"
                  @click="download(job)"
                  ><UiIcon name="download" :size="12" />{{ t('backups.download') }}</UiButton
                >
                <span v-else class="muted" style="font-size: 12.5px">—</span>
              </td>
            </tr>
          </tbody>
        </table>
      </section>
    </template>
  </div>
</template>

<style scoped>
.bk-err-cell {
  max-width: 320px;
  white-space: normal;
}
.bk-err {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 3;
  overflow: hidden;
  color: var(--err);
  overflow-wrap: anywhere;
}
.st-toggle {
  padding: 0;
  border: 0;
  background: none;
  cursor: pointer;
}
.st-toggle .st {
  font-size: 12.5px;
}
</style>
