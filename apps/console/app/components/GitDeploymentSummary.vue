<script setup lang="ts">
import { computed } from 'vue'
import type { GitDeploymentJobInfo } from '~/composables/useConsoleApi'
import {
  formatGitTimestamp,
  gitDeploymentCancelRequested,
  gitDeploymentError,
  gitDeploymentStatusTime,
  gitDeploymentTone,
  isTerminalGitDeploymentStatus,
  shortCommitSha,
} from '~/utils/gitDeploy'

const props = defineProps<{
  job: GitDeploymentJobInfo | null
  unavailable?: boolean
  error?: string | null
  pending?: boolean
}>()

const emit = defineEmits<{
  cancel: []
}>()

const deploymentError = computed(() => (props.job ? gitDeploymentError(props.job) : null))
const cancellable = computed(
  () =>
    props.job !== null &&
    !isTerminalGitDeploymentStatus(props.job.status) &&
    !gitDeploymentCancelRequested(props.job)
)
const cancelRequested = computed(() => props.job !== null && gitDeploymentCancelRequested(props.job))
</script>

<template>
  <div v-if="error" role="alert" style="color: var(--err); font-size: 12.5px">{{ error }}</div>
  <div v-else-if="unavailable" class="muted" style="font-size: 13px">Not configured</div>
  <div v-else-if="!job" class="muted" style="font-size: 13px">No deployments</div>
  <div v-else style="display: flex; flex-direction: column; gap: 8px">
    <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 13px">
      <UiBadge :tone="gitDeploymentTone(job.status)" dot>{{ job.status }}</UiBadge>
      <UiBadge v-if="cancelRequested" tone="warn" dot>cancel requested</UiBadge>
      <span class="mono" :title="job.commitSha">{{ shortCommitSha(job.commitSha) }}</span>
      <span class="mono dim">{{ job.repository }} · {{ job.branch }}</span>
      <span class="muted sm">{{ formatGitTimestamp(gitDeploymentStatusTime(job)) }}</span>
      <div style="flex: 1"></div>
      <UiButton
        v-if="cancellable"
        variant="secondary"
        size="sm"
        :disabled="pending"
        @click="emit('cancel')"
      >
        Cancel
      </UiButton>
    </div>
    <div
      v-if="deploymentError"
      style="color: var(--err); font-size: 12.5px; word-break: break-word"
    >
      {{ deploymentError }}
    </div>
    <div
      style="
        display: grid;
        grid-template-columns: repeat(3, minmax(0, 1fr));
        gap: 8px;
        font-size: 12.5px;
      "
    >
      <div>
        <div class="muted">Created</div>
        <div>{{ formatGitTimestamp(job.createdAt) }}</div>
      </div>
      <div>
        <div class="muted">Started</div>
        <div>{{ formatGitTimestamp(job.claimedAt) }}</div>
      </div>
      <div>
        <div class="muted">Finished</div>
        <div>{{ formatGitTimestamp(job.finishedAt) }}</div>
      </div>
    </div>
  </div>
</template>
