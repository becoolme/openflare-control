<script setup lang="ts">
/** Extension lifecycle management: list installed and registered extensions
 *  side by side, and drive the updater's install/upgrade/remove jobs. */
import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue'
import ConfirmDeleteDialog from '~/components/ConfirmDeleteDialog.vue'
import {
  apiExtensionJob,
  apiExtensionRegistry,
  apiInstalledExtensions,
  apiInstallExtension,
  apiRemoveExtension,
  apiUpgradeExtension,
  type ExtensionInstallInput,
  type ExtensionOperationJob,
  type InstalledExtension,
  type RegisteredExtension,
} from '~/composables/useExtensionAdminApi'
import { useAction } from '~/composables/useAction'
import { useI18n } from '~/composables/useI18n'
import { formatDate } from '~/utils/format'

definePageMeta({
  nav: 'Extensions',
  crumbs: () => [{ label: 'extensions' }],
})

const EXTENSION_ID = /^[a-z][a-z0-9-]{0,47}$/
const SCOPE = /^(?:\*|[a-z0-9][a-z0-9-]*:(?:read|write))$/
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/
const DIGEST_IMAGE = /^[A-Za-z0-9][A-Za-z0-9._\-/:]*@sha256:[0-9a-f]{64}$/
const REGISTRY_SERVER = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/

const { t } = useI18n()
const installAction = useAction()
const upgradeAction = useAction()
const removeAction = useAction()

const registry = ref<RegisteredExtension[]>([])
const installed = ref<InstalledExtension[]>([])
const job = ref<ExtensionOperationJob | null>(null)
const loading = ref(true)
const loaded = ref(false)
const registryError = ref<unknown>(null)
const updaterError = ref<unknown>(null)
const pollFailed = ref(false)

const STATUS_KEYS: Record<RegisteredExtension['status'], string> = {
  healthy: 'extensionsAdmin.status.healthy',
  degraded: 'extensionsAdmin.status.degraded',
  unhealthy: 'extensionsAdmin.status.unhealthy',
  offline: 'extensionsAdmin.status.offline',
}
const STATUS_TONES: Record<RegisteredExtension['status'], 'ok' | 'warn' | 'err' | 'neu'> = {
  healthy: 'ok',
  degraded: 'warn',
  unhealthy: 'err',
  offline: 'neu',
}
const JOB_STATUS_KEYS: Record<string, string> = {
  QUEUED: 'extensionsAdmin.jobStatus.queued',
  RUNNING: 'extensionsAdmin.jobStatus.running',
  SUCCEEDED: 'extensionsAdmin.jobStatus.succeeded',
  FAILED: 'extensionsAdmin.jobStatus.failed',
  INTERRUPTED: 'extensionsAdmin.jobStatus.interrupted',
}
const JOB_ACTION_KEYS: Record<string, string> = {
  install: 'extensionsAdmin.jobKind.install',
  upgrade: 'extensionsAdmin.jobKind.upgrade',
  remove: 'extensionsAdmin.jobKind.remove',
}

interface ExtensionRow {
  id: string
  registration: RegisteredExtension | null
  install: InstalledExtension | null
}

const rows = computed<ExtensionRow[]>(() => {
  const ids = new Set([
    ...registry.value.map((entry) => entry.id),
    ...installed.value.map((entry) => entry.id),
  ])
  return [...ids]
    .sort((a, b) => a.localeCompare(b))
    .map((id) => ({
      id,
      registration: registry.value.find((entry) => entry.id === id) ?? null,
      install: installed.value.find((entry) => entry.id === id) ?? null,
    }))
})

const updaterAvailable = computed(() => updaterError.value === null)
const registryAvailable = computed(() => registryError.value === null)
const jobActive = computed(() => job.value?.status === 'QUEUED' || job.value?.status === 'RUNNING')
const jobStatusLabel = (status: string) =>
  JOB_STATUS_KEYS[status] ? t(JOB_STATUS_KEYS[status]) : status
const jobActionLabel = (action?: string) =>
  action && JOB_ACTION_KEYS[action] ? t(JOB_ACTION_KEYS[action]) : (action ?? '')
const jobTone = computed(() => {
  if (jobActive.value) return 'info' as const
  if (job.value?.status === 'SUCCEEDED') return 'ok' as const
  return 'err' as const
})
const jobProgress = computed(() => {
  const current = job.value
  if (!current) return 0
  if (current.status === 'SUCCEEDED') return 100
  if (current.status === 'FAILED' || current.status === 'INTERRUPTED') return 100
  switch (current.step) {
    case 'preflight':
      return 10
    case 'registry-auth':
      return 20
    case 'pull':
      return 35
    case 'credential':
      return 50
    case 'override':
      return 65
    case 'start':
      return 75
    case 'stop':
      return 40
    case 'register':
      return 85
    case 'deregister':
      return 70
    default:
      return 5
  }
})

const installOpen = ref(false)
const installForm = reactive({
  id: '',
  image: '',
  scopes: '',
  env: '',
  registryUsername: '',
  registryPassword: '',
  registryServer: '',
})
const installErrors = reactive({
  id: '',
  image: '',
  scopes: '',
  env: '',
  registry: '',
})

const upgradeOpen = ref(false)
const upgradeTarget = ref<string>('')
const upgradeImage = ref('')
const upgradeError = ref('')
const upgradeRegistry = reactive({ username: '', password: '', server: '' })
const upgradeRegistryError = ref('')

const removeOpen = ref(false)
const removeTarget = ref<string>('')
const removePurge = ref(false)

function extensionStateKey(row: ExtensionRow): string {
  if (!updaterAvailable.value) return 'extensionsAdmin.state.unknown'
  if (!registryAvailable.value) {
    return row.install
      ? 'extensionsAdmin.state.installedRegistrationUnknown'
      : 'extensionsAdmin.state.unknown'
  }
  if (row.install && !row.registration) return 'extensionsAdmin.state.installedUnregistered'
  if (!row.install && row.registration) return 'extensionsAdmin.state.registeredUninstalled'
  if (row.registration) return STATUS_KEYS[row.registration.status]
  return 'extensionsAdmin.state.unknown'
}

function extensionStateTone(row: ExtensionRow): 'ok' | 'warn' | 'err' | 'neu' {
  if (!updaterAvailable.value || !registryAvailable.value) return 'neu'
  if (row.install && !row.registration) return 'warn'
  if (!row.install && row.registration) return 'warn'
  if (row.registration) return STATUS_TONES[row.registration.status]
  return 'neu'
}

function statusLabel(status: string): string {
  const key = STATUS_KEYS[status as RegisteredExtension['status']]
  return key ? t(key) : status
}

function applyInstalledResult(result: {
  extensions: InstalledExtension[]
  job: ExtensionOperationJob | null
}) {
  installed.value = Array.isArray(result.extensions) ? result.extensions : []
  updaterError.value = null
  if (result.job && (!job.value || result.job.createdAt >= job.value.createdAt)) {
    job.value = result.job
    if (result.job.status === 'QUEUED' || result.job.status === 'RUNNING') {
      void pollJob(result.job.id)
    }
  }
}

async function refresh() {
  if (!loaded.value) loading.value = true
  const [registryResult, installedResult] = await Promise.allSettled([
    apiExtensionRegistry(),
    apiInstalledExtensions(),
  ])
  if (registryResult.status === 'fulfilled') {
    registry.value = Array.isArray(registryResult.value.extensions)
      ? registryResult.value.extensions
      : []
    registryError.value = null
  } else {
    registryError.value = registryResult.reason
  }
  if (installedResult.status === 'fulfilled') {
    applyInstalledResult(installedResult.value)
  } else {
    updaterError.value = installedResult.reason
  }
  loaded.value = true
  loading.value = false
}

let pollTimer: ReturnType<typeof setTimeout> | null = null
let pollingJobId: string | null = null
let disposed = false
let inFlight = false
let queuedPoll = false
const isHidden = () => typeof document !== 'undefined' && document.hidden

function stopPolling() {
  if (pollTimer) clearTimeout(pollTimer)
  pollTimer = null
  pollingJobId = null
}
function schedulePoll() {
  if (disposed || !pollingJobId) return
  if (pollTimer) clearTimeout(pollTimer)
  pollTimer = setTimeout(() => {
    pollTimer = null
    if (!pollingJobId || isHidden()) return
    void pollJob(pollingJobId)
  }, 1500)
}
async function pollJob(jobId: string) {
  if (pollingJobId !== jobId) {
    if (pollTimer) clearTimeout(pollTimer)
    pollTimer = null
    pollingJobId = jobId
  }
  if (disposed) return
  if (inFlight) {
    queuedPoll = true
    return
  }
  inFlight = true
  try {
    const found = await apiExtensionJob(jobId)
    if (pollingJobId !== jobId) return
    pollFailed.value = false
    job.value = found.job
    if (found.job.status === 'QUEUED' || found.job.status === 'RUNNING') {
      schedulePoll()
    } else {
      stopPolling()
      await refresh()
    }
  } catch {
    if (pollingJobId !== jobId) return
    pollFailed.value = true
    schedulePoll()
  } finally {
    inFlight = false
    if (queuedPoll) {
      queuedPoll = false
      if (pollingJobId) schedulePoll()
    }
  }
}
function onVisibilityChange() {
  if (!disposed && !isHidden() && pollingJobId && !inFlight) void pollJob(pollingJobId)
}

function resetInstallForm(id = '') {
  installForm.id = id
  installForm.image = ''
  installForm.scopes = ''
  installForm.env = ''
  installForm.registryUsername = ''
  installForm.registryPassword = ''
  installForm.registryServer = ''
  installErrors.id = ''
  installErrors.image = ''
  installErrors.scopes = ''
  installErrors.env = ''
  installErrors.registry = ''
  installAction.error.value = null
}

interface RegistryAuthInput {
  username: string
  password: string
  server?: string
}

function buildRegistryAuth(
  username: string,
  password: string,
  server: string
): { auth?: RegistryAuthInput; invalid: boolean } {
  const user = username.trim()
  const host = server.trim()
  if (!user && !password && !host) return { invalid: false }
  if (!user || !password || /[\r\n]/.test(user)) return { invalid: true }
  if (host && (!REGISTRY_SERVER.test(host) || host.includes('..'))) return { invalid: true }
  return {
    auth: { username: user, password, ...(host ? { server: host } : {}) },
    invalid: false,
  }
}

/** Credentials can be issued before an extension registers, when no row links to
 *  its page yet, so the operator names the extension here. */
const credentialOpen = ref(false)
const credentialId = ref('')
const credentialError = ref('')
function openCredential() {
  credentialId.value = ''
  credentialError.value = ''
  credentialOpen.value = true
}
async function submitCredential() {
  const id = credentialId.value.trim()
  credentialError.value = EXTENSION_ID.test(id) ? '' : t('extensionsAdmin.invalidId')
  if (credentialError.value) return
  credentialOpen.value = false
  await navigateTo(`/extensions/${encodeURIComponent(id)}`)
}

function openInstall(id = '') {
  resetInstallForm(id)
  installOpen.value = true
}

function openUpgrade(id: string, image: string) {
  upgradeTarget.value = id
  upgradeImage.value = image
  upgradeError.value = ''
  upgradeRegistry.username = ''
  upgradeRegistry.password = ''
  upgradeRegistry.server = ''
  upgradeRegistryError.value = ''
  upgradeAction.error.value = null
  upgradeOpen.value = true
}

function openRemove(id: string) {
  removeTarget.value = id
  removePurge.value = false
  removeAction.error.value = null
  removeOpen.value = true
}

function parseScopes(raw: string): string[] | null {
  const parts = raw
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
  if (parts.length === 0) return null
  const unique = [...new Set(parts)]
  return unique.every((scope) => SCOPE.test(scope)) ? unique : null
}

function parseEnv(raw: string): Record<string, string> | null {
  const env: Record<string, string> = {}
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const equals = trimmed.indexOf('=')
    if (equals <= 0) return null
    const key = trimmed.slice(0, equals).trim()
    const value = trimmed.slice(equals + 1)
    if (!ENV_KEY.test(key) || value.length > 4096) return null
    env[key] = value
  }
  return env
}

async function submitInstall() {
  installErrors.id = ''
  installErrors.image = ''
  installErrors.scopes = ''
  installErrors.env = ''
  installErrors.registry = ''
  const id = installForm.id.trim()
  const image = installForm.image.trim()
  const scopes = parseScopes(installForm.scopes)
  const env = parseEnv(installForm.env)
  const registry = buildRegistryAuth(
    installForm.registryUsername,
    installForm.registryPassword,
    installForm.registryServer
  )
  if (!EXTENSION_ID.test(id) || id.endsWith('-')) installErrors.id = t('extensionsAdmin.invalidId')
  if (!DIGEST_IMAGE.test(image)) installErrors.image = t('extensionsAdmin.invalidImage')
  if (!scopes) installErrors.scopes = t('extensionsAdmin.invalidScopes')
  if (!env) installErrors.env = t('extensionsAdmin.invalidEnv')
  if (registry.invalid) installErrors.registry = t('extensionsAdmin.invalidRegistry')
  if (
    installErrors.id ||
    installErrors.image ||
    installErrors.scopes ||
    installErrors.env ||
    installErrors.registry
  )
    return
  const input: ExtensionInstallInput = {
    id,
    image,
    scopes: scopes!,
    ...(env && Object.keys(env).length ? { env } : {}),
    ...(registry.auth ? { registryAuth: registry.auth } : {}),
  }
  const result = await installAction.run(() => apiInstallExtension(input), {
    success: t('extensionsAdmin.installStarted'),
  })
  if (!result) return
  installOpen.value = false
  job.value = result.job
  void pollJob(result.job.id)
}

async function submitUpgrade() {
  upgradeError.value = ''
  upgradeRegistryError.value = ''
  const image = upgradeImage.value.trim()
  if (!DIGEST_IMAGE.test(image)) {
    upgradeError.value = t('extensionsAdmin.invalidImage')
  }
  const registry = buildRegistryAuth(
    upgradeRegistry.username,
    upgradeRegistry.password,
    upgradeRegistry.server
  )
  if (registry.invalid) upgradeRegistryError.value = t('extensionsAdmin.invalidRegistry')
  if (upgradeError.value || upgradeRegistryError.value) return
  const result = await upgradeAction.run(
    () =>
      apiUpgradeExtension({
        id: upgradeTarget.value,
        image,
        ...(registry.auth ? { registryAuth: registry.auth } : {}),
      }),
    { success: t('extensionsAdmin.upgradeStarted') }
  )
  if (!result) return
  upgradeOpen.value = false
  job.value = result.job
  void pollJob(result.job.id)
}

async function submitRemove() {
  const id = removeTarget.value
  const result = await removeAction.run(() => apiRemoveExtension(id, removePurge.value), {
    success: t('extensionsAdmin.removeStarted'),
  })
  if (!result) return
  removeOpen.value = false
  job.value = result.job
  void pollJob(result.job.id)
}

onMounted(() => {
  if (typeof document !== 'undefined')
    document.addEventListener('visibilitychange', onVisibilityChange)
  void refresh()
})
onBeforeUnmount(() => {
  disposed = true
  stopPolling()
  if (typeof document !== 'undefined')
    document.removeEventListener('visibilitychange', onVisibilityChange)
})
</script>

<template>
  <div class="wrap page">
    <header class="page-head">
      <div>
        <h1>{{ t('extensionsAdmin.title') }}</h1>
        <p class="page-sub">{{ t('extensionsAdmin.subtitle') }}</p>
      </div>
      <div class="head-acts">
        <UiButton data-test="extension-credential-open" @click="openCredential">
          {{ t('extensionsAdmin.manageCredentials') }}
        </UiButton>
        <UiButton
          variant="primary"
          :disabled="!updaterAvailable || loading"
          :loading="installAction.pending.value"
          data-test="extension-install-open"
          @click="openInstall()"
        >
          {{ t('extensionsAdmin.install') }}
        </UiButton>
      </div>
    </header>

    <UiErrorState v-if="registryError" :error="registryError" :retry="refresh" />
    <UiBanner v-if="updaterError" tone="warn" icon="warn">
      {{ t('extensionsAdmin.updaterUnavailable') }}
    </UiBanner>

    <section v-if="job" class="card panel" data-test="extension-last-job">
      <div class="job-head">
        <div class="job-title">
          <strong>{{ t('extensionsAdmin.lastOperation') }}</strong>
          <UiBadge :tone="jobTone" dot>{{ jobStatusLabel(job.status) }}</UiBadge>
          <span class="muted">
            {{
              t('extensionsAdmin.jobSummary', {
                action: jobActionLabel(job.extension?.action),
                id: job.extension?.id ?? job.targetVersion,
              })
            }}
          </span>
        </div>
        <span class="muted mono">{{ job.id }}</span>
      </div>
      <div class="progress" :aria-label="t('extensionsAdmin.progress')">
        <i :style="{ width: `${jobProgress}%` }"></i>
      </div>
      <p class="muted step-line">
        {{ t('extensionsAdmin.jobStep', { step: job.step }) }}
      </p>
      <p v-if="job.error" role="alert" class="error-text" data-test="extension-job-error">
        {{ job.error }}
      </p>
      <UiBanner v-if="pollFailed" tone="info" icon="redo">
        {{ t('extensionsAdmin.reconnecting') }}
      </UiBanner>
      <details v-if="job.log?.length" class="job-log">
        <summary>{{ t('extensionsAdmin.showLog') }}</summary>
        <pre>{{ job.log.join('\n') }}</pre>
      </details>
    </section>

    <section class="card table-card">
      <div class="table-scroll">
        <table class="tbl">
          <thead>
            <tr>
              <th>{{ t('extensionsAdmin.col.extension') }}</th>
              <th>{{ t('extensionsAdmin.col.registration') }}</th>
              <th>{{ t('extensionsAdmin.col.install') }}</th>
              <th>{{ t('extensionsAdmin.col.actions') }}</th>
            </tr>
          </thead>
          <tbody>
            <UiSkeletonRows v-if="loading" :cols="4" :label="t('extensionsAdmin.loading')" />
            <tr v-else-if="rows.length === 0">
              <td colspan="4" class="muted empty-cell">
                {{
                  registryAvailable && updaterAvailable
                    ? t('extensionsAdmin.empty')
                    : t('extensionsAdmin.sourcesUnavailable')
                }}
              </td>
            </tr>
            <tr v-for="row in rows" v-else :key="row.id" :data-extension="row.id">
              <td>
                <div class="ext-id">
                  <strong class="mono">{{ row.id }}</strong>
                  <UiBadge :tone="extensionStateTone(row)" dot>
                    {{ t(extensionStateKey(row)) }}
                  </UiBadge>
                </div>
                <div v-if="row.registration" class="meta">
                  {{ row.registration.displayName }}
                </div>
                <div v-if="row.registration" class="meta">
                  {{ t('extensionsAdmin.version', { version: row.registration.version }) }}
                </div>
              </td>
              <td>
                <template v-if="row.registration">
                  <div class="meta-line">
                    <UiBadge :tone="STATUS_TONES[row.registration.status]" dot>
                      {{ statusLabel(row.registration.status) }}
                    </UiBadge>
                  </div>
                  <div v-if="row.registration.statusReason" class="meta">
                    {{ row.registration.statusReason }}
                  </div>
                  <div class="meta">
                    {{
                      row.registration.lastSeenAt
                        ? t('extensionsAdmin.lastSeen', {
                            when: formatDate(row.registration.lastSeenAt),
                          })
                        : t('extensionsAdmin.lastSeenNever')
                    }}
                  </div>
                  <div class="meta mono">
                    {{
                      row.registration.identityKeyId
                        ? t('extensionsAdmin.identityKey', {
                            id: row.registration.identityKeyId,
                          })
                        : t('extensionsAdmin.identityKeyNone')
                    }}
                  </div>
                </template>
                <span v-else class="muted">
                  {{
                    registryAvailable
                      ? t('extensionsAdmin.notRegistered')
                      : t('extensionsAdmin.state.unknown')
                  }}
                </span>
              </td>
              <td>
                <template v-if="row.install">
                  <div class="meta">
                    {{ t('extensionsAdmin.installedVersionLabel') }}
                    <span class="mono">{{ row.install.version ?? '—' }}</span>
                  </div>
                  <div class="meta mono digest" :title="row.install.image">{{
                    row.install.image
                  }}</div>
                  <div class="meta">
                    {{ t('extensionsAdmin.scopesLabel') }}
                    <span class="mono">{{ row.install.scopes.join(', ') }}</span>
                  </div>
                  <div v-if="row.install.updatedAt" class="meta">
                    {{ t('extensionsAdmin.updated', { when: formatDate(row.install.updatedAt) }) }}
                  </div>
                </template>
                <span v-else-if="updaterAvailable" class="muted">
                  {{ t('extensionsAdmin.notInstalled') }}
                </span>
                <span v-else class="muted">{{ t('extensionsAdmin.state.unknown') }}</span>
              </td>
              <td class="actions-cell">
                <template v-if="updaterAvailable">
                  <UiButton
                    v-if="row.install"
                    size="sm"
                    :disabled="jobActive"
                    :data-test="`extension-upgrade-${row.id}`"
                    @click="openUpgrade(row.id, row.install.image)"
                  >
                    {{ t('extensionsAdmin.upgrade') }}
                  </UiButton>
                  <UiButton
                    v-else
                    size="sm"
                    :disabled="jobActive || loading"
                    :data-test="`extension-install-${row.id}`"
                    @click="openInstall(row.id)"
                  >
                    {{ t('extensionsAdmin.install') }}
                  </UiButton>
                  <UiButton
                    v-if="row.install"
                    size="sm"
                    variant="danger"
                    :disabled="jobActive"
                    :data-test="`extension-remove-${row.id}`"
                    @click="openRemove(row.id)"
                  >
                    {{ t('extensionsAdmin.remove') }}
                  </UiButton>
                </template>
                <UiButton
                  v-if="row.registration || row.install"
                  size="sm"
                  :to="`/extensions/${encodeURIComponent(row.id)}`"
                >
                  {{ t('extensionsAdmin.configure') }}
                </UiButton>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <UiDialog
      :open="credentialOpen"
      :title="t('extensionsAdmin.manageCredentials')"
      width="min(440px, 100%)"
      @close="credentialOpen = false"
    >
      <form class="dlg-body" novalidate @submit.prevent="submitCredential">
        <UiField
          :label="t('extensionsAdmin.id')"
          :hint="t('extensionsAdmin.manageCredentialsHint')"
          :error="credentialError"
        >
          <input
            v-model="credentialId"
            class="inp mono"
            name="extension-credential-id"
            autocomplete="off"
            spellcheck="false"
            autofocus
            :placeholder="t('extensionsAdmin.idPlaceholder')"
            @input="credentialError = ''"
          />
        </UiField>
        <div class="dlg-acts">
          <UiButton variant="secondary" type="button" @click="credentialOpen = false">{{
            t('common.cancel')
          }}</UiButton>
          <UiButton variant="primary" type="submit">{{ t('setup.continue') }}</UiButton>
        </div>
      </form>
    </UiDialog>

    <UiDialog
      :open="installOpen"
      :title="t('extensionsAdmin.installTitle')"
      width="min(560px, 100%)"
      @close="installAction.pending.value || (installOpen = false)"
    >
      <form class="dlg-body form" @submit.prevent="submitInstall">
        <UiField
          for="ext-id"
          :label="t('extensionsAdmin.id')"
          :error="installErrors.id"
          v-slot="{ id, describedBy }"
        >
          <UiInputBox :invalid="Boolean(installErrors.id)">
            <input
              :id="id"
              :aria-describedby="describedBy"
              v-model="installForm.id"
              name="extension-id"
              type="text"
              autocomplete="off"
              spellcheck="false"
              autofocus
              :placeholder="t('extensionsAdmin.idPlaceholder')"
            />
          </UiInputBox>
        </UiField>
        <UiField
          for="ext-image"
          :label="t('extensionsAdmin.image')"
          :hint="t('extensionsAdmin.imageHint')"
          :error="installErrors.image"
          v-slot="{ id, describedBy }"
        >
          <UiInputBox :invalid="Boolean(installErrors.image)">
            <input
              :id="id"
              :aria-describedby="describedBy"
              v-model="installForm.image"
              name="extension-image"
              type="text"
              autocomplete="off"
              spellcheck="false"
              class="mono"
              :placeholder="t('extensionsAdmin.imagePlaceholder')"
            />
          </UiInputBox>
        </UiField>
        <UiField
          for="ext-scopes"
          :label="t('extensionsAdmin.scopes')"
          :error="installErrors.scopes"
          v-slot="{ id, describedBy }"
        >
          <UiInputBox :invalid="Boolean(installErrors.scopes)">
            <input
              :id="id"
              :aria-describedby="describedBy"
              v-model="installForm.scopes"
              name="extension-scopes"
              type="text"
              autocomplete="off"
              spellcheck="false"
              class="mono"
              :placeholder="t('extensionsAdmin.scopesPlaceholder')"
            />
          </UiInputBox>
        </UiField>
        <UiField
          for="ext-env"
          :label="t('extensionsAdmin.env')"
          :hint="t('extensionsAdmin.envHint')"
          :error="installErrors.env"
          v-slot="{ id, describedBy }"
        >
          <!-- A bare textarea.inp: UiInputBox is a one-line, fixed-height box. -->
          <textarea
            :id="id"
            :aria-describedby="describedBy"
            :aria-invalid="installErrors.env ? 'true' : undefined"
            v-model="installForm.env"
            name="extension-env"
            rows="3"
            spellcheck="false"
            class="inp mono"
            :placeholder="t('extensionsAdmin.envPlaceholder')"
          />
        </UiField>
        <details class="registry-auth">
          <summary>{{ t('extensionsAdmin.registryAuth') }}</summary>
          <p class="hint">{{ t('extensionsAdmin.registryHint') }}</p>
          <UiField
            for="ext-registry-username"
            :label="t('extensionsAdmin.registryUsername')"
            v-slot="{ id, describedBy }"
          >
            <UiInputBox :invalid="Boolean(installErrors.registry)">
              <input
                :id="id"
                :aria-describedby="describedBy"
                v-model="installForm.registryUsername"
                name="extension-registry-username"
                type="text"
                autocomplete="off"
                spellcheck="false"
                class="mono"
              />
            </UiInputBox>
          </UiField>
          <UiField
            for="ext-registry-password"
            :label="t('extensionsAdmin.registryPassword')"
            v-slot="{ id, describedBy }"
          >
            <UiInputBox :invalid="Boolean(installErrors.registry)">
              <input
                :id="id"
                :aria-describedby="describedBy"
                v-model="installForm.registryPassword"
                name="extension-registry-password"
                type="password"
                autocomplete="new-password"
                class="mono"
              />
            </UiInputBox>
          </UiField>
          <UiField
            for="ext-registry-server"
            :label="t('extensionsAdmin.registryServer')"
            v-slot="{ id, describedBy }"
          >
            <UiInputBox :invalid="Boolean(installErrors.registry)">
              <input
                :id="id"
                :aria-describedby="describedBy"
                v-model="installForm.registryServer"
                name="extension-registry-server"
                type="text"
                autocomplete="off"
                spellcheck="false"
                class="mono"
                :placeholder="t('extensionsAdmin.registryServerPlaceholder')"
              />
            </UiInputBox>
          </UiField>
          <span v-if="installErrors.registry" class="field-error" role="alert">{{
            installErrors.registry
          }}</span>
        </details>
        <UiErrorState v-if="installAction.error.value" :error="installAction.error.value" inline />
        <div class="dlg-acts">
          <UiButton
            variant="secondary"
            type="button"
            :disabled="installAction.pending.value"
            @click="installOpen = false"
          >
            {{ t('common.cancel') }}
          </UiButton>
          <UiButton
            variant="primary"
            type="submit"
            :loading="installAction.pending.value"
            data-test="extension-install-submit"
          >
            {{ t('extensionsAdmin.install') }}
          </UiButton>
        </div>
      </form>
    </UiDialog>

    <UiDialog
      :open="upgradeOpen"
      :title="t('extensionsAdmin.upgradeTitle', { id: upgradeTarget })"
      width="min(520px, 100%)"
      @close="upgradeAction.pending.value || (upgradeOpen = false)"
    >
      <form class="dlg-body form" @submit.prevent="submitUpgrade">
        <UiField
          for="ext-upgrade-image"
          :label="t('extensionsAdmin.image')"
          :hint="t('extensionsAdmin.imageHint')"
          :error="upgradeError"
          v-slot="{ id, describedBy }"
        >
          <UiInputBox :invalid="Boolean(upgradeError)">
            <input
              :id="id"
              :aria-describedby="describedBy"
              v-model="upgradeImage"
              name="extension-upgrade-image"
              type="text"
              autocomplete="off"
              spellcheck="false"
              class="mono"
              autofocus
              :placeholder="t('extensionsAdmin.imagePlaceholder')"
            />
          </UiInputBox>
        </UiField>
        <details class="registry-auth">
          <summary>{{ t('extensionsAdmin.registryAuth') }}</summary>
          <p class="hint">{{ t('extensionsAdmin.registryHint') }}</p>
          <UiField
            for="ext-upgrade-registry-username"
            :label="t('extensionsAdmin.registryUsername')"
            v-slot="{ id, describedBy }"
          >
            <UiInputBox :invalid="Boolean(upgradeRegistryError)">
              <input
                :id="id"
                :aria-describedby="describedBy"
                v-model="upgradeRegistry.username"
                name="extension-upgrade-registry-username"
                type="text"
                autocomplete="off"
                spellcheck="false"
                class="mono"
              />
            </UiInputBox>
          </UiField>
          <UiField
            for="ext-upgrade-registry-password"
            :label="t('extensionsAdmin.registryPassword')"
            v-slot="{ id, describedBy }"
          >
            <UiInputBox :invalid="Boolean(upgradeRegistryError)">
              <input
                :id="id"
                :aria-describedby="describedBy"
                v-model="upgradeRegistry.password"
                name="extension-upgrade-registry-password"
                type="password"
                autocomplete="new-password"
                class="mono"
              />
            </UiInputBox>
          </UiField>
          <UiField
            for="ext-upgrade-registry-server"
            :label="t('extensionsAdmin.registryServer')"
            v-slot="{ id, describedBy }"
          >
            <UiInputBox :invalid="Boolean(upgradeRegistryError)">
              <input
                :id="id"
                :aria-describedby="describedBy"
                v-model="upgradeRegistry.server"
                name="extension-upgrade-registry-server"
                type="text"
                autocomplete="off"
                spellcheck="false"
                class="mono"
                :placeholder="t('extensionsAdmin.registryServerPlaceholder')"
              />
            </UiInputBox>
          </UiField>
          <span v-if="upgradeRegistryError" class="field-error" role="alert">{{
            upgradeRegistryError
          }}</span>
        </details>
        <UiErrorState v-if="upgradeAction.error.value" :error="upgradeAction.error.value" inline />
        <div class="dlg-acts">
          <UiButton
            variant="secondary"
            type="button"
            :disabled="upgradeAction.pending.value"
            @click="upgradeOpen = false"
          >
            {{ t('common.cancel') }}
          </UiButton>
          <UiButton
            variant="primary"
            type="submit"
            :loading="upgradeAction.pending.value"
            data-test="extension-upgrade-submit"
          >
            {{ t('extensionsAdmin.upgrade') }}
          </UiButton>
        </div>
      </form>
    </UiDialog>

    <ConfirmDeleteDialog
      :open="removeOpen"
      :name="removeTarget"
      :title="t('extensionsAdmin.removeTitle', { id: removeTarget })"
      :body="t('extensionsAdmin.removeBody')"
      :confirm-label="t('extensionsAdmin.remove')"
      :deleting-label="t('extensionsAdmin.removing')"
      :pending="removeAction.pending.value"
      :error="removeAction.error.value"
      @close="removeOpen = false"
      @confirm="submitRemove"
    >
      <label class="purge-option">
        <input v-model="removePurge" type="checkbox" :disabled="removeAction.pending.value" />
        <span>{{ t('extensionsAdmin.purge') }}</span>
      </label>
    </ConfirmDeleteDialog>
  </div>
</template>

<style scoped>
/* Same page title as the other console pages (e.g. Workers). */
.page-head h1 {
  margin: 0;
  font-size: 26px;
  font-weight: 600;
  letter-spacing: -0.03em;
}
.page-sub {
  margin: 6px 0 0;
  color: var(--t3);
  font-size: 13.5px;
}
.page {
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.head-acts {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.page-head {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
}
.panel {
  padding: 16px 18px;
  display: grid;
  gap: 10px;
}
.job-head {
  display: flex;
  justify-content: space-between;
  gap: 12px;
  align-items: center;
  flex-wrap: wrap;
}
.job-title {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.progress {
  height: 6px;
  border-radius: 999px;
  background: var(--s2);
  overflow: hidden;
}
.progress i {
  display: block;
  height: 100%;
  background: var(--accent);
  transition: width 0.2s ease;
}
.step-line {
  margin: 0;
  font-size: 12.5px;
}
.error-text {
  margin: 0;
  color: var(--err);
  font-size: 13px;
  white-space: pre-wrap;
}
.job-log summary {
  cursor: pointer;
  font-size: 12.5px;
  color: var(--t2);
}
.job-log pre {
  margin: 8px 0 0;
  padding: 10px;
  background: var(--s2);
  border-radius: 8px;
  font-size: 12px;
  max-height: 220px;
  overflow: auto;
  white-space: pre-wrap;
}
.table-card {
  overflow: hidden;
}
.table-scroll {
  overflow-x: auto;
}
.tbl {
  width: 100%;
  border-collapse: collapse;
}
.tbl th,
.tbl td {
  text-align: left;
  vertical-align: top;
  padding: 12px 14px;
  border-bottom: 1px solid var(--b1);
}
.tbl th {
  font-size: 12px;
  color: var(--t3);
  font-weight: 600;
}
.empty-cell {
  text-align: center;
  padding: 24px;
}
.ext-id {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.meta {
  color: var(--t3);
  font-size: 12.5px;
  margin-top: 4px;
  word-break: break-word;
}
.meta-line {
  margin-bottom: 4px;
}
.digest {
  max-width: 320px;
  overflow-wrap: anywhere;
}
.actions-cell {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}
.form {
  display: grid;
  gap: 14px;
}
.form .inp textarea,
.form .inp input {
  width: 100%;
  border: 0;
  outline: none;
  background: transparent;
  color: var(--t1);
  font: inherit;
  resize: vertical;
}
.hint {
  color: var(--t3);
  font-size: 12.5px;
}
.field-error {
  color: var(--err);
  font-size: 12.5px;
}
.purge-option {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
}
.registry-auth {
  display: grid;
  gap: 10px;
}
.registry-auth summary {
  cursor: pointer;
  font-size: 13px;
  font-weight: 600;
  color: var(--t2);
}
.registry-auth .hint {
  margin: 0;
}
</style>
