<script setup lang="ts">
import type { AdvisorySeverity, SystemAdvisory } from '../composables/useConsoleApi'
import { useI18n } from '../composables/useI18n'
import { useVisiblePolling } from '../composables/useVisiblePolling'
import { renderAdvisoryMarkdown } from '../utils/advisoryMarkdown'
import { safeHttpUrl } from '../utils/safeHttpUrl'

const POLL_MS = 30 * 60 * 1000
const { t } = useI18n()
const { active, error, refresh, dismiss } = useAdvisories()
const toasts = useToasts()
const feedErrorDismissed = ref(false)
watch(error, () => (feedErrorDismissed.value = false))
function retryFeed() {
  feedErrorDismissed.value = false
  void refresh()
}
const pollingActive = ref(true)
const isHidden = () => typeof document !== 'undefined' && document.hidden

const banners = computed(() => active.value.filter((advisory) => advisory.announce === 'banner'))
const modal = computed(() => active.value.find((advisory) => advisory.announce === 'modal') ?? null)
const advisoryUrl = (advisory: SystemAdvisory) => safeHttpUrl(advisory.url, { allow: ['https:'] })
const modalUrl = computed(() => (modal.value ? advisoryUrl(modal.value) : null))
const dismissing = ref<string | null>(null)

const tone = (severity: AdvisorySeverity): 'info' | 'warn' | 'err' =>
  severity === 'critical' || severity === 'high' ? 'err' : severity === 'medium' ? 'warn' : 'info'

const icon = (severity: AdvisorySeverity): 'warn' | 'info' =>
  tone(severity) === 'info' ? 'info' : 'warn'

const SEVERITY_KEYS = {
  info: 'advisory.severity.info',
  low: 'advisory.severity.low',
  medium: 'advisory.severity.medium',
  high: 'advisory.severity.high',
  critical: 'advisory.severity.critical',
} as const
// Unknown severities from a newer plane fall back to the raw value.
const severityLabel = (severity: AdvisorySeverity) =>
  severity in SEVERITY_KEYS ? t(SEVERITY_KEYS[severity]) : severity

const remediation = (advisory: SystemAdvisory) =>
  renderAdvisoryMarkdown(advisory.remediation ?? advisory.summary)

async function acknowledge(advisory: SystemAdvisory) {
  if (dismissing.value) return
  dismissing.value = advisory.id
  try {
    await dismiss(advisory.id)
    toasts.ok(t('advisory.acknowledgedToast', { id: advisory.id }))
  } catch (e) {
    toasts.err(e instanceof Error ? e.message : String(e))
  } finally {
    dismissing.value = null
  }
}

useVisiblePolling(() => refresh(), POLL_MS, pollingActive)
onMounted(() => {
  if (!isHidden()) void refresh()
})
</script>

<template>
  <div v-if="error && !feedErrorDismissed" class="advisories" data-advisory-feed-error>
    <UiBanner tone="warn" icon="warn" role="status">
      <span>{{ t('advisory.feedFailed', { error: String(error) }) }}</span>
      <UiButton size="sm" @click="retryFeed">{{ t('common.retry') }}</UiButton>
      <UiButton
        size="sm"
        :aria-label="t('advisory.dismissFeedError')"
        @click="feedErrorDismissed = true"
        >{{ t('common.dismiss') }}</UiButton
      >
    </UiBanner>
  </div>
  <div v-if="banners.length" class="advisories" data-advisory-banners>
    <UiBanner
      v-for="advisory in banners"
      :key="advisory.id"
      :tone="tone(advisory.severity)"
      :icon="icon(advisory.severity)"
    >
      <div class="advisory-row">
        <div class="advisory-body">
          <b>{{ advisory.title }}</b>
          <span class="advisory-severity">{{ severityLabel(advisory.severity) }}</span>
          <p class="advisory-summary">{{ advisory.summary }}</p>
          <p
            v-if="advisory.remediation"
            class="advisory-remediation"
            v-html="remediation(advisory)"
          />
          <p v-if="advisory.fixedIn" class="advisory-fixed">
            <I18nText keypath="advisory.fixedIn"
              ><template #version
                ><b>{{ advisory.fixedIn }}</b></template
              ></I18nText
            >
            <a
              v-if="advisoryUrl(advisory)"
              :href="advisoryUrl(advisory) ?? undefined"
              target="_blank"
              rel="noopener noreferrer"
              >{{ t('common.details') }}</a
            >
          </p>
        </div>
        <button
          type="button"
          class="advisory-dismiss"
          :disabled="dismissing === advisory.id"
          :aria-label="t('advisory.dismissAria', { title: advisory.title })"
          :aria-busy="dismissing === advisory.id || undefined"
          @click="acknowledge(advisory)"
        >
          {{ dismissing === advisory.id ? t('advisory.dismissing') : t('common.dismiss') }}
        </button>
      </div>
    </UiBanner>
  </div>

  <UiDialog
    :open="modal"
    :title="modal?.title"
    :alert="modal?.severity === 'critical'"
    width="min(560px, 100%)"
    static
    @close="modal && acknowledge(modal)"
  >
    <div v-if="modal" class="advisory-modal" data-advisory-modal>
      <div class="advisory-meta">
        <UiBadge
          :tone="
            tone(modal.severity) === 'info'
              ? 'info'
              : tone(modal.severity) === 'warn'
                ? 'warn'
                : 'err'
          "
          dot
        >
          {{ severityLabel(modal.severity) }}
        </UiBadge>
        <span class="mono dim">{{ modal.id }}</span>
      </div>
      <p>{{ modal.summary }}</p>
      <div v-if="modal.remediation" class="advisory-remediation" v-html="remediation(modal)" />
      <p v-if="modal.fixedIn" class="advisory-fixed">
        <I18nText keypath="advisory.fixedIn"
          ><template #version
            ><b>{{ modal.fixedIn }}</b></template
          ></I18nText
        >
        <a v-if="modalUrl" :href="modalUrl" target="_blank" rel="noopener noreferrer">{{
          t('advisory.readAdvisory')
        }}</a>
      </p>
      <div class="advisory-actions">
        <UiButton
          variant="primary"
          :disabled="dismissing === modal.id"
          :aria-label="t('advisory.acknowledgeAria', { title: modal.title })"
          @click="acknowledge(modal)"
        >
          {{ dismissing === modal.id ? t('advisory.dismissing') : t('advisory.acknowledge') }}
        </UiButton>
      </div>
    </div>
  </UiDialog>
</template>

<style scoped>
.advisories {
  margin: 12px 32px 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.advisory-row {
  display: flex;
  gap: 16px;
  align-items: flex-start;
  justify-content: space-between;
}
.advisory-body {
  min-width: 0;
}
.advisory-severity {
  margin-left: 8px;
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  opacity: 0.75;
}
.advisory-summary,
.advisory-remediation,
.advisory-fixed {
  margin: 4px 0 0;
  line-height: 1.45;
}
.advisory-remediation :deep(code) {
  font-family: 'Geist Mono', monospace;
}
.advisory-remediation :deep(.md-li) {
  display: inline-block;
}
.advisory-dismiss,
.advisory-actions a {
  flex: none;
}
.advisory-dismiss {
  padding: 2px 8px;
  border: 1px solid currentColor;
  border-radius: 5px;
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 12px;
  cursor: pointer;
  opacity: 0.8;
}
.advisory-dismiss:hover {
  opacity: 1;
}
.advisory-meta {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 10px;
}
.advisory-modal p {
  line-height: 1.5;
}
.advisory-actions {
  display: flex;
  justify-content: flex-end;
  margin-top: 18px;
}
@media (max-width: 900px) {
  .advisories {
    margin: 12px 16px 0;
  }
}
</style>
