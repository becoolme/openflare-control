<script setup lang="ts">
import { computed, nextTick, reactive, ref } from 'vue'
import {
  apiConnectGitHubApp,
  apiRotateGitHubAppKey,
  apiStartGitHubAppInstall,
  apiStartGitHubAppManifest,
  type GitHubAppInfo,
} from '~/composables/useConsoleApi'
import { useAction } from '~/composables/useAction'
import { useI18n } from '~/composables/useI18n'
import { useDirtyGuard } from '~/composables/useDirtyGuard'
import { useToasts } from '~/composables/useToast'
import { safeHttpUrl } from '~/utils/safeHttpUrl'

const props = defineProps<{
  apps: GitHubAppInfo[]
  loading: boolean
  error: string | null
}>()

const emit = defineEmits<{ refresh: [] }>()

const { t } = useI18n()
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
const githubAppDirty = computed(
  () =>
    (dialog.value === 'create' &&
      (createForm.ownerType !== 'User' || createForm.organization !== '')) ||
    (dialog.value === 'connect' && Object.values(connectForm).some((value) => value !== '')) ||
    (dialog.value === 'rotate' && rotateForm.privateKeyPem !== '')
)
useDirtyGuard(githubAppDirty, { contextSensitive: false })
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
    const message = t('githubApp.error.privateKeySize')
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
    formError.value = t('githubApp.error.organizationRequired')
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
    connectErrors.appId = t('githubApp.error.numericAppId')
  if (!connectForm.privateKeyPem.includes('PRIVATE KEY'))
    connectErrors.privateKeyPem = t('githubApp.error.uploadPrivateKey')
  if (connectForm.webhookSecret.trim().length < 16)
    connectErrors.webhookSecret = t('githubApp.error.webhookSecretLength')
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
    { success: t('githubApp.connected') }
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
    formError.value = t('githubApp.error.uploadNewPrivateKey')
    return
  }
  const saved = await action.run(
    () => apiRotateGitHubAppKey(rotateForm.appId, rotateForm.privateKeyPem),
    { success: t('githubApp.keyRotated') }
  )
  if (saved === undefined) {
    formError.value = action.error.value
    return
  }
  close()
  emit('refresh')
  ok(t('githubApp.revokePreviousKey'))
}

const GITHUB_HOST = 'github.com'

async function startInstall(app: GitHubAppInfo | null = activeApp()) {
  if (!app) return
  formError.value = null
  const target = await action.run(() => apiStartGitHubAppInstall(app.appId), { silent: true })
  if (!target) {
    err(action.error.value ?? t('githubApp.installStartFailed'))
    return
  }
  const url = safeHttpUrl(target.url, { allow: ['https:'] })
  const parsed = url ? new URL(url) : null
  if (
    !url ||
    !parsed ||
    parsed.protocol !== 'https:' ||
    parsed.hostname !== GITHUB_HOST ||
    parsed.port ||
    parsed.username ||
    parsed.password
  ) {
    const message = t('githubApp.installStartFailed')
    formError.value = message
    err(message)
    return
  }
  window.location.assign(url)
}
</script>

<template>
  <section id="github-app" class="card" style="padding: 0">
    <div
      style="
        display: flex;
        align-items: center;
        gap: 10px;
        padding: 12px 16px;
        border-bottom: 1px solid var(--b1);
      "
    >
      <!-- i18n-ignore: GitHub App is a product name -->
      <span class="sec-t" style="font-size: 14px">GitHub App</span>
      <div style="flex: 1"></div>
      <UiButton variant="secondary" size="sm" :disabled="action.pending.value" @click="openConnect">
        {{ t('githubApp.connectExisting') }}
      </UiButton>
      <UiButton variant="primary" size="sm" :disabled="action.pending.value" @click="openCreate">
        {{ t('githubApp.create') }}
      </UiButton>
    </div>

    <div v-if="loading" style="padding: 14px 16px"><UiSkeleton :lines="2" /></div>
    <div v-else-if="error" class="muted" role="alert" style="padding: 14px 16px"
      >{{ error }}
      <UiButton
        variant="secondary"
        size="sm"
        style="margin-left: 10px"
        :disabled="loading"
        @click="emit('refresh')"
        >{{ t('common.retry') }}</UiButton
      ></div
    >
    <div v-else-if="apps.length === 0" class="muted" style="padding: 14px 16px">
      {{ t('githubApp.empty') }}
    </div>
    <div v-else style="padding: 14px 16px">
      <div v-for="app in apps" :key="app.appId" class="git-app-row">
        <div>
          <div class="nm">{{ app.slug ?? app.appId }}</div>
          <div class="sm mono">
            {{ app.appId }} · {{ app.ownerLogin ?? t('githubApp.unknownOwner') }}
            <span v-if="app.ownerType"> ({{ app.ownerType }})</span>
          </div>
        </div>
        <UiBadge :tone="app.status === 'ACTIVE' ? 'ok' : 'neu'" dot>{{ app.status }}</UiBadge>
        <div class="muted" style="font-size: 12px; white-space: normal">
          {{ t('githubApp.credentials', { source: app.credentialSource.toLowerCase() }) }}
          <span v-if="app.hasPrivateKey"> · {{ t('githubApp.keySealed') }}</span>
        </div>
        <div style="flex: 1"></div>
        <UiButton
          variant="secondary"
          size="sm"
          :disabled="action.pending.value || !app.slug"
          @click="startInstall(app)"
        >
          {{ t('githubApp.install') }}
        </UiButton>
        <UiButton
          variant="secondary"
          size="sm"
          :disabled="action.pending.value"
          @click="openRotate(app)"
        >
          {{ t('githubApp.rotateKey') }}
        </UiButton>
      </div>
      <p class="dlg-hint" style="margin-top: 10px">
        {{ t('githubApp.securityHint') }}
      </p>
    </div>

    <div v-if="action.pending.value || formError" class="sm" style="padding: 0 16px 12px">
      <span v-if="formError" role="alert" style="color: var(--err)">{{ formError }}</span>
    </div>

    <Teleport to="body">
      <UiDialog
        :open="dialog === 'create'"
        :label="t('githubApp.create')"
        width="560px"
        :static="action.pending.value"
        @close="close"
      >
        <div class="dlg-h">{{ t('githubApp.create') }}</div>
        <form class="dlg-body" @submit.prevent="submitCreate">
          <p class="dlg-hint">
            {{ t('githubApp.createHint') }}
          </p>
          <label class="control-field">
            <span class="muted">{{ t('githubApp.owner') }}</span>
            <UiSelect v-model="createForm.ownerType">
              <option value="User">{{ t('githubApp.ownerPersonal') }}</option>
              <option value="Organization">{{ t('githubApp.ownerOrganization') }}</option>
            </UiSelect>
          </label>
          <label v-if="createForm.ownerType === 'Organization'" class="control-field">
            <span class="muted">{{ t('githubApp.organizationLogin') }}</span>
            <input v-model="createForm.organization" autocomplete="off" class="mono" />
          </label>
          <span v-if="formError" role="alert" style="color: var(--err); font-size: 12.5px">
            {{ formError }}
          </span>
          <div class="dlg-acts">
            <UiButton variant="secondary" :disabled="action.pending.value" @click="close">{{
              t('common.cancel')
            }}</UiButton>
            <UiButton variant="primary" type="submit" :disabled="action.pending.value">
              {{ t('githubApp.continueToGitHub') }}
            </UiButton>
          </div>
        </form>
      </UiDialog>

      <UiDialog
        :open="dialog === 'connect'"
        :label="t('githubApp.connectTitle')"
        width="620px"
        :static="action.pending.value"
        @close="close"
      >
        <div class="dlg-h">{{ t('githubApp.connectTitle') }}</div>
        <form class="dlg-body" novalidate @submit.prevent="submitConnect">
          <label class="control-field">
            <span class="muted">{{ t('githubApp.appId') }}</span>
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
            <span class="muted">{{ t('githubApp.privateKey') }}</span>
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
            <span class="muted">{{ t('githubApp.webhookSecret') }}</span>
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
              <span class="muted">{{ t('githubApp.clientIdOptional') }}</span>
              <input v-model="connectForm.clientId" autocomplete="off" class="mono" />
            </label>
            <label class="control-field">
              <span class="muted">{{ t('githubApp.clientSecretOptional') }}</span>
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
            <UiButton variant="secondary" :disabled="action.pending.value" @click="close">{{
              t('common.cancel')
            }}</UiButton>
            <UiButton variant="primary" type="submit" :disabled="action.pending.value">
              {{ t('githubApp.connectAndVerify') }}
            </UiButton>
          </div>
        </form>
      </UiDialog>

      <UiDialog
        :open="dialog === 'rotate'"
        :label="t('githubApp.rotateKey')"
        width="620px"
        :static="action.pending.value"
        @close="close"
      >
        <div class="dlg-h">{{ t('githubApp.rotateTitle') }}</div>
        <form class="dlg-body" @submit.prevent="submitRotate">
          <p class="dlg-hint">
            {{ t('githubApp.rotateHint') }}
          </p>
          <label class="control-field">
            <span class="muted">{{ t('githubApp.newPrivateKey') }}</span>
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
            <UiButton variant="secondary" :disabled="action.pending.value" @click="close">{{
              t('common.cancel')
            }}</UiButton>
            <UiButton variant="primary" type="submit" :disabled="action.pending.value">
              {{ t('githubApp.verifyAndReplace') }}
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
