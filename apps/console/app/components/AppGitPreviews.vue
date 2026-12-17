<script setup lang="ts">
import { computed, nextTick, reactive, ref, useId } from 'vue'
import {
  ConsoleApiError,
  consoleApi,
  type AppPreviewSettingsInfo,
  type GitBuildVariable,
  type GitPreviewInfo,
  type TeamInfo,
} from '~/composables/useConsoleApi'
import { useCopy } from '~/composables/useCopy'
import { buildVariablesSnapshot } from '~/utils/buildVariables'
import { safeHttpUrl } from '~/utils/safeHttpUrl'

/**
 * Pull request previews for one git-bound standalone app. The panel exposes
 * the phase-one settings (opt-in, TTL and preview-only variables) plus the
 * preview list/actions. Other app-preview cost controls are deliberately not
 * overwritten: the plane settings write is partial, so omitted fields keep
 * their stored values.
 */
const props = defineProps<{ apiPath: string; teamId: string; name: string }>()

const LIVE = [
  'AWAITING_APPROVAL',
  'QUOTA_BLOCKED',
  'BLOCKED',
  'ACTIVE',
  'IDLE_STOPPED',
  'TEARDOWN_PENDING',
]
const APPROVABLE = ['AWAITING_APPROVAL', 'QUOTA_BLOCKED', 'BLOCKED']
const HOUR = 3600
const DAY = 86400
const MAX_TTL_SECONDS = 90 * DAY
const PREVIEW_LIST_LIMIT = 200

const base = computed(() => (props.apiPath ? `${props.apiPath}/git-deploy` : ''))
const settings = ref<AppPreviewSettingsInfo | null>(null)
const form = reactive({
  enabled: false,
  ttlValue: 7,
  ttlUnit: 'days' as 'hours' | 'days',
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
const ttlInputId = `app-preview-ttl-${useId()}`
const ttlErrorId = `${ttlInputId}-error`
const saved = ref(false)
const tornDownCount = ref(0)
const confirmSave = ref(false)
const { copy } = useCopy()

const visible = computed(() =>
  showClosed.value ? previews.value : previews.value.filter((p) => LIVE.includes(p.status))
)
const previewListCapped = computed(() => previews.value.length >= PREVIEW_LIST_LIMIT)
const liveSlots = computed(
  () => previews.value.filter((p) => LIVE.includes(p.status) && p.previewContainerId != null).length
)
const liveCount = computed(() => previews.value.filter((p) => LIVE.includes(p.status)).length)
/** Saving while turning previews off, or shortening the lifetime below the
 *  saved one, tears existing previews down on the server. */
const saveRisk = computed(() => {
  if (!settings.value?.enabled || originalTtlSeconds.value === null) return ''
  if (!form.enabled) return 'turns previews off'
  const next = ttlSecondsFromForm()
  if (next !== null && next < originalTtlSeconds.value) return 'shortens the preview lifetime'
  return ''
})
const ttlMax = computed(() => (form.ttlUnit === 'days' ? 90 : 2160))
const ttlUnitSeconds = computed(() => (form.ttlUnit === 'days' ? DAY : HOUR))
const baseline = ref('')
function formSnapshot() {
  return JSON.stringify({
    enabled: form.enabled,
    ttlSeconds: ttlSecondsFromForm(),
    environment: buildVariablesSnapshot(environment.value),
  })
}
const dirty = computed(
  () => settings.value !== null && baseline.value !== '' && formSnapshot() !== baseline.value
)

function plural(value: number, unit: string) {
  return `${value} ${unit}${value === 1 ? '' : 's'}`
}

function ttlLabel(seconds: number) {
  if (seconds % DAY === 0) return plural(seconds / DAY, 'day')
  if (seconds % HOUR === 0) return plural(seconds / HOUR, 'hour')
  return plural(Math.round((seconds / HOUR) * 10) / 10, 'hour')
}

function expiryLabel(iso: string | null) {
  return iso ? `${iso.slice(0, 16).replace('T', ' ')} UTC` : '—'
}

function fill(next: AppPreviewSettingsInfo) {
  settings.value = next
  form.enabled = next.enabled
  if (next.ttlSeconds % DAY === 0) {
    form.ttlValue = next.ttlSeconds / DAY
    form.ttlUnit = 'days'
  } else {
    form.ttlValue = next.ttlSeconds / HOUR
    form.ttlUnit = 'hours'
  }
  originalTtlSeconds.value = next.ttlSeconds
  ttlTouched.value = false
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
  if (!props.teamId) {
    quota.value = null
    return
  }
  try {
    const result = await consoleApi<{ team: TeamInfo }>(
      '/api/v1/teams/' + encodeURIComponent(props.teamId)
    )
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
  if (!base.value) return
  const quotaRead = loadQuota()
  try {
    const [s, list] = await Promise.all([
      consoleApi<{ settings: AppPreviewSettingsInfo }>(base.value + '/preview-settings'),
      consoleApi<{ previews: GitPreviewInfo[] }>(
        base.value + '/previews?state=all&limit=' + PREVIEW_LIST_LIMIT
      ),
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

async function toggle(event: Event) {
  const details = event.target as HTMLDetailsElement
  if (details.open) {
    if (dirty.value) {
      if (!window.confirm('Reload preview settings and discard the unsaved changes?')) {
        details.open = false
        return
      }
      discardEdits()
    }
    await run(load)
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
  if (!window.confirm('Close and discard the unsaved preview setting changes?')) return
  discardEdits()
  details.open = false
}

function invalidateSave() {
  confirmSave.value = false
  saved.value = false
  tornDownCount.value = 0
}
async function reloadPreviews() {
  if (dirty.value && !window.confirm('Reload preview settings and discard the unsaved changes?'))
    return
  invalidateSave()
  await run(load)
}
function onTtlInput() {
  ttlTouched.value = true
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

function ttlSecondsFromForm(): number | null {
  if (!ttlTouched.value && originalTtlSeconds.value !== null) return originalTtlSeconds.value
  const value = Number(form.ttlValue)
  if (!Number.isFinite(value) || value < 1 || value > ttlMax.value) return null
  return Math.round(value * ttlUnitSeconds.value)
}

async function save() {
  const ttlSeconds = ttlSecondsFromForm()
  if (ttlSeconds === null || ttlSeconds < HOUR || ttlSeconds > MAX_TTL_SECONDS) {
    ttlError.value = `Lifetime must be between 1 hour and 90 days`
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
    const result = await consoleApi<{ settings: AppPreviewSettingsInfo; tornDown: number }>(
      base.value + '/preview-settings',
      {
        method: 'PUT',
        body: {
          enabled: form.enabled,
          ttlSeconds,
          environment: environment.value,
        },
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
    const result = await consoleApi<{ preview: GitPreviewInfo }>(
      base.value + '/previews/' + encodeURIComponent(preview.previewId) + '/approve',
      { method: 'POST', body: { headSha: preview.headSha } }
    )
    replace(result.preview)
  })
}

async function share(preview: GitPreviewInfo) {
  if (preview.accessMode === 'PUBLIC') return copy(preview.url)
  await run(async () => {
    const result = await consoleApi<{ accessUrl: string }>(
      base.value + '/previews/' + encodeURIComponent(preview.previewId) + '/link',
      { method: 'POST', body: {} }
    )
    await copy(result.accessUrl)
  })
}

async function remove(preview: GitPreviewInfo) {
  confirm.value = ''
  await run(async () => {
    const result = await consoleApi<{ preview: GitPreviewInfo | null }>(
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
const label = (status: string) => status.toLowerCase().replaceAll('_', ' ')
</script>

<template>
  <details class="card pnl previews" data-app-previews @toggle="toggle">
    <summary @click="closeDetails">
      <span>Pull request previews</span>
      <span class="pnl-sub">One isolated app container per open pull request</span>
    </summary>

    <p v-if="unbound" class="pnl-empty" data-previews-unbound>
      Connect a Git repository above to enable pull request previews.
    </p>
    <template v-else>
      <form class="pnl-form" @submit.prevent="save">
        <fieldset :disabled="pending || !settings" class="pv-fields">
          <label class="pv-check">
            <input v-model="form.enabled" type="checkbox" name="enabled" @change="invalidateSave" />
            Build previews for pull requests to the production branch
          </label>
          <div class="control-row">
            <div class="control-field">
              <span class="muted">Lifetime</span>
              <span class="ttl-input">
                <input
                  :id="ttlInputId"
                  v-model.number="form.ttlValue"
                  type="number"
                  min="1"
                  :max="ttlMax"
                  :step="form.ttlUnit === 'days' ? 0.1 : 1"
                  name="ttl"
                  aria-label="Preview lifetime"
                  :aria-invalid="ttlError ? 'true' : undefined"
                  :aria-describedby="ttlError ? ttlErrorId : undefined"
                  @input="onTtlInput"
                />
                <UiSelect
                  :model-value="form.ttlUnit"
                  name="ttlUnit"
                  aria-label="Preview lifetime unit"
                  @update:model-value="setTtlUnit"
                >
                  <option value="days">days</option>
                  <option value="hours">hours</option>
                </UiSelect>
              </span>
            </div>
            <span v-if="settings" class="pnl-note" data-ttl-display>
              TTL {{ ttlLabel(settings.ttlSeconds) }} · allowed 1 hour to 90 days
            </span>
          </div>
          <p v-if="ttlError" :id="ttlErrorId" role="alert" class="pv-field-error">
            {{ ttlError }}
          </p>
          <p v-if="saveRisk" class="pnl-note" role="alert">
            Warning: saving {{ saveRisk }}. Existing previews may be torn down.
          </p>
          <div>
            <div class="sec-t pv-vars-title">Preview variables</div>
            <p class="pnl-note">
              Previews never receive production variables, secrets or build secrets. Only these
              preview-specific variables are injected.
            </p>
            <GitBuildVariables v-model="environment" @update:model-value="invalidateSave" />
          </div>
        </fieldset>
        <div class="pv-foot">
          <span v-if="settings?.previewDomain" class="pnl-note mono">
            pr-&lt;n&gt;--{{ name }}.{{ settings.previewDomain }}
          </span>
          <span v-else-if="settings" class="pnl-note" role="alert">
            No preview domain configured (PLANE_PREVIEW_DOMAIN)
          </span>
          <span class="pnl-note" data-quota-usage>
            Quota: {{ liveSlots }} live in this app · limits {{ quota?.appPreviewsMax ?? '—' }} app
            / {{ quota?.previewsMax ?? '—' }} total per team
          </span>
          <span v-if="saved" class="pnl-note" role="status"
            >Saved<template v-if="tornDownCount">
              — {{ tornDownCount }} preview{{ tornDownCount === 1 ? '' : 's' }} torn down</template
            ></span
          >
          <div class="pnl-acts">
            <UiButton size="sm" :disabled="pending" @click="reloadPreviews">Reload</UiButton>
            <UiButton variant="primary" type="submit" :disabled="pending || !settings">
              Save preview settings
            </UiButton>
          </div>
        </div>
        <div
          v-if="confirmSave && saveRisk"
          class="pv-confirm"
          role="alertdialog"
          aria-label="Confirm preview settings save"
        >
          <span>
            Save anyway? This {{ saveRisk }} and tears down existing previews{{
              liveCount ? ` (${liveCount} live)` : ''
            }}.
          </span>
          <UiButton size="sm" class="danger" type="submit" :disabled="pending"
            >Confirm save</UiButton
          >
          <UiButton size="sm" type="button" :disabled="pending" @click="confirmSave = false"
            >Cancel</UiButton
          >
        </div>
      </form>

      <p v-if="error" role="alert">{{ error }}</p>
      <p v-if="previews.length" class="pnl-note" data-preview-count>
        {{ visible.length }} shown · {{ previews.length }} fetched
        <template v-if="previewListCapped">
          — the {{ PREVIEW_LIST_LIMIT }}-preview server limit is reached, so older previews may be
          missing
        </template>
      </p>
      <label v-if="previews.length" class="pv-check pv-filter">
        <input v-model="showClosed" type="checkbox" name="showClosed" />
        Show closed and expired previews
      </label>
      <table v-if="visible.length" class="tbl">
        <thead>
          <tr>
            <th>Pull request</th>
            <th>Status</th>
            <th>URL</th>
            <th>Expires</th>
            <th class="pv-right" aria-label="Actions"></th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="p in visible" :key="p.previewId" :data-preview="p.prNumber">
            <td>
              #{{ p.prNumber }}
              <UiBadge v-if="p.isFork" tone="warn">fork</UiBadge>
              <div class="sm mono">{{ p.headBranch ?? '' }} · {{ p.headSha.slice(0, 7) }}</div>
            </td>
            <td>
              <UiBadge :tone="tone(p.status)" dot>{{ label(p.status) }}</UiBadge>
              <div v-if="p.statusReason" class="sm">{{ p.statusReason }}</div>
            </td>
            <td class="mono sm">
              <a
                v-if="p.hostname && safeHttpUrl(p.url, { allow: ['https:', 'http:'] })"
                :href="safeHttpUrl(p.url, { allow: ['https:', 'http:'] }) ?? undefined"
                target="_blank"
                rel="noopener"
                >{{ p.hostname }}</a
              >
              <span v-else>{{ p.hostname || '—' }}</span>
            </td>
            <td class="sm" :title="p.expiresAt ?? undefined">
              {{ LIVE.includes(p.status) && p.expiresAt ? expiryLabel(p.expiresAt) : '—' }}
            </td>
            <td class="pv-right">
              <span v-if="confirm === p.previewId" class="pnl-acts">
                <UiButton size="sm" class="danger" :disabled="pending" @click="remove(p)">
                  Confirm delete
                </UiButton>
                <UiButton size="sm" @click="confirm = ''">Cancel</UiButton>
              </span>
              <span v-else-if="LIVE.includes(p.status)" class="pnl-acts">
                <UiButton
                  v-if="APPROVABLE.includes(p.status)"
                  size="sm"
                  variant="primary"
                  :disabled="pending"
                  :title="'Build commit ' + p.headSha"
                  @click="approve(p)"
                >
                  {{ p.status === 'AWAITING_APPROVAL' ? 'Approve' : 'Retry' }}
                  {{ p.headSha.slice(0, 7) }}
                </UiButton>
                <UiButton
                  v-if="p.status === 'ACTIVE'"
                  size="sm"
                  :disabled="pending"
                  @click="share(p)"
                >
                  <UiIcon name="copy" :size="12" />Copy link
                </UiButton>
                <UiButton
                  v-if="p.status !== 'TEARDOWN_PENDING'"
                  size="sm"
                  class="danger"
                  :disabled="pending"
                  @click="confirm = p.previewId"
                >
                  Delete
                </UiButton>
              </span>
            </td>
          </tr>
        </tbody>
      </table>
      <p v-else-if="settings && !error" class="pnl-empty">
        {{ settings.enabled ? 'No open pull request previews.' : 'Previews are off for this app.' }}
      </p>
    </template>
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
