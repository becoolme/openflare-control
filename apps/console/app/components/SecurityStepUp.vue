<script setup lang="ts">
import { formatDate } from '~/utils/format'
/**
 * Step-up policy (2FA step-up, #374): which management actions ask a console
 * session to confirm a second factor again, and how. Admin only; the plane
 * refuses everyone else (`OF_STEP_UP_MASTER_ONLY`).
 *
 *  - a preset (Recommended / Strict / Off) resets every action's mode;
 *  - per action: `off`, `grace` (a confirmation within the grace minutes
 *    covers it) or `always` (every request confirms, and the confirmation
 *    covers only that request); always-protected actions cannot be `off`;
 *  - grace minutes, whether a second factor is required to enroll, whether
 *    sign-in asks for it, and whether member credentials may skip it.
 *
 * Saving is itself the always-protected `auth.policy.update`, so the shared
 * "Confirm it's you" dialog asks for a factor first.
 */
import { computed, nextTick, onMounted, reactive, ref, watch } from 'vue'
import { ConsoleApiError, consoleApi } from '~/composables/useConsoleApi'
import { useConsoleAuth } from '~/composables/useConsoleAuth'
import { useDirtyGuard } from '~/composables/useDirtyGuard'
import { useI18n } from '~/composables/useI18n'
import type { ConsoleMessageKey } from '~/locales/en'

type Mode = 'off' | 'grace' | 'always'
type Preset = 'recommended' | 'strict' | 'off'
type RequireEnrollment = 'off' | 'admin' | 'everyone'

interface CatalogAction {
  id: string
  label: string
  risk: 'low' | 'medium' | 'high' | 'critical'
  recommended: Mode
  alwaysProtected: boolean
  mutation: boolean
  reserved: boolean
}
interface CatalogCategory {
  id: string
  label: string
  actions: CatalogAction[]
}
interface Policy {
  preset: Preset | 'custom'
  requireEnrollment: RequireEnrollment
  /** `admin` once first-run setup has completed: owners and admins always enroll. */
  requireEnrollmentMin?: 'off' | 'admin'
  signInRequired: boolean
  graceMinutes: number
  memberBearerAllowed: boolean
  actions: Record<string, Mode>
  updatedAt: string | null
  updatedBy: string | null
}
interface Draft {
  requireEnrollment: RequireEnrollment
  signInRequired: boolean
  graceMinutes: number
  memberBearerAllowed: boolean
  actions: Record<string, Mode>
}

const { principal, legacyBasicAuth, refresh: refreshAuth } = useConsoleAuth()
const { t } = useI18n()
// The plane sends English category names; show the locale's name for the ones
// the console knows and fall back to the server's for any new category.
const CATEGORY_LABELS: Record<string, ConsoleMessageKey> = {
  auth: 'stepUpPolicy.category.auth',
  identity: 'stepUpPolicy.category.identity',
  destructive: 'stepUpPolicy.category.destructive',
  secrets: 'stepUpPolicy.category.secrets',
  installation: 'stepUpPolicy.category.installation',
  sensitive_reads: 'stepUpPolicy.category.sensitive_reads',
  workers: 'stepUpPolicy.category.workers',
  containers: 'stepUpPolicy.category.containers',
  data: 'stepUpPolicy.category.data',
  domains: 'stepUpPolicy.category.domains',
  teams: 'stepUpPolicy.category.teams',
  operations: 'stepUpPolicy.category.operations',
}
const categoryLabel = (cat: CatalogCategory) => {
  const key = CATEGORY_LABELS[cat.id]
  return key ? t(key) : cat.label
}
const categories = ref<CatalogCategory[]>([])
const policy = ref<Policy | null>(null)
const draft = reactive<Draft>({
  requireEnrollment: 'off',
  signInRequired: true,
  graceMinutes: 5,
  memberBearerAllowed: false,
  actions: {},
})
const busy = ref(false)
const error = ref('')
const note = ref('')

const isAdmin = computed(() => !legacyBasicAuth.value && principal.value?.kind === 'admin')

const PRESETS = computed<{ id: Preset; label: string; hint: string }[]>(() => [
  {
    id: 'recommended',
    label: t('stepUpPolicy.preset.recommended'),
    hint: t('stepUpPolicy.preset.recommendedHint'),
  },
  {
    id: 'strict',
    label: t('stepUpPolicy.preset.strict'),
    hint: t('stepUpPolicy.preset.strictHint'),
  },
  { id: 'off', label: t('stepUpPolicy.preset.off'), hint: t('stepUpPolicy.preset.offHint') },
])
const MODE_LABEL = computed<Record<Mode, string>>(() => ({
  off: t('stepUpPolicy.mode.off'),
  grace: t('stepUpPolicy.mode.grace'),
  always: t('stepUpPolicy.mode.always'),
}))
const RISK_TONE = { low: 'neu', medium: 'info', high: 'warn', critical: 'err' } as const

function resetDraft(p: Policy) {
  draft.requireEnrollment = p.requireEnrollment
  draft.signInRequired = p.signInRequired
  draft.graceMinutes = p.graceMinutes
  draft.memberBearerAllowed = p.memberBearerAllowed
  draft.actions = { ...p.actions }
}

/** The fields that differ from the saved policy: the PUT body. */
const changes = computed(() => {
  const p = policy.value
  if (!p) return null
  const body: Record<string, unknown> = {}
  if (draft.requireEnrollment !== p.requireEnrollment)
    body.requireEnrollment = draft.requireEnrollment
  if (draft.signInRequired !== p.signInRequired) body.signInRequired = draft.signInRequired
  if (Number(draft.graceMinutes) !== p.graceMinutes) body.graceMinutes = Number(draft.graceMinutes)
  if (draft.memberBearerAllowed !== p.memberBearerAllowed)
    body.memberBearerAllowed = draft.memberBearerAllowed
  const actions: Record<string, Mode> = {}
  for (const [id, mode] of Object.entries(draft.actions))
    if (p.actions[id] !== mode) actions[id] = mode
  if (Object.keys(actions).length) body.actions = actions
  return Object.keys(body).length ? body : null
})
useDirtyGuard(
  computed(() => changes.value !== null),
  { contextSensitive: false }
)
const graceValid = computed(
  () =>
    Number.isInteger(Number(draft.graceMinutes)) &&
    Number(draft.graceMinutes) >= 1 &&
    Number(draft.graceMinutes) <= 60
)

function protectedCount(category: CatalogCategory) {
  return category.actions.filter((a) => (draft.actions[a.id] ?? 'off') !== 'off').length
}

async function run(action: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  note.value = ''
  try {
    await action()
  } catch (e) {
    error.value = e instanceof ConsoleApiError || e instanceof Error ? e.message : String(e)
  } finally {
    busy.value = false
  }
}

async function load() {
  const [catalog, current] = await Promise.all([
    consoleApi<{ categories: CatalogCategory[] }>('/api/v1/auth/step-up/actions'),
    consoleApi<Policy>('/api/v1/auth/step-up/policy'),
  ])
  categories.value = catalog.categories
  policy.value = current
  resetDraft(current)
}

async function put(body: Record<string, unknown>, done: string) {
  const saved = await consoleApi<Policy>('/api/v1/auth/step-up/policy', { method: 'PUT', body })
  policy.value = saved
  resetDraft(saved)
  note.value = done
}

const pendingPreset = ref<Preset | null>(null)
const pendingPresetLabel = computed(
  () => PRESETS.value.find((p) => p.id === pendingPreset.value)?.label ?? pendingPreset.value ?? ''
)
const presetConfirmText = computed(() => {
  const custom = policy.value?.preset === 'custom'
  const unsaved = !!changes.value
  const key =
    custom && unsaved
      ? 'stepUpPolicy.presetConfirm.customAndUnsaved'
      : custom
        ? 'stepUpPolicy.presetConfirm.custom'
        : unsaved
          ? 'stepUpPolicy.presetConfirm.unsaved'
          : 'stepUpPolicy.presetConfirm.plain'
  return t(key, { preset: pendingPresetLabel.value })
})
// Once the draft is clean again there is nothing for an armed preset
// confirmation to discard, so it must not lie in wait for the next edit —
// unless the saved policy itself is custom, whose per-action modes the
// preset would still discard.
watch(changes, (next) => {
  if (!next && pendingPreset.value && policy.value?.preset !== 'custom') {
    // Only take focus back when it is inside the disappearing bar; when the
    // draft became clean through an edit elsewhere, focus stays there.
    const bar = document.querySelector('[data-test="step-up-preset-confirm-bar"]')
    const focusInBar = bar?.contains(document.activeElement) ?? false
    pendingPreset.value = null
    if (focusInBar) void restorePresetFocus()
    else presetTrigger = null
  }
})
// The preset segment that armed the bar stays mounted, so its element can be
// kept and refocused when the bar goes away.
let presetTrigger: HTMLElement | null = null
watch(pendingPreset, async (armed) => {
  if (!armed) return
  await nextTick()
  document.querySelector<HTMLElement>('[data-test="step-up-preset-confirm"]')?.focus()
})
async function restorePresetFocus() {
  await nextTick()
  const trigger = presetTrigger
  presetTrigger = null
  if (trigger?.isConnected && trigger !== document.body) trigger.focus()
}
function cancelPreset() {
  if (busy.value) return
  pendingPreset.value = null
  void restorePresetFocus()
}
function applyPreset(preset: Preset, event?: MouseEvent) {
  if (policy.value?.preset === preset) {
    pendingPreset.value = null
    presetTrigger = null
    return
  }
  // A preset saves immediately and resets every action mode, so unsaved
  // draft edits — and a saved custom policy, whose draft equals the saved
  // policy and therefore shows no unsaved edits — need an explicit
  // confirmation first.
  if (changes.value || policy.value?.preset === 'custom') {
    presetTrigger =
      (event?.currentTarget as HTMLElement | null) ??
      (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null)
    pendingPreset.value = preset
    return
  }
  return run(() =>
    put({ preset }, t('stepUpPolicy.presetApplied', { preset: presetLabel(preset) }))
  )
}
function presetLabel(preset: Preset) {
  return PRESETS.value.find((p) => p.id === preset)?.label ?? preset
}
async function confirmPreset() {
  const preset = pendingPreset.value
  pendingPreset.value = null
  if (!preset) return
  await run(() => put({ preset }, t('stepUpPolicy.presetApplied', { preset: presetLabel(preset) })))
  await restorePresetFocus()
}
function save() {
  const body = changes.value
  if (!body || !graceValid.value) return
  pendingPreset.value = null
  presetTrigger = null
  return run(() => put(body, t('stepUpPolicy.saved')))
}
function discard() {
  pendingPreset.value = null
  presetTrigger = null
  if (policy.value) resetDraft(policy.value)
  error.value = ''
  note.value = ''
}

const initialLoadFailed = ref(false)
async function loadInitial() {
  initialLoadFailed.value = false
  return run(async () => {
    try {
      await load()
    } catch (e) {
      initialLoadFailed.value = true
      throw e
    }
  })
}
onMounted(async () => {
  await refreshAuth()
  if (isAdmin.value) await loadInitial()
})
const since = (iso: string | null) => (iso ? formatDate(iso) : '—')
</script>

<template>
  <details v-if="isAdmin" class="card pnl" data-test="security-step-up">
    <summary
      >{{ t('stepUpPolicy.title')
      }}<span class="pnl-sub">{{ t('stepUpPolicy.subtitle') }}</span></summary
    >
    <p v-if="error" role="alert" data-test="step-up-policy-error"
      >{{ error }}
      <UiButton
        v-if="initialLoadFailed"
        size="sm"
        :disabled="busy"
        style="margin-left: 10px"
        @click="loadInitial"
        >{{ t('common.retry') }}</UiButton
      ></p
    >
    <p v-else-if="note" class="pnl-note" role="status" data-test="step-up-policy-note">{{
      note
    }}</p>
    <UiSkeleton v-if="!policy && !error" :lines="3" />

    <template v-if="policy">
      <div class="su-presets">
        <span class="control-field">{{ t('stepUpPolicy.preset') }}</span>
        <UiSegmented role="group" :aria-label="t('stepUpPolicy.preset')">
          <UiSegment
            v-for="p in PRESETS"
            :key="p.id"
            :pressed="policy.preset === p.id"
            :disabled="busy"
            :data-test="`step-up-preset-${p.id}`"
            :title="p.hint"
            @click="applyPreset(p.id, $event)"
            >{{ p.label }}</UiSegment
          >
        </UiSegmented>
        <UiBadge v-if="policy.preset === 'custom'" tone="info" data-test="step-up-preset-custom">{{
          t('stepUpPolicy.custom')
        }}</UiBadge>
      </div>
      <p class="pnl-note">{{ t('stepUpPolicy.presetNote') }}</p>
      <div
        v-if="pendingPreset"
        class="pnl-note"
        role="group"
        :aria-label="t('stepUpPolicy.confirmPreset')"
        data-test="step-up-preset-confirm-bar"
        @keydown.esc.prevent="cancelPreset"
      >
        {{ presetConfirmText }}
        <UiButton
          size="sm"
          class="danger"
          data-test="step-up-preset-confirm"
          :disabled="busy"
          @click="confirmPreset"
          >{{ t('stepUpPolicy.applyPreset', { preset: pendingPresetLabel }) }}</UiButton
        >
        <UiButton size="sm" :disabled="busy" @click="cancelPreset">{{
          t('common.cancel')
        }}</UiButton>
      </div>

      <form class="pnl-form su-settings" @submit.prevent="save">
        <label class="control-field"
          >{{ t('stepUpPolicy.graceMinutes')
          }}<input
            v-model.number="draft.graceMinutes"
            name="step-up-grace"
            class="inp"
            type="number"
            min="1"
            max="60"
            step="1"
            required
            data-test="step-up-grace"
            :aria-invalid="!graceValid"
            :aria-describedby="
              graceValid ? 'step-up-grace-hint' : 'step-up-grace-hint step-up-grace-error'
            "
          />
          <span id="step-up-grace-hint" class="csf-hint">{{ t('stepUpPolicy.graceHint') }}</span>
          <span v-if="!graceValid" id="step-up-grace-error" class="su-error" role="alert">{{
            t('stepUpPolicy.graceError')
          }}</span></label
        >
        <label class="control-field"
          >{{ t('stepUpPolicy.requireFactor')
          }}<UiSelect
            v-model="draft.requireEnrollment"
            :aria-label="t('stepUpPolicy.requireFactor')"
            data-test="step-up-require-enrollment"
            ><option v-if="policy?.requireEnrollmentMin !== 'admin'" value="off">{{
              t('stepUpPolicy.require.off')
            }}</option
            ><option value="admin">{{ t('stepUpPolicy.require.admin') }}</option
            ><option value="everyone">{{ t('stepUpPolicy.require.everyone') }}</option></UiSelect
          ></label
        >
        <label class="su-check"
          ><input
            v-model="draft.signInRequired"
            type="checkbox"
            name="step-up-sign-in"
            data-test="step-up-sign-in"
          />
          {{ t('stepUpPolicy.signInRequired') }}</label
        >
        <label class="su-check"
          ><input
            v-model="draft.memberBearerAllowed"
            type="checkbox"
            name="step-up-member-bearer"
            data-test="step-up-member-bearer"
          />
          {{ t('stepUpPolicy.memberBearer') }}</label
        >
      </form>

      <details
        v-for="cat in categories"
        :key="cat.id"
        class="su-cat"
        :data-test="`step-up-category-${cat.id}`"
      >
        <summary
          ><span class="su-cat-t">{{ categoryLabel(cat) }}</span
          ><span class="pnl-sub">{{
            t('stepUpPolicy.protectedCount', {
              count: protectedCount(cat),
              total: cat.actions.length,
            })
          }}</span></summary
        >
        <ul class="su-list">
          <li
            v-for="a in cat.actions"
            :key="a.id"
            class="su-row"
            :data-test="`step-up-action-${a.id}`"
          >
            <div class="su-row-main">
              <span class="su-row-name">{{ a.label }}</span>
              <span class="pnl-note"
                ><span class="mono">{{ a.id }}</span> ·
                {{ t(`stepUpPolicy.recommended.${a.recommended}`)
                }}<template v-if="a.reserved">
                  · {{ t('stepUpPolicy.notEnforced') }}</template
                ></span
              >
            </div>
            <UiBadge :tone="RISK_TONE[a.risk]">{{ t(`stepUpPolicy.risk.${a.risk}`) }}</UiBadge>
            <UiBadge v-if="a.alwaysProtected" tone="vio" data-test="step-up-locked"
              ><UiIcon name="lock" :size="11" />{{ t('stepUpPolicy.alwaysProtected') }}</UiBadge
            >
            <UiSelect
              v-model="draft.actions[a.id]"
              class="su-mode"
              :aria-label="t('stepUpPolicy.modeAria', { action: a.label })"
              :disabled="busy"
              :data-test="`step-up-mode-${a.id}`"
              ><option value="off" :disabled="a.alwaysProtected">{{ MODE_LABEL.off }}</option
              ><option value="grace">{{ MODE_LABEL.grace }}</option
              ><option value="always">{{ MODE_LABEL.always }}</option></UiSelect
            >
          </li>
        </ul>
      </details>

      <div class="pnl-acts su-foot">
        <span v-if="policy.updatedAt" class="pnl-note">{{
          policy.updatedBy
            ? t('stepUpPolicy.lastChangedBy', {
                time: since(policy.updatedAt),
                who: policy.updatedBy,
              })
            : t('stepUpPolicy.lastChanged', { time: since(policy.updatedAt) })
        }}</span>
        <UiButton type="button" :disabled="busy || !changes" @click="discard">{{
          t('common.discard')
        }}</UiButton>
        <UiButton
          variant="primary"
          type="button"
          data-test="step-up-save"
          :disabled="busy || !changes || !graceValid"
          @click="save"
          >{{ t('stepUpPolicy.saveChanges') }}</UiButton
        >
      </div>
    </template>
  </details>
</template>

<style scoped>
.su-presets {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 12px;
}
.su-error {
  color: var(--err);
  font-size: 12.5px;
}
/* Fields line up by their top edge, so a hint under one field does not push
   its neighbour down; the switches each get a line of their own below. */
.su-settings {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  gap: 12px 16px;
}
.su-check {
  flex-basis: 100%;
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
}
.su-cat {
  padding-top: 10px;
  border-top: 1px solid var(--b1);
}
.su-cat + .su-cat {
  margin-top: 0;
}
.su-cat > summary {
  padding-bottom: 10px;
}
.su-cat > summary {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 4px 10px;
  cursor: pointer;
}
.su-cat-t {
  font-size: 13px;
  font-weight: 600;
}
.su-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin: 10px 0 0;
  padding: 0;
  list-style: none;
}
.su-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 10px;
}
.su-row-main {
  display: flex;
  flex: 1 1 240px;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.su-row-name {
  font-weight: 500;
  overflow-wrap: anywhere;
}
.su-mode {
  flex: 0 0 150px;
}
.su-foot {
  margin-left: 0;
  justify-content: flex-end;
}
</style>
