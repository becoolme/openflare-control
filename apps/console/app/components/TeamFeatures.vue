<script setup lang="ts">
/** Team-owner feature governance. The plane is authoritative: every write is
 *  a compare-and-swap inside the instance ceiling and may ask for step-up. */
import { useI18n } from '~/composables/useI18n'
import { useAction } from '~/composables/useAction'
import { useFeatures } from '~/composables/useFeatures'

type FeatureStatusValue = 'on' | 'off' | 'unavailable'

interface TeamFeature {
  id: string
  status: FeatureStatusValue
  overridden: boolean
  default: boolean
  stage: 'stable' | 'beta' | 'labs' | 'deprecated'
  revision: number
  instance: {
    status: FeatureStatusValue
    overridden: boolean
    revision: number
  }
}

interface FeatureImpactSummary {
  message: string
  counts: Record<string, number>
}

interface TeamFeatureUpdateResponse {
  feature: TeamFeature
  impact?: FeatureImpactSummary
}

interface TeamFeatureImpactResponse {
  feature: TeamFeature
  impact: FeatureImpactSummary
}

const props = defineProps<{ team: string }>()
const { t } = useI18n()
const writeAction = useAction()
const sharedFeatures = useFeatures()

const features = ref<TeamFeature[] | null>(null)
const loadError = ref('')
const rowErrors = reactive<Record<string, string>>({})
const refreshing = ref(false)
const activeWriteId = ref<string | null>(null)
const note = ref('')

const disableTarget = ref<TeamFeature | null>(null)
const impactAnswer = ref<TeamFeatureImpactResponse | null>(null)
const impactLoading = ref(false)
const impactError = ref('')
let impactSequence = 0

const teamPath = computed(() => `/api/v1/teams/${encodeURIComponent(props.team)}/features`)

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function reload() {
  refreshing.value = true
  try {
    const result = await consoleApi<{ features: TeamFeature[] }>(teamPath.value)
    features.value = result.features
    loadError.value = ''
  } catch (error) {
    loadError.value = errorText(error)
  } finally {
    refreshing.value = false
  }
}

onMounted(reload)

function applyFeature(next: TeamFeature) {
  const current = features.value
  if (!current) return
  const index = current.findIndex((feature) => feature.id === next.id)
  if (index >= 0) current.splice(index, 1, next)
}

function featureName(id: string): string {
  return t(`feature.${id}.name`)
}

function anyWriteBusy(): boolean {
  return writeAction.pending.value || activeWriteId.value !== null
}

function canSwitch(feature: TeamFeature): boolean {
  return feature.instance.status === 'on' && feature.status !== 'unavailable' && !anyWriteBusy()
}

function statusText(feature: TeamFeature): string {
  if (activeWriteId.value === feature.id) return t('common.saving')
  if (feature.status === 'on') return t('featuresSettings.status.on')
  if (feature.instance.status === 'off') return t('workspace.teamFeatures.instanceOff')
  if (feature.instance.status === 'unavailable') {
    return t('workspace.teamFeatures.instanceUnavailable')
  }
  return feature.overridden
    ? t('workspace.teamFeatures.offByTeam')
    : t('featuresSettings.status.offDefault')
}

function statusTone(feature: TeamFeature): 'ok' | 'warn' | 'neu' {
  if (feature.status === 'on') return 'ok'
  if (feature.status === 'unavailable') return 'warn'
  return 'neu'
}

function successMessage(feature: TeamFeature, enabled: boolean | null): string {
  const name = featureName(feature.id)
  if (enabled === null) return t('workspace.teamFeatures.resetDone', { name, team: props.team })
  return enabled
    ? t('workspace.teamFeatures.enabled', { name, team: props.team })
    : t('workspace.teamFeatures.disabled', { name, team: props.team })
}

async function reloadAfterConflict(feature: TeamFeature) {
  rowErrors[feature.id] = t('featuresSettings.conflict')
  closeDisableDialog(true)
  await reload()
}

/** Write one compare-and-swap team override. A conflict is never retried
 *  silently because that would hide another owner's simultaneous change. */
async function writeFeature(
  feature: TeamFeature,
  enabled: boolean | null,
  revision = feature.revision
): Promise<boolean> {
  delete rowErrors[feature.id]
  note.value = ''
  activeWriteId.value = feature.id
  const result = await writeAction.run(
    () =>
      consoleApi<TeamFeatureUpdateResponse>(`${teamPath.value}/${encodeURIComponent(feature.id)}`, {
        method: 'PUT',
        body: { enabled, revision },
      }),
    { success: successMessage(feature, enabled) }
  )
  try {
    if (result !== undefined) {
      applyFeature(result.feature)
      delete rowErrors[feature.id]
      note.value = successMessage(feature, enabled)
      await sharedFeatures.refresh()
      return true
    }
    const detail = writeAction.errorDetail.value
    if (detail?.code === 'OF_FEATURE_CONFLICT') {
      await reloadAfterConflict(feature)
    } else {
      rowErrors[feature.id] =
        detail?.message ?? writeAction.error.value ?? t('workspace.teamFeatures.writeFailed')
    }
    return false
  } finally {
    activeWriteId.value = null
  }
}

async function openDisableDialog(feature: TeamFeature) {
  if (anyWriteBusy()) return
  disableTarget.value = feature
  impactAnswer.value = null
  impactError.value = ''
  const sequence = ++impactSequence
  impactLoading.value = true
  try {
    const answer = await consoleApi<TeamFeatureImpactResponse>(
      `${teamPath.value}/${encodeURIComponent(feature.id)}/impact`,
      { timeout: 10000, retry: 0 }
    )
    if (sequence !== impactSequence) return
    impactAnswer.value = answer
    applyFeature(answer.feature)
  } catch (error) {
    if (sequence !== impactSequence) return
    impactError.value = errorText(error)
  } finally {
    if (sequence === impactSequence) impactLoading.value = false
  }
}

function closeDisableDialog(force = false) {
  if (!force && writeAction.pending.value) return
  impactSequence += 1
  impactLoading.value = false
  disableTarget.value = null
  impactAnswer.value = null
  impactError.value = ''
}

async function retryImpact() {
  const feature = disableTarget.value
  if (feature) await openDisableDialog(feature)
}

async function confirmDisable() {
  const feature = disableTarget.value
  const answer = impactAnswer.value
  if (!feature || !answer || anyWriteBusy()) return
  const done = await writeFeature(feature, false, answer.feature.revision)
  if (done) closeDisableDialog(true)
}

async function toggleFeature(feature: TeamFeature) {
  if (!canSwitch(feature)) return
  if (feature.status === 'on') {
    await openDisableDialog(feature)
    return
  }
  await writeFeature(feature, true)
}

async function resetFeature(feature: TeamFeature) {
  if (!feature.overridden || anyWriteBusy()) return
  await writeFeature(feature, null)
}

const impactCountEntries = computed(() => {
  const counts = impactAnswer.value?.impact.counts ?? {}
  return Object.keys(counts).map((key) => ({
    key,
    label: t(`featuresSettings.impact.count.${key}`),
    count: counts[key] ?? 0,
  }))
})
</script>

<template>
  <section class="card tfs" :aria-busy="writeAction.pending.value">
    <div class="tfs-head">
      <div>
        <h3>{{ t('workspace.teamFeatures.title') }} · {{ team }}</h3>
        <p class="muted">{{ t('workspace.teamFeatures.description') }}</p>
      </div>
      <UiButton
        size="sm"
        :loading="refreshing"
        :disabled="writeAction.pending.value"
        @click="reload()"
      >
        <UiIcon name="redo" :size="12" /> {{ t('common.refresh') }}
      </UiButton>
    </div>

    <UiBanner v-if="loadError" tone="err" icon="warn" role="alert">{{ loadError }}</UiBanner>
    <UiSkeleton v-if="features === null && !loadError" :lines="4" />
    <template v-if="features !== null">
      <p v-if="note" role="status" class="tfs-note">{{ note }}</p>
      <div class="tbl-wrap">
        <table class="tbl">
          <thead>
            <tr
              ><th>{{ t('workspace.teamFeatures.feature') }}</th
              ><th>{{ t('common.status') }}</th
              ><th>{{ t('workspace.teamFeatures.instanceCeiling') }}</th
              ><th>{{ t('common.actions') }}</th></tr
            >
          </thead>
          <tbody>
            <tr
              v-for="feature in features"
              :key="feature.id"
              :data-test="`team-feature-row-${feature.id}`"
            >
              <td>
                <div class="tfs-name">{{ featureName(feature.id) }}</div>
                <div class="muted tfs-desc">{{ t(`feature.${feature.id}.description`) }}</div>
                <div v-if="rowErrors[feature.id]" class="tfs-error" role="alert">
                  {{ rowErrors[feature.id] }}
                </div>
              </td>
              <td>
                <UiBadge :tone="statusTone(feature)" dot>{{ statusText(feature) }}</UiBadge>
                <span v-if="feature.overridden" class="tfs-override">{{
                  t('workspace.teamFeatures.override')
                }}</span>
              </td>
              <td>
                <UiBadge :tone="feature.instance.status === 'on' ? 'ok' : 'neu'">
                  {{ t(`featuresSettings.status.${feature.instance.status}`) }}
                </UiBadge>
              </td>
              <td>
                <div class="tbl-acts">
                  <UiButton
                    v-if="feature.overridden"
                    size="sm"
                    :disabled="anyWriteBusy()"
                    @click="resetFeature(feature)"
                    >{{ t('featuresSettings.reset') }}</UiButton
                  >
                  <button
                    type="button"
                    class="tfs-switch"
                    role="switch"
                    :aria-checked="feature.status === 'on'"
                    :aria-label="
                      t('workspace.teamFeatures.switch', { name: featureName(feature.id) })
                    "
                    :disabled="!canSwitch(feature)"
                    @click="toggleFeature(feature)"
                  >
                    <UiSwitch :checked="feature.status === 'on'" />
                  </button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </template>

    <UiDialog
      :open="disableTarget !== null"
      alert
      width="520px"
      :static="writeAction.pending.value"
      :title="
        disableTarget
          ? t('workspace.teamFeatures.disableTitle', { name: featureName(disableTarget.id) })
          : ''
      "
      @close="closeDisableDialog()"
    >
      <div class="dlg-body">
        <UiSkeleton v-if="impactLoading" :lines="4" />
        <template v-else-if="impactAnswer">
          <p class="dlg-hint">{{ t('workspace.teamFeatures.disableIntro') }}</p>
          <p class="muted">{{ t('featuresSettings.impactMessage') }}</p>
          <div class="tfs-impact">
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
        <div v-else>
          <p class="tfs-error" role="alert">
            {{ impactError || t('featuresSettings.impactFailed') }}
          </p>
          <UiButton size="sm" @click="retryImpact">{{ t('common.retry') }}</UiButton>
        </div>
        <div class="dlg-acts">
          <UiButton :disabled="writeAction.pending.value" @click="closeDisableDialog()">
            {{ t('common.cancel') }}
          </UiButton>
          <UiButton
            variant="primary"
            :disabled="!impactAnswer || writeAction.pending.value"
            :loading="writeAction.pending.value"
            @click="confirmDisable"
          >
            {{ t('featuresSettings.confirmDisable') }}
          </UiButton>
        </div>
      </div>
    </UiDialog>
  </section>
</template>

<style scoped>
.tfs {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.tfs-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
}
.tfs-head h3,
.tfs-impact h4 {
  margin: 0 0 4px;
  font-size: 15px;
}
.tfs-head p,
.tfs-desc {
  margin: 0;
  font-size: 12.5px;
}
.tfs-note {
  margin: 0;
  color: var(--ok);
  font-size: 12.5px;
}
.tbl-wrap {
  overflow-x: auto;
}
.tbl-acts {
  display: flex;
  align-items: center;
  gap: 8px;
}
.tfs-name {
  font-weight: 600;
}
.tfs-error {
  margin-top: 4px;
  color: var(--err);
  font-size: 12.5px;
}
.tfs-override {
  margin-left: 6px;
  color: var(--t3);
  font-size: 11px;
}
.tfs-switch {
  border: 0;
  padding: 0;
  background: none;
  cursor: pointer;
}
.tfs-switch:disabled {
  cursor: not-allowed;
  opacity: 0.55;
}
.tfs-impact dl {
  display: grid;
  gap: 6px;
  margin: 8px 0 0;
}
.tfs-impact dl > div {
  display: flex;
  justify-content: space-between;
  gap: 12px;
}
.tfs-impact dt {
  color: var(--t3);
}
.tfs-impact dd {
  margin: 0;
  font-variant-numeric: tabular-nums;
}
.dlg-acts {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 18px;
}
</style>
