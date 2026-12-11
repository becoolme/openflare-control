<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type {
  GitHubAppInfo,
  GitInstallationAccountType,
  GitInstallationInfo,
  GitInstallationStatus,
} from '~/composables/useConsoleApi'
import { formatGitTimestamp } from '~/utils/gitDeploy'

const props = defineProps<{
  installations: GitInstallationInfo[]
  loading: boolean
  unavailable: boolean
  error: string | null
  errorCode?: string | null
  pending: boolean
  dialogOpen: boolean
  editing: boolean
  formError: string | null
  formErrorCode?: string | null
  /** Deployment-configured GitHub App tuple. When enabled, the Add form
   *  locks the app id and secret references to it (behind an Advanced
   *  toggle) so the first registration needs only the account choice. */
  deploymentApp?: GitHubAppInfo | null
}>()

const advanced = ref(false)
watch(
  () => props.dialogOpen,
  (open) => {
    if (open) advanced.value = false
  }
)
const deploymentLocked = computed(
  () => !props.editing && props.deploymentApp?.enabled === true && !advanced.value
)

const installationId = defineModel<string>('installationId', { required: true })
const appId = defineModel<string>('appId', { required: true })
const accountLogin = defineModel<string>('accountLogin', { required: true })
const accountType = defineModel<GitInstallationAccountType>('accountType', { required: true })
const status = defineModel<GitInstallationStatus>('status', { required: true })
const privateKeySecretRef = defineModel<string>('privateKeySecretRef', { required: true })
const webhookSecretRef = defineModel<string>('webhookSecretRef', { required: true })

function pickInstallation(
  choice: Pick<
    GitInstallationInfo,
    'installationId' | 'appId' | 'accountLogin' | 'accountType' | 'status'
  >
) {
  installationId.value = choice.installationId
  appId.value = choice.appId
  accountLogin.value = choice.accountLogin
  accountType.value = choice.accountType
  status.value = choice.status
  const active = props.installations.find((i) => i.appId === choice.appId && i.status === 'ACTIVE')
  if (active) {
    privateKeySecretRef.value = active.privateKeySecretRef
    webhookSecretRef.value = active.webhookSecretRef
  }
  // A complete deployment tuple wins over both the picker choice and any
  // registered row: it is the only credential pair this deployment mounts.
  if (props.deploymentApp?.enabled) {
    if (props.deploymentApp.appId) appId.value = props.deploymentApp.appId
    if (props.deploymentApp.privateKeySecretRef)
      privateKeySecretRef.value = props.deploymentApp.privateKeySecretRef
    if (props.deploymentApp.webhookSecretRef)
      webhookSecretRef.value = props.deploymentApp.webhookSecretRef
  }
}

const emit = defineEmits<{
  add: []
  edit: [installation: GitInstallationInfo]
  cancel: []
  save: []
  transition: [installation: GitInstallationInfo, status: GitInstallationStatus]
}>()

function tone(installationStatus: GitInstallationStatus): 'ok' | 'warn' | 'neu' {
  if (installationStatus === 'ACTIVE') return 'ok'
  if (installationStatus === 'SUSPENDED') return 'warn'
  return 'neu'
}
</script>

<template>
  <section id="github" class="card git-installations" style="padding: 0">
    <div
      style="
        display: flex;
        align-items: center;
        gap: 10px;
        padding: 12px 16px;
        border-bottom: 1px solid var(--b1);
      "
    >
      <span class="sec-t" style="font-size: 14px">GitHub installations</span>
      <span class="mono dim" style="font-size: 12px">{{ installations.length }}</span>
      <div style="flex: 1"></div>
      <UiButton
        variant="primary"
        size="sm"
        :disabled="loading || unavailable || pending"
        @click="emit('add')"
      >
        Add installation
      </UiButton>
    </div>

    <div v-if="loading" style="padding: 14px 16px"><UiSkeleton :lines="3" /></div>
    <div v-else-if="unavailable" class="muted" style="padding: 14px 16px">Not configured</div>
    <table v-else class="tbl">
      <thead>
        <tr>
          <th>Installation</th>
          <th>App</th>
          <th>Secret references</th>
          <th>Bindings</th>
          <th>Status</th>
          <th>Updated</th>
          <th></th>
        </tr>
      </thead>
      <tbody>
        <tr v-if="installations.length === 0">
          <td colspan="7" class="muted" style="padding: 14px 16px">No installations</td>
        </tr>
        <tr v-for="installation in installations" :key="installation.installationId">
          <td>
            <div class="nm">{{ installation.accountLogin }}</div>
            <div class="sm mono">{{ installation.installationId }}</div>
          </td>
          <td>
            <div class="mono" style="font-size: 12.5px">{{ installation.appId }}</div>
            <div class="sm">{{ installation.accountType }}</div>
          </td>
          <td>
            <div
              class="sm mono"
              style="white-space: normal; word-break: break-all; margin-top: 0"
              :title="installation.privateKeySecretRef"
            >
              key {{ installation.privateKeySecretRef }}
            </div>
            <div
              class="sm mono"
              style="white-space: normal; word-break: break-all"
              :title="installation.webhookSecretRef"
            >
              webhook {{ installation.webhookSecretRef }}
            </div>
          </td>
          <td class="num">{{ installation.bindings ?? '—' }}</td>
          <td>
            <UiBadge :tone="tone(installation.status)" dot>{{ installation.status }}</UiBadge>
          </td>
          <td class="num" style="white-space: normal">
            {{ formatGitTimestamp(installation.updatedAt) }}
          </td>
          <td
            ><div class="tbl-acts">
              <UiButton
                variant="secondary"
                size="sm"
                :disabled="pending"
                @click="emit('edit', installation)"
                >Edit</UiButton
              >
              <UiButton
                v-if="installation.status === 'ACTIVE'"
                variant="secondary"
                size="sm"
                :disabled="pending"
                @click="emit('transition', installation, 'SUSPENDED')"
                >Suspend</UiButton
              >
              <UiButton
                v-else-if="installation.status === 'SUSPENDED'"
                variant="secondary"
                size="sm"
                :disabled="pending"
                @click="emit('transition', installation, 'ACTIVE')"
                >Activate</UiButton
              >
            </div></td
          >
        </tr>
      </tbody>
    </table>

    <div
      v-if="props.error"
      role="alert"
      style="
        padding: 10px 16px;
        border-top: 1px solid var(--b1);
        color: var(--err);
        font-size: 12.5px;
      "
    >
      {{ props.error }}
      <span v-if="props.errorCode" class="mono dim" style="margin-left: 6px; font-size: 11px">
        {{ props.errorCode }}
      </span>
    </div>

    <Teleport to="body">
      <UiDialog
        :open="dialogOpen"
        :label="editing ? 'Edit installation' : 'Add installation'"
        width="620px"
        @close="emit('cancel')"
      >
        <div class="dlg-h">
          {{ editing ? 'Edit installation' : 'Add installation' }}
        </div>
        <form class="dlg-body" @submit.prevent="emit('save')">
          <GitInstallationPicker
            v-if="!editing"
            :registered="installations"
            @select="pickInstallation"
          />
          <div style="display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px">
            <label class="control-field">
              <span class="muted">Installation ID</span>
              <input
                v-model="installationId"
                inputmode="numeric"
                autocomplete="off"
                :disabled="editing"
                class="mono"
              />
            </label>
            <label class="control-field">
              <span class="muted">App ID</span>
              <input
                v-model="appId"
                inputmode="numeric"
                autocomplete="off"
                class="mono"
                :disabled="deploymentLocked"
              />
            </label>
            <label class="control-field">
              <span class="muted">Account login</span>
              <input v-model="accountLogin" autocomplete="off" class="mono" />
            </label>
            <label class="control-field">
              <span class="muted">Account type</span>
              <UiSelect v-model="accountType">
                <option value="Organization">Organization</option>
                <option value="User">User</option>
              </UiSelect>
            </label>
            <label v-if="editing" class="control-field">
              <span class="muted">Status</span>
              <UiSelect v-model="status">
                <option value="ACTIVE">ACTIVE</option>
                <option value="SUSPENDED">SUSPENDED</option>
                <option value="REMOVED">REMOVED</option>
              </UiSelect>
            </label>
          </div>
          <label class="control-field">
            <span class="muted">Private key secret reference</span>
            <input
              v-model="privateKeySecretRef"
              placeholder="file:/run/secrets/github_app_private_key"
              autocomplete="off"
              spellcheck="false"
              class="mono"
              :disabled="deploymentLocked"
            />
          </label>
          <label class="control-field">
            <span class="muted">Webhook secret reference</span>
            <input
              v-model="webhookSecretRef"
              placeholder="env-file:GITHUB_WEBHOOK_SECRET_FILE"
              autocomplete="off"
              spellcheck="false"
              class="mono"
              :disabled="deploymentLocked"
            />
          </label>
          <div v-if="deploymentApp?.enabled && !editing" style="font-size: 12.5px">
            <span class="muted">
              App ID and secret references come from the deployment configuration.
            </span>
            <label style="display: inline-flex; align-items: center; gap: 6px; margin-left: 10px">
              <input v-model="advanced" type="checkbox" />
              <span>Advanced: edit deployment GitHub App settings</span>
            </label>
          </div>
          <div v-if="formError" role="alert" style="color: var(--err); font-size: 12.5px">
            {{ formError }}
            <span v-if="formErrorCode" class="mono dim" style="margin-left: 6px; font-size: 11px">
              {{ formErrorCode }}
            </span>
          </div>
          <div class="dlg-acts">
            <UiButton variant="secondary" type="button" :disabled="pending" @click="emit('cancel')">
              Cancel
            </UiButton>
            <UiButton variant="primary" type="submit" :disabled="pending">
              {{ editing ? 'Save' : 'Register' }}
            </UiButton>
          </div>
        </form>
      </UiDialog>
    </Teleport>
  </section>
</template>
