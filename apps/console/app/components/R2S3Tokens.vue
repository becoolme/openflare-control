<script setup lang="ts">
/** S3 credentials for the plane's S3-compatible R2 endpoint. Tokens belong to
 *  the active team and may be pinned to one bucket; the secret access key is
 *  returned only by the create call. */
import { computed, reactive, ref, watch } from 'vue'
import OneTimeSecret from '~/components/OneTimeSecret.vue'
import UiErrorInline from '~/components/ui/ErrorInline.vue'
import { useAction } from '~/composables/useAction'
import { consoleApi } from '~/composables/useConsoleApi'
import { useDirtyGuard } from '~/composables/useDirtyGuard'
import { useI18n } from '~/composables/useI18n'
import { parseFutureExpiry } from '~/utils/apiKeyScopes'
import { formatDate } from '~/utils/format'
import {
  focusFirstInvalidControl,
  isFieldValidationStatus,
  serverErrorField,
} from '~/utils/formValidation'

interface R2S3Token {
  id: string
  label: string
  accessKeyId: string
  bucketId: string | null
  bucketName: string | null
  createdAt: string
  expiresAt: string | null
  revokedAt: string | null
  lastUsedAt: string | null
}

const ENDPOINT = 'https://<plane>/s3'
const props = defineProps<{ team: string; buckets: string[] }>()
const { t } = useI18n()
const createAction = useAction()
const revokeAction = useAction()

const tokens = ref<R2S3Token[] | null>(null)
const truncated = ref(false)
const loadError = ref<unknown>(null)
let loadSeq = 0
const base = () => `/api/v1/teams/${encodeURIComponent(props.team)}/r2/tokens`

async function load() {
  const seq = ++loadSeq
  loadError.value = null
  if (!props.team) return
  try {
    const result = await consoleApi<{ tokens: R2S3Token[]; truncated: boolean }>(base())
    if (seq !== loadSeq) return
    tokens.value = result.tokens
    truncated.value = result.truncated
  } catch (e) {
    if (seq === loadSeq) loadError.value = e
  }
}

const createOpen = ref(false)
const form = reactive({ label: '', bucketName: '', expiresAt: '' })
const fieldErrors = reactive({ label: '', bucketName: '', expiresAt: '' })
const createForm = ref<HTMLFormElement | null>(null)
const formError = ref<unknown>(null)
const issued = ref<{ team: string; accessKeyId: string; secretAccessKey: string } | null>(null)
useDirtyGuard(
  computed(
    () =>
      issued.value !== null ||
      (createOpen.value && Boolean(form.label || form.bucketName || form.expiresAt))
  )
)

function clearFieldErrors() {
  formError.value = null
  fieldErrors.label = ''
  fieldErrors.bucketName = ''
  fieldErrors.expiresAt = ''
}
function openCreate() {
  Object.assign(form, { label: '', bucketName: '', expiresAt: '' })
  clearFieldErrors()
  createOpen.value = true
}
function closeCreate() {
  if (!createAction.pending.value) createOpen.value = false
}

async function create() {
  clearFieldErrors()
  const label = form.label.trim()
  if (!label) fieldErrors.label = t('adminApiKeys.validation.labelRequired')
  else if (label.length > 80) fieldErrors.label = t('adminApiKeys.validation.labelLength')
  const expiry = parseFutureExpiry(form.expiresAt)
  if (!expiry.ok) fieldErrors.expiresAt = t('r2.tokens.expiryFuture')
  if (!expiry.ok || fieldErrors.label) {
    await focusFirstInvalidControl(createForm.value)
    return
  }
  const team = props.team
  const url = base()
  const done = await createAction.run(
    () =>
      consoleApi<{ token: R2S3Token & { secretAccessKey: string } }>(url, {
        method: 'POST',
        body: {
          label,
          ...(form.bucketName ? { bucketName: form.bucketName } : {}),
          ...(expiry.iso ? { expiresAt: expiry.iso } : {}),
        },
      }),
    { success: t('r2.tokens.created', { label }) }
  )
  if (done === undefined) {
    const detail = createAction.errorDetail.value
    const message = createAction.error.value ?? ''
    const field = serverErrorField(message, [
      ['expiresAt', ['expiresat', 'expiry']],
      ['bucketName', ['bucket']],
      ['label', ['label']],
    ] as const)
    if (field && isFieldValidationStatus(detail?.status)) fieldErrors[field] = message
    else formError.value = detail ?? message
    await focusFirstInvalidControl(createForm.value)
    return
  }
  createOpen.value = false
  // The secret exists only in this answer: keep it even if the team changed
  // while the request ran, and say which team it belongs to.
  issued.value = {
    team,
    accessKeyId: done.token.accessKeyId,
    secretAccessKey: done.token.secretAccessKey,
  }
  if (team === props.team) await load()
}

const revokeTarget = ref<R2S3Token | null>(null)
function openRevoke(token: R2S3Token) {
  revokeAction.error.value = null
  revokeTarget.value = token
}
function closeRevoke() {
  if (!revokeAction.pending.value) revokeTarget.value = null
}
async function revoke() {
  const target = revokeTarget.value
  if (!target) return
  const done = await revokeAction.run(
    () => consoleApi(`${base()}/${encodeURIComponent(target.id)}`, { method: 'DELETE' }),
    { success: t('r2.tokens.revoked', { label: target.label }) }
  )
  if (done === undefined) return
  revokeTarget.value = null
  await load()
}

const expired = (token: R2S3Token) =>
  token.expiresAt !== null && new Date(token.expiresAt).getTime() <= Date.now()

watch(
  () => props.team,
  () => {
    tokens.value = null
    truncated.value = false
    createOpen.value = false
    issued.value = null
    revokeTarget.value = null
    void load()
  },
  { immediate: true }
)
</script>

<template>
  <section class="card pnl r2-tokens" data-r2-tokens>
    <header class="pnl-h">
      <div>
        <h2 class="pnl-t">{{ t('r2.tokens.title') }}</h2>
        <p class="pnl-sub">{{ t('r2.tokens.subtitle', { team }) }}</p>
      </div>
      <div class="pnl-acts">
        <UiButton size="sm" :disabled="!team || !!issued" data-token-create @click="openCreate">
          <UiIcon name="plus" />{{ t('r2.tokens.create') }}
        </UiButton>
      </div>
    </header>
    <OneTimeSecret
      v-if="issued"
      :title="t('r2.tokens.copyNow')"
      :values="[
        ...(issued.team === team ? [] : [{ label: t('common.team'), value: issued.team }]),
        { label: t('r2.accessKeyId'), value: issued.accessKeyId },
        { label: t('r2.secretAccessKey'), value: issued.secretAccessKey },
      ]"
      @done="issued = null"
    />
    <p class="pnl-note">
      <I18nText keypath="r2.tokens.endpoint">
        <template #endpoint
          ><code class="mono">{{ ENDPOINT }}</code></template
        >
        <template #region><code class="mono">auto</code></template>
      </I18nText>
    </p>
    <div class="table-scroll">
      <table class="tbl">
        <thead>
          <tr>
            <th>{{ t('apiKeys.label') }}</th>
            <th>{{ t('r2.tokens.bucket') }}</th>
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
          <UiSkeletonRows v-else-if="tokens === null" :cols="5" />
          <UiListState
            v-else-if="!tokens.length"
            state="empty"
            :colspan="5"
            :message="t('r2.tokens.empty')"
          />
          <template v-else>
            <tr v-for="token in tokens" :key="token.id" :data-token="token.id">
              <td>
                <div class="nm">{{ token.label }}</div>
                <div class="sm mono">{{ token.accessKeyId }}</div>
              </td>
              <td class="sm">
                <template v-if="!token.bucketId">{{ t('r2.tokens.allBuckets') }}</template>
                <span v-else-if="token.bucketName" class="mono">{{ token.bucketName }}</span>
                <template v-else>{{ t('r2.tokens.deletedBucket') }}</template>
              </td>
              <td class="sm">{{
                token.lastUsedAt ? formatDate(token.lastUsedAt) : t('r2.tokens.neverUsed')
              }}</td>
              <td class="sm">
                <UiBadge v-if="token.revokedAt" tone="neu">{{ t('apiKeys.revokedBadge') }}</UiBadge>
                <UiBadge v-else-if="expired(token)" tone="warn">{{
                  t('r2.tokens.expired')
                }}</UiBadge>
                <template v-else>{{
                  token.expiresAt ? formatDate(token.expiresAt) : t('r2.tokens.noExpiry')
                }}</template>
              </td>
              <td class="act">
                <UiButton
                  v-if="!token.revokedAt"
                  size="sm"
                  class="danger"
                  :aria-label="t('r2.tokens.revokeTitle', { label: token.label })"
                  data-token-revoke
                  @click="openRevoke(token)"
                  >{{ t('apiKeys.revoke') }}</UiButton
                >
              </td>
            </tr>
          </template>
        </tbody>
      </table>
    </div>
    <p v-if="truncated" class="pnl-note">{{ t('r2.tokens.truncated') }}</p>

    <UiDialog
      :open="createOpen"
      :title="t('r2.tokens.createTitle')"
      width="min(440px, 100%)"
      :static="createAction.pending.value"
      @close="closeCreate"
    >
      <form ref="createForm" class="dlg-body" novalidate @submit.prevent="create">
        <UiField :label="t('apiKeys.label')" :error="fieldErrors.label">
          <input
            v-model="form.label"
            class="inp"
            name="r2-token-label"
            maxlength="80"
            required
            autofocus
            autocomplete="off"
            placeholder="backup-job"
            @input="fieldErrors.label = ''"
          />
        </UiField>
        <UiField
          :label="t('r2.tokens.bucket')"
          :hint="t('r2.tokens.bucketHint')"
          :error="fieldErrors.bucketName"
        >
          <UiSelect
            v-model="form.bucketName"
            name="r2-token-bucket"
            @change="fieldErrors.bucketName = ''"
          >
            <option value="">{{ t('r2.tokens.allBuckets') }}</option>
            <option v-for="bucket in buckets" :key="bucket" :value="bucket">{{ bucket }}</option>
          </UiSelect>
        </UiField>
        <UiField :label="t('adminApiKeys.expiresAtOptional')" :error="fieldErrors.expiresAt">
          <input
            v-model="form.expiresAt"
            type="datetime-local"
            class="inp"
            name="r2-token-expiry"
            @input="fieldErrors.expiresAt = ''"
          />
        </UiField>
        <UiErrorInline v-if="formError" :error="formError" />
        <div class="dlg-acts">
          <UiButton
            variant="secondary"
            type="button"
            :disabled="createAction.pending.value"
            @click="closeCreate"
            >{{ t('common.cancel') }}</UiButton
          >
          <UiButton variant="primary" type="submit" :loading="createAction.pending.value">{{
            t('r2.tokens.create')
          }}</UiButton>
        </div>
      </form>
    </UiDialog>

    <UiDialog
      :open="revokeTarget"
      :label="t('r2.tokens.revokeTitle', { label: revokeTarget?.label ?? '' })"
      width="min(440px, 100%)"
      alert
      :static="revokeAction.pending.value"
      @close="closeRevoke"
    >
      <template #title>{{
        t('r2.tokens.revokeTitle', { label: revokeTarget?.label ?? '' })
      }}</template>
      <div class="dlg-body">
        <p class="pnl-note">{{ t('r2.tokens.revokeBody') }}</p>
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
            data-token-revoke-confirm
            @click="revoke"
            >{{ t('apiKeys.revoke') }}</UiButton
          >
        </div>
      </div>
    </UiDialog>
  </section>
</template>

<style scoped>
.table-scroll {
  overflow-x: auto;
}
.nm {
  font-weight: 500;
  overflow-wrap: anywhere;
}
.act {
  text-align: right;
}
</style>
