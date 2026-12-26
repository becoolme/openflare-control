<script setup lang="ts">
import type {
  GitInstallationAccountType,
  GitInstallationInfo,
  GitInstallationStatus,
} from '~/composables/useConsoleApi'
import { useI18n } from '~/composables/useI18n'
import { formatGitTimestamp, type GitInstallationValidationField } from '~/utils/gitDeploy'
import { OPERATOR_DOCS } from '~/utils/operatorDocs'

const { t } = useI18n()
const props = defineProps<{
  installations: GitInstallationInfo[]
  loading: boolean
  unavailable: boolean
  error: string | null
  loadError: string | null
  errorCode?: string | null
  pending: boolean
  dialogOpen: boolean
  editing: boolean
  formError: string | null
  formErrorCode?: string | null
  fieldErrors: Partial<Record<GitInstallationValidationField, string>>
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
  for (const field of [
    'installationId',
    'appId',
    'accountLogin',
    'accountType',
    'status',
    'privateKeySecretRef',
    'webhookSecretRef',
  ] as const) {
    emit('clearField', field)
  }
  const active = props.installations.find((i) => i.appId === choice.appId && i.status === 'ACTIVE')
  if (active) {
    privateKeySecretRef.value = active.privateKeySecretRef ?? ''
    webhookSecretRef.value = active.webhookSecretRef ?? ''
  }
}

const emit = defineEmits<{
  remove: [installation: GitInstallationInfo]
  add: []
  edit: [installation: GitInstallationInfo]
  cancel: []
  save: []
  transition: [installation: GitInstallationInfo, status: GitInstallationStatus]
  refresh: []
  clearField: [field: GitInstallationValidationField]
}>()

function fieldId(field: GitInstallationValidationField): string {
  return `git-installation-${field.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`
}

function fieldProps(field: GitInstallationValidationField) {
  return {
    id: fieldId(field),
    'aria-invalid': props.fieldErrors[field] ? ('true' as const) : undefined,
    'aria-describedby': props.fieldErrors[field] ? `${fieldId(field)}-error` : undefined,
  }
}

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
      <span class="sec-t" style="font-size: 14px">{{ t('gitInstallations.title') }}</span>
      <span class="mono dim" style="font-size: 12px">{{ installations.length }}</span>
    </div>

    <p
      class="muted git-installations-hint"
      data-test="git-installations-prefer-app"
      style="margin: 0; padding: 10px 16px 0; font-size: 12.5px"
    >
      {{ t('gitInstallations.preferAppHint') }}
      <a
        :href="OPERATOR_DOCS.githubInstallations"
        target="_blank"
        rel="noopener noreferrer"
        data-test="git-installations-docs-link"
        >{{ t('operatorSetup.docsLink') }}</a
      >
    </p>

    <div
      v-if="loadError"
      role="alert"
      data-test="git-installations-load-error"
      style="
        padding: 12px 16px;
        border-bottom: 1px solid var(--b1);
        color: var(--err);
        font-size: 12.5px;
      "
    >
      {{ t('gitInstallations.loadFailed', { message: loadError }) }}
      <UiButton
        variant="secondary"
        size="sm"
        style="margin-left: 10px"
        :disabled="loading"
        @click="emit('refresh')"
      >
        {{ t('common.retry') }}
      </UiButton>
    </div>
    <div v-if="loading" style="padding: 14px 16px"><UiSkeleton :lines="3" /></div>
    <div v-else-if="unavailable && !loadError" class="muted" style="padding: 14px 16px">
      {{ t('gitDeployments.notConfigured') }}
    </div>
    <table v-else-if="installations.length > 0 || !loadError" class="tbl">
      <thead>
        <tr>
          <th>{{ t('gitInstallations.installation') }}</th>
          <th>{{ t('gitInstallations.app') }}</th>
          <th>{{ t('gitInstallations.secretReferences') }}</th>
          <th>{{ t('gitInstallations.bindings') }}</th>
          <th>{{ t('common.status') }}</th>
          <th>{{ t('gitInstallations.updated') }}</th>
          <th></th>
        </tr>
      </thead>
      <tbody>
        <tr v-if="installations.length === 0">
          <td colspan="7" class="muted" style="padding: 14px 16px">
            {{ t('gitInstallations.empty') }}
          </td>
        </tr>
        <tr v-for="installation in installations" :key="installation.installationId">
          <td>
            <div class="nm">{{ installation.accountLogin }}</div>
            <div class="sm mono">{{ installation.installationId }}</div>
          </td>
          <td>
            <div class="mono" style="font-size: 12.5px">{{ installation.appId }}</div>
            <div class="sm">{{ installation.appSlug ?? installation.accountType }}</div>
          </td>
          <td>
            <template v-if="installation.privateKeySecretRef || installation.webhookSecretRef">
              <div
                class="sm mono"
                style="white-space: normal; word-break: break-all; margin-top: 0"
                :title="installation.privateKeySecretRef ?? ''"
              >
                {{ t('gitInstallations.keyRef') }} {{ installation.privateKeySecretRef }}
              </div>
              <div
                class="sm mono"
                style="white-space: normal; word-break: break-all"
                :title="installation.webhookSecretRef ?? ''"
              >
                {{ t('gitInstallations.webhookRef') }} {{ installation.webhookSecretRef }}
              </div>
            </template>
            <span v-else class="sm muted">{{ t('gitInstallations.managedCredentials') }}</span>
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
                >{{ t('jsonEditor.edit') }}</UiButton
              >
              <UiButton
                v-if="installation.status === 'ACTIVE'"
                variant="secondary"
                size="sm"
                :disabled="pending"
                @click="emit('transition', installation, 'SUSPENDED')"
                >{{ t('gitInstallations.suspend') }}</UiButton
              >
              <UiButton
                v-else-if="installation.status === 'SUSPENDED'"
                variant="secondary"
                size="sm"
                :disabled="pending"
                @click="emit('transition', installation, 'ACTIVE')"
                >{{ t('gitInstallations.activate') }}</UiButton
              >
              <UiButton
                variant="secondary"
                size="sm"
                :disabled="pending"
                :aria-label="
                  t('gitProviders.deleteInstallationAria', { name: installation.accountLogin })
                "
                data-test="git-installation-delete"
                @click="emit('remove', installation)"
                >{{ t('common.delete') }}</UiButton
              >
            </div></td
          >
        </tr>
      </tbody>
    </table>

    <details class="git-advanced" data-test="git-installations-advanced">
      <summary>{{ t('gitProviders.advanced') }}</summary>
      <div class="git-advanced-body">
        <p class="muted">{{ t('gitProviders.manualInstallationHint') }}</p>
        <UiButton
          variant="secondary"
          size="sm"
          data-test="git-installation-register"
          :disabled="loading || unavailable || Boolean(loadError) || pending"
          @click="emit('add')"
        >
          {{ t('gitInstallations.add') }}
        </UiButton>
      </div>
    </details>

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
        :label="editing ? t('gitInstallations.editTitle') : t('gitInstallations.addTitle')"
        width="620px"
        :static="pending"
        @close="!pending && emit('cancel')"
      >
        <div class="dlg-h">
          {{ editing ? t('gitInstallations.editTitle') : t('gitInstallations.addTitle') }}
        </div>
        <form class="dlg-body" @submit.prevent="emit('save')">
          <GitInstallationPicker
            v-if="!editing"
            :registered="installations"
            @select="pickInstallation"
          />
          <div style="display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px">
            <label class="control-field">
              <span class="muted">{{ t('gitInstallations.installationId') }}</span>
              <input
                v-model="installationId"
                inputmode="numeric"
                autocomplete="off"
                :disabled="editing"
                class="mono"
                v-bind="fieldProps('installationId')"
                @input="emit('clearField', 'installationId')"
              />
              <span
                v-if="fieldErrors.installationId"
                id="git-installation-installation-id-error"
                role="alert"
                class="git-field-error"
                >{{ fieldErrors.installationId }}</span
              >
            </label>
            <label class="control-field">
              <span class="muted">{{ t('githubApp.appId') }}</span>
              <input
                v-model="appId"
                inputmode="numeric"
                autocomplete="off"
                class="mono"
                v-bind="fieldProps('appId')"
                @input="emit('clearField', 'appId')"
              />
              <span
                v-if="fieldErrors.appId"
                id="git-installation-app-id-error"
                role="alert"
                class="git-field-error"
                >{{ fieldErrors.appId }}</span
              >
            </label>
            <label class="control-field">
              <span class="muted">{{ t('gitInstallations.accountLogin') }}</span>
              <input
                v-model="accountLogin"
                autocomplete="off"
                class="mono"
                v-bind="fieldProps('accountLogin')"
                @input="emit('clearField', 'accountLogin')"
              />
              <span
                v-if="fieldErrors.accountLogin"
                id="git-installation-account-login-error"
                role="alert"
                class="git-field-error"
                >{{ fieldErrors.accountLogin }}</span
              >
            </label>
            <label class="control-field">
              <span class="muted">{{ t('gitInstallations.accountType') }}</span>
              <UiSelect
                v-model="accountType"
                v-bind="fieldProps('accountType')"
                @change="emit('clearField', 'accountType')"
              >
                <option value="Organization">{{ t('githubApp.ownerOrganization') }}</option>
                <option value="User">{{ t('githubApp.ownerUser') }}</option>
              </UiSelect>
              <span
                v-if="fieldErrors.accountType"
                id="git-installation-account-type-error"
                role="alert"
                class="git-field-error"
                >{{ fieldErrors.accountType }}</span
              >
            </label>
            <label v-if="editing" class="control-field">
              <span class="muted">{{ t('common.status') }}</span>
              <UiSelect
                v-model="status"
                v-bind="fieldProps('status')"
                @change="emit('clearField', 'status')"
              >
                <option value="ACTIVE">ACTIVE</option>
                <option value="SUSPENDED">SUSPENDED</option>
                <option value="REMOVED">REMOVED</option>
              </UiSelect>
              <span
                v-if="fieldErrors.status"
                id="git-installation-status-error"
                role="alert"
                class="git-field-error"
                >{{ fieldErrors.status }}</span
              >
            </label>
          </div>
          <p class="dlg-hint" data-test="git-installations-secret-ref-hint" style="margin: 0">
            {{ t('gitInstallations.secretRefHint') }}
          </p>
          <label class="control-field">
            <span class="muted">{{ t('gitInstallations.privateKeySecretRef') }}</span>
            <input
              v-model="privateKeySecretRef"
              placeholder="file:/run/secrets/github_app_private_key"
              autocomplete="off"
              spellcheck="false"
              class="mono"
              v-bind="fieldProps('privateKeySecretRef')"
              @input="emit('clearField', 'privateKeySecretRef')"
            />
            <span
              v-if="fieldErrors.privateKeySecretRef"
              id="git-installation-private-key-secret-ref-error"
              role="alert"
              class="git-field-error"
              >{{ fieldErrors.privateKeySecretRef }}</span
            >
          </label>
          <label class="control-field">
            <span class="muted">{{ t('gitInstallations.webhookSecretRef') }}</span>
            <input
              v-model="webhookSecretRef"
              placeholder="env-file:GITHUB_WEBHOOK_SECRET_FILE"
              autocomplete="off"
              spellcheck="false"
              class="mono"
              v-bind="fieldProps('webhookSecretRef')"
              @input="emit('clearField', 'webhookSecretRef')"
            />
            <span
              v-if="fieldErrors.webhookSecretRef"
              id="git-installation-webhook-secret-ref-error"
              role="alert"
              class="git-field-error"
              >{{ fieldErrors.webhookSecretRef }}</span
            >
          </label>
          <div v-if="formError" role="alert" style="color: var(--err); font-size: 12.5px">
            {{ formError }}
            <span v-if="formErrorCode" class="mono dim" style="margin-left: 6px; font-size: 11px">
              {{ formErrorCode }}
            </span>
          </div>
          <div class="dlg-acts">
            <UiButton variant="secondary" type="button" :disabled="pending" @click="emit('cancel')">
              {{ t('common.cancel') }}
            </UiButton>
            <UiButton variant="primary" type="submit" :disabled="pending">
              {{ editing ? t('runtimeSettings.save') : t('gitInstallations.register') }}
            </UiButton>
          </div>
        </form>
      </UiDialog>
    </Teleport>
  </section>
</template>

<style scoped>
.git-field-error {
  color: var(--err);
  font-size: 12px;
}
.git-advanced {
  border-top: 1px solid var(--b1);
  padding: 10px 16px;
  font-size: 12.5px;
}
.git-advanced summary {
  cursor: pointer;
  color: var(--t2);
}
.git-advanced-body {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-top: 8px;
}
.git-advanced-body p {
  margin: 0;
  flex: 1;
}
</style>
