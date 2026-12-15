<script setup lang="ts">
import type {
  GitConnectionInfo,
  GitInstallationStatus,
  GitProviderId,
} from '~/composables/useConsoleApi'
import { formatGitTimestamp, type GitConnectionValidationField } from '~/utils/gitDeploy'

const props = defineProps<{
  connections: GitConnectionInfo[]
  loading: boolean
  error: string | null
  errorCode?: string | null
  pending: boolean
  dialogOpen: boolean
  editing: boolean
  formError: string | null
  formErrorCode?: string | null
  fieldErrors: Partial<Record<GitConnectionValidationField, string>>
  webhookSecret: string | null
  webhookSecretPath: string | null
}>()

const provider = defineModel<Exclude<GitProviderId, 'github'>>('provider', { required: true })
const displayName = defineModel<string>('displayName', { required: true })
const baseUrl = defineModel<string>('baseUrl', { required: true })
const tokenUsername = defineModel<string>('tokenUsername', { required: true })
const accessToken = defineModel<string>('accessToken', { required: true })
const status = defineModel<GitInstallationStatus>('status', { required: true })
const rotateWebhookSecret = defineModel<boolean>('rotateWebhookSecret', { required: true })

const emit = defineEmits<{
  add: []
  edit: [connection: GitConnectionInfo]
  cancel: []
  save: []
  dismissSecret: []
  clearField: [field: GitConnectionValidationField]
}>()

function fieldId(field: GitConnectionValidationField): string {
  return `git-connection-${field.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`
}

function fieldProps(field: GitConnectionValidationField) {
  return {
    id: fieldId(field),
    'aria-invalid': props.fieldErrors[field] ? ('true' as const) : undefined,
    'aria-describedby': props.fieldErrors[field] ? `${fieldId(field)}-error` : undefined,
  }
}

function tone(connectionStatus: GitInstallationStatus): 'ok' | 'warn' | 'neu' {
  if (connectionStatus === 'ACTIVE') return 'ok'
  if (connectionStatus === 'SUSPENDED') return 'warn'
  return 'neu'
}

const providerLabel = (id: string) => (id === 'gitlab' ? 'GitLab' : 'Gitea')
</script>

<template>
  <section id="git-connections" class="card git-connections" style="padding: 0">
    <div
      style="
        display: flex;
        align-items: center;
        gap: 10px;
        padding: 12px 16px;
        border-bottom: 1px solid var(--b1);
      "
    >
      <span class="sec-t" style="font-size: 14px">GitLab/Gitea connections</span>
      <span class="mono dim" style="font-size: 12px">{{ connections.length }}</span>
      <div style="flex: 1"></div>
      <UiButton variant="primary" size="sm" :disabled="loading || pending" @click="emit('add')">
        Add connection
      </UiButton>
    </div>

    <div v-if="loading" style="padding: 14px 16px"><UiSkeleton :lines="3" /></div>
    <table v-else class="tbl">
      <thead>
        <tr>
          <th>Connection</th>
          <th>Base URL</th>
          <th>Token user</th>
          <th>Bindings</th>
          <th>Status</th>
          <th>Updated</th>
          <th></th>
        </tr>
      </thead>
      <tbody>
        <tr v-if="connections.length === 0">
          <td colspan="7" class="muted" style="padding: 14px 16px">No self-hosted connections</td>
        </tr>
        <tr v-for="connection in connections" :key="connection.connectionId">
          <td>
            <div class="nm">{{ connection.displayName }}</div>
            <div class="sm mono"
              >{{ providerLabel(connection.provider) }} · {{ connection.connectionId }}</div
            >
          </td>
          <td>
            <div class="mono" style="font-size: 12.5px; word-break: break-all">{{
              connection.baseUrl
            }}</div>
            <div class="sm mono" style="word-break: break-all"
              >webhook {{ connection.webhookPath }}</div
            >
          </td>
          <td class="mono">{{ connection.tokenUsername ?? 'provider default' }}</td>
          <td class="num">{{ connection.bindings ?? '—' }}</td>
          <td
            ><UiBadge :tone="tone(connection.status)" dot>{{ connection.status }}</UiBadge></td
          >
          <td class="num" style="white-space: normal">{{
            formatGitTimestamp(connection.updatedAt)
          }}</td>
          <td>
            <div class="tbl-acts">
              <UiButton
                variant="secondary"
                size="sm"
                :disabled="pending"
                @click="emit('edit', connection)"
              >
                Edit
              </UiButton>
            </div>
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
      <UiDialog
        :open="dialogOpen"
        :label="editing ? 'Edit connection' : 'Add connection'"
        width="620px"
        :static="pending"
        @close="!pending && emit('cancel')"
      >
        <div class="dlg-h">{{ editing ? 'Edit connection' : 'Add connection' }}</div>
        <form class="dlg-body" @submit.prevent="emit('save')">
          <div style="display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px">
            <label class="control-field">
              <span class="muted">Provider</span>
              <UiSelect
                v-model="provider"
                :disabled="editing"
                v-bind="fieldProps('provider')"
                @change="emit('clearField', 'provider')"
              >
                <option value="gitlab">GitLab</option>
                <option value="gitea">Gitea</option>
              </UiSelect>
              <span
                v-if="fieldErrors.provider"
                id="git-connection-provider-error"
                role="alert"
                class="git-field-error"
                >{{ fieldErrors.provider }}</span
              >
            </label>
            <label class="control-field">
              <span class="muted">Display name</span>
              <input
                v-model="displayName"
                autocomplete="off"
                v-bind="fieldProps('displayName')"
                @input="emit('clearField', 'displayName')"
              />
              <span
                v-if="fieldErrors.displayName"
                id="git-connection-display-name-error"
                role="alert"
                class="git-field-error"
                >{{ fieldErrors.displayName }}</span
              >
            </label>
            <label class="control-field" style="grid-column: 1 / -1">
              <span class="muted">Base URL</span>
              <input
                v-model="baseUrl"
                :disabled="editing"
                placeholder="https://gitlab.example.com"
                autocomplete="off"
                spellcheck="false"
                class="mono"
                v-bind="fieldProps('baseUrl')"
                @input="emit('clearField', 'baseUrl')"
              />
              <span
                v-if="fieldErrors.baseUrl"
                id="git-connection-base-url-error"
                role="alert"
                class="git-field-error"
                >{{ fieldErrors.baseUrl }}</span
              >
            </label>
            <label class="control-field">
              <span class="muted">Token username</span>
              <input
                v-model="tokenUsername"
                placeholder="provider default"
                autocomplete="off"
                spellcheck="false"
                class="mono"
                v-bind="fieldProps('tokenUsername')"
                @input="emit('clearField', 'tokenUsername')"
              />
              <span
                v-if="fieldErrors.tokenUsername"
                id="git-connection-token-username-error"
                role="alert"
                class="git-field-error"
                >{{ fieldErrors.tokenUsername }}</span
              >
            </label>
            <label v-if="editing" class="control-field">
              <span class="muted">Status</span>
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
                id="git-connection-status-error"
                role="alert"
                class="git-field-error"
                >{{ fieldErrors.status }}</span
              >
            </label>
          </div>
          <label class="control-field">
            <span class="muted">{{ editing ? 'Replace access token' : 'Access token' }}</span>
            <input
              v-model="accessToken"
              type="password"
              :placeholder="editing ? 'leave blank to keep the stored token' : 'token'"
              autocomplete="new-password"
              spellcheck="false"
              class="mono"
              v-bind="fieldProps('accessToken')"
              @input="emit('clearField', 'accessToken')"
            />
            <span
              v-if="fieldErrors.accessToken"
              id="git-connection-access-token-error"
              role="alert"
              class="git-field-error"
              >{{ fieldErrors.accessToken }}</span
            >
          </label>
          <label
            v-if="editing"
            style="display: flex; align-items: center; gap: 8px; font-size: 13px"
          >
            <input v-model="rotateWebhookSecret" type="checkbox" />
            Rotate the webhook secret and show the new value once
          </label>
          <p class="muted" style="font-size: 12.5px; margin: 0">
            Access tokens are write-only. Webhook secrets are generated by the plane and shown
            exactly once so they can be copied into the forge.
          </p>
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
              {{ editing ? 'Save' : 'Create' }}
            </UiButton>
          </div>
        </form>
      </UiDialog>

      <UiDialog
        :open="Boolean(webhookSecret)"
        label="Copy the webhook secret"
        width="520px"
        alert
        static
        @close="emit('dismissSecret')"
      >
        <div class="dlg-h">Copy the webhook secret</div>
        <div class="dlg-body" style="display: flex; flex-direction: column; gap: 12px">
          <p class="muted" style="margin: 0; font-size: 13px">
            This value is shown exactly once. Save it as the webhook secret
            <template v-if="webhookSecretPath"
              >for <span class="mono">{{ webhookSecretPath }}</span></template
            >
            in the forge before closing this dialog.
          </p>
          <code
            class="mono"
            style="
              display: block;
              padding: 10px;
              border: 1px solid var(--b1);
              border-radius: 6px;
              word-break: break-all;
              user-select: all;
            "
            data-test="git-connection-webhook-secret"
            >{{ webhookSecret }}</code
          >
          <div class="dlg-acts">
            <UiButton variant="primary" type="button" @click="emit('dismissSecret')"
              >I saved it</UiButton
            >
          </div>
        </div>
      </UiDialog>
    </Teleport>
  </section>
</template>

<style scoped>
.git-field-error {
  color: var(--err);
  font-size: 12px;
}
</style>
