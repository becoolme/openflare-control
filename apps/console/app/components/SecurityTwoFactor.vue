<script setup lang="ts">
/** The signed-in principal's second factor: enroll an authenticator app
 *  (TOTP), see how many recovery codes are left, issue a fresh set, or
 *  remove the factor. Recovery codes are shown once, right after they are
 *  issued; the plane keeps only their hashes. */
import { renderSVG } from 'uqr'
import { downloadText } from '~/utils/d1'

interface MfaStatus {
  totp: { enrolled: boolean; confirmedAt: string | null; pendingExpiresAt: string | null }
  recoveryCodes: { remaining: number }
}
interface Enrollment {
  secret: string
  otpauthUri: string
  expiresAt: string
}
type CodeMethod = 'totp' | 'recovery'

const { principal, legacyBasicAuth, refresh: refreshAuth } = useConsoleAuth()
const toasts = useToasts()
const status = ref<MfaStatus | null>(null)
const enrollment = ref<Enrollment | null>(null)
const issued = ref<string[]>([])
const confirmCode = ref('')
/** Setting up asks for the sign-in password again first. */
const reauth = ref(false)
const password = ref('')
/** Which code-gated action is open: regenerate the codes or remove the factor. */
const gated = ref<'regenerate' | 'remove' | null>(null)
const method = ref<CodeMethod>('totp')
const code = ref('')
const busy = ref(false)
const error = ref('')
const note = ref('')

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
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    busy.value = false
  }
}
onMounted(async () => {
  await refreshAuth()
  if (!legacyBasicAuth.value) await run(reload)
})

function openReauth() {
  reauth.value = true
  password.value = ''
  gated.value = null
  error.value = ''
  note.value = ''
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
function confirmEnrollment() {
  return run(async () => {
    // The console swaps the session cookie for the verified one it gets back.
    const result = await consoleApi<{ recoveryCodes: string[] }>('/api/v1/auth/mfa/totp/confirm', {
      method: 'POST',
      body: { code: confirmCode.value.replace(/\s+/g, '') },
    })
    enrollment.value = null
    confirmCode.value = ''
    issued.value = result.recoveryCodes
    note.value = 'Authenticator app enabled. Save your recovery codes now.'
    await reload()
  })
}

function openGated(action: 'regenerate' | 'remove') {
  reauth.value = false
  password.value = ''
  gated.value = action
  method.value = 'totp'
  code.value = ''
  error.value = ''
  note.value = ''
}
function submitGated() {
  const action = gated.value
  if (!action) return
  return run(async () => {
    const body = { method: method.value, code: code.value.trim() }
    if (action === 'regenerate') {
      const result = await consoleApi<{ recoveryCodes: string[] }>(
        '/api/v1/auth/mfa/recovery-codes',
        { method: 'POST', body }
      )
      issued.value = result.recoveryCodes
      note.value = 'New recovery codes issued; the previous ones no longer work.'
    } else {
      await consoleApi('/api/v1/auth/mfa/totp', { method: 'DELETE', body })
      issued.value = []
      note.value = 'Authenticator app removed.'
    }
    gated.value = null
    code.value = ''
    await reload()
  })
}

const codesText = () => issued.value.join('\n') + '\n'
async function copyCodes() {
  try {
    await navigator.clipboard.writeText(codesText())
    toasts.ok('Recovery codes copied')
  } catch {
    toasts.err('copy failed — clipboard unavailable')
  }
}
function downloadCodes() {
  const who = principal.value?.login ?? 'console'
  downloadText(`openflare-recovery-codes-${who}.txt`, codesText(), 'text/plain')
}
const since = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : '—')
</script>

<template>
  <section v-if="!legacyBasicAuth" class="card pnl" data-test="security-two-factor">
    <header class="pnl-h"
      ><h3 class="pnl-t">Two-factor authentication</h3
      ><span class="pnl-sub">A code from an authenticator app after your password</span
      ><div v-if="status && !enrollment && !reauth" class="pnl-acts"
        ><template v-if="status.totp.enrolled"
          ><UiButton
            size="sm"
            data-test="mfa-regenerate"
            :disabled="busy"
            @click="openGated('regenerate')"
            >Regenerate recovery codes</UiButton
          ><UiButton
            size="sm"
            class="danger"
            data-test="mfa-remove"
            :disabled="busy"
            @click="openGated('remove')"
            >Remove</UiButton
          ></template
        ><UiButton
          v-else
          size="sm"
          variant="primary"
          data-test="mfa-enroll"
          :disabled="busy"
          @click="openReauth"
          >Set up authenticator app</UiButton
        ></div
      ></header
    >
    <p v-if="error" role="alert">{{ error }}</p>
    <p v-else-if="note" class="pnl-note" role="status">{{ note }}</p>
    <UiSkeleton v-if="!status && !error" :lines="2" />

    <form
      v-if="reauth && !enrollment && status && !status.totp.enrolled"
      class="pnl-form control-row"
      data-test="mfa-reauth"
      @submit.prevent="startEnrollment"
    >
      <label class="control-field"
        >Current password<input
          v-model="password"
          name="mfa-password"
          type="password"
          class="inp"
          autocomplete="current-password"
          maxlength="256"
          required
      /></label>
      <UiButton variant="primary" type="submit" data-test="mfa-reauth-submit" :disabled="busy"
        >Continue</UiButton
      ><UiButton type="button" :disabled="busy" @click="cancelReauth">Cancel</UiButton>
    </form>

    <div v-if="enrollment" class="mfa-enroll" data-test="mfa-enrollment">
      <img
        class="mfa-qr"
        :src="qr"
        width="176"
        height="176"
        alt="QR code for your authenticator app"
      />
      <div class="mfa-enroll-side">
        <p class="pnl-note"
          >Scan the QR code with an authenticator app, or enter this key by hand (time-based, 6
          digits, 30 seconds):</p
        >
        <code class="mono mfa-secret" data-test="mfa-secret">{{ groupedSecret }}</code>
        <form class="control-row" @submit.prevent="confirmEnrollment">
          <label class="control-field"
            >Code from the app<input
              v-model="confirmCode"
              name="mfa-confirm-code"
              class="inp mono"
              inputmode="numeric"
              autocomplete="one-time-code"
              maxlength="10"
              required
          /></label>
          <UiButton variant="primary" type="submit" data-test="mfa-confirm" :disabled="busy"
            >Turn on</UiButton
          ><UiButton type="button" :disabled="busy" @click="cancelEnrollment">Cancel</UiButton>
        </form>
        <p class="pnl-note">This setup expires at {{ since(enrollment.expiresAt) }}.</p>
        <p v-if="principal?.kind === 'member'" class="pnl-note" data-test="mfa-member-credential"
          >Once this is on, your member credential only signs you in here. API calls and MCP clients
          that use it stop working; for automation, ask an administrator for the narrowest
          credential: a worker token for one worker, or an API key limited to the scopes you
          need.</p
        >
      </div>
    </div>

    <div v-if="issued.length" class="pnl-secret" data-test="mfa-recovery-codes">
      <span class="control-field"
        >Recovery codes · shown once. Each one signs you in once if you lose the app.</span
      >
      <ol class="mfa-codes mono">
        <li v-for="c in issued" :key="c">{{ c }}</li>
      </ol>
      <div class="pnl-acts"
        ><UiButton size="sm" @click="copyCodes"><UiIcon name="copy" :size="12" />Copy</UiButton
        ><UiButton size="sm" data-test="mfa-download" @click="downloadCodes">Download</UiButton
        ><UiButton size="sm" variant="primary" data-test="mfa-codes-done" @click="issued = []"
          >I saved them</UiButton
        ></div
      >
    </div>

    <template v-if="status && !enrollment">
      <p v-if="status.totp.enrolled" class="pnl-note" data-test="mfa-status"
        >Authenticator app on since {{ since(status.totp.confirmedAt) }} ·
        <span data-test="mfa-remaining">{{ status.recoveryCodes.remaining }}</span> recovery
        {{ status.recoveryCodes.remaining === 1 ? 'code' : 'codes' }} left</p
      >
      <p v-else class="pnl-note" data-test="mfa-status">Off. Your password alone signs you in.</p>
    </template>

    <form
      v-if="gated && status?.totp.enrolled"
      class="pnl-form control-row"
      data-test="mfa-gated"
      @submit.prevent="submitGated"
    >
      <label class="control-field"
        >Verify with<UiSelect v-model="method" aria-label="Verify with"
          ><option value="totp">Authenticator code</option
          ><option value="recovery">Recovery code</option></UiSelect
        ></label
      >
      <label class="control-field"
        >Code<input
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
        :class="gated === 'remove' ? 'danger' : undefined"
        data-test="mfa-gated-submit"
        :disabled="busy"
        >{{
          gated === 'remove' ? 'Remove authenticator app' : 'Issue new codes'
        }}</UiButton><UiButton type="button" :disabled="busy" @click="gated = null"
        >Cancel</UiButton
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
.mfa-codes {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(180px, 1fr));
  gap: 4px 16px;
  margin: 0;
  padding-left: 20px;
  font-size: 13px;
}
</style>
