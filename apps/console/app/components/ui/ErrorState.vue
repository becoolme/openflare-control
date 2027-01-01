<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'
import { useCopy } from '~/composables/useCopy'
import { useI18n } from '~/composables/useI18n'
import {
  consoleErrorDetailText,
  consoleErrorSummaryKey,
  consoleErrorUsesServerMessage,
  isPlainConsoleError,
  normalizeConsoleError,
} from '~/utils/consoleError'
import UiButton from './Button.vue'
import UiIcon from './Icon.vue'

const props = withDefaults(
  defineProps<{
    /** ConsoleApiError, Error, ActionErrorInfo, or a plain message string. */
    error: unknown
    /** Wired to the loader or list refresh for the failed section. */
    retry?: () => void | Promise<void>
    /** Compact form for inline form and row errors instead of a full banner. */
    inline?: boolean
    /** Advisory/background errors can announce as status instead of alert. */
    role?: 'alert' | 'status'
    /** Override the retry button label when the action is a reload. */
    retryLabel?: string
    /** Localized section context ("Could not load instances") shown above the
     *  summary, so a generic server/network line still says what failed. */
    title?: string
  }>(),
  { retry: undefined, inline: false, role: 'alert', retryLabel: undefined, title: undefined }
)
const { t } = useI18n()
const { copy } = useCopy()
const copied = ref(false)
let copiedTimer: ReturnType<typeof setTimeout> | undefined

const info = computed(() => normalizeConsoleError(props.error))
const plain = computed(() => (info.value ? isPlainConsoleError(info.value) : false))
const summary = computed(() => {
  if (!info.value) return ''
  if (plain.value) return info.value.rawMessage || t('errorState.generic')
  if (consoleErrorUsesServerMessage(info.value)) return info.value.rawMessage
  return t(consoleErrorSummaryKey(info.value))
})
/** Full text for Copy: always carries the server message for a support report. */
const copyText = computed(() => (info.value ? consoleErrorDetailText(info.value) : ''))
/** Shown text skips the server message when the summary already shows it
 *  verbatim, so Details never repeats the visible line. */
const detail = computed(() =>
  info.value
    ? consoleErrorDetailText(info.value, {
        omitMessage: Boolean(info.value.rawMessage) && summary.value === info.value.rawMessage,
      })
    : ''
)
const hasDetail = computed(() => !plain.value && Boolean(detail.value))

async function copyDetails() {
  if (!copyText.value) return
  if (!(await copy(copyText.value))) {
    copied.value = false
    return
  }
  copied.value = true
  if (copiedTimer) clearTimeout(copiedTimer)
  copiedTimer = setTimeout(() => {
    copied.value = false
  }, 1800)
}

onBeforeUnmount(() => {
  if (copiedTimer) clearTimeout(copiedTimer)
})
</script>

<template>
  <div
    v-if="info"
    class="error-state"
    :class="inline ? 'error-state-inline' : 'bn err'"
    :role="role"
  >
    <UiIcon v-if="!inline" name="x" :size="15" />
    <div class="error-state-body">
      <div class="error-state-row">
        <div class="error-state-text">
          <strong v-if="title" class="error-state-title">{{ title }}</strong>
          <span class="error-state-summary">{{ summary }}</span>
        </div>
        <UiButton v-if="retry" size="sm" class="error-state-retry" @click="retry()">{{
          retryLabel ?? t('common.retry')
        }}</UiButton>
      </div>
      <details v-if="hasDetail" class="error-state-details">
        <summary>{{ t('common.details') }}</summary>
        <pre class="error-state-pre">{{ detail }}</pre>
        <div class="error-state-actions">
          <UiButton
            size="sm"
            :aria-label="t('errorState.copyDetails')"
            data-error-copy
            @click="copyDetails"
            >{{ copied ? t('common.copied') : t('common.copy') }}</UiButton
          >
        </div>
      </details>
    </div>
  </div>
</template>

<style scoped>
.error-state-body {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.error-state-row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}
.error-state-text {
  flex: 1;
  min-width: 160px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.error-state-title {
  font-weight: 600;
}
.error-state-inline {
  color: var(--err);
  font-size: 12.5px;
  line-height: 1.5;
}
.error-state-inline .error-state-row {
  justify-content: flex-start;
  align-items: baseline;
  gap: 8px;
}
.error-state-inline .error-state-text {
  min-width: 0;
  flex: 0 1 auto;
  flex-direction: row;
  flex-wrap: wrap;
  column-gap: 6px;
}
.error-state-details {
  font-size: 12px;
}
.error-state-details summary {
  cursor: pointer;
  color: var(--t3);
  user-select: none;
}
.error-state-pre {
  margin: 6px 0 0;
  padding: 8px 10px;
  border-radius: 7px;
  background: var(--s2);
  border: 1px solid var(--b1);
  color: var(--t2);
  font-family: 'Geist Mono', monospace;
  font-size: 11.5px;
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 220px;
  overflow: auto;
}
.error-state-actions {
  margin-top: 6px;
}
</style>
