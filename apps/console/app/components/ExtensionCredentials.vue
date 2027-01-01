<script setup lang="ts">
/** `ofk_` credentials bound to one extension id. They can be issued before the
 *  extension registers, and are never listed with the ordinary API keys. */
import { computed, nextTick, reactive, ref, watch } from 'vue'
import ApiKeyScopePicker from '~/components/ApiKeyScopePicker.vue'
import OneTimeSecret from '~/components/OneTimeSecret.vue'
import UiErrorInline from '~/components/ui/ErrorInline.vue'
import { useAction } from '~/composables/useAction'
import { consoleApi } from '~/composables/useConsoleApi'
import { useDirtyGuard } from '~/composables/useDirtyGuard'
import { useI18n } from '~/composables/useI18n'
import { parseFutureExpiry, scopesFromPicks, type ApiKeyScopePicks } from '~/utils/apiKeyScopes'
import { formatDate } from '~/utils/format'
import {
  focusFirstInvalidControl,
  isFieldValidationStatus,
  serverErrorField,
} from '~/utils/formValidation'

interface ExtensionCredential {
  id: string
  extensionId: string
  label: string
  scopes: string[]
  createdAt: string
  expiresAt: string | null
  revoked: boolean
  revokedAt: string | null
  lastUsedAt: string | null
}

const props = defineProps<{ extensionId: string }>()
const { t } = useI18n()
const createAction = useAction()
const revokeAction = useAction()

const credentials = ref<ExtensionCredential[] | null>(null)
const truncated = ref(false)
const loadError = ref<unknown>(null)
let loadSeq = 0
const base = () => `/api/v1/system/extensions/${encodeURIComponent(props.extensionId)}/credentials`

async function load() {
  const seq = ++loadSeq
  loadError.value = null
  if (!props.extensionId) return
  try {
    const result = await consoleApi<{ credentials: ExtensionCredential[]; truncated: boolean }>(
      base()
    )
    if (seq !== loadSeq) return
    credentials.value = result.credentials
    truncated.value = result.truncated
  } catch (e) {
    if (seq === loadSeq) loadError.value = e
  }
}

const createOpen = ref(false)
const form = reactive({ label: '', expiresAt: '' })
const fullAccess = ref(false)
const picks = reactive<ApiKeyScopePicks>({})
const fieldErrors = reactive({ label: '', expiresAt: '', scopes: '' })
const root = ref<HTMLElement | null>(null)
const createForm = ref<HTMLFormElement | null>(null)
const formError = ref<unknown>(null)
const issuedToken = ref<string | null>(null)
useDirtyGuard(
  computed(
    () =>
      issuedToken.value !== null ||
      (createOpen.value &&
        (Boolean(form.label || form.expiresAt) ||
          fullAccess.value ||
          Object.values(picks).some((pick) => pick !== undefined)))
  ),
  { contextSensitive: false }
)

function clearFieldErrors() {
  formError.value = null
  fieldErrors.label = ''
  fieldErrors.expiresAt = ''
  fieldErrors.scopes = ''
}
async function openCreate() {
  form.label = ''
  form.expiresAt = ''
  fullAccess.value = false
  for (const resource of Object.keys(picks)) delete picks[resource]
  clearFieldErrors()
  createOpen.value = true
  // The form replaces the button that had focus.
  await nextTick()
  createForm.value?.querySelector('input')?.focus()
}
async function cancelCreate() {
  createOpen.value = false
  await nextTick()
  root.value?.querySelector<HTMLElement>('[data-credential-create]')?.focus()
}

async function create() {
  clearFieldErrors()
  const label = form.label.trim()
  if (!label) fieldErrors.label = t('adminApiKeys.validation.labelRequired')
  else if (label.length > 80) fieldErrors.label = t('adminApiKeys.validation.labelLength')
  const expiry = parseFutureExpiry(form.expiresAt)
  if (!expiry.ok) fieldErrors.expiresAt = t('extensionCredentials.expiryFuture')
  const scopes = scopesFromPicks(picks, fullAccess.value)
  if (!scopes.length) fieldErrors.scopes = t('adminApiKeys.validation.permissionRequired')
  if (!expiry.ok || fieldErrors.label || fieldErrors.scopes) {
    await focusFirstInvalidControl(createForm.value)
    return
  }
  const url = base()
  const done = await createAction.run(
    () =>
      consoleApi<{ credential: ExtensionCredential & { token: string } }>(url, {
        method: 'POST',
        body: { label, scopes, ...(expiry.iso ? { expiresAt: expiry.iso } : {}) },
      }),
    { success: t('extensionCredentials.created', { label }) }
  )
  if (done === undefined) {
    const detail = createAction.errorDetail.value
    const message = createAction.error.value ?? ''
    const field = serverErrorField(message, [
      ['expiresAt', ['expiresat', 'expiry']],
      ['scopes', ['scope', 'permission']],
      ['label', ['label']],
    ] as const)
    if (field && isFieldValidationStatus(detail?.status)) fieldErrors[field] = message
    else formError.value = detail ?? message
    await focusFirstInvalidControl(createForm.value)
    return
  }
  createOpen.value = false
  issuedToken.value = done.credential.token
  await load()
}

const revokeTarget = ref<ExtensionCredential | null>(null)
function openRevoke(credential: ExtensionCredential) {
  revokeAction.error.value = null
  revokeTarget.value = credential
}
function closeRevoke() {
  if (!revokeAction.pending.value) revokeTarget.value = null
}
async function revoke() {
  const target = revokeTarget.value
  if (!target) return
  const done = await revokeAction.run(
    () => consoleApi(`${base()}/${encodeURIComponent(target.id)}`, { method: 'DELETE' }),
    { success: t('extensionCredentials.revoked', { label: target.label }) }
  )
  if (done === undefined) return
  revokeTarget.value = null
  await load()
}

const expired = (credential: ExtensionCredential) =>
  credential.expiresAt !== null && new Date(credential.expiresAt).getTime() <= Date.now()

watch(
  () => props.extensionId,
  () => {
    credentials.value = null
    truncated.value = false
    createOpen.value = false
    revokeTarget.value = null
    void load()
  },
  { immediate: true }
)
</script>

<template>
  <section ref="root" class="card pnl" data-extension-credentials>
    <header class="pnl-h">
      <div>
        <h2 class="pnl-t">{{ t('extensionCredentials.title') }}</h2>
        <p class="pnl-sub">{{ t('extensionCredentials.subtitle') }}</p>
      </div>
      <div class="pnl-acts">
        <UiButton
          v-if="!createOpen"
          size="sm"
          :disabled="!!issuedToken"
          data-credential-create
          @click="openCreate"
        >
          <UiIcon name="plus" />{{ t('extensionCredentials.create') }}
        </UiButton>
      </div>
    </header>
    <OneTimeSecret
      v-if="issuedToken"
      :title="t('extensionCredentials.copyNow')"
      :values="[{ label: t('extensionCredentials.token'), value: issuedToken }]"
      @done="issuedToken = null"
    />
    <form
      v-if="createOpen"
      ref="createForm"
      class="pnl-form credential-form"
      novalidate
      @submit.prevent="create"
    >
      <UiFormGrid>
        <UiField :label="t('apiKeys.label')" :error="fieldErrors.label">
          <input
            v-model="form.label"
            class="inp"
            name="extension-credential-label"
            maxlength="80"
            required
            autocomplete="off"
            @input="fieldErrors.label = ''"
          />
        </UiField>
        <UiField :label="t('adminApiKeys.expiresAtOptional')" :error="fieldErrors.expiresAt">
          <input
            v-model="form.expiresAt"
            type="datetime-local"
            class="inp"
            name="extension-credential-expiry"
            @input="fieldErrors.expiresAt = ''"
          />
        </UiField>
      </UiFormGrid>
      <ApiKeyScopePicker
        v-model:full-access="fullAccess"
        :picks="picks"
        :error="fieldErrors.scopes"
        id-prefix="extension-credential"
        @change="fieldErrors.scopes = ''"
      />
      <UiErrorInline v-if="formError" :error="formError" />
      <UiFormActions>
        <UiButton
          size="sm"
          type="button"
          :disabled="createAction.pending.value"
          @click="cancelCreate"
          >{{ t('common.cancel') }}</UiButton
        >
        <UiButton variant="primary" size="sm" type="submit" :loading="createAction.pending.value">{{
          t('extensionCredentials.create')
        }}</UiButton>
      </UiFormActions>
    </form>
    <div class="table-scroll">
      <table class="tbl">
        <thead>
          <tr>
            <th>{{ t('apiKeys.label') }}</th>
            <th>{{ t('apiKeys.scopes') }}</th>
            <th>{{ t('apiKeys.lastUsed') }}</th>
            <th>{{ t('apiKeys.expires') }}</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          <UiListState
            v-if="loadError"
            state="error"
            :colspan="5"
            :error="loadError"
            @retry="load"
          />
          <UiSkeletonRows v-else-if="credentials === null" :cols="5" />
          <UiListState
            v-else-if="!credentials.length"
            state="empty"
            :colspan="5"
            :message="t('extensionCredentials.empty')"
          />
          <template v-else>
            <tr
              v-for="credential in credentials"
              :key="credential.id"
              :data-credential="credential.id"
            >
              <td>
                <div class="nm">{{ credential.label }}</div>
                <div class="sm mono">{{ credential.id }}</div>
              </td>
              <td class="sm mono scopes">{{ credential.scopes.join(' ') }}</td>
              <td class="sm">{{
                credential.lastUsedAt
                  ? formatDate(credential.lastUsedAt)
                  : t('extensionCredentials.neverUsed')
              }}</td>
              <td class="sm">
                <UiBadge v-if="credential.revoked" tone="neu">{{
                  t('apiKeys.revokedBadge')
                }}</UiBadge>
                <UiBadge v-else-if="expired(credential)" tone="warn">{{
                  t('extensionCredentials.expired')
                }}</UiBadge>
                <template v-else>{{
                  credential.expiresAt
                    ? formatDate(credential.expiresAt)
                    : t('extensionCredentials.noExpiry')
                }}</template>
              </td>
              <td class="act">
                <UiButton
                  v-if="!credential.revoked"
                  size="sm"
                  class="danger"
                  :aria-label="t('extensionCredentials.revokeTitle', { label: credential.label })"
                  data-credential-revoke
                  @click="openRevoke(credential)"
                  >{{ t('apiKeys.revoke') }}</UiButton
                >
              </td>
            </tr>
          </template>
        </tbody>
      </table>
    </div>
    <p v-if="truncated" class="pnl-note">{{ t('extensionCredentials.truncated') }}</p>

    <UiDialog
      :open="revokeTarget"
      :label="t('extensionCredentials.revokeTitle', { label: revokeTarget?.label ?? '' })"
      width="min(440px, 100%)"
      alert
      :static="revokeAction.pending.value"
      @close="closeRevoke"
    >
      <template #title>{{
        t('extensionCredentials.revokeTitle', { label: revokeTarget?.label ?? '' })
      }}</template>
      <div class="dlg-body">
        <p class="pnl-note">{{ t('extensionCredentials.revokeBody') }}</p>
        <UiErrorInline
          v-if="revokeAction.error.value"
          :error="revokeAction.errorDetail.value ?? revokeAction.error.value"
        />
        <div class="dlg-acts">
          <UiButton
            variant="secondary"
            :disabled="revokeAction.pending.value"
            @click="closeRevoke"
            >{{ t('common.cancel') }}</UiButton
          >
          <UiButton
            variant="danger"
            :loading="revokeAction.pending.value"
            data-credential-revoke-confirm
            @click="revoke"
            >{{ t('apiKeys.revoke') }}</UiButton
          >
        </div>
      </div>
    </UiDialog>
  </section>
</template>

<style scoped>
.credential-form {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 14px;
}
.table-scroll {
  overflow-x: auto;
}
.nm {
  font-weight: 500;
  overflow-wrap: anywhere;
}
.scopes {
  max-width: 260px;
  overflow-wrap: anywhere;
}
.act {
  text-align: right;
}
</style>
