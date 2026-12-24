<script setup lang="ts">
import OperatorSetup from '~/components/OperatorSetup.vue'
/** The signed-in principal's second factors: passkeys and an authenticator
 *  app (TOTP), plus the recovery codes issued with the first of them. Adding
 *  either asks for the sign-in password again; removing one, or issuing new
 *  recovery codes, needs a current second-factor proof (a passkey, an
 *  authenticator code or a recovery code). Recovery codes are shown once,
 *  right after they are issued; the plane keeps only their hashes. */
import { nextTick } from 'vue'
import { startRegistration } from '@simplewebauthn/browser'
import { renderSVG } from 'uqr'
import { downloadText } from '~/utils/d1'
import {
  PasskeyRequestError,
  passkeyErrorMessage,
  passkeyProof,
  passkeySetupLine,
  passkeySupport,
  passkeySupportText,
  type PasskeyItem,
  type PasskeyStatus,
} from '~/utils/passkeys'
import { useCopy } from '~/composables/useCopy'
import { useI18n } from '~/composables/useI18n'
import { OPERATOR_DOCS } from '~/utils/operatorDocs'

interface MfaStatus {
  totp: { enrolled: boolean; confirmedAt: string | null; pendingExpiresAt: string | null }
  passkeys?: PasskeyStatus
  recoveryCodes: { remaining: number }
}
interface Enrollment {
  secret: string
  otpauthUri: string
  expiresAt: string
}
type ProofMethod = 'passkey' | 'totp' | 'recovery'
/** A factor-gated action: new recovery codes, or removing one factor. */
type Gated =
  | { kind: 'regenerate' }
  | { kind: 'remove-totp' }
  | { kind: 'remove-passkey'; passkey: PasskeyItem }

const { principal, legacyBasicAuth, enrollmentRequired, refresh: refreshAuth } = useConsoleAuth()
const { t, locale } = useI18n()
const { copy } = useCopy()
const toasts = useToasts()
const status = ref<MfaStatus | null>(null)
const enrollment = ref<Enrollment | null>(null)
const issued = ref<string[]>([])
const confirmCode = ref('')
/** Setting up an authenticator app asks for the sign-in password again first. */
const reauth = ref(false)
const password = ref('')
/** Adding a passkey: its name and the sign-in password. */
const adding = ref(false)
const nickname = ref('')
/** Renaming a passkey: which one and the new name. */
const renaming = ref<string | null>(null)
const newName = ref('')
const gated = ref<Gated | null>(null)
const gatedForm = ref<HTMLFormElement | null>(null)
const method = ref<ProofMethod>('totp')
const code = ref('')
const busy = ref(false)
const error = ref('')
const note = ref('')

const passkeys = computed(() => status.value?.passkeys?.items ?? [])
const passkeyAvailability = computed(() =>
  status.value?.passkeys ? passkeySupport(status.value.passkeys) : null
)
const passkeySetup = computed(() => passkeySetupLine(status.value?.passkeys))
const passkeyUsable = computed(() => passkeyAvailability.value?.ok === true)
const anyFactor = computed(() => status.value?.totp.enrolled === true || passkeys.value.length > 0)
const passkeyLimit = computed(() => passkeys.value.length >= (status.value?.passkeys?.max ?? 20))
/** Proofs the caller can give right now, best first. */
const proofMethods = computed(() => {
  const out: ProofMethod[] = []
  if (passkeys.value.length && passkeyUsable.value) out.push('passkey')
  if (status.value?.totp.enrolled) out.push('totp')
  out.push('recovery')
  return out
})
const busyForm = computed(() => reauth.value || adding.value || !!enrollment.value)

const qr = computed(() =>
  enrollment.value
    ? 'data:image/svg+xml;charset=utf-8,' +
      encodeURIComponent(renderSVG(enrollment.value.otpauthUri, { border: 2 }))
    : ''
)
/** Base32 in groups of four, easier to type into an authenticator app. */
const groupedSecret = computed(() => enrollment.value?.secret.replace(/(.{4})(?=.)/g, '$1 ') ?? '')

async function reload() {
  status.value = await consoleApi<MfaStatus>('/api/v1/auth/mfa')
}
async function run(action: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  note.value = ''
  try {
    await action()
  } catch (e) {
    error.value =
      e instanceof ConsoleApiError || e instanceof PasskeyRequestError
        ? e.message
        : passkeyErrorMessage(e, t)
  } finally {
    busy.value = false
  }
}
const initialLoadFailed = ref(false)
async function loadInitial() {
  initialLoadFailed.value = false
  return run(async () => {
    try {
      await reload()
    } catch (e) {
      initialLoadFailed.value = true
      throw e
    }
  })
}
onMounted(async () => {
  await refreshAuth()
  if (!legacyBasicAuth.value) await loadInitial()
})

function closeForms() {
  reauth.value = false
  adding.value = false
  renaming.value = null
  gated.value = null
  password.value = ''
  nickname.value = ''
  code.value = ''
  error.value = ''
  note.value = ''
}

function openReauth() {
  closeForms()
  reauth.value = true
}
function cancelReauth() {
  reauth.value = false
  password.value = ''
  error.value = ''
}
function startEnrollment() {
  return run(async () => {
    issued.value = []
    confirmCode.value = ''
    try {
      enrollment.value = await consoleApi<Enrollment>('/api/v1/auth/mfa/totp', {
        method: 'POST',
        body: { password: password.value },
      })
      reauth.value = false
    } finally {
      password.value = ''
    }
  })
}
function cancelEnrollment() {
  enrollment.value = null
  confirmCode.value = ''
  error.value = ''
}
/** Recovery codes come back only with the first factor; later ones keep the
 *  codes already issued. */
function showIssued(codes: string[], what: string) {
  issued.value = codes
  note.value = codes.length
    ? t('twoFactor.note.saveCodes', { what })
    : t('twoFactor.note.codesUnchanged', { what })
}
function confirmEnrollment() {
  return run(async () => {
    // The console swaps the session cookie for the verified one it gets back.
    const result = await consoleApi<{ recoveryCodes: string[] }>('/api/v1/auth/mfa/totp/confirm', {
      method: 'POST',
      body: { code: confirmCode.value.replace(/\s+/g, '') },
    })
    enrollment.value = null
    confirmCode.value = ''
    showIssued(result.recoveryCodes, t('twoFactor.note.totpEnabled'))
    await reload()
  })
}

function openAddPasskey() {
  closeForms()
  adding.value = true
}
function addPasskey() {
  return run(async () => {
    issued.value = []
    const name = nickname.value.trim()
    let options
    try {
      ;({ options } = await consoleApi<{
        options: Parameters<typeof startRegistration>[0]['optionsJSON']
      }>('/api/v1/auth/mfa/passkeys/options', {
        method: 'POST',
        body: { password: password.value },
      }))
    } finally {
      password.value = ''
    }
    const response = await startRegistration({ optionsJSON: options })
    // The console swaps the session cookie for the verified one it gets back.
    const result = await consoleApi<{ recoveryCodes: string[]; passkey: PasskeyItem }>(
      '/api/v1/auth/mfa/passkeys',
      { method: 'POST', body: { response, nickname: name } }
    )
    adding.value = false
    nickname.value = ''
    showIssued(
      result.recoveryCodes,
      t('twoFactor.note.passkeyAdded', { name: result.passkey.nickname })
    )
    await reload()
  })
}

function openRename(passkey: PasskeyItem) {
  closeForms()
  renaming.value = passkey.id
  newName.value = passkey.nickname
}
function renamePasskey() {
  const id = renaming.value
  if (!id) return
  return run(async () => {
    await consoleApi(`/api/v1/auth/mfa/passkeys/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: { nickname: newName.value.trim() },
    })
    renaming.value = null
    note.value = t('twoFactor.note.passkeyRenamed')
    await reload()
  })
}

async function openGated(action: Gated) {
  closeForms()
  gated.value = action
  method.value = proofMethods.value[0] ?? 'recovery'
  /* The form renders at the bottom of the panel, far from the buttons that
   * open it: bring it into view and move focus to its first field (the code
   * input, or the method select for a passkey proof) so the click visibly
   * did something. */
  await nextTick()
  const form = gatedForm.value
  if (!form) return
  form.scrollIntoView?.({ block: 'nearest' })
  const field =
    form.querySelector<HTMLInputElement>('input[name="mfa-gated-code"]') ??
    form.querySelector<HTMLSelectElement>('select')
  field?.focus()
}
const gatedLabel = computed(() => {
  const g = gated.value
  if (!g) return ''
  if (g.kind === 'regenerate') return t('twoFactor.gated.issueCodes')
  if (g.kind === 'remove-totp') return t('twoFactor.removeTotp')
  return t('twoFactor.gated.removePasskey', { name: g.passkey.nickname })
})
function submitGated() {
  const action = gated.value
  if (!action) return
  return run(async () => {
    const body =
      method.value === 'passkey'
        ? await passkeyProof('step_up', undefined, t)
        : { method: method.value, code: code.value.trim() }
    let message: string
    if (action.kind === 'regenerate') {
      const result = await consoleApi<{ recoveryCodes: string[] }>(
        '/api/v1/auth/mfa/recovery-codes',
        { method: 'POST', body }
      )
      issued.value = result.recoveryCodes
      message = t('twoFactor.note.codesRegenerated')
    } else {
      const path =
        action.kind === 'remove-totp'
          ? '/api/v1/auth/mfa/totp'
          : `/api/v1/auth/mfa/passkeys/${encodeURIComponent(action.passkey.id)}`
      const result = await consoleApi<{ lastFactor?: boolean }>(path, { method: 'DELETE', body })
      issued.value = []
      const what =
        action.kind === 'remove-totp'
          ? t('twoFactor.note.totpRemoved')
          : t('twoFactor.note.passkeyRemoved', { name: action.passkey.nickname })
      message = result.lastFactor ? t('twoFactor.note.lastFactorRemoved', { what }) : what
    }
    gated.value = null
    code.value = ''
    // The note describes the new state: show it once the factor list is fresh.
    try {
      await reload()
    } finally {
      note.value = message
    }
  })
}

const codesText = () => issued.value.join('\n') + '\n'
async function copyCodes() {
  try {
    await navigator.clipboard.writeText(codesText())
    toasts.ok(t('twoFactor.codesCopied'))
  } catch {
    toasts.err(t('common.copyFailed'))
  }
}
function downloadCodes() {
  const who = principal.value?.login ?? 'console'
  downloadText(`openflare-recovery-codes-${who}.txt`, codesText(), 'text/plain')
}
const since = (iso: string | null) => (iso ? new Date(iso).toLocaleString(locale.value) : '—')
const proofLabel = computed<Record<ProofMethod, string>>(() => ({
  passkey: t('twoFactor.method.passkey'),
  totp: t('twoFactor.method.totp'),
  recovery: t('signIn.recoveryCode'),
}))
</script>

<template>
  <section v-if="!legacyBasicAuth" id="security" class="card pnl" data-test="security-two-factor">
    <header class="pnl-h"
      ><h3 class="pnl-t">{{ t('twoFactor.title') }}</h3
      ><span class="pnl-sub">{{ t('twoFactor.subtitle') }}</span
      ><div v-if="status && anyFactor && !busyForm" class="pnl-acts"
        ><UiButton
          size="sm"
          data-test="mfa-regenerate"
          :disabled="busy"
          @click="openGated({ kind: 'regenerate' })"
          >{{ t('twoFactor.regenerate') }}</UiButton
        ></div
      ></header
    >
    <UiBanner
      v-if="enrollmentRequired && status && !anyFactor"
      tone="warn"
      icon="lock"
      data-test="mfa-enrollment-required"
      >{{ t('twoFactor.enrollmentRequired') }}</UiBanner
    >
    <p v-if="error" role="alert"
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
    <p v-else-if="note" class="pnl-note" role="status">{{ note }}</p>
    <UiSkeleton v-if="!status && !error" :lines="2" />

    <div v-if="issued.length" class="pnl-secret" data-test="mfa-recovery-codes">
      <span class="control-field">{{ t('twoFactor.codesShownOnce') }}</span>
      <ol class="mfa-codes mono">
        <li v-for="c in issued" :key="c">{{ c }}</li>
      </ol>
      <div class="pnl-acts"
        ><UiButton size="sm" @click="copyCodes"
          ><UiIcon name="copy" :size="12" />{{ t('common.copy') }}</UiButton
        ><UiButton size="sm" data-test="mfa-download" @click="downloadCodes">{{
          t('common.download')
        }}</UiButton
        ><UiButton size="sm" variant="primary" data-test="mfa-codes-done" @click="issued = []">{{
          t('twoFactor.savedThem')
        }}</UiButton></div
      >
    </div>

    <template v-if="status">
      <p v-if="anyFactor" class="pnl-note" data-test="mfa-codes-status"
        ><I18nText v-if="status.recoveryCodes.remaining === 1" keypath="twoFactor.codesLeft.one"
          ><template #count
            ><span data-test="mfa-remaining">{{ status.recoveryCodes.remaining }}</span></template
          ></I18nText
        ><I18nText v-else keypath="twoFactor.codesLeft.other"
          ><template #count
            ><span data-test="mfa-remaining">{{ status.recoveryCodes.remaining }}</span></template
          ></I18nText
        ></p
      >

      <!-- Passkeys -->
      <div class="mfa-section" data-test="mfa-passkeys">
        <div class="mfa-section-h"
          ><h4 class="mfa-section-t">{{ t('twoFactor.passkeys') }}</h4
          ><UiButton
            v-if="passkeyUsable && !busyForm && !passkeyLimit"
            size="sm"
            :variant="anyFactor ? undefined : 'primary'"
            data-test="passkey-add"
            :disabled="busy"
            @click="openAddPasskey"
            >{{ t('twoFactor.addPasskey') }}</UiButton
          ></div
        >
        <div v-if="passkeySetup" class="mfa-setup" data-test="passkey-unavailable">
          <OperatorSetup :docs="OPERATOR_DOCS.passkeys" message-key="signIn.passkey.setup">
            <p class="pnl-note" style="margin: 0">{{ t('signIn.passkey.setupAdmin') }}</p>
            <div class="mfa-setup-line">
              <code class="mono mfa-secret" data-test="passkey-setup-line">{{ passkeySetup }}</code>
              <UiButton size="sm" data-test="passkey-setup-copy" @click="copy(passkeySetup)">{{
                t('common.copy')
              }}</UiButton>
            </div>
          </OperatorSetup>
        </div>
        <p
          v-else-if="passkeyAvailability && !passkeyAvailability.ok"
          class="pnl-note"
          data-test="passkey-unavailable"
          >{{ passkeyAvailability ? passkeySupportText(passkeyAvailability, t) : '' }}</p
        >
        <p v-else-if="passkeyLimit" class="pnl-note">{{
          t('twoFactor.passkeyLimit', { max: status.passkeys?.max ?? 20 })
        }}</p>
        <form
          v-if="adding"
          class="pnl-form control-row"
          data-test="passkey-add-form"
          @submit.prevent="addPasskey"
        >
          <label class="control-field"
            >{{ t('twoFactor.passkeyName')
            }}<input
              v-model="nickname"
              name="passkey-nickname"
              class="inp"
              autocomplete="off"
              maxlength="64"
              :placeholder="t('twoFactor.passkeyNamePlaceholder')"
              required
          /></label>
          <label class="control-field"
            >{{ t('twoFactor.currentPassword')
            }}<input
              v-model="password"
              name="passkey-password"
              type="password"
              class="inp"
              autocomplete="current-password"
              maxlength="256"
              required
          /></label>
          <UiButton
            variant="primary"
            type="submit"
            data-test="passkey-add-submit"
            :disabled="busy"
            >{{ t('setup.continue') }}</UiButton><UiButton
            type="button"
            :disabled="busy"
            @click="closeForms"
            >{{ t('common.cancel') }}</UiButton
          >
        </form>
        <p v-if="adding" class="pnl-note">{{ t('twoFactor.passkeyNameHint') }}</p>
        <ul v-if="passkeys.length" class="mfa-list" data-test="passkey-list">
          <li v-for="pk in passkeys" :key="pk.id" class="mfa-item" data-test="passkey-item">
            <form
              v-if="renaming === pk.id"
              class="control-row mfa-item-main"
              @submit.prevent="renamePasskey"
            >
              <label class="control-field"
                >{{ t('twoFactor.newName')
                }}<input
                  v-model="newName"
                  name="passkey-rename"
                  class="inp"
                  maxlength="64"
                  required
              /></label>
              <UiButton variant="primary" type="submit" :disabled="busy">{{
                t('common.save')
              }}</UiButton><UiButton type="button" :disabled="busy" @click="renaming = null">{{
                t('common.cancel')
              }}</UiButton>
            </form>
            <div v-else class="mfa-item-main">
              <span class="mfa-item-name" data-test="passkey-name">{{ pk.nickname }}</span>
              <span class="pnl-note"
                >{{
                  t('twoFactor.passkeyMeta', {
                    added: since(pk.createdAt),
                    used: since(pk.lastUsedAt),
                  })
                }}<template v-if="pk.backupEligible"> · {{ t('twoFactor.synced') }}</template></span
              >
            </div>
            <div v-if="renaming !== pk.id && !busyForm" class="pnl-acts"
              ><UiButton
                size="sm"
                :disabled="busy"
                :aria-label="t('twoFactor.renameAria', { name: pk.nickname })"
                @click="openRename(pk)"
                >{{ t('twoFactor.rename') }}</UiButton
              ><UiButton
                size="sm"
                class="danger"
                data-test="passkey-remove"
                :disabled="busy"
                :aria-label="t('twoFactor.removeAria', { name: pk.nickname })"
                @click="openGated({ kind: 'remove-passkey', passkey: pk })"
                >{{ t('twoFactor.remove') }}</UiButton
              ></div
            >
          </li>
        </ul>
        <p v-else-if="!adding" class="pnl-note">{{ t('twoFactor.noPasskeys') }}</p>
      </div>

      <!-- Authenticator app -->
      <div class="mfa-section" data-test="mfa-totp">
        <div class="mfa-section-h"
          ><h4 class="mfa-section-t">{{ t('twoFactor.authenticatorApp') }}</h4
          ><template v-if="!enrollment && !busyForm"
            ><UiButton
              v-if="status.totp.enrolled"
              size="sm"
              class="danger"
              data-test="mfa-remove"
              :disabled="busy"
              :aria-label="t('twoFactor.removeTotp')"
              @click="openGated({ kind: 'remove-totp' })"
              >{{ t('twoFactor.remove') }}</UiButton
            ><UiButton
              v-else
              size="sm"
              :variant="anyFactor ? undefined : 'primary'"
              data-test="mfa-enroll"
              :disabled="busy"
              @click="openReauth"
              >{{ t('twoFactor.setUpTotp') }}</UiButton
            ></template
          ></div
        >
        <form
          v-if="reauth && !enrollment && !status.totp.enrolled"
          class="pnl-form control-row"
          data-test="mfa-reauth"
          @submit.prevent="startEnrollment"
        >
          <label class="control-field"
            >{{ t('twoFactor.currentPassword')
            }}<input
              v-model="password"
              name="mfa-password"
              type="password"
              class="inp"
              autocomplete="current-password"
              maxlength="256"
              required
          /></label>
          <UiButton
            variant="primary"
            type="submit"
            data-test="mfa-reauth-submit"
            :disabled="busy"
            >{{ t('setup.continue') }}</UiButton><UiButton
            type="button"
            :disabled="busy"
            @click="cancelReauth"
            >{{ t('common.cancel') }}</UiButton
          >
        </form>

        <div v-if="enrollment" class="mfa-enroll" data-test="mfa-enrollment">
          <img class="mfa-qr" :src="qr" width="176" height="176" :alt="t('twoFactor.qrAlt')" />
          <div class="mfa-enroll-side">
            <p class="pnl-note">{{ t('twoFactor.scanHint') }}</p>
            <code class="mono mfa-secret" data-test="mfa-secret">{{ groupedSecret }}</code>
            <form class="control-row" @submit.prevent="confirmEnrollment">
              <label class="control-field"
                >{{ t('twoFactor.codeFromApp')
                }}<input
                  v-model="confirmCode"
                  name="mfa-confirm-code"
                  class="inp mono"
                  inputmode="numeric"
                  autocomplete="one-time-code"
                  maxlength="10"
                  required
              /></label>
              <UiButton variant="primary" type="submit" data-test="mfa-confirm" :disabled="busy">{{
                t('twoFactor.turnOn')
              }}</UiButton><UiButton type="button" :disabled="busy" @click="cancelEnrollment">{{
                t('common.cancel')
              }}</UiButton>
            </form>
            <p class="pnl-note">{{
              t('twoFactor.setupExpires', { time: since(enrollment.expiresAt) })
            }}</p>
          </div>
        </div>
        <p v-if="!enrollment" class="pnl-note" data-test="mfa-status">{{
          status.totp.enrolled
            ? t('twoFactor.onSince', { time: since(status.totp.confirmedAt) })
            : anyFactor
              ? t('twoFactor.notSetUp')
              : t('twoFactor.off')
        }}</p>
      </div>

      <p
        v-if="principal?.kind === 'member' && (busyForm || !anyFactor)"
        class="pnl-note"
        data-test="mfa-member-credential"
        >{{ t('twoFactor.memberCredential') }}</p
      >
    </template>

    <form
      v-if="gated && anyFactor"
      ref="gatedForm"
      class="pnl-form control-row"
      data-test="mfa-gated"
      @submit.prevent="submitGated"
    >
      <label class="control-field"
        >{{ t('twoFactor.verifyWith')
        }}<UiSelect v-model="method" :aria-label="t('twoFactor.verifyWith')"
          ><option v-for="m in proofMethods" :key="m" :value="m">{{
            proofLabel[m]
          }}</option></UiSelect
        ></label
      >
      <label v-if="method !== 'passkey'" class="control-field"
        >{{ t('twoFactor.code')
        }}<input
          v-model="code"
          name="mfa-gated-code"
          class="inp mono"
          autocomplete="one-time-code"
          maxlength="64"
          required
      /></label>
      <UiButton
        variant="primary"
        type="submit"
        :class="gated.kind === 'regenerate' ? undefined : 'danger'"
        data-test="mfa-gated-submit"
        :disabled="busy"
        >{{ gatedLabel }}</UiButton><UiButton
        type="button"
        :disabled="busy"
        @click="gated = null"
        >{{ t('common.cancel') }}</UiButton
      >
    </form>
  </section>
</template>

<style scoped>
.mfa-enroll {
  display: flex;
  flex-wrap: wrap;
  gap: 16px;
  align-items: flex-start;
}
.mfa-qr {
  flex: none;
  border-radius: 8px;
}
.mfa-enroll-side {
  display: flex;
  flex: 1 1 260px;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}
.mfa-secret {
  overflow-wrap: anywhere;
  font-size: 13px;
  user-select: all;
}
.mfa-setup,
.mfa-setup-line {
  display: flex;
  gap: 8px;
}
.mfa-setup {
  flex-direction: column;
}
.mfa-setup-line {
  flex-wrap: wrap;
  align-items: center;
}
.mfa-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-top: 10px;
  border-top: 1px solid var(--b1);
}
.mfa-section-h {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
.mfa-section-t {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
}
.mfa-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin: 0;
  padding: 0;
  list-style: none;
}
.mfa-item {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
}
.mfa-item-main {
  display: flex;
  flex: 1 1 240px;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.mfa-item-name {
  font-weight: 500;
  overflow-wrap: anywhere;
}
.mfa-codes {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(180px, 1fr));
  gap: 4px 16px;
  margin: 0;
  padding-left: 20px;
  font-size: 13px;
}
</style>
