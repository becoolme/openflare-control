<script setup lang="ts">
import { useDirtyGuard } from '~/composables/useDirtyGuard'
import {
  focusControlById,
  focusFirstInvalidControl,
  isFieldValidationStatus,
  serverErrorField,
} from '~/utils/formValidation'
import { useI18n } from '~/composables/useI18n'
import { registryCredentialsPath, type RegistryCredential } from '~/utils/registryCredentials'
/**
 * Team registry credentials: private-image pull secrets that standalone and
 * worker containers name in `imageCredentialRef`. The password is write-only;
 * rotating it bumps the revision and re-renders every cell that uses it.
 */
definePageMeta({
  nav: 'Apps',
  crumbs: () => [{ label: 'apps', to: '/apps' }, { label: 'registry credentials' }],
})

const {
  activeTeam,
  teams,
  error: teamsError,
  resolving: teamResolving,
  refresh: refreshTeams,
} = useTeamSelection()
const team = ref(activeTeam.value)
watch(activeTeam, (t) => {
  if (!team.value) team.value = t
})
async function loadTeams() {
  if (!teams.value.length || teamsError.value) await refreshTeams()
}
onMounted(() => void loadTeams())

const { data, pending, error, refresh } = useLazyAsyncData(
  () => `registry-credentials:${team.value}`,
  async () => {
    if (!team.value) return null
    return (
      (await consoleApi<{ credentials: RegistryCredential[] }>(registryCredentialsPath(team.value)))
        .credentials ?? []
    )
  },
  { watch: [team] }
)
const credentials = computed(() => data.value ?? [])

const action = useAction()
const { t } = useI18n()
const removingCredential = ref<RegistryCredential | null>(null)
const blank = () => ({
  name: '',
  registry: 'ghcr.io',
  username: '',
  password: '',
  repositoryPrefix: '',
})
const form = reactive(blank())
const showCreate = ref(false)
const createDirty = computed(
  () =>
    showCreate.value &&
    (form.name !== '' ||
      form.registry !== 'ghcr.io' ||
      form.username !== '' ||
      form.password !== '' ||
      form.repositoryPrefix !== '')
)
const createForm = ref<HTMLFormElement | null>(null)
const createFormError = ref('')
const fieldErrors = reactive({
  name: '',
  registry: '',
  username: '',
  password: '',
  repositoryPrefix: '',
})
const repositoryPrefixRe =
  /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)*\/$/
const hasControlCharacters = (value: string) => /[\u0000-\u001f\u007f]/.test(value)

function clearCreateFieldErrors() {
  for (const field of Object.keys(fieldErrors) as (keyof typeof fieldErrors)[])
    fieldErrors[field] = ''
}

/** Opening or cancelling the create form starts without stale field errors. */
function toggleCreate(open: boolean) {
  clearCreateFieldErrors()
  showCreate.value = open
}

function validateCreate(): boolean {
  clearCreateFieldErrors()
  createFormError.value = ''
  if (!/^[a-z0-9][a-z0-9_.-]{0,62}$/.test(form.name))
    fieldErrors.name = t('registryCredentials.nameInvalid')
  const registry = form.registry.trim().toLowerCase()
  if (
    registry.length > 253 ||
    !/^[a-z0-9.-]+(?::[0-9]{1,5})?$/.test(registry) ||
    !/[a-z0-9]/.test(registry) ||
    registry.startsWith('.') ||
    registry.startsWith('-')
  )
    fieldErrors.registry = t('registryCredentials.registryInvalid')
  if (!form.username.trim()) fieldErrors.username = t('registryCredentials.usernameRequired')
  else if (form.username.length > 256 || hasControlCharacters(form.username))
    fieldErrors.username = t('registryCredentials.usernameInvalid')
  if (!form.password) fieldErrors.password = t('registryCredentials.passwordRequired')
  else if (form.password.length > 1024 || hasControlCharacters(form.password))
    fieldErrors.password = t('registryCredentials.passwordInvalid')
  if (!repositoryPrefixRe.test(form.repositoryPrefix.trim()))
    fieldErrors.repositoryPrefix = t('registryCredentials.prefixInvalid')
  return Object.values(fieldErrors).every((message) => !message)
}

async function createServerError() {
  const detail = action.errorDetail.value
  const message = action.error.value ?? ''
  const field = serverErrorField(message, [
    ['repositoryPrefix', ['repositoryprefix', 'repository prefix']],
    ['registry', ['registry']],
    ['username', ['username']],
    ['password', ['password']],
    ['name', ['name', 'already exists']],
  ] as const)
  if (field && isFieldValidationStatus(detail?.status)) fieldErrors[field] = message
  else createFormError.value = message
  await focusFirstInvalidControl(createForm.value)
}

async function create() {
  if (!team.value) return
  if (!validateCreate()) {
    await focusFirstInvalidControl(createForm.value)
    return
  }
  const done = await action.run(
    () =>
      consoleApi(registryCredentialsPath(team.value), {
        method: 'POST',
        body: {
          name: form.name,
          registry: form.registry.trim(),
          username: form.username.trim(),
          password: form.password,
          repositoryPrefix: form.repositoryPrefix.trim(),
        },
      }),
    { success: t('registryCredentials.savedToast') }
  )
  if (done === undefined) {
    await createServerError()
    return
  }
  Object.assign(form, blank())
  clearCreateFieldErrors()
  createFormError.value = ''
  showCreate.value = false
  await refresh()
}

const rotating = ref<string | null>(null)
const rotatePassword = ref('')
const rotateError = ref('')
const rotateDirty = computed(() => rotating.value !== null && rotatePassword.value !== '')
useDirtyGuard(computed(() => createDirty.value || rotateDirty.value), {
  // The page owns its team selector, so a shell team/cell switch does not
  // replace or reload these forms.
  contextSensitive: false,
})
function startRotate(c: RegistryCredential) {
  rotating.value = c.credentialRef
  rotatePassword.value = ''
  rotateError.value = ''
}
async function rotate(c: RegistryCredential) {
  rotateError.value = ''
  if (!rotatePassword.value) return
  const done = await action.run(
    () =>
      consoleApi(`${registryCredentialsPath(team.value)}/${c.credentialRef}`, {
        method: 'PATCH',
        body: { password: rotatePassword.value },
      }),
    { success: t('registryCredentials.rotatedToast') }
  )
  if (done === undefined) {
    if (isFieldValidationStatus(action.errorDetail.value?.status)) {
      rotateError.value = action.error.value ?? ''
      await focusControlById('registry-rotate-password')
    }
    return
  }
  rotating.value = null
  rotatePassword.value = ''
  await refresh()
}

function remove(c: RegistryCredential) {
  if (action.pending.value || c.usedBy?.length) return
  action.error.value = null
  removingCredential.value = c
}

async function confirmRemoveCredential() {
  const credential = removingCredential.value
  if (!credential || action.pending.value) return
  const done = await action.run(
    async () => {
      await consoleApi(
        `${registryCredentialsPath(team.value)}/${credential.credentialRef}`,
        { method: 'DELETE' }
      )
      return true
    },
    { success: t('registryCredentials.deletedToast') }
  )
  if (done === undefined) return
  removingCredential.value = null
  await refresh()
}

function usedLabels(c: RegistryCredential): string[] {
  return (c.usedBy ?? []).map((u) => u.kind === 'worker' ? t('registryCredentials.usedByWorker', { name: u.name }) : u.name)
}
</script>

<template>
  <div class="wrap" style="display: flex; flex-direction: column; gap: 18px; max-width: 1120px">
    <div style="display: flex; align-items: flex-end; justify-content: space-between; gap: 16px">
      <div>
        <div class="gl" style="margin-bottom: 6px">{{ t('apps.title') }}</div>
        <h1 style="margin: 0; font-size: 26px; font-weight: 600; letter-spacing: -0.03em"
          >{{ t('apps.registryCredentials') }}</h1
        >
        <p class="muted" style="margin: 6px 0 0; font-size: 13.5px">
          {{ t('registryCredentials.subtitle') }}
        </p>
      </div>
      <div style="display: flex; gap: 8px; align-items: center; flex-wrap: wrap">
        <span v-if="teamsError" role="alert" style="color: var(--err); font-size: 12.5px"
          >{{ t('registryCredentials.teamsError', { error: String(teamsError) }) }}
          <UiButton size="sm" type="button" @click="loadTeams">{{ t('common.retry') }}</UiButton></span
        >
        <UiSelect v-model="team" :aria-label="t('common.team')" style="min-width: 160px">
          <option v-if="!teams.length && team" :value="team">{{ team }}</option>
          <option v-else-if="!teams.length && teamResolving" value="" disabled>{{ t('common.loading') }}</option>
          <option v-for="tm in teams" :key="tm.teamId" :value="tm.teamId">{{
            tm.name || tm.teamId
          }}</option>
        </UiSelect>
        <UiButton variant="primary" type="button" @click="toggleCreate(!showCreate)"
          ><UiIcon name="plus" />{{ t('registryCredentials.add') }}</UiButton
        >
      </div>
    </div>

    <form v-if="showCreate" ref="createForm" class="card csf-sec" novalidate @submit.prevent="create">
      <div class="ch-h"><span class="t">{{ t('registryCredentials.newTitle') }}</span></div>
      <div class="csf-row csf-row-top">
        <label class="csf-f"
          >{{ t('common.name') }}<input
            id="registry-credential-name"
            v-model="form.name"
            class="inp mono"
            placeholder="ghcr-acme"
            :aria-label="t('registryCredentials.nameAria')"
            spellcheck="false"
            :aria-invalid="fieldErrors.name ? 'true' : undefined"
            :aria-describedby="fieldErrors.name ? 'registry-credential-name-error' : undefined"
            @input="fieldErrors.name = ''"
          /><span
            v-if="fieldErrors.name"
            id="registry-credential-name-error"
            class="csf-error"
            role="alert"
            >{{ fieldErrors.name }}</span
          ><span v-else class="csf-hint"
            ><I18nText keypath="registryCredentials.nameHint"><template #chars><span class="mono">. _ -</span></template></I18nText></span
          ></label
        >
        <label class="csf-f"
          >{{ t('registryCredentials.registry') }}<input
            id="registry-credential-registry"
            v-model="form.registry"
            class="inp mono"
            placeholder="ghcr.io"
            :aria-label="t('registryCredentials.registry')"
            spellcheck="false"
            :aria-invalid="fieldErrors.registry ? 'true' : undefined"
            :aria-describedby="fieldErrors.registry ? 'registry-credential-registry-error' : undefined"
            @input="fieldErrors.registry = ''"
          /><span
            v-if="fieldErrors.registry"
            id="registry-credential-registry-error"
            class="csf-error"
            role="alert"
            >{{ fieldErrors.registry }}</span
          ><span v-else class="csf-hint">{{ t('registryCredentials.registryHint') }}</span></label
        >
        <label class="csf-f"
          >{{ t('registryCredentials.prefix') }}<input
            id="registry-credential-prefix"
            v-model="form.repositoryPrefix"
            class="inp mono"
            placeholder="acme/"
            :aria-label="t('registryCredentials.prefix')"
            spellcheck="false"
            :aria-invalid="fieldErrors.repositoryPrefix ? 'true' : undefined"
            :aria-describedby="fieldErrors.repositoryPrefix ? 'registry-credential-prefix-error' : undefined"
            @input="fieldErrors.repositoryPrefix = ''"
          /><span
            v-if="fieldErrors.repositoryPrefix"
            id="registry-credential-prefix-error"
            class="csf-error"
            role="alert"
            >{{ fieldErrors.repositoryPrefix }}</span
          ><span v-else class="csf-hint"
            ><I18nText keypath="registryCredentials.prefixHint"><template #slash><span class="mono">/</span></template></I18nText></span
          ></label
        >
      </div>
      <div class="csf-row csf-row-top">
        <label class="csf-f"
          >{{ t('registryCredentials.username') }}<input
            id="registry-credential-username"
            v-model="form.username"
            class="inp mono"
            autocomplete="off"
            :aria-label="t('registryCredentials.username')"
            :aria-invalid="fieldErrors.username ? 'true' : undefined"
            :aria-describedby="fieldErrors.username ? 'registry-credential-username-error' : undefined"
            @input="fieldErrors.username = ''"
          /><span
            v-if="fieldErrors.username"
            id="registry-credential-username-error"
            class="csf-error"
            role="alert"
            >{{ fieldErrors.username }}</span
          ></label
        >
        <label class="csf-f"
          >{{ t('registryCredentials.passwordOrToken') }}<input
            id="registry-credential-password"
            v-model="form.password"
            type="password"
            class="inp mono"
            autocomplete="new-password"
            :aria-label="t('registryCredentials.password')"
            :aria-invalid="fieldErrors.password ? 'true' : undefined"
            :aria-describedby="fieldErrors.password ? 'registry-credential-password-error' : undefined"
            @input="fieldErrors.password = ''"
          /><span
            v-if="fieldErrors.password"
            id="registry-credential-password-error"
            class="csf-error"
            role="alert"
            >{{ fieldErrors.password }}</span
          ><span v-else class="csf-hint"
            >{{ t('registryCredentials.passwordHint') }}</span
          ></label
        >
      </div>
      <p v-if="createFormError" role="alert" class="csf-error">{{ createFormError }}</p>
      <div style="display: flex; gap: 8px; justify-content: flex-end">
        <UiButton variant="secondary" type="button" @click="toggleCreate(false)">{{ t('common.cancel') }}</UiButton>
        <UiButton variant="primary" type="submit" :disabled="action.pending.value"
          >{{ t('registryCredentials.save') }}</UiButton
        >
      </div>
    </form>

    <section class="card rc-card" style="padding: 0">
      <table class="tbl rc-tbl">
        <thead
          ><tr
            ><th>{{ t('common.name') }}</th><th>{{ t('registryCredentials.scope') }}</th><th>{{ t('registryCredentials.username') }}</th><th>{{ t('registryCredentials.revision') }}</th><th>{{ t('registryCredentials.usedBy') }}</th
            ><th></th></tr
        ></thead>
        <tbody>
          <UiSkeletonRows v-if="(pending && !data) || (!team && teamResolving)" :cols="6" :label="t('registryCredentials.loading')" />
          <tr v-else-if="error"
            ><td colspan="6" style="padding: 18px; color: var(--err)"><span role="alert">{{ error.message }}</span><UiButton variant="secondary" size="sm" style="margin-left: 10px" :disabled="pending" @click="refresh()">{{ t('common.retry') }}</UiButton></td></tr
          >
          <tr v-else-if="credentials.length === 0"
            ><td colspan="6" class="muted" style="padding: 18px"
              >{{ t('registryCredentials.empty') }}</td
            ></tr
          >
        </tbody>
        <tbody v-for="c in credentials" :key="c.credentialRef" class="tbl-grp">
          <tr :data-credential="c.name">
            <td>
              <div class="nm rc-nowrap">{{ c.name }}</div>
              <div class="sm mono">{{ c.credentialRef }}</div>
            </td>
            <td class="mono"
              ><span class="rc-nowrap">{{ c.registry }}/</span><wbr /><span class="rc-nowrap">{{
                c.repositoryPrefix
              }}</span></td
            >
            <td class="mono rc-nowrap">{{ c.username }}</td>
            <td class="mono">{{ c.revision }}</td>
            <td class="muted">
              <template v-if="usedLabels(c).length"
                ><template v-for="(u, i) in usedLabels(c)" :key="u"
                  ><span class="rc-nowrap">{{ u }}</span
                  ><template v-if="i < usedLabels(c).length - 1">, </template></template
                ></template
              >
              <span v-else class="dim">{{ t('registryCredentials.unused') }}</span>
            </td>
            <td class="rc-actions">
              <div class="tbl-acts">
                <UiButton
                  variant="secondary"
                  size="sm"
                  type="button"
                  :aria-expanded="rotating === c.credentialRef"
                  @click="rotating === c.credentialRef ? (rotating = null) : startRotate(c)"
                  >{{ t('registryCredentials.rotate') }}</UiButton
                >
                <UiButton
                  variant="secondary"
                  size="sm"
                  type="button"
                  :disabled="!!c.usedBy?.length || action.pending.value"
                  :title="c.usedBy?.length ? t('registryCredentials.inUse') : undefined"
                  @click="remove(c)"
                  >{{ t('common.delete') }}</UiButton
                >
              </div>
            </td>
          </tr>
          <tr v-if="rotating === c.credentialRef" class="tbl-sub">
            <td colspan="6">
              <form class="rc-rotate" @submit.prevent="rotate(c)">
                <span class="muted"
                  ><I18nText keypath="registryCredentials.newPasswordFor"><template #name><b>{{ c.name }}</b></template></I18nText></span
                >
                <input
                  id="registry-rotate-password"
                  v-model="rotatePassword"
                  type="password"
                  class="inp mono rc-rotate-inp"
                  :placeholder="t('registryCredentials.newPasswordPlaceholder')"
                  autocomplete="new-password"
                  :aria-label="t('registryCredentials.newPassword')"
                  :aria-invalid="rotateError ? 'true' : undefined"
                  :aria-describedby="rotateError ? 'registry-rotate-password-error' : undefined"
                  @input="rotateError = ''"
                />
                <span v-if="rotateError" id="registry-rotate-password-error" role="alert" class="csf-error">{{ rotateError }}</span>
                <UiButton variant="secondary" size="sm" type="button" @click="rotating = null"
                  >{{ t('common.cancel') }}</UiButton
                >
                <UiButton
                  variant="primary"
                  size="sm"
                  type="submit"
                  :disabled="!rotatePassword || action.pending.value"
                  >{{ t('registryCredentials.rotate') }}</UiButton
                >
              </form>
            </td>
          </tr>
        </tbody>
      </table>
    </section>

    <UiDialog
      :open="!!removingCredential"
      :title="
        removingCredential ? t('registryCredentials.deleteTitle', { name: removingCredential.name }) : ''
      "
      width="420px"
      alert
      :static="action.pending.value"
      @close="!action.pending.value && (removingCredential = null)"
    >
      <div v-if="removingCredential" class="dlg-body">
        <p class="muted" style="font-size: 13px; margin: 0">
          {{ t('registryCredentials.deleteBody') }}
        </p>
        <p
          v-if="action.error.value"
          role="alert"
          style="color: var(--err); font-size: 12.5px; margin: 0"
        >
          {{ action.error.value }}
        </p>
        <div class="dlg-acts">
          <UiButton
            variant="secondary"
            :disabled="action.pending.value"
            @click="removingCredential = null"
            >{{ t('common.cancel') }}</UiButton
          >
          <UiButton
            variant="primary"
            style="background: var(--err)"
            :disabled="action.pending.value"
            @click="confirmRemoveCredential"
            >{{
              action.pending.value
                ? t('common.deleting')
                : t('registryCredentials.deleteAction')
            }}</UiButton
          >
        </div>
      </div>
    </UiDialog>
  </div>
</template>

<style>
.rc-card {
  overflow-x: auto;
}
.rc-tbl td {
  vertical-align: middle;
}
.rc-nowrap {
  white-space: nowrap;
}
.rc-actions {
  width: 1%;
  white-space: nowrap;
}
.rc-rotate {
  display: flex;
  gap: 8px;
  align-items: center;
  font-size: 13px;
}
.rc-rotate-inp {
  flex: 1;
  max-width: 320px;
  height: 30px;
}
</style>
