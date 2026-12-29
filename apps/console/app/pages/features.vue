<script setup lang="ts">
/** Installation feature management. This page is intentionally administrator-
 * only: members receive the narrow feature bit for gating their own surfaces,
 * never the reasons, revisions or controls that reveal installation state. */
import { computed, onMounted, reactive, ref } from 'vue'
import { OF_FEATURE_DEFINITIONS } from 'openflare-control/features'
import { consoleApi } from '~/composables/useConsoleApi'
import { useAction } from '~/composables/useAction'
import { useConsoleAuth } from '~/composables/useConsoleAuth'
import { useFeatures } from '~/composables/useFeatures'
import { useI18n } from '~/composables/useI18n'
import { isKnownFeatureId } from '~/utils/features'

definePageMeta({
  nav: 'Features',
  path: '/settings/features',
  crumbs: () => [{ label: 'settings', to: '/settings' }, { label: 'features' }],
})

type FeatureStage = 'stable' | 'beta' | 'labs' | 'deprecated'
type FeatureStatusValue = 'on' | 'off' | 'unavailable'

interface FeatureUnavailableReason {
  code:
    | 'dependency_off'
    | 'not_installed'
    | 'capability_missing'
    | 'capability_unknown'
    | 'extension_missing'
  featureIds?: string[]
  check?: string
  missingKeys?: string[]
  cells?: string[]
}

interface FeatureExtension {
  id: string
  displayName: string
  status: 'healthy' | 'degraded' | 'unhealthy' | 'offline' | 'unregistered'
  statusReason: string | null
  name: Record<string, string>
  description: Record<string, string>
}

interface AdminFeature {
  id: string
  status: FeatureStatusValue
  reason?: FeatureUnavailableReason
  overridden: boolean
  default: boolean
  stage: FeatureStage
  revision: number
  extension?: FeatureExtension
}

interface FeatureListResponse {
  features: AdminFeature[]
}

interface FeatureImpactSummary {
  message: string
  counts: {
    existingApps?: number
    activeBuilds?: number
    activeBindings?: number
    livePreviews?: number
    registeredClients?: number
    existingQueues?: number
    existingHyperdrives?: number
    existingWorkflows?: number
    existingDurableObjectClasses?: number
    publicR2Buckets?: number
    existingD1Databases?: number
    existingExtensions?: number
    existingTcpRoutes?: number
  }
}

interface FeatureImpactResponse {
  feature: AdminFeature
  impact: FeatureImpactSummary
}

interface FeatureUpdateResponse {
  feature: AdminFeature
  impact?: FeatureImpactSummary
}

const FEATURE_HELP_URL =
  'https://github.com/becoolme/openflare-control/blob/main/docs/runtime-settings.md#feature-overrides'

const { t, locale } = useI18n()
const auth = useConsoleAuth()
const sharedFeatures = useFeatures()
const writeAction = useAction()

const features = ref<AdminFeature[]>([])
const featuresLoaded = ref(false)
const firstLoading = ref(true)
const refreshing = ref(false)
const loadError = ref<unknown>(null)
const rowErrors = reactive<Record<string, string>>({})
const activeWriteId = ref<string | null>(null)

const disableTarget = ref<AdminFeature | null>(null)
const disableMode = ref<'disable' | 'reset'>('disable')
const impactAnswer = ref<FeatureImpactResponse | null>(null)
const impactLoading = ref(false)
const impactError = ref<unknown>(null)
let loadSequence = 0
let impactSequence = 0

const definitions = new Map<string, (typeof OF_FEATURE_DEFINITIONS)[number]>(
  OF_FEATURE_DEFINITIONS.map((definition) => [definition.id, definition])
)
const canManage = computed(
  () => auth.legacyBasicAuth.value === true || auth.principal.value?.kind === 'admin'
)
const pageLoading = computed(() => !auth.loaded.value || (canManage.value && firstLoading.value))

interface FeatureSection {
  stage: FeatureStage
  title: string
  body: string
  empty?: string
  hideWhenEmpty?: boolean
}

const sectionOrder: FeatureSection[] = [
  {
    stage: 'stable' as const,
    title: 'featuresSettings.sections.stable.title',
    body: 'featuresSettings.sections.stable.body',
    empty: 'featuresSettings.sections.stable.empty',
  },
  {
    stage: 'beta' as const,
    title: 'featuresSettings.sections.beta.title',
    body: 'featuresSettings.sections.beta.body',
    empty: 'featuresSettings.sections.beta.empty',
  },
  {
    stage: 'labs' as const,
    title: 'featuresSettings.sections.labs.title',
    body: 'featuresSettings.sections.labs.body',
    empty: 'featuresSettings.sections.labs.empty',
  },
  {
    stage: 'deprecated' as const,
    title: 'featuresSettings.sections.deprecated.title',
    body: 'featuresSettings.sections.deprecated.body',
    hideWhenEmpty: true,
  },
]

const grouped = computed(() =>
  sectionOrder
    .map((section) => ({
      ...section,
      features: features.value.filter((feature) => feature.stage === section.stage),
    }))
    .filter((section) => section.features.length > 0 || !section.hideWhenEmpty)
)

function localizedExtensionText(text: Record<string, string> | undefined): string {
  if (!text) return ''
  return text[locale.value] ?? text.en ?? Object.values(text)[0] ?? ''
}

function featureName(id: string): string {
  return isKnownFeatureId(id) ? t(`feature.${id}.name`) : id
}

function extensionFeatureName(feature: AdminFeature): string {
  return localizedExtensionText(feature.extension?.name) || featureName(feature.id)
}

function extensionFeatureDescription(feature: AdminFeature): string {
  if (feature.extension) return localizedExtensionText(feature.extension.description)
  return featureDescription(feature.id)
}

function featureDescription(id: string): string {
  return isKnownFeatureId(id) ? t(`feature.${id}.description`) : ''
}

function dependencyNames(feature: AdminFeature): string[] {
  return (definitions.get(feature.id)?.dependsOn ?? []).map((id) => featureName(id))
}

function applyFeature(next: AdminFeature) {
  const index = features.value.findIndex((feature) => feature.id === next.id)
  if (index >= 0) features.value.splice(index, 1, next)
}

async function loadFeatures() {
  const sequence = ++loadSequence
  refreshing.value = true
  loadError.value = null
  try {
    const data = await consoleApi<FeatureListResponse>('/api/v1/features', {
      timeout: 10000,
      retry: 0,
    })
    if (sequence !== loadSequence) return
    features.value = data.features
    featuresLoaded.value = true
    loadError.value = null
  } catch (error) {
    if (sequence !== loadSequence) return
    loadError.value = error
  } finally {
    if (sequence === loadSequence) {
      refreshing.value = false
      firstLoading.value = false
    }
  }
}

onMounted(async () => {
  await auth.refresh()
  if (!canManage.value) {
    firstLoading.value = false
    return
  }
  await loadFeatures()
})

function capabilityChecking(feature: AdminFeature): boolean {
  return feature.status === 'unavailable' && feature.reason?.code === 'capability_unknown'
}

function statusText(feature: AdminFeature): string {
  if (activeWriteId.value === feature.id) return t('common.saving')
  if (capabilityChecking(feature)) return t('featuresSettings.checking')
  if (feature.status === 'on') return t('featuresSettings.status.on')
  if (feature.status === 'off') {
    return feature.overridden
      ? t('featuresSettings.status.offAdmin')
      : t('featuresSettings.status.offDefault')
  }
  return t('featuresSettings.status.unavailable')
}

function statusTone(feature: AdminFeature): 'ok' | 'warn' | 'info' | 'neu' {
  if (feature.status === 'on') return 'ok'
  if (feature.status === 'unavailable') return capabilityChecking(feature) ? 'info' : 'warn'
  return 'neu'
}

function stageTone(stage: FeatureStage): 'info' | 'warn' | 'vio' | 'neu' {
  if (stage === 'beta') return 'warn'
  if (stage === 'labs') return 'vio'
  if (stage === 'deprecated') return 'neu'
  return 'info'
}

function impactMessage(message: string): string {
  return message === 'Existing resources are not stopped by this override.'
    ? t('featuresSettings.impactMessage')
    : message
}

function localizedList(values: readonly string[]): string {
  return values.join(' · ')
}

function reasonText(reason: FeatureUnavailableReason, feature?: AdminFeature): string {
  if (reason.code === 'extension_missing') {
    const extension = feature?.extension
    return t('featuresSettings.reason.extensionMissing', {
      name: extension?.displayName ?? feature?.id ?? '',
      status: extension ? t(`featuresSettings.extensionStatus.${extension.status}`) : '',
    })
  }
  if (reason.code === 'dependency_off') {
    return t('featuresSettings.reason.dependencyOff', {
      features: localizedList((reason.featureIds ?? []).map((id) => featureName(id))),
    })
  }
  if (reason.code === 'not_installed') {
    return t('featuresSettings.reason.notInstalled', { check: reason.check ?? '—' })
  }
  if (reason.code === 'capability_missing') {
    return t('featuresSettings.reason.capabilityMissing', {
      capabilities: localizedList(reason.missingKeys ?? []),
    })
  }
  const cells = reason.cells ?? []
  return cells.length
    ? t('featuresSettings.reason.capabilityUnknown', { cells: localizedList(cells) })
    : t('featuresSettings.reason.capabilityUnknownEmpty')
}

function anyWriteBusy(): boolean {
  return writeAction.pending.value || activeWriteId.value !== null
}

function canSwitch(feature: AdminFeature): boolean {
  return feature.status !== 'unavailable' && !anyWriteBusy() && !impactLoading.value
}

function successMessage(feature: AdminFeature, enabled: boolean | null): string {
  const name = extensionFeatureName(feature)
  if (enabled === null) return t('featuresSettings.resetDone', { name })
  return enabled
    ? t('featuresSettings.enabled', { name })
    : t('featuresSettings.disabled', { name })
}

async function reloadAfterConflict(feature: AdminFeature) {
  rowErrors[feature.id] = t('featuresSettings.conflict')
  if (disableTarget.value?.id === feature.id) closeDisableDialog(true)
  await loadFeatures()
}

/** Write one compare-and-swap override. The caller passes the newest revision
 * it displayed; a 409 is never retried silently because that would hide the
 * other operator's change. */
async function writeFeature(
  feature: AdminFeature,
  enabled: boolean | null,
  revision = feature.revision
): Promise<boolean> {
  delete rowErrors[feature.id]
  activeWriteId.value = feature.id
  const result = await writeAction.run(
    () =>
      consoleApi<FeatureUpdateResponse>(
        `/api/v1/system/features/${encodeURIComponent(feature.id)}`,
        {
          method: 'PUT',
          body: { enabled, revision },
        }
      ),
    { success: successMessage(feature, enabled) }
  )
  try {
    if (result !== undefined) {
      applyFeature(result.feature)
      delete rowErrors[feature.id]
      await sharedFeatures.refresh()
      await loadFeatures()
      return true
    }

    const detail = writeAction.errorDetail.value
    if (detail?.code === 'OF_FEATURE_CONFLICT') {
      await reloadAfterConflict(feature)
    } else if (detail?.code === 'OF_FEATURE_UNAVAILABLE') {
      rowErrors[feature.id] = t('featuresSettings.enableRejected', {
        name: extensionFeatureName(feature),
      })
      await loadFeatures()
    } else {
      rowErrors[feature.id] =
        detail?.message ?? writeAction.error.value ?? t('featuresSettings.writeFailed')
    }
    return false
  } finally {
    activeWriteId.value = null
  }
}

async function toggleFeature(feature: AdminFeature) {
  if (!canSwitch(feature)) return
  if (feature.status === 'on') {
    await openDisableDialog(feature)
    return
  }
  await writeFeature(feature, true)
}

async function resetFeature(feature: AdminFeature) {
  if (!feature.overridden || anyWriteBusy()) return
  if (!feature.default && feature.status !== 'off') {
    await openDisableDialog(feature, 'reset')
    return
  }
  await writeFeature(feature, null)
}

async function openDisableDialog(feature: AdminFeature, mode: 'disable' | 'reset' = 'disable') {
  if (anyWriteBusy()) return
  disableTarget.value = feature
  disableMode.value = mode
  impactAnswer.value = null
  impactError.value = null
  const sequence = ++impactSequence
  impactLoading.value = true
  try {
    const answer = await consoleApi<FeatureImpactResponse>(
      `/api/v1/system/features/${encodeURIComponent(feature.id)}/impact`,
      { timeout: 10000, retry: 0 }
    )
    if (sequence !== impactSequence) return
    impactAnswer.value = answer
    applyFeature(answer.feature)
  } catch (error) {
    if (sequence !== impactSequence) return
    impactError.value = error
  } finally {
    if (sequence === impactSequence) impactLoading.value = false
  }
}

function closeDisableDialog(force = false) {
  if (!force && writeAction.pending.value) return
  impactSequence += 1
  impactLoading.value = false
  disableTarget.value = null
  disableMode.value = 'disable'
  impactAnswer.value = null
  impactError.value = null
}

async function retryImpact() {
  const feature = disableTarget.value
  if (feature) await openDisableDialog(feature, disableMode.value)
}

async function confirmDisable() {
  const feature = disableTarget.value
  const answer = impactAnswer.value
  if (!feature || !answer || anyWriteBusy()) return
  const done = await writeFeature(
    feature,
    disableMode.value === 'reset' ? null : false,
    answer.feature.revision
  )
  if (done) closeDisableDialog(true)
}

const impactCountEntries = computed(() => {
  const counts = impactAnswer.value?.impact.counts ?? {}
  return (Object.keys(counts) as (keyof FeatureImpactSummary['counts'])[]).map((key) => ({
    key,
    label: t(`featuresSettings.impact.count.${key}`),
    count: counts[key] ?? 0,
  }))
})
</script>

<template>
  <div class="wrap features-page">
    <div class="pg-head">
      <div>
        <h1 class="features-title">{{ t('featuresSettings.title') }}</h1>
        <p class="features-sub">{{ t('featuresSettings.subtitle') }}</p>
      </div>
      <div v-if="canManage">
        <UiButton
          variant="secondary"
          data-test="refresh-features"
          :loading="refreshing"
          :disabled="pageLoading"
          @click="loadFeatures"
          >{{ t('common.refresh') }}</UiButton
        >
      </div>
    </div>

    <UiSkeleton v-if="pageLoading" :lines="7" />

    <section v-else-if="!canManage" class="card features-denied" data-test="features-admin-only">
      <h3>{{ t('featuresSettings.adminOnlyTitle') }}</h3>
      <p class="muted">{{ t('featuresSettings.adminOnlyBody') }}</p>
    </section>

    <template v-else>
      <div v-if="loadError" class="features-error" data-test="features-load-error">
        <UiErrorState :error="loadError" :retry="loadFeatures" />
      </div>

      <template v-if="featuresLoaded">
        <section
          v-for="section in grouped"
          :key="section.stage"
          class="card feature-section"
          :data-test="`feature-section-${section.stage}`"
        >
          <div class="feature-section-head">
            <div>
              <h3>{{ t(section.title) }}</h3>
              <p class="muted">{{ t(section.body) }}</p>
            </div>
          </div>
          <p v-if="section.features.length === 0" class="muted feature-empty">
            {{ section.empty ? t(section.empty) : '' }}
          </p>
          <div v-else class="feature-rows">
            <article
              v-for="feature in section.features"
              :key="feature.id"
              class="feature-row"
              :data-test="`feature-row-${feature.id}`"
            >
              <div class="feature-main">
                <div class="feature-titleline">
                  <h4>{{ extensionFeatureName(feature) }}</h4>
                  <UiBadge :tone="stageTone(feature.stage)">{{
                    t(`featuresSettings.stage.${feature.stage}`)
                  }}</UiBadge>
                  <UiBadge :tone="statusTone(feature)" dot>{{ statusText(feature) }}</UiBadge>
                  <span v-if="feature.overridden" class="feature-override">{{
                    t('featuresSettings.override')
                  }}</span>
                </div>
                <p v-if="extensionFeatureDescription(feature)" class="muted feature-description">
                  {{ extensionFeatureDescription(feature) }}
                </p>
                <p v-if="feature.extension" class="feature-meta feature-extension">
                  {{
                    t('featuresSettings.extensionOwner', {
                      name: feature.extension.displayName,
                    })
                  }}
                </p>
                <p
                  v-if="feature.extension?.statusReason"
                  class="feature-meta feature-extension-reason"
                  :data-test="`feature-extension-reason-${feature.id}`"
                >
                  {{
                    t('featuresSettings.extensionStatusReason', {
                      reason: feature.extension.statusReason,
                    })
                  }}
                </p>
                <p v-if="dependencyNames(feature).length" class="feature-meta">
                  {{
                    t('featuresSettings.dependencies', {
                      dependencies: localizedList(dependencyNames(feature)),
                    })
                  }}
                </p>
                <p v-if="feature.status === 'unavailable' && feature.reason" class="feature-reason">
                  {{ reasonText(feature.reason, feature) }}
                  <a
                    v-if="
                      feature.reason.code !== 'capability_unknown' &&
                      feature.reason.code !== 'extension_missing'
                    "
                    :href="FEATURE_HELP_URL"
                    target="_blank"
                    rel="noopener noreferrer"
                    class="lnk"
                    >{{ t('featuresSettings.howToEnable') }}</a
                  >
                </p>
                <p
                  v-if="rowErrors[feature.id]"
                  class="features-error feature-row-error"
                  role="alert"
                  :data-test="`feature-error-${feature.id}`"
                >
                  {{ rowErrors[feature.id] }}
                </p>
              </div>
              <div class="feature-actions">
                <UiButton
                  v-if="feature.overridden"
                  variant="secondary"
                  size="sm"
                  :data-test="`reset-feature-${feature.id}`"
                  :disabled="anyWriteBusy()"
                  @click="resetFeature(feature)"
                  >{{ t('featuresSettings.reset') }}</UiButton
                >
                <button
                  type="button"
                  class="feature-switch"
                  role="switch"
                  :aria-checked="feature.status === 'on'"
                  :aria-label="
                    t('featuresSettings.switch', { name: extensionFeatureName(feature) })
                  "
                  :disabled="!canSwitch(feature)"
                  :data-test="`switch-feature-${feature.id}`"
                  @click="toggleFeature(feature)"
                >
                  <UiSwitch :checked="feature.status === 'on'" />
                </button>
              </div>
            </article>
          </div>
        </section>
      </template>
    </template>

    <UiDialog
      :open="disableTarget !== null"
      alert
      width="520px"
      :static="writeAction.pending.value"
      :title="
        disableTarget
          ? t('featuresSettings.disableTitle', { name: extensionFeatureName(disableTarget) })
          : ''
      "
      @close="closeDisableDialog()"
    >
      <div class="dlg-body feature-disable-dialog" data-test="feature-disable-dialog">
        <UiSkeleton v-if="impactLoading" :lines="4" />
        <template v-else-if="impactAnswer">
          <p class="dlg-hint">{{ t('featuresSettings.disableIntro') }}</p>
          <p class="muted">{{ impactMessage(impactAnswer.impact.message) }}</p>
          <div class="feature-impact" data-test="feature-impact">
            <h4>{{ t('featuresSettings.impactTitle') }}</h4>
            <dl v-if="impactCountEntries.length">
              <div v-for="entry in impactCountEntries" :key="entry.key">
                <dt>{{ entry.label }}</dt>
                <dd>{{ entry.count }}</dd>
              </div>
            </dl>
            <p v-else class="muted">{{ t('featuresSettings.impactNone') }}</p>
          </div>
        </template>
        <div v-else class="feature-impact-error">
          <UiErrorInline :error="impactError ?? t('featuresSettings.impactFailed')" />
          <UiButton variant="secondary" size="sm" data-test="retry-impact" @click="retryImpact">{{
            t('common.retry')
          }}</UiButton>
        </div>
        <div class="dlg-acts">
          <UiButton
            variant="secondary"
            :disabled="writeAction.pending.value"
            @click="closeDisableDialog()"
          >
            {{ t('common.cancel') }}
          </UiButton>
          <UiButton
            variant="primary"
            data-test="confirm-disable-feature"
            :disabled="!impactAnswer || writeAction.pending.value"
            :loading="writeAction.pending.value"
            @click="confirmDisable"
          >
            {{ t('featuresSettings.confirmDisable') }}
          </UiButton>
        </div>
      </div>
    </UiDialog>
  </div>
</template>

<style scoped>
.features-page {
  display: flex;
  flex-direction: column;
  gap: 18px;
}

.features-title {
  margin: 0;
  font-size: 26px;
  font-weight: 600;
  letter-spacing: -0.03em;
}

.features-sub {
  margin: 6px 0 0;
  color: var(--t3);
  font-size: 13.5px;
}

.features-denied {
  padding: 22px;
}

.features-denied h3,
.feature-section-head h3,
.feature-titleline h4,
.feature-impact h4 {
  margin: 0;
}

.features-denied p,
.feature-section-head p,
.feature-description {
  margin: 6px 0 0;
}

/* The section card has no padding of its own: pad the empty line like a row. */
.feature-empty {
  margin: 0;
  padding: 14px 18px;
}

.features-error {
  color: var(--err);
  font-size: 13px;
  display: flex;
  align-items: center;
  gap: 10px;
  margin: 0;
}

.feature-section {
  padding: 0;
  overflow: hidden;
}

.feature-section-head {
  padding: 16px 18px 12px;
  border-bottom: 1px solid var(--b1);
}

.feature-rows {
  display: flex;
  flex-direction: column;
}

.feature-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 18px;
  align-items: center;
  padding: 16px 18px;
}

.feature-row + .feature-row {
  border-top: 1px solid var(--b1);
}

.feature-main {
  min-width: 0;
}

.feature-titleline {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.feature-titleline h4 {
  font-size: 14px;
  font-weight: 600;
}

.feature-override {
  color: var(--t3);
  font-size: 12px;
}

.feature-meta,
.feature-reason {
  margin: 7px 0 0;
  color: var(--t3);
  font-size: 12.5px;
}

.feature-reason {
  color: var(--warn);
}

.feature-reason a {
  margin-left: 8px;
}

.feature-row-error {
  margin-top: 8px;
}

.feature-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 10px;
}

.feature-switch {
  appearance: none;
  border: 0;
  background: transparent;
  padding: 4px;
  margin: -4px;
  display: inline-flex;
  cursor: pointer;
  border-radius: 999px;
}

.feature-switch:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

.feature-switch:disabled {
  cursor: not-allowed;
  opacity: 0.48;
}

.feature-disable-dialog {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.feature-impact {
  border: 1px solid var(--b1);
  border-radius: 10px;
  padding: 12px 14px;
}

.feature-impact dl {
  display: grid;
  gap: 7px;
  margin: 10px 0 0;
}

.feature-impact dl > div {
  display: flex;
  justify-content: space-between;
  gap: 18px;
}

.feature-impact dt {
  color: var(--t3);
}

.feature-impact dd {
  margin: 0;
  font-variant-numeric: tabular-nums;
}

.feature-impact-error {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

@media (max-width: 720px) {
  .feature-row {
    grid-template-columns: 1fr;
  }

  .feature-actions {
    justify-content: flex-start;
  }
}
</style>
