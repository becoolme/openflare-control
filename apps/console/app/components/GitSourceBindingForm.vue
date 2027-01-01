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
</script>

<template>
  <form
    ref="formEl"
    :aria-label="formLabel"
    class="git-binding-form"
    novalidate
    @submit.prevent="emit('save')"
  >
    <UiFormGrid :cols="2">
      <UiField v-if="providers.length > 1" :label="t('gitSource.provider')">
        <UiSelect :model-value="provider" @update:model-value="changeProvider">
          <option v-for="id in providers" :key="id" :value="id">{{ providerLabel(id) }}</option>
        </UiSelect>
      </UiField>
      <UiField
        v-if="provider !== 'github'"
        :label="t('gitSource.connection')"
        :error="fieldErrors.scope"
      >
        <UiSelect v-model="connectionId" required>
          <option v-if="!connectionId" value="" disabled>{{ t('gitSource.connection') }}</option>
          <option
            v-for="connection in providerConnections"
            :key="connection.connectionId"
            :value="connection.connectionId"
          >
            {{ connection.displayName }} · {{ connection.baseUrl }}
          </option>
        </UiSelect>
      </UiField>
      <UiField v-else :label="t('gitSource.installation')" :error="fieldErrors.scope">
        <UiSelect
          :id="`${idPrefix}-installation`"
          v-model="installationId"
          required
          :aria-label="t('gitSource.installationAria')"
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
      </UiField>
      <UiField :label="t('gitSource.repository')" :error="fieldErrors.repository">
        <input
          :id="`${idPrefix}-repository`"
          v-model="repository"
          :placeholder="provider === 'gitlab' ? 'group/project' : 'owner/repo'"
          class="mono"
        />
      </UiField>
      <UiField :label="t('gitSource.branch')" :error="fieldErrors.branch">
        <input :id="`${idPrefix}-branch`" v-model="branch" placeholder="main" class="mono" />
      </UiField>
      <UiField :label="t('gitSource.rootDirectory')" :error="fieldErrors.rootDirectory">
        <input
          :id="`${idPrefix}-root-directory`"
          v-model="rootDirectory"
          placeholder="."
          class="mono"
        />
      </UiField>
      <UiField :label="t('gitSource.watchPaths')" :error="fieldErrors.watchPaths">
        <input
          :id="`${idPrefix}-watch-paths`"
          v-model="watchPaths"
          placeholder="packages/shared/**, docs/**"
          class="mono"
        />
      </UiField>
      <template v-if="showInstallCommands">
        <UiField :label="t('gitSource.installCommand')" :error="fieldErrors.installCommand">
          <input
            :id="`${idPrefix}-install-command`"
            v-model="installCommand"
            class="mono"
            maxlength="1024"
          />
        </UiField>
        <UiField :label="t('gitSource.buildCommand')" :error="fieldErrors.buildCommand">
          <input
            :id="`${idPrefix}-build-command`"
            v-model="buildCommand"
            class="mono"
            maxlength="1024"
          />
        </UiField>
      </template>
      <slot name="extra-fields" />
    </UiFormGrid>
    <p v-if="error" role="alert" class="ui-form-error">
      {{ error }}
      <span v-if="errorCode" class="mono dim git-form-error-code">
        {{ errorCode }}
      </span>
    </p>
    <UiButton
      v-if="allowBrowse"
      size="sm"
      class="git-browse"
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
    <UiFormActions>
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
    </UiFormActions>
  </form>
</template>

<style scoped>
.git-binding-form {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 14px 16px;
}
.git-form-error-code {
  margin-left: 6px;
  font-size: 11px;
}
.git-browse {
  align-self: flex-start;
}
</style>
