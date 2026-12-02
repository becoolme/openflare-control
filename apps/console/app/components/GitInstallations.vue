<script setup lang="ts">
import type {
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
}>()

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

const inpStyle =
  'padding: 7px 10px; background: var(--s2); border: 1px solid var(--b1); border-radius: 6px; color: inherit; font: inherit; outline: none; width: 100%'
const labelStyle = 'display: flex; flex-direction: column; gap: 6px; font-size: 12.5px'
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

    <div v-if="loading" class="muted" style="padding: 14px 16px">Loading…</div>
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
          <td style="text-align: right; white-space: nowrap">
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
              style="margin-left: 6px"
              @click="emit('transition', installation, 'SUSPENDED')"
              >Suspend</UiButton
            >
            <UiButton
              v-else-if="installation.status === 'SUSPENDED'"
              variant="secondary"
              size="sm"
              :disabled="pending"
              style="margin-left: 6px"
              @click="emit('transition', installation, 'ACTIVE')"
              >Activate</UiButton
            >
          </td>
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
      <div v-if="dialogOpen" class="dlg-backdrop" @click.self="emit('cancel')">
        <div
          class="dlg"
          role="dialog"
          aria-modal="true"
          :aria-label="editing ? 'Edit installation' : 'Add installation'"
          style="width: 620px"
        >
          <div style="padding: 16px 18px; border-bottom: 1px solid var(--b1); font-weight: 600">
            {{ editing ? 'Edit installation' : 'Add installation' }}
          </div>
          <form
            style="padding: 16px 18px; display: flex; flex-direction: column; gap: 12px"
            @submit.prevent="emit('save')"
          >
            <GitInstallationPicker
              v-if="!editing"
              :registered="installations"
              @select="pickInstallation"
            />
            <div style="display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px">
              <label :style="labelStyle">
                <span class="muted">Installation ID</span>
                <input
                  v-model="installationId"
                  inputmode="numeric"
                  autocomplete="off"
                  :disabled="editing"
                  :style="inpStyle"
                  class="mono"
                />
              </label>
              <label :style="labelStyle">
                <span class="muted">App ID</span>
                <input
                  v-model="appId"
                  inputmode="numeric"
                  autocomplete="off"
                  :style="inpStyle"
                  class="mono"
                />
              </label>
              <label :style="labelStyle">
                <span class="muted">Account login</span>
                <input v-model="accountLogin" autocomplete="off" :style="inpStyle" class="mono" />
              </label>
              <label :style="labelStyle">
                <span class="muted">Account type</span>
                <select v-model="accountType" :style="inpStyle">
                  <option value="Organization">Organization</option>
                  <option value="User">User</option>
                </select>
              </label>
              <label v-if="editing" :style="labelStyle">
                <span class="muted">Status</span>
                <select v-model="status" :style="inpStyle">
                  <option value="ACTIVE">ACTIVE</option>
                  <option value="SUSPENDED">SUSPENDED</option>
                  <option value="REMOVED">REMOVED</option>
                </select>
              </label>
            </div>
            <label :style="labelStyle">
              <span class="muted">Private key secret reference</span>
              <input
                v-model="privateKeySecretRef"
                placeholder="file:/run/secrets/github_app_private_key"
                autocomplete="off"
                spellcheck="false"
                :style="inpStyle"
                class="mono"
              />
            </label>
            <label :style="labelStyle">
              <span class="muted">Webhook secret reference</span>
              <input
                v-model="webhookSecretRef"
                placeholder="env-file:GITHUB_WEBHOOK_SECRET_FILE"
                autocomplete="off"
                spellcheck="false"
                :style="inpStyle"
                class="mono"
              />
            </label>
            <div v-if="formError" role="alert" style="color: var(--err); font-size: 12.5px">
              {{ formError }}
              <span v-if="formErrorCode" class="mono dim" style="margin-left: 6px; font-size: 11px">
                {{ formErrorCode }}
              </span>
            </div>
            <div style="display: flex; justify-content: flex-end; gap: 8px; margin-top: 2px">
              <UiButton
                variant="secondary"
                type="button"
                :disabled="pending"
                @click="emit('cancel')"
              >
                Cancel
              </UiButton>
              <UiButton variant="primary" size="sm" type="submit" :disabled="pending">
                {{ editing ? 'Save' : 'Register' }}
              </UiButton>
            </div>
          </form>
        </div>
      </div>
    </Teleport>
  </section>
</template>
