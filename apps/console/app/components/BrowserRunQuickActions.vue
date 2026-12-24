<script setup lang="ts">
import I18nText from '~/components/I18nText.vue'
/**
 * Browser Run control-plane Quick Actions. Execution is truthful end-to-end:
 * the plane enqueues BROWSER_RUN, the cell-controller enters tenant ingress,
 * and the managed runner uses the tenant's own BROWSER binding.
 *
 * The section is a small state machine rather than one always-rendered form:
 *
 *   loading      overview not yet loaded — nothing is known, nothing to press
 *   unsupported  the cell never reported the browserRun bridge — takes
 *                precedence over every other state because enabling a runner
 *                cannot help when the cell cannot execute the op
 *   setup        supported but no runner provisioned for the team — the form
 *                is meaningless in this state (every run would 409), so it is
 *                replaced by the explanation plus the Enable button
 *   ready        runner provisioned — the full action form renders
 *
 * Provisioning is an orthogonal in-flight flag: it keeps the Enable/Redeploy
 * button honestly busy and, for the initial enable, is held until the
 * refreshed overview actually confirms the runner so the button never
 * flashes enabled again in between.
 */
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useI18n } from '~/composables/useI18n'
import { useDirtyGuard } from '~/composables/useDirtyGuard'
import type { BrowserRunQuickActionResult } from '~/composables/useConsoleApi'
import { quickActionErrorGuidance } from '~/utils/browserRun'
import { detectCodeLang } from '~/utils/codeHighlight'

const props = defineProps<{
  cell: string
  team: string
  supported: boolean
  runnerReady: boolean
  loading?: boolean
}>()
const emit = defineEmits<{ 'refresh-overview': []; 'refresh-runs': [] }>()

const { t } = useI18n()
const action = useAction()

type SectionState = 'loading' | 'unsupported' | 'setup' | 'ready'
const sectionState = computed<SectionState>(() => {
  if (props.loading) return 'loading'
  if (!props.supported) return 'unsupported'
  return props.runnerReady ? 'ready' : 'setup'
})

const provisioning = ref(false)
let provisionTimer: ReturnType<typeof setTimeout> | undefined
watch(
  () => props.runnerReady,
  (ready) => {
    if (!ready) return
    provisioning.value = false
    clearTimeout(provisionTimer)
    provisionTimer = undefined
  }
)
onBeforeUnmount(() => clearTimeout(provisionTimer))

const quickAction = ref<'content' | 'screenshot' | 'pdf'>('content')
const quickUrl = ref('https://example.com')
const quickHtml = ref('')
useDirtyGuard(
  computed(() => quickHtml.value !== ''),
  { contextSensitive: false }
)
const quickError = ref<string | null>(null)
const quickStatus = ref<string | null>(null)
const quickResult = ref<BrowserRunQuickActionResult | null>(null)

async function provisionRunner() {
  quickError.value = null
  if (!props.cell || !props.team) {
    quickError.value = t('browserRun.quick.noCellTeam')
    return
  }
  const initialEnable = !props.runnerReady
  provisioning.value = true
  const done = await action.run(() => apiProvisionBrowserRunRunner(props.cell, props.team), {
    success: () => t('browserRun.quick.runnerDeployed'),
  })
  if (done === undefined) {
    provisioning.value = false
    /* Toasted already; echo inline as well so the failure is still visible
     * next to the control the operator is about to retry. */
    quickError.value = action.error.value
    return
  }
  emit('refresh-overview')
  if (!initialEnable) {
    /* Redeploy from the ready state: the form never went away, so the busy
     * state can end with the request itself. */
    provisioning.value = false
  } else {
    /* Initial enable: the runner only becomes meaningful once the refreshed
     * overview confirms it — hold the busy state until the prop flips. The
     * timer is the fallback for a refresh that never lands. */
    provisionTimer = setTimeout(() => {
      provisioning.value = false
      provisionTimer = undefined
    }, 10_000)
  }
}

const running = ref(false)

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () =>
      reject(reader.error ?? new Error(t('browserRun.quick.artifactDecodeFailed')))
    reader.onload = () => {
      const dataUrl = typeof reader.result === 'string' ? reader.result : ''
      resolve(dataUrl.slice(dataUrl.indexOf(',') + 1))
    }
    reader.readAsDataURL(blob)
  })
}

async function runQuickAction() {
  quickError.value = null
  quickStatus.value = null
  quickResult.value = null
  if (!props.cell || !props.team) {
    quickError.value = t('browserRun.quick.noCellTeam')
    return
  }
  const html = quickHtml.value.trim()
  const input: Record<string, unknown> = html
    ? { html }
    : { url: quickUrl.value.trim() || 'https://example.com' }
  running.value = true
  try {
    const started = await action.run(async () => {
      try {
        return await apiRunBrowserQuickAction(props.cell, props.team, quickAction.value, input)
      } catch (e) {
        if (e instanceof ConsoleApiError && e.status === 409) {
          /* The runner state changed underneath a session that still shows the
           * form (deprovisioned elsewhere, degraded binding/token/host). Pull
           * the overview so the section re-renders honestly, and rewrite the
           * raw server string into guidance that names the fixing control. */
          emit('refresh-overview')
          throw new Error(
            quickActionErrorGuidance(e.status, e.message, {
              notProvisioned: t('browserRun.quick.notProvisionedGuidance'),
              reprovisionSuffix: t('browserRun.quick.reprovisionSuffix'),
            })
          )
        }
        throw e
      }
    })
    if (started === undefined) {
      /* action.run already toasted the failure; echo it inline as well because
       * a toast is easy to miss while the operator is reading the form. */
      quickError.value = action.error.value
      return
    }
    quickStatus.value = 'PENDING'
    try {
      const op = await waitForOp(props.cell, started.opId, 30_000)
      quickStatus.value = op.status
      if (op.status === 'DONE') {
        const result = (op.result ?? {}) as BrowserRunQuickActionResult
        if (!result.body && result.bodyRef?.opId && result.contentType) {
          const blob = await apiDownloadBrowserRunArtifact(
            props.cell,
            props.team,
            result.bodyRef.opId
          )
          if (result.contentType === 'text/html') {
            result.body = await blob.text()
            result.encoding = 'utf8'
          } else {
            result.body = await blobToBase64(blob)
            result.encoding = 'base64'
          }
        }
        quickResult.value = result
      } else {
        quickError.value = op.error || t('browserRun.quick.actionEnded', { status: op.status })
      }
    } catch (e) {
      quickStatus.value = null
      quickError.value = e instanceof Error ? e.message : String(e)
    }
    emit('refresh-runs')
  } finally {
    running.value = false
  }
}

const quickResultDataUrl = computed(() => {
  const result = quickResult.value
  if (!result?.body || result.encoding !== 'base64' || !result.contentType) return null
  return `data:${result.contentType};base64,${result.body}`
})
const quickResultLang = computed(() =>
  detectCodeLang(quickResult.value?.contentType, quickResult.value?.body ?? '')
)
</script>

<template>
  <section class="card" style="padding: 0">
    <div
      style="
        padding: 14px 16px;
        border-bottom: 1px solid var(--b1);
        display: flex;
        justify-content: space-between;
        gap: 12px;
        align-items: center;
      "
    >
      <div>
        <span class="t" style="font-weight: 600">{{ t('browserRun.quick.title') }}</span>
        <div class="muted" style="font-size: 12.5px; margin-top: 2px">
          {{ t('browserRun.quick.subtitle') }}
          <span class="mono">content</span>, <span class="mono">screenshot</span>,
          <span class="mono">pdf</span>.
        </div>
      </div>
      <UiButton
        v-if="sectionState === 'ready'"
        variant="secondary"
        :loading="provisioning"
        :disabled="action.pending.value || provisioning"
        @click="provisionRunner"
      >
        <UiIcon name="zap" />{{
          provisioning ? t('browserRun.quick.redeploying') : t('browserRun.quick.redeployRunner')
        }}
      </UiButton>
    </div>

    <div
      v-if="sectionState === 'loading'"
      class="muted"
      style="padding: 14px 16px; font-size: 12.5px"
    >
      {{ t('browserRun.loading') }}
    </div>

    <div
      v-else-if="sectionState === 'unsupported'"
      class="muted"
      style="padding: 12px 16px; font-size: 12.5px"
    >
      <I18nText keypath="browserRun.quick.unsupported">
        <template #binding><span class="mono">browserRun</span></template>
      </I18nText>
    </div>

    <div
      v-else-if="sectionState === 'setup'"
      style="
        padding: 16px;
        display: flex;
        flex-wrap: wrap;
        gap: 12px;
        align-items: center;
        justify-content: space-between;
      "
    >
      <div style="max-width: 560px">
        <div style="font-weight: 600; font-size: 13.5px">{{
          t('browserRun.quick.setupTitle')
        }}</div>
        <div class="muted" style="font-size: 12.5px; margin-top: 3px">
          {{ t('browserRun.quick.setupBody') }}
        </div>
      </div>
      <UiButton
        variant="primary"
        :loading="provisioning"
        :disabled="action.pending.value || provisioning"
        @click="provisionRunner"
      >
        <UiIcon name="zap" />{{
          provisioning ? t('browserRun.quick.enabling') : t('browserRun.quick.enableRunner')
        }}
      </UiButton>
    </div>

    <form v-else class="bra-form" @submit.prevent="runQuickAction">
      <label style="display: flex; flex-direction: column; gap: 6px; font-size: 13px">
        <span class="muted">{{ t('browserRun.quick.action') }}</span>
        <UiSelect v-model="quickAction">
          <option value="content">content</option>
          <option value="screenshot">screenshot</option>
          <option value="pdf">pdf</option>
        </UiSelect>
      </label>
      <label style="display: flex; flex-direction: column; gap: 6px; font-size: 13px">
        <span class="muted">{{ t('browserRun.quick.url') }}</span>
        <input
          v-model="quickUrl"
          class="inp"
          placeholder="https://example.com"
          :disabled="Boolean(quickHtml.trim())"
        />
      </label>
      <UiButton variant="primary" type="submit" :disabled="running">
        <UiIcon name="zap" />{{
          running ? t('browserRun.quick.running') : t('browserRun.quick.runAction')
        }}
      </UiButton>
      <label
        style="
          grid-column: 1 / -1;
          display: flex;
          flex-direction: column;
          gap: 6px;
          font-size: 13px;
        "
      >
        <span class="muted">{{ t('browserRun.quick.htmlLabel') }}</span>
        <textarea
          v-model="quickHtml"
          rows="3"
          class="inp mono"
          style="font-size: 12.5px"
          :placeholder="t('browserRun.quick.htmlPlaceholder')"
        ></textarea>
      </label>
      <div class="muted" style="grid-column: 1 / -1; font-size: 12.5px">
        <I18nText keypath="browserRun.quick.provisioned" :params="{ team }">
          <template #team
            ><span class="mono">{{ team }}</span></template
          >
        </I18nText>
      </div>
    </form>

    <div
      v-if="quickStatus || quickError || quickResult"
      style="
        border-top: 1px solid var(--b1);
        padding: 14px 16px;
        display: flex;
        flex-direction: column;
        gap: 10px;
      "
    >
      <div v-if="quickStatus" class="muted" style="font-size: 12.5px">
        {{ t('browserRun.quick.opStatus') }} <span class="mono">{{ quickStatus }}</span>
      </div>
      <p v-if="quickError" style="color: var(--err); font-size: 12.5px; margin: 0">{{
        quickError
      }}</p>
      <div v-if="quickResult">
        <div class="muted" style="font-size: 12.5px; margin-bottom: 8px">
          {{ t('browserRun.quick.result') }} ·
          <span class="mono">{{ quickResult.contentType }}</span> ·
          <span class="mono">{{ quickResult.encoding }}</span>
        </div>
        <img
          v-if="quickResult.contentType?.startsWith('image/') && quickResultDataUrl"
          :src="quickResultDataUrl"
          :alt="t('browserRun.quick.screenshotAlt')"
          style="max-width: 100%; border: 1px solid var(--b1); border-radius: 8px"
        />
        <a
          v-else-if="quickResult.contentType === 'application/pdf' && quickResultDataUrl"
          :href="quickResultDataUrl"
          download="browser-run.pdf"
          >{{ t('browserRun.quick.downloadPdf') }}</a
        >
        <UiCodeHighlight
          v-else
          :code="quickResult.body ?? ''"
          :lang="quickResultLang"
          style="max-height: 260px"
        />
      </div>
    </div>
  </section>
</template>

<style scoped>
.bra-form {
  display: grid;
  grid-template-columns: 170px minmax(220px, 1fr) auto;
  gap: 10px;
  padding: 14px 16px;
  align-items: end;
}
.bra-form > * {
  min-width: 0;
}
@media (max-width: 640px) {
  .bra-form {
    grid-template-columns: 1fr;
  }
}
</style>
