<script setup lang="ts">
import ApiKeyScopePicker from '~/components/ApiKeyScopePicker.vue'
import { scopesFromPicks } from '~/utils/apiKeyScopes'
import { formatDate } from '~/utils/format'
import { confirmDirtyDiscard, dirtyGuardActive, useDirtyGuard } from '~/composables/useDirtyGuard'
import { useI18n } from '~/composables/useI18n'
import { useCopy } from '~/composables/useCopy'
import {
  focusFirstInvalidControl,
  isFieldValidationStatus,
  serverErrorField,
} from '~/utils/formValidation'

definePageMeta({
  nav: 'API Keys',
  crumbs: () => [{ label: 'api keys' }],
})

const { t } = useI18n()
const { copy } = useCopy()

interface ApiKey {
  id: string
  label: string
  scopes: string[]
  createdAt: string
  expiresAt: string | null
  revokedAt: string | null
  lastUsedAt: string | null
}

const { activeTeam, teams, resolving: teamResolving, refresh: loadTeams } = useTeamSelection()
const cfTeam = ref(activeTeam.value)
onMounted(async () => {
  if (!teams.value.length) await loadTeams()
  if (!teams.value.some((team) => team.teamId === cfTeam.value)) cfTeam.value = activeTeam.value
})
// The token form is keyed by team, so picking another team remounts it and
// discards a half-entered token exactly like a shell context switch.
function guardCfTeamSelection(value: unknown) {
  const selected = typeof value === 'string' ? value : ''
  if (selected === cfTeam.value) return true
  if (!dirtyGuardActive.value) return true
  const previous = cfTeam.value
  void confirmDirtyDiscard().then((confirmed) => {
    if (!confirmed || cfTeam.value !== previous) return
    if (teams.value.some((team) => team.teamId === selected)) cfTeam.value = selected
  })
  return false
}
const action = useAction()
const { data, pending, error, refresh } = useLazyAsyncData('api-keys', () =>
  consoleApi<{ keys: ApiKey[] }>('/api/v1/api-keys')
)
const keys = computed(() => data.value?.keys ?? [])

const showCreate = ref(false)
const label = ref('')
const expiresAt = ref('')
const fullAccess = ref(false)
// '*' exists for operators who want a revocable full-access credential — it
// still cannot manage keys.
// resource → 'read' | 'write' | 'both' | undefined
const picks = reactive<Record<string, string | undefined>>({})
const createError = ref<string | null>(null)
const fieldErrors = reactive({ label: '', expiresAt: '', scopes: '' })
const createForm = ref<HTMLFormElement | null>(null)
const createdToken = ref<string | null>(null)
const createDirty = computed(
  () =>
    showCreate.value &&
    (label.value !== '' ||
      expiresAt.value !== '' ||
      fullAccess.value ||
      Object.values(picks).some((permission) => permission !== undefined))
)
useDirtyGuard(createDirty, { contextSensitive: false })

async function createKey() {
  createError.value = null
  fieldErrors.label = ''
  fieldErrors.expiresAt = ''
  fieldErrors.scopes = ''
  const trimmedLabel = label.value.trim()
  if (!trimmedLabel) fieldErrors.label = t('adminApiKeys.validation.labelRequired')
  else if (trimmedLabel.length > 80)
    fieldErrors.label = t('adminApiKeys.validation.labelLength')
  if (expiresAt.value && Number.isNaN(new Date(expiresAt.value).getTime()))
    fieldErrors.expiresAt = t('adminApiKeys.validation.expiryInvalid')
  const scopes = scopesFromPicks(picks, fullAccess.value)
  if (scopes.length === 0) fieldErrors.scopes = t('adminApiKeys.validation.permissionRequired')
  if (fieldErrors.label || fieldErrors.expiresAt || fieldErrors.scopes) {
    await focusFirstInvalidControl(createForm.value)
    return
  }
  const done = await action.run(
    () =>
      consoleApi<{ key: ApiKey & { token: string } }>('/api/v1/api-keys', {
        method: 'POST',
        body: JSON.stringify({
          label: trimmedLabel,
          scopes,
          ...(expiresAt.value ? { expiresAt: new Date(expiresAt.value).toISOString() } : {}),
        }),
      }),
    { success: t('adminApiKeys.createdToast') }
  )
  if (done !== undefined) {
    copied.value = false
    createdToken.value = done.key.token
    label.value = ''
    expiresAt.value = ''
    fullAccess.value = false
    for (const r of Object.keys(picks)) delete picks[r]
    await refresh()
  } else {
    const detail = action.errorDetail.value
    const message = action.error.value ?? ''
    const field = serverErrorField(message, [
      ['expiresAt', ['expiresat', 'expiry']],
      ['scopes', ['scope', 'permission']],
      ['label', ['label']],
    ] as const)
    if (field && isFieldValidationStatus(detail?.status)) fieldErrors[field] = message
    else createError.value = message
    await focusFirstInvalidControl(createForm.value)
  }
}

const revokeTarget = ref<ApiKey | null>(null)
function closeRevoke() {
  if (!action.pending.value) revokeTarget.value = null
}
async function revokeKey(key: ApiKey) {
  const done = await action.run(
    () =>
      consoleApi(`/api/v1/api-keys/${encodeURIComponent(key.id)}`, { method: 'DELETE' }),
    { success: t('adminApiKeys.revokedToast', { label: key.label }) }
  )
  if (done !== undefined) {
    revokeTarget.value = null
    await refresh()
  }
}

const fmtDate = (iso: string | null) =>
  iso ? formatDate(iso) : '—'
const copied = ref(false)
async function copyToken() {
  if (!createdToken.value) return
  if (!(await copy(createdToken.value))) {
    copied.value = false
    return
  }
  copied.value = true
  setTimeout(() => (copied.value = false), 1500)
}
</script>

<template>
  <div class="wrap pg-apikeys" style="display: flex; flex-direction: column; gap: 20px">
    <div class="pg-head">
      <div>
        <div class="gl" style="margin-bottom: 6px">{{ t('adminApiKeys.eyebrow') }}</div>
        <h1 style="margin: 0; font-size: 26px; font-weight: 600; letter-spacing: -0.03em">{{ t('adminApiKeys.title') }}</h1>
        <p class="muted" style="margin: 6px 0 0; font-size: 13.5px; max-width: 720px">
          <I18nText keypath="adminApiKeys.description">
            <template #workersScope><span class="mono">workers:write</span></template>
            <template #containersScope><span class="mono">containers:write</span></template>
            <template #deployHook><span class="mono">POST …/deploy-hook?env=…&amp;build=…&amp;cache=…</span></template>
          </I18nText>
        </p>
      </div>
      <UiButton v-if="!showCreate" variant="primary" @click="showCreate = true">
        <UiIcon name="plus" />{{ t('apiKeys.create') }}
      </UiButton>
    </div>

    <section v-if="teamResolving && !teams.length" class="card pnl">
      <UiSkeleton :lines="3" />
    </section>
    <section v-else-if="teams.length" class="card pnl">
      <header class="pnl-h">
        <h2 class="pnl-t">{{ t('adminApiKeys.cloudflareDns') }}</h2>
        <UiSelect v-model="cfTeam" :before-change="guardCfTeamSelection" :aria-label="t('common.team')">
          <option v-for="team in teams" :key="team.teamId" :value="team.teamId">{{ team.name || team.teamId }}</option>
        </UiSelect>
      </header>
      <CloudflareTokens v-if="cfTeam" :key="cfTeam" :team="cfTeam" manage />
    </section>

    <!-- one-time token display -->
    <section v-if="createdToken" class="card pnl">
      <div class="pnl-secret">
        <h2 class="pnl-t">{{ t('adminApiKeys.copyNowTitle') }}</h2>
        <div style="display: flex; gap: 8px; align-items: center; flex-wrap: wrap">
          <code class="mono" style="flex: 1 1 280px; font-size: 13px; word-break: break-all">{{ createdToken }}</code>
          <UiButton variant="secondary" size="sm" @click="copyToken"><UiIcon name="copy" :size="12" />{{ copied ? t('common.copied') : t('common.copy') }}</UiButton>
          <UiButton variant="secondary" size="sm" @click="createdToken = null; copied = false">{{ t('adminApiKeys.done') }}</UiButton>
        </div>
      </div>
    </section>

    <!-- create form -->
    <section v-if="showCreate" class="card pnl">
      <header class="pnl-h"><h2 class="pnl-t">{{ t('adminApiKeys.new') }}</h2></header>
      <form ref="createForm" class="pnl-form api-key-form" novalidate @submit.prevent="createKey">
        <UiFormGrid>
          <UiField :label="t('apiKeys.label')" :error="fieldErrors.label">
            <input v-model="label" required maxlength="80" class="inp" placeholder="ci-deploy" @input="fieldErrors.label = ''">
          </UiField>
          <UiField :label="t('adminApiKeys.expiresAtOptional')" :error="fieldErrors.expiresAt">
            <input v-model="expiresAt" type="datetime-local" class="inp" @input="fieldErrors.expiresAt = ''">
          </UiField>
        </UiFormGrid>

        <ApiKeyScopePicker
          v-model:full-access="fullAccess"
          :picks="picks"
          :error="fieldErrors.scopes"
          @change="fieldErrors.scopes = ''"
        />

        <UiFormActions>
          <template v-if="createError" #start><span role="alert">{{ createError }}</span></template>
          <UiButton size="sm" @click="showCreate = false">{{ t('common.cancel') }}</UiButton>
          <UiButton variant="primary" size="sm" type="submit" :disabled="action.pending.value">{{ t('adminApiKeys.createKey') }}</UiButton>
        </UiFormActions>
      </form>
    </section>

    <!-- key list -->
    <section class="card" style="padding: 0">
      <table class="tbl">
        <thead>
          <tr>
            <th>{{ t('apiKeys.label') }}</th><th>{{ t('apiKeys.scopes') }}</th><th>{{ t('common.created') }}</th><th>{{ t('apiKeys.lastUsed') }}</th><th>{{ t('apiKeys.expires') }}</th><th style="text-align: right"></th>
          </tr>
        </thead>
        <tbody>
          <UiSkeletonRows v-if="pending && !data" :cols="6" />
          <tr v-else-if="error"><td colspan="6" style="padding: 18px; color: var(--err)">{{ error.message }}</td></tr>
          <tr v-else-if="keys.length === 0">
            <td colspan="6" class="muted" style="padding: 18px">{{ t('adminApiKeys.empty') }}</td>
          </tr>
          <tr v-for="key in keys" v-else :key="key.id">
            <td>
              <div class="nm" style="font-weight: 500">{{ key.label }}</div>
              <div class="sm mono">{{ key.id }}</div>
            </td>
            <td class="sm mono" style="max-width: 280px; word-break: break-all">
              {{ key.scopes.join(' ') }}
            </td>
            <td class="sm">{{ fmtDate(key.createdAt) }}</td>
            <td class="sm">{{ fmtDate(key.lastUsedAt) }}</td>
            <td class="sm">
              <span v-if="key.revokedAt" style="color: var(--err)">{{ t('apiKeys.revokedBadge') }}</span>
              <span v-else>{{ fmtDate(key.expiresAt) }}</span>
            </td>
            <td style="text-align: right">
              <UiButton v-if="!key.revokedAt" size="sm" class="danger" :disabled="action.pending.value" @click="revokeTarget = key">{{ t('apiKeys.revoke') }}</UiButton>
              <span v-else class="muted" style="font-size: 12.5px">—</span>
            </td>
          </tr>
        </tbody>
      </table>
    </section>

    <UiDialog :open="revokeTarget" :label="t('adminApiKeys.revokeDialogLabel')" width="440px" alert @close="closeRevoke">
      <template #title>{{ t('adminApiKeys.revokeTitle', { label: revokeTarget?.label ?? '' }) }}</template>
      <div class="dlg-body">
        <p class="muted" style="font-size: 13px; margin: 0">
          {{ t('adminApiKeys.revokeBody') }}
        </p>
        <div class="dlg-acts">
          <UiButton variant="secondary" :disabled="action.pending.value" @click="closeRevoke">{{ t('common.cancel') }}</UiButton>
          <UiButton
            variant="danger"
            :disabled="action.pending.value"
            @click="revokeKey(revokeTarget!)"
            >{{ action.pending.value ? t('adminApiKeys.revoking') : t('adminApiKeys.revokeKey') }}</UiButton
          >
        </div>
      </div>
    </UiDialog>
  </div>
</template>

<style scoped>
.api-key-form {
  display: grid;
  gap: 14px;
}
</style>
