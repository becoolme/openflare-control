<script setup lang="ts">
import { nextTick, reactive, ref, useId } from 'vue'
import type {
  GitBuildVariable,
  GitPreviewInfo,
  GitPreviewSettingsInfo,
} from '~/composables/useConsoleApi'
import { useI18n } from '~/composables/useI18n'
import { buildVariablesSnapshot } from '~/utils/buildVariables'
/* Pull request previews for one project (a Worker with a git binding):
 * opt-in settings, the per-PR list, approval of fork heads, share links and
 * teardown. Everything is operator-only on the plane (`git-deploy` scope). */
const props = defineProps<{ cell: string; team: string; worker: string }>()
const { t } = useI18n()
const base =
  '/api/v1/cells/' +
  encodeURIComponent(props.cell) +
  '/teams/' +
  encodeURIComponent(props.team) +
  '/workers/' +
  encodeURIComponent(props.worker) +
  '/git-deploy'
const LIVE = ['AWAITING_APPROVAL', 'QUOTA_BLOCKED', 'BLOCKED', 'ACTIVE', 'TEARDOWN_PENDING']
const APPROVABLE = ['AWAITING_APPROVAL', 'QUOTA_BLOCKED', 'BLOCKED']
const PREVIEW_LIST_LIMIT = 200
const settings = ref<GitPreviewSettingsInfo | null>(null)
const form = reactive({
  enabled: false,
  ttlDays: 7,
  approvalLabel: '',
  accessMode: 'TOKEN' as 'TOKEN' | 'PUBLIC',
  allowResourceBindings: false,
})
const environment = ref<GitBuildVariable[]>([])
const previews = ref<GitPreviewInfo[]>([])
const showClosed = ref(false)
const confirm = ref('')
const pending = ref(false)
const error = ref('')
const ttlError = ref('')
const ttlInputId = `worker-preview-ttl-${useId()}`
const ttlErrorId = `${ttlInputId}-error`
const saved = ref(false)
const tornDownCount = ref(0)
const confirmSave = ref(false)
const { copy } = useCopy()

const visible = computed(() =>
  showClosed.value ? previews.value : previews.value.filter((p) => LIVE.includes(p.status))
)
const previewListCapped = computed(() => previews.value.length >= PREVIEW_LIST_LIMIT)
const liveCount = computed(() => previews.value.filter((p) => LIVE.includes(p.status)).length)
/** Saving while turning previews off, or shortening the lifetime below the
 *  saved one, tears existing previews down on the server. */
const saveRisk = computed(() => {
  if (!settings.value?.enabled) return ''
  if (!form.enabled) return t('gitPreviews.risk.turnsOff')
  const nextSeconds = ttlSecondsFromForm()
  if (nextSeconds !== null && nextSeconds < settings.value.ttlSeconds)
    return t('gitPreviews.risk.shortensLifetime')
  return ''
})

const baseline = ref('')
function formTtlSeconds() {
  return Math.min(90, Math.max(1, Math.round(form.ttlDays))) * 86400
}
function formSnapshot() {
  return JSON.stringify({
    enabled: form.enabled,
    ttlSeconds: formTtlSeconds(),
    approvalLabel: form.approvalLabel,
    accessMode: form.accessMode,
    allowResourceBindings: form.allowResourceBindings,
    environment: buildVariablesSnapshot(environment.value),
  })
}
const dirty = computed(
  () => settings.value !== null && baseline.value !== '' && formSnapshot() !== baseline.value
)

function fill(next: GitPreviewSettingsInfo) {
  settings.value = next
  form.enabled = next.enabled
  form.ttlDays = Math.max(1, Math.round(next.ttlSeconds / 86400))
  form.approvalLabel = next.approvalLabel ?? ''
  form.accessMode = next.accessMode
  form.allowResourceBindings = next.allowResourceBindings
  environment.value = next.environment.map((v) => ({ ...v }))
  baseline.value = formSnapshot()
}

function discardEdits() {
  if (settings.value) fill(settings.value)
}

async function load() {
  const [s, list] = await Promise.all([
    consoleApi<{ settings: GitPreviewSettingsInfo }>(base + '/preview-settings'),
    consoleApi<{ previews: GitPreviewInfo[] }>(
      base + '/previews?state=all&limit=' + PREVIEW_LIST_LIMIT
    ),
  ])
  fill(s.settings)
  previews.value = list.previews
}

async function focusTtl() {
  await nextTick()
  document.getElementById(ttlInputId)?.focus()
}

function ttlSecondsFromForm(): number | null {
  const days = Number(form.ttlDays)
  if (!Number.isInteger(days) || days < 1 || days > 90) return null
  return days * 86400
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
      if (!window.confirm(t('gitPreviews.confirmReloadDiscard'))) {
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
  if (!window.confirm(t('gitPreviews.confirmCloseDiscard'))) return
  discardEdits()
  details.open = false
}

function invalidateSave() {
  confirmSave.value = false
  saved.value = false
  tornDownCount.value = 0
}
async function reloadPreviews() {
  if (dirty.value && !window.confirm(t('gitPreviews.confirmReloadDiscard'))) return
  invalidateSave()
  await run(load)
}
function onTtlInput() {
  ttlError.value = ''
  invalidateSave()
}

async function save() {
  const ttlSeconds = ttlSecondsFromForm()
  if (ttlSeconds === null) {
    ttlError.value = t('gitPreviews.lifetimeInvalid')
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
    const result = await consoleApi<{ settings: GitPreviewSettingsInfo; tornDown: number }>(
      base + '/preview-settings',
      {
        method: 'PUT',
        body: {
          enabled: form.enabled,
          ttlSeconds,
          approvalLabel: form.approvalLabel.trim() || null,
          accessMode: form.accessMode,
          allowResourceBindings: form.allowResourceBindings,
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
      base + '/previews/' + encodeURIComponent(preview.previewId) + '/approve',
      { method: 'POST', body: { headSha: preview.headSha } }
    )
    replace(result.preview)
  })
}

async function share(preview: GitPreviewInfo) {
  if (preview.accessMode === 'PUBLIC') return copy(preview.url)
  await run(async () => {
    const result = await consoleApi<{ accessUrl: string }>(
      base + '/previews/' + encodeURIComponent(preview.previewId) + '/link',
      { method: 'POST', body: {} }
    )
    await copy(result.accessUrl)
  })
}

async function remove(preview: GitPreviewInfo) {
  confirm.value = ''
  await run(async () => {
    const result = await consoleApi<{ preview: GitPreviewInfo | null }>(
      base + '/previews/' + encodeURIComponent(preview.previewId),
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
  <details class="card pnl previews" @toggle="toggle"
    ><summary @click="closeDetails"
      ><span>{{ t('gitPreviews.title') }}</span
      ><span class="pnl-sub">{{ t('gitPreviews.subtitle') }}</span></summary
    >
    <form class="pnl-form" @submit.prevent="save"
      ><fieldset
        :disabled="pending || !settings"
        class="pv-fields"
        @input="saved = false"
        @change="saved = false"
      >
        <label class="pv-check"
          ><input v-model="form.enabled" type="checkbox" name="enabled" @change="invalidateSave" />
          {{ t('gitPreviews.enable') }}</label
        >
        <div class="control-row">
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
          <p v-if="ttlError" :id="ttlErrorId" role="alert" class="pv-field-error">
            {{ ttlError }}
          </p>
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
        <label class="pv-check"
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
        <p class="pnl-note">{{ t('gitPreviews.environmentHint') }}</p>
        <GitBuildVariables v-model="environment" @update:model-value="invalidateSave" />
      </fieldset>
      <div class="pv-foot">
        <span v-if="settings?.previewDomain" class="pnl-note mono"
          >pr-&lt;n&gt;--{{ worker }}.{{ settings.previewDomain }}</span
        ><span v-else-if="settings" class="pnl-note" role="alert">{{
          t('gitPreviews.noPreviewDomain')
        }}</span>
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
          ><th>{{ t('gitPreviews.preview') }}</th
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
          ><td class="mono sm">{{ p.hostname }}</td
          ><td class="sm">{{
            LIVE.includes(p.status) && p.expiresAt
              ? new Date(p.expiresAt).toLocaleDateString()
              : '—'
          }}</td>
          <td class="pv-right"
            ><span v-if="confirm === p.previewId" class="pnl-acts"
              ><UiButton size="sm" class="danger" :disabled="pending" @click="remove(p)">{{
                t('gitPreviews.confirmDelete')
              }}</UiButton
              ><UiButton size="sm" @click="confirm = ''">{{ t('common.cancel') }}</UiButton></span
            ><span v-else-if="LIVE.includes(p.status)" class="pnl-acts"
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
      settings.enabled ? t('gitPreviews.emptyEnabled') : t('gitPreviews.emptyDisabled')
    }}</p>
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
</style>
