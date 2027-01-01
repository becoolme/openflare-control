<script setup lang="ts">
import { computed } from 'vue'
import type { GitDeploymentJobInfo } from '~/composables/useConsoleApi'
import { useI18n } from '~/composables/useI18n'
import { OPERATOR_DOCS } from '~/utils/operatorDocs'
import {
  formatGitTimestamp,
  gitDeploymentBuildLogTail,
  gitDeploymentCancelRequested,
  gitDeploymentError,
  gitDeploymentStatusTime,
  gitDeploymentTone,
  isTerminalGitDeploymentStatus,
  shortCommitSha,
} from '~/utils/gitDeploy'

const { t } = useI18n()
const props = defineProps<{
  job: GitDeploymentJobInfo | null
  unavailable?: boolean
  error?: string | null
  pending?: boolean
  readOnly?: boolean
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
const cancelRequested = computed(
  () => props.job !== null && gitDeploymentCancelRequested(props.job)
)
const buildLogTail = computed(() => (props.job ? gitDeploymentBuildLogTail(props.job) : null))
// Whitespace-exact label lives in a computed so template reformatting can
// never alter the rendered copy.
const buildLogTailLabel = computed(() =>
  buildLogTail.value?.outputTruncated
    ? t('gitDeployments.buildOutputTailTruncated')
    : t('gitDeployments.buildOutputTail')
)
</script>

<template>
  <div v-if="error" role="alert" style="color: var(--err); font-size: 12.5px">{{ error }}</div>
  <div v-else-if="unavailable" class="muted" style="font-size: 13px">
    <OperatorSetup
      :docs="OPERATOR_DOCS.githubInstallations"
      message-key="gitDeployments.notConfigured"
    />
  </div>
  <div v-else-if="!job" class="muted" style="font-size: 13px">{{
    t('gitDeployments.noDeployments')
  }}</div>
  <div v-else style="display: flex; flex-direction: column; gap: 8px">
    <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 13px">
      <UiBadge :tone="gitDeploymentTone(job.status)" dot>{{ job.status }}</UiBadge>
      <UiBadge v-if="cancelRequested" tone="warn" dot>{{
        t('gitDeployments.cancelRequested')
      }}</UiBadge>
      <span class="mono" :title="job.commitSha">{{ shortCommitSha(job.commitSha) }}</span>
      <span class="mono dim" style="min-width: 0; overflow-wrap: anywhere"
        >{{ job.repository }} · {{ job.branch }}</span
      >
      <span class="muted sm">{{ formatGitTimestamp(gitDeploymentStatusTime(job)) }}</span>
      <div style="flex: 1"></div>
      <UiButton
        v-if="cancellable && !readOnly"
        variant="secondary"
        size="sm"
        :disabled="pending"
        @click="emit('cancel')"
      >
        {{ t('common.cancel') }}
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
        <div class="muted">{{ t('common.created') }}</div>
        <div>{{ formatGitTimestamp(job.createdAt) }}</div>
      </div>
      <div>
        <div class="muted">{{ t('gitDeployments.started') }}</div>
        <div>{{ formatGitTimestamp(job.claimedAt) }}</div>
      </div>
      <div>
        <div class="muted">{{ t('gitDeployments.finished') }}</div>
        <div>{{ formatGitTimestamp(job.finishedAt) }}</div>
      </div>
    </div>
    <div v-if="buildLogTail" style="display: flex; flex-direction: column; gap: 6px">
      <div class="muted" style="font-size: 12px">
        {{ buildLogTailLabel }}
      </div>
      <div v-if="buildLogTail.omitted === 'too-large'" class="muted" style="font-size: 12.5px">
        {{ t('gitDeployments.outputOmitted') }}
      </div>
      <template v-else>
        <div v-if="buildLogTail.stdout">
          <div class="muted" style="font-size: 12px">{{ t('gitDeployments.stdout') }}</div>
          <pre class="build-log-tail">{{ buildLogTail.stdout }}</pre>
        </div>
        <div v-if="buildLogTail.stderr">
          <div class="muted" style="font-size: 12px">{{ t('gitDeployments.stderr') }}</div>
          <pre class="build-log-tail">{{ buildLogTail.stderr }}</pre>
        </div>
        <div
          v-if="!buildLogTail.stdout && !buildLogTail.stderr"
          class="muted"
          style="font-size: 12.5px"
        >
          {{ t('gitDeployments.noOutput') }}
        </div>
      </template>
    </div>
  </div>
</template>

<style scoped>
.build-log-tail {
  margin: 2px 0 0;
  max-height: 180px;
  overflow: auto;
  white-space: pre-wrap;
  word-break: break-word;
  font-size: 12px;
  line-height: 1.45;
  padding: 8px;
  border: 1px solid var(--b1);
  border-radius: 6px;
  background: var(--s2);
}
</style>
