<script setup lang="ts">
/**
 * Operator view of member API keys (`ofp_`): whether members may create them,
 * how long they may live and how many each member may hold, plus every key
 * members created, with revoke. Admin only (`/api/v1/member-api-keys*`).
 */
import { computed, nextTick, onMounted, reactive, ref, watch } from 'vue'
import { useAction } from '~/composables/useAction'
import { consoleApi } from '~/composables/useConsoleApi'
import { useConsoleAuth } from '~/composables/useConsoleAuth'
import { useDirtyGuard } from '~/composables/useDirtyGuard'
import { useI18n } from '~/composables/useI18n'
import { formatDate } from '~/utils/format'

interface Policy {
  enabled: boolean
  maxExpiryDays: number
  maxKeysPerMember: number
  updatedAt: string | null
  updatedBy: string | null
}
interface MemberKey {
  id: string
  login: string
  label: string
  prefix: string
  scopes: string[]
  teams: string[] | null
  expiresAt: string | null
  revokedAt: string | null
  lastUsedAt: string | null
}

const MAX_EXPIRY_DAYS = 3650
const MAX_KEYS = 100

const { t } = useI18n()
const { principal, legacyBasicAuth, refresh: refreshAuth } = useConsoleAuth()
const isAdmin = computed(() => !legacyBasicAuth.value && principal.value?.kind === 'admin')

const policy = ref<Policy | null>(null)
const keys = ref<MemberKey[] | null>(null)
const loadError = ref<unknown>(null)
const keysError = ref<unknown>(null)
const draft = reactive({ enabled: true, maxExpiryDays: 90, maxKeysPerMember: 10 })
const saveAction = useAction()
const revokeAction = useAction()

function apply(value: Policy) {
  policy.value = value
  draft.enabled = value.enabled
  draft.maxExpiryDays = value.maxExpiryDays
  draft.maxKeysPerMember = value.maxKeysPerMember
}
async function loadPolicy() {
  loadError.value = null
  try {
    apply((await consoleApi<{ policy: Policy }>('/api/v1/member-api-keys/policy')).policy)
  } catch (error) {
    loadError.value = error
  }
}
async function loadKeys() {
  keysError.value = null
  try {
    keys.value = (await consoleApi<{ keys: MemberKey[] }>('/api/v1/member-api-keys')).keys
  } catch (error) {
    keysError.value = error
  }
}
onMounted(async () => {
  await refreshAuth()
  if (isAdmin.value) await Promise.all([loadPolicy(), loadKeys()])
})

const inRange = (value: unknown, max: number) =>
  Number.isInteger(value) && Number(value) >= 1 && Number(value) <= max
const expiryError = computed(() =>
  inRange(draft.maxExpiryDays, MAX_EXPIRY_DAYS)
    ? ''
    : t('memberKeyPolicy.rangeError', { max: MAX_EXPIRY_DAYS })
)
const countError = computed(() =>
  inRange(draft.maxKeysPerMember, MAX_KEYS)
    ? ''
    : t('memberKeyPolicy.rangeError', { max: MAX_KEYS })
)
/** The PUT body: only what changed, or null. */
const changes = computed(() => {
  const saved = policy.value
  if (!saved) return null
  const body: Partial<typeof draft> = {}
  if (draft.enabled !== saved.enabled) body.enabled = draft.enabled
  if (draft.maxExpiryDays !== saved.maxExpiryDays) body.maxExpiryDays = draft.maxExpiryDays
  if (draft.maxKeysPerMember !== saved.maxKeysPerMember)
    body.maxKeysPerMember = draft.maxKeysPerMember
  return Object.keys(body).length ? body : null
})
useDirtyGuard(
  computed(() => changes.value !== null),
  { contextSensitive: false }
)

function discard() {
  if (policy.value) apply(policy.value)
  saveAction.error.value = null
}
async function save() {
  const body = changes.value
  if (!body || expiryError.value || countError.value) return
  const saved = await saveAction.run(
    () => consoleApi<{ policy: Policy }>('/api/v1/member-api-keys/policy', { method: 'PUT', body }),
    { success: () => t('memberKeyPolicy.saved') }
  )
  if (saved) apply(saved.policy)
}

/* ---------- revoke, in two steps ---------- */

const confirmId = ref('')
const listEl = ref<HTMLElement | null>(null)
const rowOf = (id: string) =>
  [...(listEl.value?.querySelectorAll<HTMLElement>('[data-member-key]') ?? [])].find(
    (row) => row.dataset.memberKey === id
  )
watch(confirmId, async (id, previous) => {
  await nextTick()
  // The two states swap their buttons, so focus has to follow by hand.
  if (id) rowOf(id)?.querySelector<HTMLElement>('[data-test="confirm-revoke-key"]')?.focus()
  else if (previous)
    (
      rowOf(previous)?.querySelector<HTMLElement>('[data-test="revoke-key"]') ?? listEl.value
    )?.focus()
})
async function revoke(key: MemberKey) {
  await revokeAction.run(
    () => consoleApi(`/api/v1/member-api-keys/${encodeURIComponent(key.id)}`, { method: 'DELETE' }),
    { success: () => t('apiKeys.revoked', { label: key.label }) }
  )
  // Also after a failure: someone else may have revoked it already.
  await loadKeys()
  confirmId.value = ''
}

const when = (iso: string | null) => (iso ? formatDate(iso) : '—')
const scopeText = (key: MemberKey) =>
  key.scopes.includes('*') ? t('apiKeys.allResourceScopes') : key.scopes.join(', ')
const teamText = (key: MemberKey) =>
  key.teams === null ? t('memberKeyPolicy.allTeams') : key.teams.join(', ') || t('apiKeys.noTeams')
</script>

<template>
  <details v-if="isAdmin" class="card pnl" data-test="member-key-policy">
    <summary
      >{{ t('memberKeyPolicy.title')
      }}<span class="pnl-sub">{{ t('memberKeyPolicy.subtitle') }}</span></summary
    >
    <UiErrorState v-if="loadError" inline :error="loadError" :retry="loadPolicy" />
    <UiSkeleton v-else-if="!policy" :lines="3" />
    <form v-else class="pnl-form mk-form" novalidate @submit.prevent="save">
      <label class="mk-check"
        ><input
          v-model="draft.enabled"
          type="checkbox"
          name="member-keys-enabled"
          data-test="member-keys-enabled"
        />
        {{ t('memberKeyPolicy.enabled') }}</label
      >
      <p v-if="policy.enabled && !draft.enabled" class="pnl-note" role="status">{{
        t('memberKeyPolicy.disableEffect')
      }}</p>
      <UiFormGrid>
        <UiField
          :label="t('memberKeyPolicy.maxExpiry')"
          :hint="t('memberKeyPolicy.newKeysOnly')"
          :error="expiryError"
        >
          <input
            v-model.number="draft.maxExpiryDays"
            class="inp"
            name="member-keys-max-expiry"
            type="number"
            min="1"
            :max="MAX_EXPIRY_DAYS"
            required
          />
        </UiField>
        <UiField :label="t('memberKeyPolicy.maxKeys')" :error="countError">
          <input
            v-model.number="draft.maxKeysPerMember"
            class="inp"
            name="member-keys-max-count"
            type="number"
            min="1"
            :max="MAX_KEYS"
            required
          />
        </UiField>
      </UiFormGrid>
      <UiErrorInline
        v-if="saveAction.error.value"
        :error="saveAction.errorDetail.value ?? saveAction.error.value"
      />
      <UiFormActions>
        <template v-if="policy.updatedAt" #start
          ><span class="pnl-note">{{
            policy.updatedBy
              ? t('stepUpPolicy.lastChangedBy', {
                  time: when(policy.updatedAt),
                  who: policy.updatedBy,
                })
              : t('stepUpPolicy.lastChanged', { time: when(policy.updatedAt) })
          }}</span></template
        >
        <UiButton type="button" :disabled="!changes || saveAction.pending.value" @click="discard">{{
          t('common.discard')
        }}</UiButton>
        <UiButton
          variant="primary"
          type="submit"
          data-test="member-keys-save"
          :disabled="!changes || Boolean(expiryError || countError) || saveAction.pending.value"
          >{{ saveAction.pending.value ? t('common.saving') : t('common.save') }}</UiButton
        >
      </UiFormActions>
    </form>

    <div ref="listEl" tabindex="-1" class="mk-list">
      <h4 class="mk-h">{{ t('memberKeyPolicy.keysTitle') }}</h4>
      <UiErrorState v-if="keysError" inline :error="keysError" :retry="loadKeys" />
      <UiSkeleton v-else-if="!keys" :lines="2" />
      <p v-else-if="!keys.length" class="pnl-note">{{ t('apiKeys.empty') }}</p>
      <div v-else style="overflow-x: auto">
        <table class="tbl" style="width: 100%; min-width: 760px">
          <thead
            ><tr
              ><th>{{ t('memberKeyPolicy.member') }}</th
              ><th>{{ t('apiKeys.label') }}</th
              ><th>{{ t('apiKeys.key') }}</th
              ><th>{{ t('apiKeys.teams') }}</th
              ><th>{{ t('apiKeys.scopes') }}</th
              ><th>{{ t('apiKeys.expires') }}</th
              ><th>{{ t('apiKeys.lastUsed') }}</th
              ><th></th></tr
          ></thead>
          <tbody>
            <tr v-for="key in keys" :key="key.id" :data-member-key="key.id">
              <td class="mono">{{ key.login }}</td>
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
                  v-if="!key.revokedAt && confirmId === key.id"
                  @keydown.esc.prevent="confirmId = ''"
                >
                  <UiButton
                    size="sm"
                    variant="danger"
                    data-test="confirm-revoke-key"
                    :disabled="revokeAction.pending.value"
                    :aria-label="t('apiKeys.confirmRevokeAria', { label: key.label })"
                    :title="
                      t('apiKeys.confirmRevokeTitle', { label: key.label, prefix: key.prefix })
                    "
                    @click="revoke(key)"
                    >{{ t('apiKeys.confirmRevoke') }}</UiButton
                  >
                  <UiButton
                    size="sm"
                    :disabled="revokeAction.pending.value"
                    @click="confirmId = ''"
                    >{{ t('common.cancel') }}</UiButton
                  >
                </span>
                <UiButton
                  v-else-if="!key.revokedAt"
                  size="sm"
                  data-test="revoke-key"
                  :disabled="revokeAction.pending.value"
                  :aria-label="t('apiKeys.revokeAria', { label: key.label })"
                  @click="confirmId = key.id"
                  >{{ t('apiKeys.revoke') }}</UiButton
                >
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  </details>
</template>

<style scoped>
.mk-form {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.mk-check {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
}
.mk-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-top: 14px;
  border-top: 1px solid var(--b1);
}
.mk-h {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
}
</style>
