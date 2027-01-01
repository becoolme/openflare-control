<script setup lang="ts">
import { formatDate } from '~/utils/format'
import type {
  GitConnectionInfo,
  GitInstallationStatus,
  GitProviderId,
} from '~/composables/useConsoleApi'
import I18nText from '~/components/I18nText.vue'
import { useI18n } from '~/composables/useI18n'
import type { GitConnectionValidationField } from '~/utils/gitDeploy'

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
  remove: [connection: GitConnectionInfo]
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

function tone(connectionStatus: GitInstallationStatus): 'ok' | 'warn' | 'neu' {
  if (connectionStatus === 'ACTIVE') return 'ok'
  if (connectionStatus === 'SUSPENDED') return 'warn'
  return 'neu'
}

const providerLabel = (id: string) => (id === 'gitlab' ? 'GitLab' : 'Gitea')

const { t } = useI18n()

function formatTimestamp(value: string | null | undefined): string {
  return value ? formatDate(value) : '—'
}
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
      <span class="sec-t" style="font-size: 14px">{{ t('gitConnections.title') }}</span>
      <span class="mono dim" style="font-size: 12px">{{ connections.length }}</span>
      <div style="flex: 1"></div>
      <UiButton variant="primary" size="sm" :disabled="loading || pending" @click="emit('add')">
        {{ t('gitConnections.add') }}
      </UiButton>
    </div>

    <div v-if="loading" style="padding: 14px 16px"><UiSkeleton :lines="3" /></div>
    <table v-else class="tbl">
      <thead>
        <tr>
          <th>{{ t('gitConnections.connection') }}</th>
          <th>{{ t('gitConnections.baseUrl') }}</th>
          <th>{{ t('gitConnections.tokenUser') }}</th>
          <th>{{ t('gitConnections.bindings') }}</th>
          <th>{{ t('common.status') }}</th>
          <th>{{ t('gitConnections.updated') }}</th>
          <th></th>
        </tr>
      </thead>
      <tbody>
        <tr v-if="connections.length === 0">
          <td colspan="7" class="muted" style="padding: 14px 16px">{{
            t('gitConnections.empty')
          }}</td>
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
            <div class="sm mono" style="word-break: break-all">{{
              t('gitConnections.webhookPath', { path: connection.webhookPath })
            }}</div>
          </td>
          <td class="mono">{{
            connection.tokenUsername ?? t('gitConnections.providerDefault')
          }}</td>
          <td class="num">{{ connection.bindings ?? '—' }}</td>
          <td
            ><UiBadge :tone="tone(connection.status)" dot>{{ connection.status }}</UiBadge></td
          >
          <td class="num" style="white-space: normal">{{
            formatTimestamp(connection.updatedAt)
          }}</td>
          <td>
            <div class="tbl-acts">
              <UiButton
                variant="secondary"
                size="sm"
                :disabled="pending"
                @click="emit('edit', connection)"
              >
                {{ t('common.edit') }}
              </UiButton>
              <UiButton
                variant="secondary"
                size="sm"
                :disabled="pending"
                :aria-label="
                  t('gitProviders.deleteConnectionAria', { name: connection.displayName })
                "
                data-test="git-connection-delete"
                @click="emit('remove', connection)"
              >
                {{ t('common.delete') }}
              </UiButton>
            </div>
          </td>
        </tr>
      </tbody>
    </table>

    <div v-if="props.error" role="alert" class="git-list-error">
      {{ props.error }}
      <span v-if="props.errorCode" class="mono dim git-error-code">
        {{ props.errorCode }}
      </span>
    </div>

    <Teleport to="body">
      <UiDialog
        :open="dialogOpen"
        :label="editing ? t('gitConnections.edit') : t('gitConnections.add')"
        width="620px"
        :static="pending"
        @close="!pending && emit('cancel')"
      >
        <div class="dlg-h">{{ editing ? t('gitConnections.edit') : t('gitConnections.add') }}</div>
        <form class="dlg-body" @submit.prevent="emit('save')">
          <UiFormGrid :cols="2">
            <UiField :label="t('gitConnections.provider')" :error="fieldErrors.provider">
              <UiSelect
                :id="fieldId('provider')"
                v-model="provider"
                :disabled="editing"
                @change="emit('clearField', 'provider')"
              >
                <option value="gitlab">GitLab</option>
                <option value="gitea">Gitea</option>
              </UiSelect>
            </UiField>
            <UiField :label="t('gitConnections.displayName')" :error="fieldErrors.displayName">
              <input
                :id="fieldId('displayName')"
                v-model="displayName"
                autocomplete="off"
                @input="emit('clearField', 'displayName')"
              />
            </UiField>
            <UiField span :label="t('gitConnections.baseUrl')" :error="fieldErrors.baseUrl">
              <input
                :id="fieldId('baseUrl')"
                v-model="baseUrl"
                :disabled="editing"
                placeholder="https://gitlab.example.com"
                autocomplete="off"
                spellcheck="false"
                class="mono"
                @input="emit('clearField', 'baseUrl')"
              />
            </UiField>
            <UiField :label="t('gitConnections.tokenUsername')" :error="fieldErrors.tokenUsername">
              <input
                :id="fieldId('tokenUsername')"
                v-model="tokenUsername"
                :placeholder="t('gitConnections.providerDefault')"
                autocomplete="off"
                spellcheck="false"
                class="mono"
                @input="emit('clearField', 'tokenUsername')"
              />
            </UiField>
            <UiField v-if="editing" :label="t('common.status')" :error="fieldErrors.status">
              <UiSelect
                :id="fieldId('status')"
                v-model="status"
                @change="emit('clearField', 'status')"
              >
                <option value="ACTIVE">ACTIVE</option>
                <option value="SUSPENDED">SUSPENDED</option>
              </UiSelect>
            </UiField>
          </UiFormGrid>
          <UiField
            :label="
              editing ? t('gitConnections.replaceAccessToken') : t('gitConnections.accessToken')
            "
            :error="fieldErrors.accessToken"
          >
            <input
              :id="fieldId('accessToken')"
              v-model="accessToken"
              type="password"
              :placeholder="
                editing
                  ? t('gitConnections.keepTokenPlaceholder')
                  : t('gitConnections.tokenPlaceholder')
              "
              autocomplete="new-password"
              spellcheck="false"
              class="mono"
              @input="emit('clearField', 'accessToken')"
            />
          </UiField>
          <label v-if="editing" class="chk">
            <input v-model="rotateWebhookSecret" type="checkbox" />
            {{ t('gitConnections.rotateSecret') }}
          </label>
          <p class="dlg-hint">
            {{ t('gitConnections.secretsHint') }}
          </p>
          <div v-if="formError" role="alert" class="ui-form-error">
            {{ formError }}
            <span v-if="formErrorCode" class="mono dim git-error-code">
              {{ formErrorCode }}
            </span>
          </div>
          <UiDialogActions>
            <UiButton variant="secondary" type="button" :disabled="pending" @click="emit('cancel')">
              {{ t('common.cancel') }}
            </UiButton>
            <UiButton variant="primary" type="submit" :disabled="pending">
              {{ editing ? t('common.save') : t('common.create') }}
            </UiButton>
          </UiDialogActions>
        </form>
      </UiDialog>

      <UiDialog
        :open="Boolean(webhookSecret)"
        :label="t('gitConnections.secretTitle')"
        width="520px"
        alert
        static
        @close="emit('dismissSecret')"
      >
        <div class="dlg-h">{{ t('gitConnections.secretTitle') }}</div>
        <div class="dlg-body" style="display: flex; flex-direction: column; gap: 12px">
          <p class="muted" style="margin: 0; font-size: 13px">
            <I18nText v-if="webhookSecretPath" keypath="gitConnections.secretBodyWithPath">
              <template #path
                ><span class="mono">{{ webhookSecretPath }}</span></template
              >
            </I18nText>
            <template v-else>{{ t('gitConnections.secretBody') }}</template>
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
          <UiDialogActions>
            <UiButton variant="primary" type="button" @click="emit('dismissSecret')">{{
              t('gitConnections.savedIt')
            }}</UiButton>
          </UiDialogActions>
        </div>
      </UiDialog>
    </Teleport>
  </section>
</template>

<style scoped>
.git-list-error {
  padding: 10px 16px;
  border-top: 1px solid var(--b1);
  color: var(--err);
  font-size: 12.5px;
}
.git-error-code {
  margin-left: 6px;
  font-size: 11px;
}
</style>
