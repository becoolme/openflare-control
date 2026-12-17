<script setup lang="ts">
/**
 * Shared git source binding form for Workers and standalone apps. The wrapper
 * owns validation and API calls, passing field errors and capability flags;
 * the form layout and field controls stay in one implementation.
 */
import { computed, ref } from 'vue'
import type { GitProviderId } from '~/composables/useConsoleApi'
import { useI18n } from '~/composables/useI18n'

type InstallationOption = { installationId: string; accountLogin: string }
type ConnectionOption = {
  connectionId: string
  provider: GitProviderId
  displayName: string
  baseUrl: string
}
interface GitSourceFormFieldErrors {
  scope?: string
  repository?: string
  branch?: string
  rootDirectory?: string
  watchPaths?: string
  installCommand?: string
  buildCommand?: string
  dockerfilePath?: string
  buildTarget?: string
}
const props = withDefaults(
  defineProps<{
    formLabel: string
    idPrefix: string
    providerNames?: Record<GitProviderId, string>
    providers?: GitProviderId[]
    installations?: InstallationOption[]
    connections?: ConnectionOption[]
    fieldErrors?: GitSourceFormFieldErrors
    error?: string | null
    errorCode?: string | null
    pending?: boolean
    allowBrowse?: boolean
    browsing?: boolean
    showInstallCommands?: boolean
    showCancel?: boolean
    showChangeSourceWarning?: boolean
    submitLabel: string
  }>(),
  {
    providers: () => ['github'] as GitProviderId[],
    installations: () => [],
    connections: () => [],
    fieldErrors: () => ({}),
    error: null,
    errorCode: null,
    pending: false,
    allowBrowse: false,
    browsing: false,
    showInstallCommands: false,
    showCancel: true,
    showChangeSourceWarning: false,
  }
)
const { t } = useI18n()
const emit = defineEmits<{
  save: []
  cancel: []
  toggleBrowse: []
}>()
const provider = defineModel<GitProviderId>('provider', { default: 'github' })
const installationId = defineModel<string>('installationId', { required: true })
const connectionId = defineModel<string>('connectionId', { default: '' })
const repository = defineModel<string>('repository', { required: true })
const branch = defineModel<string>('branch', { required: true })
const rootDirectory = defineModel<string>('rootDirectory', { required: true })
const watchPaths = defineModel<string>('watchPaths', { default: '' })
const installCommand = defineModel<string>('installCommand', { default: '' })
const buildCommand = defineModel<string>('buildCommand', { default: '' })

const providerLabel = (id: GitProviderId) =>
  props.providerNames?.[id] ?? (id === 'github' ? 'GitHub' : id === 'gitlab' ? 'GitLab' : 'Gitea')
const providerConnections = computed(() =>
  props.connections.filter((connection) => connection.provider === provider.value)
)
const formEl = ref<HTMLFormElement | null>(null)
defineExpose({ formEl })
function changeProvider(value: unknown) {
  const next: GitProviderId = value === 'gitlab' || value === 'gitea' ? value : 'github'
  provider.value = next
  if (next !== 'github') {
    connectionId.value =
      props.connections.find((connection) => connection.provider === next)?.connectionId ?? ''
  }
}
function hasError(field: keyof GitSourceFormFieldErrors) {
  return Boolean(props.fieldErrors?.[field])
}
const ERROR_SUFFIX: Record<keyof GitSourceFormFieldErrors, string> = {
  scope: 'scope',
  repository: 'repository',
  branch: 'branch',
  rootDirectory: 'root',
  watchPaths: 'watch',
  installCommand: 'install',
  buildCommand: 'build',
  dockerfilePath: 'dockerfile-path',
  buildTarget: 'build-target',
}
function errorId(field: keyof GitSourceFormFieldErrors) {
  return `${props.idPrefix}-${ERROR_SUFFIX[field]}-error`
}
</script>

<template>
  <form
    ref="formEl"
    :aria-label="formLabel"
    style="padding: 14px 16px; display: flex; flex-direction: column; gap: 12px"
    novalidate
    @submit.prevent="emit('save')"
  >
    <div style="display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px">
      <label v-if="providers.length > 1" class="control-field">
        <span class="muted">{{ t('gitSource.provider') }}</span>
        <UiSelect :model-value="provider" @update:model-value="changeProvider">
          <option v-for="id in providers" :key="id" :value="id">{{ providerLabel(id) }}</option>
        </UiSelect>
      </label>
      <label v-if="provider !== 'github'" class="control-field">
        <span class="muted">{{ t('gitSource.connection') }}</span>
        <UiSelect
          v-model="connectionId"
          required
          :aria-invalid="hasError('scope') ? 'true' : undefined"
          :aria-describedby="hasError('scope') ? errorId('scope') : undefined"
        >
          <option v-if="!connectionId" value="" disabled>{{ t('gitSource.connection') }}</option>
          <option
            v-for="connection in providerConnections"
            :key="connection.connectionId"
            :value="connection.connectionId"
          >
            {{ connection.displayName }} · {{ connection.baseUrl }}
          </option>
        </UiSelect>
        <span v-if="hasError('scope')" :id="errorId('scope')" class="git-error" role="alert">{{
          fieldErrors.scope
        }}</span>
      </label>
      <label v-else class="control-field">
        <span class="muted">{{ t('gitSource.installation') }}</span>
        <UiSelect
          :id="`${idPrefix}-installation`"
          v-model="installationId"
          required
          :aria-label="t('gitSource.installationAria')"
          :aria-invalid="hasError('scope') ? 'true' : undefined"
          :aria-describedby="hasError('scope') ? errorId('scope') : undefined"
        >
          <option v-if="!installationId" value="" disabled>{{
            t('gitSource.installation')
          }}</option>
          <option
            v-for="installation in installations"
            :key="installation.installationId"
            :value="installation.installationId"
          >
            {{ installation.accountLogin }} · {{ installation.installationId }}
          </option>
        </UiSelect>
        <span v-if="hasError('scope')" :id="errorId('scope')" class="git-error" role="alert">{{
          fieldErrors.scope
        }}</span>
      </label>
      <label class="control-field">
        <span class="muted">{{ t('gitSource.repository') }}</span>
        <input
          :id="`${idPrefix}-repository`"
          v-model="repository"
          :placeholder="provider === 'gitlab' ? 'group/project' : 'owner/repo'"
          class="mono"
          :aria-label="t('gitSource.repository')"
          :aria-invalid="hasError('repository') ? 'true' : undefined"
          :aria-describedby="hasError('repository') ? errorId('repository') : undefined"
        />
        <span
          v-if="hasError('repository')"
          :id="errorId('repository')"
          class="git-error"
          role="alert"
          >{{ fieldErrors.repository }}</span
        >
      </label>
      <label class="control-field">
        <span class="muted">{{ t('gitSource.branch') }}</span>
        <input
          :id="`${idPrefix}-branch`"
          v-model="branch"
          placeholder="main"
          class="mono"
          :aria-label="t('gitSource.branch')"
          :aria-invalid="hasError('branch') ? 'true' : undefined"
          :aria-describedby="hasError('branch') ? errorId('branch') : undefined"
        />
        <span v-if="hasError('branch')" :id="errorId('branch')" class="git-error" role="alert">{{
          fieldErrors.branch
        }}</span>
      </label>
      <label class="control-field">
        <span class="muted">{{ t('gitSource.rootDirectory') }}</span>
        <input
          :id="`${idPrefix}-root-directory`"
          v-model="rootDirectory"
          placeholder="."
          class="mono"
          :aria-label="t('gitSource.rootDirectory')"
          :aria-invalid="hasError('rootDirectory') ? 'true' : undefined"
          :aria-describedby="hasError('rootDirectory') ? errorId('rootDirectory') : undefined"
        />
        <span
          v-if="hasError('rootDirectory')"
          :id="errorId('rootDirectory')"
          class="git-error"
          role="alert"
          >{{ fieldErrors.rootDirectory }}</span
        >
      </label>
      <label class="control-field">
        <span class="muted">{{ t('gitSource.watchPaths') }}</span>
        <input
          :id="`${idPrefix}-watch-paths`"
          v-model="watchPaths"
          placeholder="packages/shared/**, docs/**"
          class="mono"
          :aria-label="t('gitSource.watchPaths')"
          :aria-invalid="hasError('watchPaths') ? 'true' : undefined"
          :aria-describedby="hasError('watchPaths') ? errorId('watchPaths') : undefined"
        />
        <span
          v-if="hasError('watchPaths')"
          :id="errorId('watchPaths')"
          class="git-error"
          role="alert"
          >{{ fieldErrors.watchPaths }}</span
        >
      </label>
      <template v-if="showInstallCommands">
        <label class="control-field">
          <span class="muted">{{ t('gitSource.installCommand') }}</span>
          <input
            :id="`${idPrefix}-install-command`"
            v-model="installCommand"
            class="mono"
            maxlength="1024"
            :aria-label="t('gitSource.installCommand')"
            :aria-invalid="hasError('installCommand') ? 'true' : undefined"
            :aria-describedby="hasError('installCommand') ? errorId('installCommand') : undefined"
          />
          <span
            v-if="hasError('installCommand')"
            :id="errorId('installCommand')"
            class="git-error"
            role="alert"
            >{{ fieldErrors.installCommand }}</span
          >
        </label>
        <label class="control-field">
          <span class="muted">{{ t('gitSource.buildCommand') }}</span>
          <input
            :id="`${idPrefix}-build-command`"
            v-model="buildCommand"
            class="mono"
            maxlength="1024"
            :aria-label="t('gitSource.buildCommand')"
            :aria-invalid="hasError('buildCommand') ? 'true' : undefined"
            :aria-describedby="hasError('buildCommand') ? errorId('buildCommand') : undefined"
          />
          <span
            v-if="hasError('buildCommand')"
            :id="errorId('buildCommand')"
            class="git-error"
            role="alert"
            >{{ fieldErrors.buildCommand }}</span
          >
        </label>
      </template>
      <slot name="extra-fields" />
    </div>
    <p v-if="error" role="alert" class="git-form-error">
      {{ error }}
      <span v-if="errorCode" class="mono dim" style="margin-left: 6px; font-size: 11px">
        {{ errorCode }}
      </span>
    </p>
    <UiButton
      v-if="allowBrowse"
      size="sm"
      style="align-self: flex-start; justify-self: start"
      type="button"
      @click="emit('toggleBrowse')"
      >{{
        browsing ? t('gitSource.closeRepositoryList') : t('gitSource.browseRepositories')
      }}</UiButton
    >
    <p v-if="showChangeSourceWarning" class="muted">
      {{ t('gitSource.changeSourceWarning') }}
    </p>
    <slot v-if="browsing" name="picker" />
    <div class="pnl-form-acts">
      <UiButton
        v-if="showCancel"
        variant="secondary"
        size="sm"
        type="button"
        @click="emit('cancel')"
        >{{ t('common.cancel') }}</UiButton
      >
      <UiButton variant="primary" size="sm" type="submit" :disabled="pending">{{
        submitLabel
      }}</UiButton>
    </div>
  </form>
</template>

<style scoped>
.control-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
  font-size: 12.5px;
}
.control-field input,
.control-field select {
  min-width: 0;
}
.git-error,
.git-form-error {
  color: var(--err);
  font-size: 12.5px;
}
.git-form-error {
  margin: 0;
}
</style>
