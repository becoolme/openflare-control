<script setup lang="ts">
import { computed, nextTick, reactive, ref, useId } from 'vue'
import {
  ConsoleApiError,
  consoleApi as moduleConsoleApi,
  type AppPreviewSettingsInfo,
  type GitBuildVariable,
  type GitPreviewInfo,
  type GitPreviewSettingsInfo,
  type TeamInfo,
} from '~/composables/useConsoleApi'
import { useCopy as moduleUseCopy } from '~/composables/useCopy'
import { useI18n } from '~/composables/useI18n'
import { useDirtyGuard } from '~/composables/useDirtyGuard'
import { buildVariablesSnapshot } from '~/utils/buildVariables'
import { safeHttpUrl } from '~/utils/safeHttpUrl'

/* Pull request previews for one project: a Worker with a git binding or a
 * git-bound standalone app. The panel is resource-agnostic: the wrapper picks
 * the API base and capability flags; the settings/list/actions stay in one
 * implementation. Everything is operator-only on the plane (`git-deploy`
 * scope). */
type PreviewVariant = 'worker' | 'app'
type PreviewSettings = GitPreviewSettingsInfo | AppPreviewSettingsInfo
const props = withDefaults(
  defineProps<{
    variant?: PreviewVariant
    cell?: string
    team?: string
    worker?: string
    apiPath?: string
    teamId?: string
    name?: string
  }>(),
  { variant: 'worker' }
)
const { t } = useI18n()
const isApp = computed(() => props.variant === 'app')
const base = computed(() => {
  if (isApp.value) return props.apiPath ? `${props.apiPath}/git-deploy` : ''
  return (
    '/api/v1/cells/' +
    encodeURIComponent(props.cell ?? '') +
    '/teams/' +
    encodeURIComponent(props.team ?? '') +
    '/workers/' +
    encodeURIComponent(props.worker ?? '') +
    '/git-deploy'
  )
})
const resourceName = computed(() => (isApp.value ? (props.name ?? '') : (props.worker ?? '')))
const scopeTeamId = computed(() => (isApp.value ? (props.teamId ?? '') : (props.team ?? '')))
function api<T>(path: string, options?: Record<string, unknown>): Promise<T> {
  const globalApi = (globalThis as { consoleApi?: typeof moduleConsoleApi }).consoleApi
  const call = globalApi ?? moduleConsoleApi
  return options === undefined ? call<T>(path) : call<T>(path, options as never)
}
function copyService() {
  const globalCopy = (globalThis as { useCopy?: typeof moduleUseCopy }).useCopy
  return (globalCopy ?? moduleUseCopy)()
}
const LIVE_WORKER = ['AWAITING_APPROVAL', 'QUOTA_BLOCKED', 'BLOCKED', 'ACTIVE', 'TEARDOWN_PENDING']
const LIVE_APP = [...LIVE_WORKER, 'IDLE_STOPPED']
const APPROVABLE = ['AWAITING_APPROVAL', 'QUOTA_BLOCKED', 'BLOCKED']
const PREVIEW_LIST_LIMIT = 200
const HOUR = 3600
const DAY = 86400
const MAX_TTL_SECONDS = 90 * DAY
const liveStatuses = computed(() => (isApp.value ? LIVE_APP : LIVE_WORKER))
const settings = ref<PreviewSettings | null>(null)
const form = reactive({
  enabled: false,
  ttlDays: 7,
  ttlValue: 7,
  ttlUnit: 'days' as 'hours' | 'days',
  approvalLabel: '',
  accessMode: 'TOKEN' as 'TOKEN' | 'PUBLIC',
  allowResourceBindings: false,
})
const originalTtlSeconds = ref<number | null>(null)
const ttlTouched = ref(false)
const environment = ref<GitBuildVariable[]>([])
const previews = ref<GitPreviewInfo[]>([])
const quota = ref<TeamInfo['quotas'] | null>(null)
const unbound = ref(false)
const showClosed = ref(false)
const confirm = ref('')
const pending = ref(false)
const error = ref('')
const ttlError = ref('')
const ttlInputId = `${isApp.value ? 'app' : 'worker'}-preview-ttl-${useId()}`
const ttlErrorId = `${ttlInputId}-error`
const saved = ref(false)
const tornDownCount = ref(0)
const confirmSave = ref(false)
type DiscardIntent =
  | { kind: 'open'; details: HTMLDetailsElement }
  | { kind: 'close'; details: HTMLDetailsElement }
  | { kind: 'reload' }
const discardIntent = ref<DiscardIntent | null>(null)
const discardCopy = computed(() => {
  const intent = discardIntent.value
  if (!intent) return null
  if (intent.kind === 'close') {
    return {
      title: t('common.discardUnsavedTitle'),
      body: t('gitPreviews.confirmCloseDiscard'),
      confirm: t('gitPreviews.discardCloseAction'),
    }
  }
  return {
    title: t('common.discardUnsavedTitle'),
    body: t('gitPreviews.confirmReloadDiscard'),
    confirm: t('runtimeSettings.reload'),
  }
})
const { copy } = copyService()

function isLive(status: string) {
  return liveStatuses.value.includes(status)
}
const visible = computed(() =>
  showClosed.value ? previews.value : previews.value.filter((p) => isLive(p.status))
)
const previewListCapped = computed(() => previews.value.length >= PREVIEW_LIST_LIMIT)
const liveSlots = computed(
  () => previews.value.filter((p) => isLive(p.status) && p.previewContainerId != null).length
)
const liveCount = computed(() => previews.value.filter((p) => isLive(p.status)).length)
const ttlMax = computed(() => (form.ttlUnit === 'days' ? 90 : 2160))
const ttlUnitSeconds = computed(() => (form.ttlUnit === 'days' ? DAY : HOUR))
const savedTtlSeconds = computed(() =>
  isApp.value ? originalTtlSeconds.value : (settings.value?.ttlSeconds ?? null)
)
/** Saving while turning previews off, or shortening the lifetime below the
 *  saved one, tears existing previews down on the server. */
const saveRisk = computed(() => {
  if (!settings.value?.enabled || savedTtlSeconds.value === null) return ''
  if (!form.enabled) return t('gitPreviews.risk.turnsOff')
  const nextSeconds = isApp.value ? ttlSecondsFromForm() : workerTtlSecondsFromForm()
  if (nextSeconds !== null && nextSeconds < savedTtlSeconds.value)
    return t('gitPreviews.risk.shortensLifetime')
  return ''
})

const baseline = ref('')
function workerTtlSecondsFromForm(): number | null {
  const days = Number(form.ttlDays)
  if (!Number.isInteger(days) || days < 1 || days > 90) return null
  return days * 86400
}
function ttlSecondsFromForm(): number | null {
  if (!isApp.value) return workerTtlSecondsFromForm()
  if (!ttlTouched.value && originalTtlSeconds.value !== null) return originalTtlSeconds.value
  const value = Number(form.ttlValue)
  if (!Number.isFinite(value) || value < 1 || value > ttlMax.value) return null
  return Math.round(value * ttlUnitSeconds.value)
}
function currentTtlSecondsForSnapshot(): number | null {
  if (!isApp.value) return workerTtlSecondsFromForm()
  if (!ttlTouched.value && originalTtlSeconds.value !== null) return originalTtlSeconds.value
  const value = Number(form.ttlValue)
  if (!Number.isFinite(value)) return null
  return Math.round(value * ttlUnitSeconds.value)
}
function formSnapshot() {
  if (isApp.value) {
    return JSON.stringify({
      enabled: form.enabled,
      ttlSeconds: currentTtlSecondsForSnapshot(),
      environment: buildVariablesSnapshot(environment.value),
    })
  }
  return JSON.stringify({
    enabled: form.enabled,
    ttlSeconds: workerTtlSecondsFromForm(),
    approvalLabel: form.approvalLabel,
    accessMode: form.accessMode,
    allowResourceBindings: form.allowResourceBindings,
    environment: buildVariablesSnapshot(environment.value),
  })
}
const dirty = computed(
  () => settings.value !== null && baseline.value !== '' && formSnapshot() !== baseline.value
)
useDirtyGuard(dirty)

function pluralUnit(value: number, unit: 'day' | 'hour') {
  const key =
    unit === 'day'
      ? value === 1
        ? 'gitPreviews.ttl.dayOne'
        : 'gitPreviews.ttl.dayMany'
      : value === 1
        ? 'gitPreviews.ttl.hourOne'
        : 'gitPreviews.ttl.hourMany'
  return t(key, { count: value })
}
function ttlLabel(seconds: number) {
  if (seconds % DAY === 0) return pluralUnit(seconds / DAY, 'day')
  if (seconds % HOUR === 0) return pluralUnit(seconds / HOUR, 'hour')
  return pluralUnit(Math.round((seconds / HOUR) * 10) / 10, 'hour')
}
function expiryLabel(iso: string | null) {
  return iso ? `${iso.slice(0, 16).replace('T', ' ')} UTC` : '—'
}

function fill(next: PreviewSettings) {
  settings.value = next
  form.enabled = next.enabled
  if (isApp.value) {
    if (next.ttlSeconds % DAY === 0) {
      form.ttlValue = next.ttlSeconds / DAY
      form.ttlUnit = 'days'
    } else {
      form.ttlValue = next.ttlSeconds / HOUR
      form.ttlUnit = 'hours'
    }
    originalTtlSeconds.value = next.ttlSeconds
    ttlTouched.value = false
  } else {
    form.ttlDays = Math.max(1, Math.round(next.ttlSeconds / 86400))
    const workerSettings = next as GitPreviewSettingsInfo
    form.approvalLabel = workerSettings.approvalLabel ?? ''
    form.accessMode = workerSettings.accessMode
    form.allowResourceBindings = workerSettings.allowResourceBindings
  }
  environment.value = next.environment.map((v) => ({ ...v }))
  baseline.value = formSnapshot()
}

function discardEdits() {
  if (settings.value) fill(settings.value)
}

function isMissingBinding(e: unknown): boolean {
  return (
    e instanceof ConsoleApiError &&
    e.status === 404 &&
    (!e.code || e.code === 'OF_GIT_BINDING_NOT_FOUND')
  )
}

async function loadQuota() {
  const teamId = scopeTeamId.value
  if (!teamId || !isApp.value) {
    quota.value = null
    return
  }
  try {
    const result = await api<{ team: TeamInfo }>('/api/v1/teams/' + encodeURIComponent(teamId))
    const teamQuotas = result.team.quotas ?? {}
    quota.value = {
      ...teamQuotas,
      previewsMax: teamQuotas.previewsMax ?? 10,
      appPreviewsMax: teamQuotas.appPreviewsMax ?? 3,
    }
  } catch {
    // Quotas are contextual: keep the preview settings/list usable when the
    // caller cannot read the team record.
    quota.value = null
  }
}

async function load() {
  const path = base.value
  if (!path) return
  if (!isApp.value) {
    const [s, list] = await Promise.all([
      api<{ settings: PreviewSettings }>(path + '/preview-settings'),
      api<{ previews: GitPreviewInfo[] }>(path + '/previews?state=all&limit=' + PREVIEW_LIST_LIMIT),
    ])
    fill(s.settings)
    previews.value = list.previews
    return
  }
  const quotaRead = loadQuota()
  try {
    const [s, list] = await Promise.all([
      api<{ settings: PreviewSettings }>(path + '/preview-settings'),
      api<{ previews: GitPreviewInfo[] }>(path + '/previews?state=all&limit=' + PREVIEW_LIST_LIMIT),
    ])
    unbound.value = false
    fill(s.settings)
    previews.value = list.previews
  } catch (e) {
    if (isMissingBinding(e)) {
      unbound.value = true
      settings.value = null
      previews.value = []
    } else {
      throw e
    }
  } finally {
    await quotaRead
  }
}

async function focusTtl() {
  await nextTick()
  document.getElementById(ttlInputId)?.focus()
}

async function run(fn: () => Promise<void>, ttlValidation = false) {
  if (pending.value) return
  error.value = ''
  ttlError.value = ''
  pending.value = true
  try {
    await fn()
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    if (ttlValidation && /ttl|lifetime/i.test(message)) {
      ttlError.value = message
      await focusTtl()
    } else error.value = message
  } finally {
    pending.value = false
  }
}

function toggle(event: Event) {
  const details = event.target as HTMLDetailsElement
  if (details.open) {
    if (dirty.value) {
      discardIntent.value = { kind: 'open', details }
      return
    }
    void run(load)
  } else {
    confirm.value = ''
    confirmSave.value = false
    saved.value = false
    tornDownCount.value = 0
  }
}

function closeDetails(event: MouseEvent) {
  const details = (event.currentTarget as HTMLElement).closest('details')
  if (!details?.open || !dirty.value) return
  event.preventDefault()
  discardIntent.value = { kind: 'close', details }
}

function cancelDiscard() {
  const intent = discardIntent.value
  discardIntent.value = null
  if (intent?.kind === 'open') intent.details.open = false
}

function confirmDiscard() {
  const intent = discardIntent.value
  if (!intent) return
  discardIntent.value = null
  if (intent.kind === 'reload') {
    invalidateSave()
    void run(load)
    return
  }
  discardEdits()
  if (intent.kind === 'close') {
    intent.details.open = false
    return
  }
  void run(load)
}

function invalidateSave() {
  confirmSave.value = false
  saved.value = false
  tornDownCount.value = 0
}
async function reloadPreviews() {
  if (dirty.value) {
    discardIntent.value = { kind: 'reload' }
    return
  }
  invalidateSave()
  await run(load)
}
function onTtlInput() {
  if (isApp.value) ttlTouched.value = true
  ttlError.value = ''
  invalidateSave()
}
function setTtlUnit(value: unknown) {
  ttlError.value = ''
  invalidateSave()
  const next = value === 'hours' ? 'hours' : 'days'
  const previous = form.ttlUnit
  if (next === previous) return
  const current = Number(form.ttlValue)
  if (!Number.isFinite(current)) {
    form.ttlUnit = next
    ttlTouched.value = true
    return
  }
  const seconds = current * (previous === 'days' ? DAY : HOUR)
  const converted = seconds / (next === 'days' ? DAY : HOUR)
  form.ttlUnit = next
  form.ttlValue =
    next === 'days'
      ? Math.max(1, Math.round(converted * 10) / 10)
      : Math.max(1, Math.round(converted))
  ttlTouched.value = true
}

async function save() {
  const ttlSeconds = ttlSecondsFromForm()
  if (ttlSeconds === null || (isApp.value && (ttlSeconds < HOUR || ttlSeconds > MAX_TTL_SECONDS))) {
    ttlError.value = t(
      isApp.value ? 'gitPreviews.lifetimeInvalidRange' : 'gitPreviews.lifetimeInvalid'
    )
    error.value = ''
    await focusTtl()
    return
  }
  if (saveRisk.value && !confirmSave.value) {
    confirmSave.value = true
    return
  }
  confirmSave.value = false
  await run(async () => {
    const path = base.value
    const body = isApp.value
      ? {
          enabled: form.enabled,
          ttlSeconds,
          environment: environment.value,
        }
      : {
          enabled: form.enabled,
          ttlSeconds,
          approvalLabel: form.approvalLabel.trim() || null,
          accessMode: form.accessMode,
          allowResourceBindings: form.allowResourceBindings,
          environment: environment.value,
        }
    const result = await api<{ settings: PreviewSettings; tornDown: number }>(
      path + '/preview-settings',
      {
        method: 'PUT',
        body,
      }
    )
    fill(result.settings)
    saved.value = true
    tornDownCount.value = result.tornDown
    if (result.tornDown) await load()
  }, true)
}

function replace(next: GitPreviewInfo) {
  previews.value = previews.value.map((p) => (p.previewId === next.previewId ? next : p))
}

async function approve(preview: GitPreviewInfo) {
  await run(async () => {
    const result = await api<{ preview: GitPreviewInfo }>(
      base.value + '/previews/' + encodeURIComponent(preview.previewId) + '/approve',
      { method: 'POST', body: { headSha: preview.headSha } }
    )
    replace(result.preview)
  })
}

async function share(preview: GitPreviewInfo) {
  if (preview.accessMode === 'PUBLIC') return copy(preview.url)
  await run(async () => {
    const result = await api<{ accessUrl: string }>(
      base.value + '/previews/' + encodeURIComponent(preview.previewId) + '/link',
      { method: 'POST', body: {} }
    )
    await copy(result.accessUrl)
  })
}

async function remove(preview: GitPreviewInfo) {
  confirm.value = ''
  await run(async () => {
    const result = await api<{ preview: GitPreviewInfo | null }>(
      base.value + '/previews/' + encodeURIComponent(preview.previewId),
      { method: 'DELETE' }
    )
    if (result.preview) replace(result.preview)
  })
}

function tone(status: string): 'ok' | 'warn' | 'err' | 'neu' {
  if (status === 'ACTIVE') return 'ok'
  if (APPROVABLE.includes(status)) return 'warn'
  if (status === 'ORPHANED') return 'err'
  return 'neu'
}
const label = (status: string) => {
  const key = 'gitPreviews.status.' + status
  const translated = t(key)
  return translated === key ? status.toLowerCase().replaceAll('_', ' ') : translated
}
</script>

<template>
  <details class="card pnl previews" :data-app-previews="isApp ? '' : undefined" @toggle="toggle"
    ><summary @click="closeDetails"
      ><span>{{ t('gitPreviews.title') }}</span
      ><span class="pnl-sub">{{
        isApp ? t('gitPreviews.appSubtitle') : t('gitPreviews.subtitle')
      }}</span></summary
    >
    <p v-if="unbound" class="pnl-empty" data-previews-unbound>
      {{ t('gitPreviews.unbound') }}
    </p>
    <UiSkeleton v-else-if="pending && !settings" :lines="4" data-previews-loading />
    <template v-else>
      <form v-if="settings" class="pnl-form" @submit.prevent="save"
        ><fieldset
          :disabled="pending || !settings"
          class="pv-fields"
          @input="saved = false"
          @change="saved = false"
        >
          <label class="pv-check"
            ><input
              v-model="form.enabled"
              type="checkbox"
              name="enabled"
              @change="invalidateSave"
            />
            {{ t('gitPreviews.enable') }}</label
          >
          <div v-if="!isApp" class="control-row">
            <label class="control-field"
              >{{ t('gitPreviews.lifetimeDays') }}
              <input
                :id="ttlInputId"
                v-model.number="form.ttlDays"
                type="number"
                min="1"
                max="90"
                name="ttl"
                :aria-invalid="ttlError ? 'true' : undefined"
                :aria-describedby="ttlError ? ttlErrorId : undefined"
                @input="onTtlInput"
            /></label>
            <label class="control-field"
              >{{ t('gitPreviews.forkApprovalLabel') }}
              <input
                v-model="form.approvalLabel"
                maxlength="100"
                name="approvalLabel"
                :placeholder="t('gitPreviews.approvalPlaceholder')"
                @input="invalidateSave"
            /></label>
            <label class="control-field"
              >{{ t('gitPreviews.access') }}
              <UiSelect
                v-model="form.accessMode"
                name="accessMode"
                :aria-label="t('gitPreviews.access')"
                @update:model-value="invalidateSave"
                ><option value="TOKEN">{{ t('gitPreviews.accessProtected') }}</option
                ><option value="PUBLIC">{{ t('gitPreviews.accessPublic') }}</option></UiSelect
              ></label
            >
          </div>
          <div v-else class="control-row">
            <div class="control-field">
              <span class="muted">{{ t('gitPreviews.lifetime') }}</span>
              <span class="ttl-input">
                <input
                  :id="ttlInputId"
                  v-model.number="form.ttlValue"
                  type="number"
                  min="1"
                  :max="ttlMax"
                  :step="form.ttlUnit === 'days' ? 0.1 : 1"
                  name="ttl"
                  :aria-label="t('gitPreviews.previewLifetimeAria')"
                  :aria-invalid="ttlError ? 'true' : undefined"
                  :aria-describedby="ttlError ? ttlErrorId : undefined"
                  @input="onTtlInput"
                />
                <UiSelect
                  :model-value="form.ttlUnit"
                  name="ttlUnit"
                  :aria-label="t('gitPreviews.previewLifetimeUnitAria')"
                  @update:model-value="setTtlUnit"
                >
                  <option value="days">{{ t('gitPreviews.ttlUnitDays') }}</option>
                  <option value="hours">{{ t('gitPreviews.ttlUnitHours') }}</option>
                </UiSelect>
              </span>
            </div>
            <span v-if="settings" class="pnl-note" data-ttl-display>
              {{ t('gitPreviews.ttlDisplay', { ttl: ttlLabel(settings.ttlSeconds) }) }}
            </span>
          </div>
          <p v-if="ttlError" :id="ttlErrorId" role="alert" class="pv-field-error">
            {{ ttlError }}
          </p>
          <label v-if="!isApp" class="pv-check"
            ><input
              v-model="form.allowResourceBindings"
              type="checkbox"
              name="resources"
              @change="invalidateSave"
            />
            {{ t('gitPreviews.allowResourceBindings') }}</label
          >
          <p v-if="saveRisk" class="pnl-note" role="alert">
            {{ t('gitPreviews.saveRiskWarning', { risk: saveRisk }) }}
          </p>
          <div v-if="isApp">
            <div class="sec-t pv-vars-title">{{ t('gitPreviews.previewVariablesTitle') }}</div>
            <p class="pnl-note">{{ t('gitPreviews.appEnvironmentHint') }}</p>
            <GitBuildVariables v-model="environment" @update:model-value="invalidateSave" />
          </div>
          <template v-else>
            <p class="pnl-note">{{ t('gitPreviews.environmentHint') }}</p>
            <GitBuildVariables v-model="environment" @update:model-value="invalidateSave" />
          </template>
        </fieldset>
        <div class="pv-foot">
          <span v-if="settings?.previewDomain" class="pnl-note mono"
            >pr-&lt;n&gt;--{{ resourceName }}.{{ settings.previewDomain }}</span
          ><span v-else-if="settings" class="pnl-note" role="alert">{{
            t('gitPreviews.noPreviewDomain')
          }}</span>
          <span v-if="isApp" class="pnl-note" data-quota-usage>
            {{
              t('gitPreviews.quotaUsage', {
                live: liveSlots,
                app: quota?.appPreviewsMax ?? '—',
                total: quota?.previewsMax ?? '—',
              })
            }}
          </span>
          <span v-if="saved" class="pnl-note" role="status"
            >{{ t('gitPreviews.saved')
            }}<template v-if="tornDownCount">
              —
              {{
                t(tornDownCount === 1 ? 'gitPreviews.tornDownOne' : 'gitPreviews.tornDownMany', {
                  count: tornDownCount,
                })
              }}</template
            ></span
          >
          <div class="pnl-acts">
            <UiButton size="sm" :disabled="pending" @click="reloadPreviews">{{
              t('runtimeSettings.reload')
            }}</UiButton>
            <UiButton variant="primary" type="submit" :disabled="pending || !settings">{{
              t('gitPreviews.saveSettings')
            }}</UiButton>
          </div>
        </div>
        <div
          v-if="confirmSave && saveRisk"
          class="pv-confirm"
          role="alertdialog"
          :aria-label="t('gitPreviews.confirmSaveAria')"
        >
          <span>
            {{
              t('gitPreviews.confirmSaveText', {
                risk: saveRisk,
                live: liveCount ? t('gitPreviews.liveCount', { count: liveCount }) : '',
              })
            }}
          </span>
          <UiButton size="sm" class="danger" type="submit" :disabled="pending">{{
            t('gitPreviews.confirmSave')
          }}</UiButton>
          <UiButton size="sm" type="button" :disabled="pending" @click="confirmSave = false">{{
            t('common.cancel')
          }}</UiButton>
        </div></form
      >
      <p v-if="error" role="alert">{{ error }}</p>
      <p v-if="previews.length" class="pnl-note" data-preview-count
        >{{ t('gitPreviews.listCount', { shown: visible.length, fetched: previews.length })
        }}<template v-if="previewListCapped">
          — {{ t('gitPreviews.listTruncated', { limit: PREVIEW_LIST_LIMIT }) }}</template
        ></p
      >
      <label v-if="previews.length" class="pv-check pv-filter"
        ><input v-model="showClosed" type="checkbox" name="showClosed" />
        {{ t('gitPreviews.showClosed') }}</label
      >
      <table v-if="visible.length" class="tbl"
        ><thead
          ><tr
            ><th>{{ t('gitPreviews.pullRequest') }}</th
            ><th>{{ t('common.status') }}</th
            ><th>{{ isApp ? t('gitPreviews.url') : t('gitPreviews.preview') }}</th
            ><th>{{ t('gitPreviews.expires') }}</th
            ><th class="pv-right" :aria-label="t('common.actions')"></th></tr
        ></thead>
        <tbody
          ><tr v-for="p in visible" :key="p.previewId" :data-preview="p.prNumber"
            ><td
              >#{{ p.prNumber }}
              <UiBadge v-if="p.isFork" tone="warn">{{ t('gitPreviews.fork') }}</UiBadge>
              <div class="sm mono">{{ p.headBranch ?? '' }} · {{ p.headSha.slice(0, 7) }}</div></td
            ><td
              ><UiBadge :tone="tone(p.status)" dot>{{ label(p.status) }}</UiBadge>
              <div v-if="p.statusReason" class="sm">{{ p.statusReason }}</div></td
            ><td class="mono sm">
              <template v-if="isApp">
                <a
                  v-if="p.hostname && safeHttpUrl(p.url, { allow: ['https:', 'http:'] })"
                  :href="safeHttpUrl(p.url, { allow: ['https:', 'http:'] }) ?? undefined"
                  target="_blank"
                  rel="noopener"
                  >{{ p.hostname }}</a
                >
                <span v-else>{{ p.hostname || '—' }}</span>
              </template>
              <template v-else>{{ p.hostname }}</template>
            </td>
            <td class="sm" :title="p.expiresAt ?? undefined">
              {{
                isLive(p.status) && p.expiresAt
                  ? isApp
                    ? expiryLabel(p.expiresAt)
                    : new Date(p.expiresAt).toLocaleDateString()
                  : '—'
              }}
            </td>
            <td class="pv-right"
              ><span v-if="confirm === p.previewId" class="pnl-acts"
                ><UiButton size="sm" class="danger" :disabled="pending" @click="remove(p)">{{
                  t('gitPreviews.confirmDelete')
                }}</UiButton
                ><UiButton size="sm" @click="confirm = ''">{{ t('common.cancel') }}</UiButton></span
              ><span v-else-if="isLive(p.status)" class="pnl-acts"
                ><UiButton
                  v-if="APPROVABLE.includes(p.status)"
                  size="sm"
                  variant="primary"
                  :disabled="pending"
                  :title="t('gitPreviews.buildCommit', { sha: p.headSha })"
                  @click="approve(p)"
                  >{{
                    p.status === 'AWAITING_APPROVAL'
                      ? t('gitPreviews.approve')
                      : t('gitPreviews.retry')
                  }}
                  {{ p.headSha.slice(0, 7) }}</UiButton
                ><UiButton
                  v-if="p.status === 'ACTIVE'"
                  size="sm"
                  :disabled="pending"
                  @click="share(p)"
                  ><UiIcon name="copy" :size="12" />{{ t('gitPreviews.copyLink') }}</UiButton
                ><UiButton
                  v-if="p.status !== 'TEARDOWN_PENDING'"
                  size="sm"
                  class="danger"
                  :disabled="pending"
                  @click="confirm = p.previewId"
                  >{{ t('common.delete') }}</UiButton
                ></span
              ></td
            >
          </tr></tbody
        ></table
      >
      <p v-else-if="settings && !error" class="pnl-empty">{{
        settings.enabled
          ? t('gitPreviews.emptyEnabled')
          : isApp
            ? t('gitPreviews.emptyDisabledApp')
            : t('gitPreviews.emptyDisabled')
      }}</p>
    </template>
    <UiDialog
      :open="!!discardIntent && !!discardCopy"
      :title="discardCopy?.title"
      width="420px"
      alert
      :static="pending"
      @close="cancelDiscard"
    >
      <div v-if="discardCopy" class="dlg-body">
        <p class="muted" style="font-size: 13px; margin: 0">{{ discardCopy.body }}</p>
        <div class="dlg-acts">
          <UiButton variant="secondary" :disabled="pending" @click="cancelDiscard">{{
            t('common.cancel')
          }}</UiButton>
          <UiButton
            variant="primary"
            style="background: var(--err)"
            :disabled="pending"
            @click="confirmDiscard"
            >{{ discardCopy.confirm }}</UiButton
          >
        </div>
      </div>
    </UiDialog>
  </details>
</template>
<style scoped>
.previews {
  overflow-x: auto;
}
.pv-fields {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
  margin: 0;
  padding: 0;
  border: 0;
}
.pv-check {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
}
.pv-filter {
  margin: 12px 0 4px;
}
.pv-foot {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 12px;
  padding-top: 12px;
  margin-top: 12px;
  border-top: 1px solid var(--b1);
}
.pv-foot .pnl-acts {
  margin-left: auto;
}
.pv-confirm {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 12px;
  padding-top: 10px;
  font-size: 13px;
}
.pv-right {
  text-align: right;
  white-space: nowrap;
}
.pv-vars-title {
  font-size: 13px;
  margin-bottom: 4px;
}
.ttl-input {
  display: flex;
  gap: 8px;
  align-items: center;
}
.ttl-input input {
  width: 7em;
}
</style>
