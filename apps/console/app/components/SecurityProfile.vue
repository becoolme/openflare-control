<script setup lang="ts">
/**
 * The signed-in user's own account: display name, email and password
 * (`/api/v1/auth/profile`, `/api/v1/auth/password`).
 *
 * Changing the email (the recovery address) needs the current password; an
 * account that never set one proves itself with the credential it signed in
 * with. A new password keeps this session and ends every other one.
 *
 * Hidden when the session has no user row (Basic auth, an older plane), and
 * until a required second factor is set up (the plane refuses it before that).
 */
import { computed, onMounted, reactive, ref, watch } from 'vue'
import { useAction } from '~/composables/useAction'
import { ConsoleApiError, consoleApi } from '~/composables/useConsoleApi'
import { useConsoleAuth } from '~/composables/useConsoleAuth'
import { useDirtyGuard } from '~/composables/useDirtyGuard'
import { useI18n } from '~/composables/useI18n'
import { passwordFieldIssue, type ConsoleUser } from '~/utils/accountLinks'
import { focusFirstInvalidControl } from '~/utils/formValidation'
import { PASSWORD_MIN_LENGTH } from '~/utils/passwordStrength'
import { userDetailsPatch } from '~/utils/userAdmin'

type Profile = Pick<ConsoleUser, 'login' | 'email' | 'displayName' | 'hasPassword'>

const { t } = useI18n()
const { principal, legacyBasicAuth, enrollmentRequired, refresh: refreshAuth } = useConsoleAuth()
const emit = defineEmits<{ passwordChanged: [] }>()

const profile = ref<Profile | null>(null)
const available = ref(false)
const loadError = ref<unknown>(null)

const details = reactive({ email: '', displayName: '', currentPassword: '' })
const detailErrors = reactive({ email: '', displayName: '', currentPassword: '' })
const passwords = reactive({ current: '', next: '', confirm: '' })
const passwordErrors = reactive({ current: '', next: '', confirm: '' })
const detailsAction = useAction()
const passwordAction = useAction()

function apply(value: Profile) {
  profile.value = value
  details.email = value.email ?? ''
  details.displayName = value.displayName ?? ''
  details.currentPassword = ''
}

async function load() {
  loadError.value = null
  try {
    apply(await consoleApi<Profile>('/api/v1/auth/profile'))
  } catch (error) {
    if (error instanceof ConsoleApiError && error.status === 404) available.value = false
    else loadError.value = error
  }
}

onMounted(async () => {
  await refreshAuth()
  watch(
    () => !legacyBasicAuth.value && !enrollmentRequired.value,
    (ready) => {
      available.value = ready
      if (ready) void load()
    },
    { immediate: true }
  )
})

const patch = computed(() => (profile.value ? userDetailsPatch(profile.value, details) : null))
const emailChanges = computed(() => patch.value?.email !== undefined)
const passwordDirty = computed(() =>
  Boolean(passwords.current || passwords.next || passwords.confirm)
)
useDirtyGuard(
  computed(() => patch.value !== null || passwordDirty.value),
  { contextSensitive: false }
)

const currentLabel = computed(() =>
  profile.value?.hasPassword
    ? t('securityProfile.currentPassword')
    : t('securityProfile.currentCredential')
)
const currentHint = computed(() =>
  profile.value?.hasPassword ? '' : t('securityProfile.currentCredentialHint')
)

function resetDetails() {
  if (!profile.value) return
  apply(profile.value)
  Object.assign(detailErrors, { email: '', displayName: '', currentPassword: '' })
  detailsAction.error.value = null
}

async function saveDetails() {
  const body = patch.value
  if (!body || detailsAction.pending.value) return
  Object.assign(detailErrors, { email: '', displayName: '', currentPassword: '' })
  if (body.email && (body.email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.email)))
    detailErrors.email = t('users.emailInvalid')
  if (body.displayName && body.displayName.length > 100)
    detailErrors.displayName = t('users.displayNameTooLong')
  if (emailChanges.value && !details.currentPassword)
    detailErrors.currentPassword = t('securityProfile.currentRequired')
  if (Object.values(detailErrors).some(Boolean)) return focusFirstInvalidControl()
  const updated = await detailsAction.run(
    () =>
      consoleApi<Profile>('/api/v1/auth/profile', {
        method: 'PATCH',
        body: {
          ...body,
          ...(emailChanges.value ? { currentPassword: details.currentPassword } : {}),
        },
      }),
    { success: () => t('securityProfile.saved') }
  )
  if (updated) apply(updated)
}

async function changePassword() {
  if (passwordAction.pending.value) return
  Object.assign(passwordErrors, { current: '', next: '', confirm: '' })
  if (!passwords.current) passwordErrors.current = t('securityProfile.currentRequired')
  const issue = passwordFieldIssue(passwords.next, passwords.confirm, t, {
    login: profile.value?.login,
    email: profile.value?.email ?? undefined,
  })
  if (issue?.fields.includes('password')) passwordErrors.next = issue.message
  if (issue?.fields.includes('confirm')) passwordErrors.confirm = issue.message
  if (Object.values(passwordErrors).some(Boolean)) return focusFirstInvalidControl()
  const result = await passwordAction.run(
    () =>
      consoleApi<{ changed: boolean; sessionsRevoked: number }>('/api/v1/auth/password', {
        method: 'POST',
        body: { currentPassword: passwords.current, newPassword: passwords.next },
      }),
    { success: (value) => t('securityProfile.passwordChanged', { count: value.sessionsRevoked }) }
  )
  if (!result) return
  Object.assign(passwords, { current: '', next: '', confirm: '' })
  if (profile.value) profile.value = { ...profile.value, hasPassword: true }
  emit('passwordChanged')
}
</script>

<template>
  <section v-if="available" class="card pnl" data-test="security-profile">
    <header class="pnl-h"
      ><h3 class="pnl-t">{{ t('securityProfile.title') }}</h3
      ><span class="pnl-sub">{{
        profile
          ? t('securityProfile.signedInAs', { login: profile.login })
          : t('securityProfile.subtitle')
      }}</span></header
    >
    <UiErrorState v-if="loadError" inline :error="loadError" :retry="load" />
    <UiSkeleton v-else-if="!profile" :lines="3" />
    <template v-else>
      <form
        class="pnl-form sp-form"
        data-test="profile-form"
        novalidate
        @submit.prevent="saveDetails"
      >
        <UiFormGrid>
          <UiField :label="t('users.detailsDisplayName')" :error="detailErrors.displayName">
            <input
              v-model="details.displayName"
              class="inp"
              name="profile-display-name"
              autocomplete="name"
              @input="detailErrors.displayName = ''"
            />
          </UiField>
          <UiField
            :label="t('users.detailsEmail')"
            :hint="t('securityProfile.emailHint')"
            :error="detailErrors.email"
          >
            <input
              v-model="details.email"
              class="inp"
              name="profile-email"
              type="email"
              autocomplete="email"
              @input="detailErrors.email = ''"
            />
          </UiField>
          <UiField
            v-if="emailChanges"
            :label="currentLabel"
            :hint="currentHint || t('securityProfile.emailProof')"
            :error="detailErrors.currentPassword"
          >
            <input
              v-model="details.currentPassword"
              class="inp"
              name="profile-current-password"
              type="password"
              autocomplete="current-password"
              maxlength="1024"
              @input="detailErrors.currentPassword = ''"
            />
          </UiField>
        </UiFormGrid>
        <UiErrorInline
          v-if="detailsAction.error.value"
          :error="detailsAction.errorDetail.value ?? detailsAction.error.value"
        />
        <UiFormActions>
          <UiButton
            type="button"
            :disabled="!patch || detailsAction.pending.value"
            @click="resetDetails"
            >{{ t('common.discard') }}</UiButton
          >
          <UiButton
            variant="primary"
            type="submit"
            data-test="profile-save"
            :disabled="!patch || detailsAction.pending.value"
            >{{ detailsAction.pending.value ? t('common.saving') : t('common.save') }}</UiButton
          >
        </UiFormActions>
      </form>

      <form
        class="pnl-form sp-form sp-password"
        data-test="password-form"
        novalidate
        @submit.prevent="changePassword"
      >
        <h4 class="sp-h">{{
          profile.hasPassword
            ? t('securityProfile.changePassword')
            : t('securityProfile.setPassword')
        }}</h4>
        <!-- Lets a password manager file the new password under this login. -->
        <input
          type="text"
          name="username"
          autocomplete="username"
          :value="profile.login"
          :aria-label="t('securityProfile.signedInAs', { login: profile.login })"
          readonly
          hidden
        />
        <UiFormGrid>
          <UiField :label="currentLabel" :hint="currentHint" :error="passwordErrors.current">
            <input
              v-model="passwords.current"
              class="inp"
              name="current-password"
              type="password"
              autocomplete="current-password"
              maxlength="1024"
              @input="passwordErrors.current = ''"
            />
          </UiField>
          <UiField
            :label="t('account.newPassword')"
            :hint="t('account.passwordHint', { min: PASSWORD_MIN_LENGTH })"
            :error="passwordErrors.next"
          >
            <input
              v-model="passwords.next"
              class="inp"
              name="new-password"
              type="password"
              autocomplete="new-password"
              maxlength="1024"
              @input="passwordErrors.next = ''"
            />
          </UiField>
          <UiField :label="t('account.confirmPassword')" :error="passwordErrors.confirm">
            <input
              v-model="passwords.confirm"
              class="inp"
              name="confirm-password"
              type="password"
              autocomplete="new-password"
              maxlength="1024"
              @input="passwordErrors.confirm = ''"
            />
          </UiField>
        </UiFormGrid>
        <p class="pnl-note">{{
          principal?.kind === 'member'
            ? t('securityProfile.passwordEffectMember')
            : t('securityProfile.passwordEffectAdmin')
        }}</p>
        <UiErrorInline
          v-if="passwordAction.error.value"
          :error="passwordAction.errorDetail.value ?? passwordAction.error.value"
        />
        <UiFormActions>
          <UiButton
            variant="primary"
            type="submit"
            data-test="password-save"
            :disabled="!passwordDirty || passwordAction.pending.value"
            >{{
              passwordAction.pending.value ? t('common.saving') : t('securityProfile.savePassword')
            }}</UiButton
          >
        </UiFormActions>
      </form>
    </template>
  </section>
</template>

<style scoped>
.sp-form {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.sp-password {
  padding-top: 14px;
  border-top: 1px solid var(--b1);
}
.sp-h {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
}
</style>
