<script setup lang="ts">
import { nextTick, reactive, ref } from 'vue'
import {
  apiConnectGitHubApp,
  apiRotateGitHubAppKey,
  apiStartGitHubAppInstall,
  apiStartGitHubAppManifest,
  type GitHubAppInfo,
} from '~/composables/useConsoleApi'
import { useAction } from '~/composables/useAction'
import { useToasts } from '~/composables/useToast'

const props = defineProps<{
  apps: GitHubAppInfo[]
  loading: boolean
  error: string | null
}>()

const emit = defineEmits<{ refresh: [] }>()

const action = useAction()
const { ok, err } = useToasts()
const dialog = ref<'create' | 'connect' | 'rotate' | null>(null)
const formError = ref<string | null>(null)

const createForm = reactive({
  ownerType: 'User' as 'User' | 'Organization',
  organization: '',
})
const connectForm = reactive({
  appId: '',
  privateKeyPem: '',
  webhookSecret: '',
  clientId: '',
  clientSecret: '',
})
const rotateForm = reactive({ appId: '', privateKeyPem: '' })
const connectErrors = reactive({ appId: '', privateKeyPem: '', webhookSecret: '' })

const activeApp = () => props.apps.find((app) => app.status === 'ACTIVE') ?? null

function clearConnectErrors() {
  connectErrors.appId = ''
  connectErrors.privateKeyPem = ''
  connectErrors.webhookSecret = ''
}

function close() {
  if (action.pending.value) return
  dialog.value = null
  formError.value = null
  clearConnectErrors()
}

function openCreate() {
  createForm.ownerType = 'User'
  createForm.organization = ''
  formError.value = null
  dialog.value = 'create'
}

function openConnect() {
  Object.assign(connectForm, {
    appId: '',
    privateKeyPem: '',
    webhookSecret: '',
    clientId: '',
    clientSecret: '',
  })
  formError.value = null
  clearConnectErrors()
  dialog.value = 'connect'
}

function openRotate(app: GitHubAppInfo | null = activeApp()) {
  if (!app) return
  rotateForm.appId = app.appId
  rotateForm.privateKeyPem = ''
  formError.value = null
  dialog.value = 'rotate'
}

async function readPem(event: Event, target: { privateKeyPem: string }) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  if (!file) return
  if (file.size > 32 * 1024) {
    const message = 'Private key files must be at most 32 KiB.'
    if (target === connectForm) connectErrors.privateKeyPem = message
    else formError.value = message
    target.privateKeyPem = ''
    return
  }
  if (target === connectForm) connectErrors.privateKeyPem = ''
  target.privateKeyPem = await file.text()
}

/** GitHub's manifest flow is a cross-site HTML form POST. The state nonce is
 *  single-use and bound to this admin session by the plane. */
async function submitCreate() {
  formError.value = null
  if (createForm.ownerType === 'Organization' && !createForm.organization.trim()) {
    formError.value = 'An organization login is required.'
    return
  }
  const target = await action.run(
    () =>
      apiStartGitHubAppManifest({
        ownerType: createForm.ownerType,
        organization:
          createForm.ownerType === 'Organization' ? createForm.organization.trim() : null,
      }),
    { silent: true }
  )
  if (!target) {
    formError.value = action.error.value
    return
  }
  const form = document.createElement('form')
  form.method = 'POST'
  form.action = target.actionUrl
  form.style.display = 'none'
  for (const [name, value] of Object.entries(target.fields)) {
    const input = document.createElement('input')
    input.type = 'hidden'
    input.name = name
    input.value = value
    form.appendChild(input)
  }
  document.body.appendChild(form)
  form.submit()
}

async function submitConnect() {
  formError.value = null
  clearConnectErrors()
  if (!/^[0-9]{1,39}$/.test(connectForm.appId.trim()))
    connectErrors.appId = 'Enter the numeric GitHub App ID.'
  if (!connectForm.privateKeyPem.includes('PRIVATE KEY'))
    connectErrors.privateKeyPem = 'Upload the GitHub App private key (.pem).'
  if (connectForm.webhookSecret.trim().length < 16)
    connectErrors.webhookSecret = 'Enter the webhook secret (at least 16 characters).'
  const firstInvalid = (['appId', 'privateKeyPem', 'webhookSecret'] as const).find(
    (field) => connectErrors[field]
  )
  if (firstInvalid) {
    await nextTick()
    document.getElementById(`github-connect-${firstInvalid}`)?.focus()
    return
  }
  const saved = await action.run(
    () =>
      apiConnectGitHubApp({
        appId: connectForm.appId.trim(),
        privateKeyPem: connectForm.privateKeyPem,
        webhookSecret: connectForm.webhookSecret.trim(),
        ...(connectForm.clientId.trim() ? { clientId: connectForm.clientId.trim() } : {}),
        ...(connectForm.clientSecret.trim()
          ? { clientSecret: connectForm.clientSecret.trim() }
          : {}),
      }),
    { success: 'GitHub App connected' }
  )
  if (saved === undefined) {
    formError.value = action.error.value
    return
  }
  close()
  emit('refresh')
}

async function submitRotate() {
  formError.value = null
  if (!rotateForm.privateKeyPem.includes('PRIVATE KEY')) {
    formError.value = 'Upload the new private key (.pem).'
    return
  }
  const saved = await action.run(
    () => apiRotateGitHubAppKey(rotateForm.appId, rotateForm.privateKeyPem),
    { success: 'GitHub App key rotated' }
  )
  if (saved === undefined) {
    formError.value = action.error.value
    return
  }
  close()
  emit('refresh')
  ok('Revoke the previous key in the GitHub App settings')
}

async function startInstall(app: GitHubAppInfo | null = activeApp()) {
  if (!app) return
  const target = await action.run(() => apiStartGitHubAppInstall(app.appId), { silent: true })
  if (!target) {
    err(action.error.value ?? 'GitHub App install could not start')
    return
  }
  window.location.assign(target.url)
}
</script>

<template>
  <section class="card" style="padding: 0">
    <div
      style="
        display: flex;
        align-items: center;
        gap: 10px;
        padding: 12px 16px;
        border-bottom: 1px solid var(--b1);
      "
    >
      <span class="sec-t" style="font-size: 14px">GitHub App</span>
      <div style="flex: 1"></div>
      <UiButton variant="secondary" size="sm" :disabled="action.pending.value" @click="openConnect">
        Connect existing
      </UiButton>
      <UiButton variant="primary" size="sm" :disabled="action.pending.value" @click="openCreate">
        Create GitHub App
      </UiButton>
    </div>

    <div v-if="loading" style="padding: 14px 16px"><UiSkeleton :lines="2" /></div>
    <div v-else-if="error" class="muted" style="padding: 14px 16px">{{ error }}</div>
    <div v-else-if="apps.length === 0" class="muted" style="padding: 14px 16px">
      No GitHub App yet. Create one through GitHub's manifest flow, or connect an existing App.
    </div>
    <div v-else style="padding: 14px 16px">
      <div v-for="app in apps" :key="app.appId" class="git-app-row">
        <div>
          <div class="nm">{{ app.slug ?? app.appId }}</div>
          <div class="sm mono">
            {{ app.appId }} · {{ app.ownerLogin ?? 'unknown owner' }}
            <span v-if="app.ownerType"> ({{ app.ownerType }})</span>
          </div>
        </div>
        <UiBadge :tone="app.status === 'ACTIVE' ? 'ok' : 'neu'" dot>{{ app.status }}</UiBadge>
        <div class="muted" style="font-size: 12px; white-space: normal">
          {{ app.credentialSource.toLowerCase() }} credentials
          <span v-if="app.hasPrivateKey"> · key sealed</span>
        </div>
        <div style="flex: 1"></div>
        <UiButton
          variant="secondary"
          size="sm"
          :disabled="action.pending.value || !app.slug"
          @click="startInstall(app)"
        >
          Install
        </UiButton>
        <UiButton
          variant="secondary"
          size="sm"
          :disabled="action.pending.value"
          @click="openRotate(app)"
        >
          Rotate key
        </UiButton>
      </div>
      <p class="dlg-hint" style="margin-top: 10px">
        The plane seals the private key, webhook secret and client secret with the plane secrets
        key. They are never returned by the API. Rotating the key does not revoke the old key on
        GitHub; revoke it in the App settings after the new key works.
      </p>
    </div>

    <div v-if="action.pending.value || formError" class="sm" style="padding: 0 16px 12px">
      <span v-if="formError" role="alert" style="color: var(--err)">{{ formError }}</span>
    </div>

    <Teleport to="body">
      <UiDialog
        :open="dialog === 'create'"
        label="Create GitHub App"
        width="560px"
        :static="action.pending.value"
        @close="close"
      >
        <div class="dlg-h">Create GitHub App</div>
        <form class="dlg-body" @submit.prevent="submitCreate">
          <p class="dlg-hint">
            GitHub opens an App creation form pre-filled with the OpenFlare name, webhook,
            permissions and callbacks. Review it on GitHub and create the App.
          </p>
          <label class="control-field">
            <span class="muted">Owner</span>
            <UiSelect v-model="createForm.ownerType">
              <option value="User">Personal account</option>
              <option value="Organization">Organization</option>
            </UiSelect>
          </label>
          <label v-if="createForm.ownerType === 'Organization'" class="control-field">
            <span class="muted">Organization login</span>
            <input v-model="createForm.organization" autocomplete="off" class="mono" />
          </label>
          <span v-if="formError" role="alert" style="color: var(--err); font-size: 12.5px">
            {{ formError }}
          </span>
          <div class="dlg-acts">
            <UiButton variant="secondary" :disabled="action.pending.value" @click="close"
              >Cancel</UiButton
            >
            <UiButton variant="primary" type="submit" :disabled="action.pending.value">
              Continue to GitHub
            </UiButton>
          </div>
        </form>
      </UiDialog>

      <UiDialog
        :open="dialog === 'connect'"
        label="Connect GitHub App"
        width="620px"
        :static="action.pending.value"
        @close="close"
      >
        <div class="dlg-h">Connect existing GitHub App</div>
        <form class="dlg-body" novalidate @submit.prevent="submitConnect">
          <label class="control-field">
            <span class="muted">App ID</span>
            <input
              id="github-connect-appId"
              v-model="connectForm.appId"
              inputmode="numeric"
              autocomplete="off"
              class="mono"
              required
              :aria-invalid="!!connectErrors.appId"
              :aria-describedby="connectErrors.appId ? 'github-connect-appid-error' : undefined"
              @input="connectErrors.appId = ''"
            />
            <span
              v-if="connectErrors.appId"
              id="github-connect-appid-error"
              class="gha-error"
              role="alert"
              >{{ connectErrors.appId }}</span
            >
          </label>
          <label class="control-field">
            <span class="muted">Private key (.pem)</span>
            <input
              id="github-connect-privateKeyPem"
              type="file"
              accept=".pem,.key,application/x-pem-file"
              required
              :aria-invalid="!!connectErrors.privateKeyPem"
              :aria-describedby="
                connectErrors.privateKeyPem ? 'github-connect-privatekey-error' : undefined
              "
              @change="readPem($event, connectForm)"
            />
            <span
              v-if="connectErrors.privateKeyPem"
              id="github-connect-privatekey-error"
              class="gha-error"
              role="alert"
              >{{ connectErrors.privateKeyPem }}</span
            >
          </label>
          <label class="control-field">
            <span class="muted">Webhook secret</span>
            <input
              id="github-connect-webhookSecret"
              v-model="connectForm.webhookSecret"
              type="password"
              autocomplete="new-password"
              required
              minlength="16"
              :aria-invalid="!!connectErrors.webhookSecret"
              :aria-describedby="
                connectErrors.webhookSecret ? 'github-connect-webhook-error' : undefined
              "
              @input="connectErrors.webhookSecret = ''"
            />
            <span
              v-if="connectErrors.webhookSecret"
              id="github-connect-webhook-error"
              class="gha-error"
              role="alert"
              >{{ connectErrors.webhookSecret }}</span
            >
          </label>
          <div style="display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px">
            <label class="control-field">
              <span class="muted">Client ID (optional)</span>
              <input v-model="connectForm.clientId" autocomplete="off" class="mono" />
            </label>
            <label class="control-field">
              <span class="muted">Client secret (optional)</span>
              <input
                v-model="connectForm.clientSecret"
                type="password"
                autocomplete="new-password"
              />
            </label>
          </div>
          <span v-if="formError" role="alert" style="color: var(--err); font-size: 12.5px">
            {{ formError }}
          </span>
          <div class="dlg-acts">
            <UiButton variant="secondary" :disabled="action.pending.value" @click="close"
              >Cancel</UiButton
            >
            <UiButton variant="primary" type="submit" :disabled="action.pending.value">
              Connect and verify
            </UiButton>
          </div>
        </form>
      </UiDialog>

      <UiDialog
        :open="dialog === 'rotate'"
        label="Rotate key"
        width="620px"
        :static="action.pending.value"
        @close="close"
      >
        <div class="dlg-h">Rotate App private key</div>
        <form class="dlg-body" @submit.prevent="submitRotate">
          <p class="dlg-hint">
            The plane verifies the uploaded key with GitHub before replacing the stored key. GitHub
            cannot revoke a key by API; revoke the old key in the App settings afterwards.
          </p>
          <label class="control-field">
            <span class="muted">New private key (.pem)</span>
            <input
              type="file"
              accept=".pem,.key,application/x-pem-file"
              @change="readPem($event, rotateForm)"
            />
          </label>
          <span v-if="formError" role="alert" style="color: var(--err); font-size: 12.5px">
            {{ formError }}
          </span>
          <div class="dlg-acts">
            <UiButton variant="secondary" :disabled="action.pending.value" @click="close"
              >Cancel</UiButton
            >
            <UiButton variant="primary" type="submit" :disabled="action.pending.value">
              Verify and replace
            </UiButton>
          </div>
        </form>
      </UiDialog>
    </Teleport>
  </section>
</template>

<style scoped>
.git-app-row {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}
.gha-error {
  color: var(--err);
  font-size: 12.5px;
}
</style>
