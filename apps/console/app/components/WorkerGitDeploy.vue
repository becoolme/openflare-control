<script setup lang="ts">
import { computed } from 'vue'
import type {
  GitDeploymentJobInfo,
  GitInstallationInfo,
  GitRepositoryBindingInfo,
} from '~/composables/useConsoleApi'
import { formatGitTimestamp } from '~/utils/gitDeploy'

const props = defineProps<{
  installations: GitInstallationInfo[]
  binding: GitRepositoryBindingInfo | null
  latestJob: GitDeploymentJobInfo | null
  loading: boolean
  unavailable: boolean
  error: string | null
  pending: boolean
  editing: boolean
}>()

const installationId = defineModel<string>('installationId', { required: true })
const repository = defineModel<string>('repository', { required: true })
const branch = defineModel<string>('branch', { required: true })
const rootDirectory = defineModel<string>('rootDirectory', { required: true })
const installCommand = defineModel<string>('installCommand', { required: true })
const buildCommand = defineModel<string>('buildCommand', { required: true })

const emit = defineEmits<{
  edit: []
  cancel: []
  save: []
  disconnect: []
  reconnect: []
  redeploy: []
  cancelJob: []
}>()

/* Redeploy is gated on the binding projection: the plane only exposes
 * latestCommitSha when a commit exists for the current repo/branch, and a
 * disabled binding is rejected server-side — so the button never offers an
 * action the plane is guaranteed to reject. */
const canRedeploy = computed(
  () => props.binding?.status === 'ACTIVE' && Boolean(props.binding.latestCommitSha)
)

const activeInstallations = computed(() =>
  props.installations.filter((installation) => installation.status === 'ACTIVE')
)
const bindingInstallation = computed(() =>
  props.installations.find(
    (installation) => installation.installationId === props.binding?.installationId
  )
)
const showForm = computed(
  () =>
    !props.unavailable && activeInstallations.value.length > 0 && (props.editing || !props.binding)
)
const initiallyLoading = computed(() => props.loading && !props.binding && !props.latestJob)
const inpStyle =
  'padding: 7px 10px; background: var(--s2); border: 1px solid var(--b1); border-radius: 6px; color: inherit; font: inherit; outline: none; width: 100%'
const labelStyle = 'display: flex; flex-direction: column; gap: 6px; font-size: 12.5px'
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
      <span class="sec-t" style="font-size: 14px">GitHub deployments</span>
      <UiBadge v-if="binding" :tone="binding.status === 'ACTIVE' ? 'ok' : 'neu'" dot>
        {{ binding.status }}
      </UiBadge>
      <div style="flex: 1"></div>
      <UiButton
        v-if="canRedeploy"
        variant="secondary"
        size="sm"
        :disabled="pending"
        @click="emit('redeploy')"
      >
        Redeploy
      </UiButton>
      <UiButton v-if="binding && !editing" variant="secondary" size="sm" @click="emit('edit')">
        Edit
      </UiButton>
      <UiButton
        v-if="binding?.status === 'ACTIVE'"
        variant="secondary"
        size="sm"
        :disabled="pending"
        @click="emit('disconnect')"
      >
        Disconnect
      </UiButton>
      <UiButton
        v-if="binding?.status === 'DISABLED'"
        variant="secondary"
        size="sm"
        :disabled="pending"
        @click="emit('reconnect')"
      >
        Connect
      </UiButton>
    </div>

    <div v-if="initiallyLoading" class="muted" style="padding: 14px 16px">Loading…</div>
    <div v-else-if="unavailable" class="muted" style="padding: 14px 16px">Not configured</div>

    <template v-else>
      <div v-if="binding && !editing" style="padding: 12px 16px; font-size: 13px">
        <div style="display: grid; grid-template-columns: 140px minmax(0, 1fr); row-gap: 8px">
          <span class="muted">Repository</span>
          <a
            class="mono"
            :href="`https://github.com/${binding.repository}`"
            target="_blank"
            rel="noopener"
            style="color: inherit; word-break: break-all"
            >{{ binding.repository }}</a
          >
          <span class="muted">Installation</span>
          <span class="mono">{{
            bindingInstallation?.accountLogin ?? binding.installationId
          }}</span>
          <span class="muted">Branch</span><span class="mono">{{ binding.branch }}</span>
          <span class="muted">Root directory</span
          ><span class="mono">{{ binding.rootDirectory }}</span>
          <span class="muted">Install command</span
          ><span class="mono" style="word-break: break-all">{{
            binding.installCommand ?? '—'
          }}</span>
          <span class="muted">Build command</span
          ><span class="mono" style="word-break: break-all">{{ binding.buildCommand ?? '—' }}</span>
          <span class="muted">Updated</span><span>{{ formatGitTimestamp(binding.updatedAt) }}</span>
        </div>
      </div>

      <form
        v-if="showForm"
        style="padding: 14px 16px; display: flex; flex-direction: column; gap: 12px"
        @submit.prevent="emit('save')"
      >
        <div style="display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px">
          <label :style="labelStyle">
            <span class="muted">Installation</span>
            <select v-model="installationId" :style="inpStyle">
              <option v-if="!installationId" value="" disabled>Installation</option>
              <option
                v-for="installation in activeInstallations"
                :key="installation.installationId"
                :value="installation.installationId"
              >
                {{ installation.accountLogin }} · {{ installation.installationId }}
              </option>
            </select>
          </label>
          <label :style="labelStyle">
            <span class="muted">Repository</span>
            <input v-model="repository" placeholder="owner/repo" :style="inpStyle" class="mono" />
          </label>
          <label :style="labelStyle">
            <span class="muted">Branch</span>
            <input v-model="branch" placeholder="main" :style="inpStyle" class="mono" />
          </label>
          <label :style="labelStyle">
            <span class="muted">Root directory</span>
            <input v-model="rootDirectory" placeholder="." :style="inpStyle" class="mono" />
          </label>
          <label :style="labelStyle">
            <span class="muted">Install command</span>
            <input v-model="installCommand" :style="inpStyle" class="mono" />
          </label>
          <label :style="labelStyle">
            <span class="muted">Build command</span>
            <input v-model="buildCommand" :style="inpStyle" class="mono" />
          </label>
        </div>
        <div style="display: flex; justify-content: flex-end; gap: 8px">
          <UiButton v-if="binding" variant="secondary" size="sm" @click="emit('cancel')">
            Cancel
          </UiButton>
          <UiButton variant="primary" size="sm" type="submit" :disabled="pending">
            {{ binding?.status === 'ACTIVE' ? 'Update' : 'Connect' }}
          </UiButton>
        </div>
      </form>

      <div
        v-if="!binding && !showForm && !error"
        class="muted"
        style="padding: 14px 16px; font-size: 13px"
      >
        <div
          v-if="installations.length === 0"
          style="display: flex; align-items: center; gap: 10px"
        >
          <span>No installations</span>
          <UiButton variant="secondary" size="sm" to="/settings#github">Add installation</UiButton>
        </div>
        <div
          v-else-if="activeInstallations.length === 0"
          style="display: flex; align-items: center; gap: 10px"
        >
          <span>No active installations</span>
          <UiButton variant="secondary" size="sm" to="/settings#github">
            Manage installations
          </UiButton>
        </div>
        <template v-else>Not configured</template>
      </div>

      <div v-if="binding || latestJob" style="padding: 12px 16px; border-top: 1px solid var(--b1)">
        <div class="sec-t" style="font-size: 13px; margin-bottom: 8px">Latest deployment</div>
        <GitDeploymentSummary :job="latestJob" :pending="pending" @cancel="emit('cancelJob')" />
      </div>
    </template>

    <div
      v-if="error"
      role="alert"
      style="
        padding: 10px 16px;
        border-top: 1px solid var(--b1);
        color: var(--err);
        font-size: 12.5px;
      "
    >
      {{ error }}
    </div>
  </section>
</template>
