<script setup lang="ts">
import { nextTick, watch } from 'vue'
import { useI18n } from '~/composables/useI18n'
/** Member API keys (`ofp_`): the member's self-service automation credentials.
 * Creation goes through the normal console API helper, so a required fresh
 * second-factor confirmation opens the shared step-up dialog automatically. */
interface MemberApiKey {
  id: string
  label: string
  prefix: string
  scopes: string[]
  teams: string[] | null
  createdAt: string | null
  expiresAt: string | null
  revokedAt: string | null
  lastUsedAt: string | null
}
interface MemberApiKeyPolicy {
  enabled: boolean
  maxExpiryDays: number
  maxKeysPerMember: number
}
interface KeyListResponse {
  keys: MemberApiKey[]
  policy: MemberApiKeyPolicy
  requiresPassword: boolean
}
interface TeamInfo {
  teamId: string
  role: 'viewer' | 'deployer'
}

const { t } = useI18n()
// Mirrors MEMBER_API_KEY_SCOPES in the plane's member-key authorizer: only
// these resource scopes can ever be exercised by an `ofp_` key.
const RESOURCE_SCOPES = [
  { resource: 'workers', actions: ['read', 'write'] },
  { resource: 'containers', actions: ['read', 'write'] },
  { resource: 'teams', actions: ['read', 'write'] },
  { resource: 'projects', actions: ['read', 'write'] },
  { resource: 'notifications', actions: ['read', 'write'] },
  { resource: 'observability', actions: ['read'] },
] as const

const keys = ref<MemberApiKey[]>([])
const teams = ref<TeamInfo[]>([])
const policy = ref<MemberApiKeyPolicy | null>(null)
const requiresPassword = ref(false)
const loaded = ref(false)
const busy = ref(false)
const error = ref('')
const note = ref('')
const label = ref('')
const expiryDays = ref(90)
const password = ref('')
const restrictTeams = ref(false)
const selectedTeams = ref<string[]>([])
const restrictScopes = ref(false)
const selectedScopes = ref<string[]>([])
const createdToken = ref('')

async function reload() {
  const data = await consoleApi<KeyListResponse>('/api/v1/auth/member-api-keys')
  keys.value = data.keys
  policy.value = data.policy
  requiresPassword.value = data.requiresPassword
  expiryDays.value = Math.min(expiryDays.value, data.policy.maxExpiryDays)
  loaded.value = true
}
async function loadTeams() {
  const data = await consoleApi<{ teams: TeamInfo[] }>('/api/v1/identity/workers')
  teams.value = data.teams
  selectedTeams.value = data.teams.map((team) => team.teamId)
}
async function run(action: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  note.value = ''
  try {
    await action()
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    busy.value = false
  }
}
const initialLoadFailed = ref(false)
async function loadAll() {
  initialLoadFailed.value = false
  return run(async () => {
    try {
      await Promise.all([reload(), loadTeams()])
    } catch (e) {
      // Covers partial failure too (keys loaded, teams failed): the Reload
      // affordance must not depend on `loaded`, which reload() already set.
      initialLoadFailed.value = true
      throw e
    }
  })
}
onMounted(() => void loadAll())

const expiryMax = computed(() => policy.value?.maxExpiryDays ?? 90)
const expiryUseable = computed(
  () =>
    Number.isInteger(expiryDays.value) &&
    expiryDays.value >= 1 &&
    expiryDays.value <= expiryMax.value
)
const expiryError = computed(() =>
  expiryUseable.value ? '' : t('apiKeys.error.expiryRange', { max: expiryMax.value })
)
const scopesValid = computed(() => !restrictScopes.value || selectedScopes.value.length > 0)
const teamsValid = computed(() => !restrictTeams.value || selectedTeams.value.length > 0)
const createHint = computed(() => {
  if (!policy.value || policy.value.enabled !== true || busy.value) return ''
  if (!label.value.trim()) return t('apiKeys.hint.label')
  if (expiryError.value) return expiryError.value
  if (!teamsValid.value) return t('apiKeys.hint.teams')
  if (!scopesValid.value) return t('apiKeys.hint.scopes')
  if (requiresPassword.value && !password.value) return t('apiKeys.hint.credential')
  return ''
})
const canCreate = computed(
  () =>
    !busy.value &&
    policy.value?.enabled === true &&
    label.value.trim().length > 0 &&
    expiryUseable.value &&
    scopesValid.value &&
    teamsValid.value &&
    (!requiresPassword.value || password.value.length > 0)
)

function scopeToggle(scope: string, checked: boolean) {
  selectedScopes.value = checked
    ? [...new Set([...selectedScopes.value, scope])]
    : selectedScopes.value.filter((item) => item !== scope)
}
function teamToggle(team: string, checked: boolean) {
  selectedTeams.value = checked
    ? [...new Set([...selectedTeams.value, team])]
    : selectedTeams.value.filter((item) => item !== team)
}
function createKey() {
  if (!canCreate.value) return
  return run(async () => {
    const expiresAt = new Date(Date.now() + expiryDays.value * 86_400_000).toISOString()
    const created = await consoleApi<{ key: MemberApiKey & { token: string } }>(
      '/api/v1/auth/member-api-keys',
      {
        method: 'POST',
        body: {
          label: label.value.trim(),
          expiresAt,
          ...(restrictTeams.value ? { teamIds: selectedTeams.value } : {}),
          ...(restrictScopes.value ? { scopes: selectedScopes.value } : {}),
          ...(requiresPassword.value ? { password: password.value } : {}),
        },
      }
    )
    createdToken.value = created.key.token
    label.value = ''
    password.value = ''
    note.value = t('apiKeys.created')
    await reload()
  })
}
const confirmRevoke = ref('')
// Arming replaces the clicked Revoke button with the confirmation bar, so
// the element that had focus is destroyed. Remember its row: the row itself
// survives the swap, and the re-rendered Revoke button inside it is where
// focus goes back on cancel (or on a failed revoke).
let armedRevokeRow: HTMLElement | null = null
const feedbackEl = ref<HTMLElement | null>(null)
function armRevoke(event: MouseEvent, key: MemberApiKey) {
  const trigger =
    (event.currentTarget as HTMLElement | null) ??
    (document.activeElement instanceof HTMLElement ? document.activeElement : null)
  armedRevokeRow = trigger?.closest<HTMLElement>('[data-member-api-key]') ?? null
  confirmRevoke.value = key.id
}
watch(confirmRevoke, async (id) => {
  if (!id) return
  await nextTick()
  // Only the armed row renders a confirm button, so the document-wide query
  // is a safe fallback when the row capture failed.
  ;(
    armedRevokeRow?.querySelector<HTMLElement>('[data-test="confirm-revoke-member-api-key"]') ??
    document.querySelector<HTMLElement>('[data-test="confirm-revoke-member-api-key"]')
  )?.focus()
})
async function restoreRevokeFocus() {
  await nextTick()
  const row = armedRevokeRow
  armedRevokeRow = null
  const button = row?.isConnected
    ? row.querySelector<HTMLElement>('[data-test="revoke-member-api-key"]')
    : null
  if (button) return button.focus()
  // A successful revoke removes the row's Revoke button (or the whole row),
  // so land on the outcome message instead of letting focus fall to <body>.
  feedbackEl.value?.focus()
}
function cancelRevoke() {
  if (busy.value) return
  confirmRevoke.value = ''
  void restoreRevokeFocus()
}
async function revokeKey(key: MemberApiKey) {
  confirmRevoke.value = ''
  await run(async () => {
    await consoleApi(`/api/v1/auth/member-api-keys/${encodeURIComponent(key.id)}`, {
      method: 'DELETE',
    })
    note.value = t('apiKeys.revoked', { label: key.label })
    await reload()
  })
  await restoreRevokeFocus()
}
async function copyToken() {
  if (!createdToken.value) return
  try {
    await navigator.clipboard.writeText(createdToken.value)
    note.value = t('apiKeys.copied')
    error.value = ''
  } catch {
    error.value = t('apiKeys.copyFailed')
    note.value = ''
  }
}
const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : '—')
const scopeText = (key: MemberApiKey) =>
  key.scopes.includes('*') ? t('apiKeys.allResourceScopes') : key.scopes.join(', ')
const teamText = (key: MemberApiKey) =>
  key.teams === null ? t('apiKeys.allMyTeams') : key.teams.join(', ') || t('apiKeys.noTeams')
</script>

<template>
  <section class="card pnl" data-test="security-api-keys">
    <header class="pnl-h"
      ><h3 class="pnl-t">{{ t('apiKeys.title') }}</h3
      ><span class="pnl-sub">{{ t('apiKeys.subtitle') }}</span></header
    >
    <p
      v-if="error"
      ref="feedbackEl"
      tabindex="-1"
      class="pnl-note"
      role="alert"
      style="color: var(--err)"
      >{{ error }}
      <UiButton v-if="initialLoadFailed" size="sm" :disabled="busy" @click="loadAll"
        >Reload</UiButton
      ></p
    >
    <p v-else-if="note" ref="feedbackEl" tabindex="-1" class="pnl-note" role="status">{{ note }}</p>
    <UiSkeleton v-if="!loaded && !error" :lines="2" />
    <template v-else>
      <UiBanner v-if="policy && !policy.enabled" tone="warn" icon="warn">{{
        t('apiKeys.disabled')
      }}</UiBanner>
      <div v-if="createdToken" class="created-key" data-test="created-member-api-key">
        <div class="pnl-note"
          ><strong>{{ t('apiKeys.copyNow') }}</strong> {{ t('apiKeys.shownOnce') }}</div
        >
        <div class="created-key-row"
          ><code class="mono">{{ createdToken }}</code
          ><UiButton size="sm" @click="copyToken">{{ t('apiKeys.copy') }}</UiButton
          ><UiButton size="sm" @click="createdToken = ''">{{
            t('hyperdriveConnection.hide')
          }}</UiButton></div
        >
      </div>

      <form class="pnl-form key-form" data-test="member-api-key-create" @submit.prevent="createKey">
        <div class="control-row">
          <label class="control-field"
            >{{ t('apiKeys.label')
            }}<input
              v-model="label"
              class="inp"
              name="member-api-key-label"
              maxlength="80"
              :placeholder="t('apiKeys.labelPlaceholder')"
              required
          /></label>
          <label class="control-field"
            >{{ t('apiKeys.expiresInDays')
            }}<input
              v-model.number="expiryDays"
              class="inp"
              name="member-api-key-expiry-days"
              type="number"
              min="1"
              :max="expiryMax"
              required
              :aria-invalid="!!expiryError"
              :aria-describedby="expiryError ? 'member-api-key-expiry-error' : undefined"
            />
            <span
              v-if="expiryError"
              id="member-api-key-expiry-error"
              class="key-error"
              role="alert"
              >{{ expiryError }}</span
            ></label
          >
        </div>
        <label v-if="requiresPassword" class="control-field"
          >{{ t('apiKeys.currentCredential')
          }}<input
            v-model="password"
            class="inp mono"
            name="member-api-key-password"
            type="password"
            autocomplete="current-password"
            maxlength="256"
            required
        /></label>
        <div class="key-limits">
          <label class="check"
            ><input v-model="restrictTeams" type="checkbox" />
            {{ t('apiKeys.restrictTeams') }}</label
          >
          <div v-if="restrictTeams" class="checks" role="group" aria-label="Allowed teams">
            <label v-for="team in teams" :key="team.teamId" class="check"
              ><input
                :checked="selectedTeams.includes(team.teamId)"
                type="checkbox"
                @change="teamToggle(team.teamId, ($event.target as HTMLInputElement).checked)"
              />
              {{ team.teamId }}</label
            >
          </div>
          <p v-if="restrictTeams && !teamsValid" class="key-error" role="alert">
            Select at least one team, or turn off Restrict teams.
          </p>
          <label class="check"
            ><input v-model="restrictScopes" type="checkbox" />
            {{ t('apiKeys.restrictScopes') }}</label
          >
          <div
            v-if="restrictScopes"
            class="checks scope-checks"
            role="group"
            aria-label="Allowed scopes"
          >
            <template v-for="entry in RESOURCE_SCOPES" :key="entry.resource">
              <label
                v-for="action in entry.actions"
                :key="`${entry.resource}:${action}`"
                class="check"
                ><input
                  :checked="selectedScopes.includes(`${entry.resource}:${action}`)"
                  type="checkbox"
                  @change="
                    scopeToggle(
                      `${entry.resource}:${action}`,
                      ($event.target as HTMLInputElement).checked
                    )
                  "
                />
                {{ entry.resource }}:{{ action }}</label
              >
            </template>
          </div>
          <p v-if="restrictScopes && !scopesValid" class="key-error" role="alert">
            Select at least one scope, or turn off Restrict scopes.
          </p>
        </div>
        <div class="control-row">
          <UiButton
            variant="primary"
            type="submit"
            data-test="member-api-key-submit"
            :disabled="!canCreate"
            :aria-describedby="createHint ? 'member-api-key-create-hint' : undefined"
            >{{ t('apiKeys.create') }}</UiButton
          >
          <span v-if="createHint" id="member-api-key-create-hint" class="pnl-note" role="status">{{
            createHint
          }}</span>
          <span class="pnl-note" v-else-if="policy">{{
            t('apiKeys.policyLimits', {
              maxKeys: policy.maxKeysPerMember,
              maxDays: policy.maxExpiryDays,
            })
          }}</span>
          <span class="pnl-note" v-if="policy">{{
            t('apiKeys.policyLimits', {
              maxKeys: policy.maxKeysPerMember,
              maxDays: policy.maxExpiryDays,
            })
          }}</span>
        </div>
      </form>

      <div v-if="keys.length" style="overflow-x: auto">
        <table class="tbl" style="width: 100%; min-width: 720px">
          <thead
            ><tr
              ><th>{{ t('apiKeys.label') }}</th
              ><th>{{ t('apiKeys.key') }}</th
              ><th>{{ t('apiKeys.teams') }}</th
              ><th>{{ t('apiKeys.scopes') }}</th
              ><th>{{ t('apiKeys.expires') }}</th
              ><th>{{ t('apiKeys.lastUsed') }}</th
              ><th></th></tr
          ></thead>
          <tbody>
            <tr v-for="key in keys" :key="key.id" :data-member-api-key="key.id">
              <td
                >{{ key.label }}
                <UiBadge v-if="key.revokedAt" tone="warn">{{
                  t('apiKeys.revokedBadge')
                }}</UiBadge></td
              >
              <td class="mono">{{ key.prefix }}…</td>
              <td>{{ teamText(key) }}</td>
              <td>{{ scopeText(key) }}</td>
              <td>{{ when(key.expiresAt) }}</td>
              <td>{{ when(key.lastUsedAt) }}</td>
              <td style="text-align: right; white-space: nowrap">
                <span
                  v-if="!key.revokedAt && confirmRevoke === key.id"
                  @keydown.esc.prevent="cancelRevoke"
                >
                  <UiButton
                    size="sm"
                    class="danger"
                    data-test="confirm-revoke-member-api-key"
                    :disabled="busy"
                    :aria-label="t('apiKeys.confirmRevokeAria', { label: key.label })"
                    :title="
                      t('apiKeys.confirmRevokeTitle', { label: key.label, prefix: key.prefix })
                    "
                    @click="revokeKey(key)"
                    >{{ t('apiKeys.confirmRevoke') }}</UiButton
                  >
                  <UiButton size="sm" :disabled="busy" @click="cancelRevoke">{{
                    t('common.cancel')
                  }}</UiButton>
                </span>
                <UiButton
                  v-else-if="!key.revokedAt"
                  size="sm"
                  data-test="revoke-member-api-key"
                  :disabled="busy"
                  :aria-label="t('apiKeys.revokeAria', { label: key.label })"
                  @click="armRevoke($event, key)"
                  >{{ t('apiKeys.revoke') }}</UiButton
                >
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <p v-else class="pnl-note">{{ t('apiKeys.empty') }}</p>
      <p class="pnl-note">{{ t('apiKeys.permissionsHint') }}</p>
    </template>
  </section>
</template>

<style scoped>
.key-form,
.key-limits {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.key-limits {
  padding: 10px;
  border: 1px solid var(--b1);
  border-radius: 8px;
}
.checks {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 14px;
  padding-left: 20px;
}
.scope-checks {
  max-height: 150px;
  overflow: auto;
}
.check {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
}
.key-error {
  margin: 0;
  color: var(--err);
  font-size: 12.5px;
}
.created-key {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px;
  border: 1px solid var(--ok);
  border-radius: 8px;
  margin-bottom: 12px;
}
.created-key-row {
  display: flex;
  align-items: center;
  gap: 8px;
  overflow-wrap: anywhere;
}
</style>
