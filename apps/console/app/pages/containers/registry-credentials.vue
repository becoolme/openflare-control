<script setup lang="ts">
import { registryCredentialsPath, type RegistryCredential } from '~/utils/registryCredentials'
/**
 * Team registry credentials: private-image pull secrets that standalone and
 * worker containers name in `imageCredentialRef`. The password is write-only;
 * rotating it bumps the revision and re-renders every cell that uses it.
 */
definePageMeta({
  nav: 'Containers',
  crumbs: () => [{ label: 'containers', to: '/containers' }, { label: 'registry credentials' }],
})

const { activeTeam, teams, refresh: refreshTeams } = useTeamSelection()
const team = ref(activeTeam.value)
watch(activeTeam, (t) => {
  if (!team.value) team.value = t
})
onMounted(() => {
  if (!teams.value.length) void refreshTeams().catch(() => undefined)
})

const { data, pending, error, refresh } = useLazyAsyncData(
  () => `registry-credentials:${team.value}`,
  async () => {
    if (!team.value) return [] as RegistryCredential[]
    return (
      (await consoleApi<{ credentials: RegistryCredential[] }>(registryCredentialsPath(team.value)))
        .credentials ?? []
    )
  },
  { watch: [team] }
)
const credentials = computed(() => data.value ?? [])

const action = useAction()
const blank = () => ({
  name: '',
  registry: 'ghcr.io',
  username: '',
  password: '',
  repositoryPrefix: '',
})
const form = reactive(blank())
const showCreate = ref(false)
const createErrors = computed(() => {
  const out: string[] = []
  if (!/^[a-z0-9][a-z0-9_.-]{0,62}$/.test(form.name))
    out.push('Name: lowercase letters, digits, . _ -')
  if (!form.registry.trim()) out.push('Registry is required')
  if (!form.username.trim()) out.push('Username is required')
  if (!form.password) out.push('Password or token is required')
  if (!form.repositoryPrefix.endsWith('/')) out.push('Repository prefix must end with "/"')
  return out
})
const submitted = ref(false)
async function create() {
  submitted.value = true
  if (createErrors.value.length || !team.value) return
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
    { success: 'Credential saved' }
  )
  if (done === undefined) return
  Object.assign(form, blank())
  submitted.value = false
  showCreate.value = false
  await refresh()
}

const rotating = ref<string | null>(null)
const rotatePassword = ref('')
async function rotate(c: RegistryCredential) {
  if (!rotatePassword.value) return
  const done = await action.run(
    () =>
      consoleApi(`${registryCredentialsPath(team.value)}/${c.credentialRef}`, {
        method: 'PATCH',
        body: { password: rotatePassword.value },
      }),
    { success: 'Password rotated — cells pick up the new revision' }
  )
  if (done === undefined) return
  rotating.value = null
  rotatePassword.value = ''
  await refresh()
}

async function remove(c: RegistryCredential) {
  if (
    !window.confirm(
      `Delete registry credential "${c.name}"? Containers can no longer pull with it.`
    )
  )
    return
  const done = await action.run(
    () =>
      consoleApi(`${registryCredentialsPath(team.value)}/${c.credentialRef}`, { method: 'DELETE' }),
    { success: 'Credential deleted' }
  )
  if (done !== undefined) await refresh()
}

function usedLabel(c: RegistryCredential): string {
  const used = c.usedBy ?? []
  if (!used.length) return 'unused'
  return used.map((u) => `${u.kind === 'worker' ? 'worker ' : ''}${u.name}`).join(', ')
}
</script>

<template>
  <div class="wrap" style="display: flex; flex-direction: column; gap: 18px; max-width: 980px">
    <div style="display: flex; align-items: flex-end; justify-content: space-between; gap: 16px">
      <div>
        <div class="gl" style="margin-bottom: 6px">Containers</div>
        <h1 style="margin: 0; font-size: 26px; font-weight: 600; letter-spacing: -0.03em"
          >Registry credentials</h1
        >
        <p class="muted" style="margin: 6px 0 0; font-size: 13.5px">
          Pull private images. A credential only authorizes images under its registry and repository
          prefix, and only for containers of its own team.
        </p>
      </div>
      <div style="display: flex; gap: 8px; align-items: center">
        <UiSelect v-model="team" aria-label="Team" style="min-width: 160px">
          <option v-if="!teams.length && team" :value="team">{{ team }}</option>
          <option v-for="t in teams" :key="t.teamId" :value="t.teamId">{{
            t.name || t.teamId
          }}</option>
        </UiSelect>
        <UiButton variant="primary" type="button" @click="showCreate = !showCreate"
          ><UiIcon name="plus" />Add credential</UiButton
        >
      </div>
    </div>

    <form
      v-if="showCreate"
      class="card csf-sec"
      style="padding: 14px 16px; display: flex; flex-direction: column; gap: 10px"
      novalidate
      @submit.prevent="create"
    >
      <div class="ch-h"><span class="t">New credential</span></div>
      <div class="csf-row">
        <label class="csf-f"
          >Name<input
            v-model="form.name"
            class="inp mono"
            placeholder="ghcr-acme"
            aria-label="Credential name"
        /></label>
        <label class="csf-f"
          >Registry<input
            v-model="form.registry"
            class="inp mono"
            placeholder="ghcr.io"
            aria-label="Registry"
        /></label>
        <label class="csf-f"
          >Repository prefix<input
            v-model="form.repositoryPrefix"
            class="inp mono"
            placeholder="acme/"
            aria-label="Repository prefix"
        /></label>
      </div>
      <div class="csf-row">
        <label class="csf-f"
          >Username<input
            v-model="form.username"
            class="inp mono"
            autocomplete="off"
            aria-label="Username"
        /></label>
        <label class="csf-f"
          >Password or token<input
            v-model="form.password"
            type="password"
            class="inp mono"
            autocomplete="new-password"
            aria-label="Password"
        /></label>
      </div>
      <ul
        v-if="submitted && createErrors.length"
        style="margin: 0; padding-left: 18px; color: var(--err); font-size: 12.5px"
      >
        <li v-for="e in createErrors" :key="e">{{ e }}</li>
      </ul>
      <div style="display: flex; gap: 8px">
        <UiButton variant="primary" type="submit" :disabled="action.pending.value"
          >Save credential</UiButton
        >
        <UiButton variant="secondary" type="button" @click="showCreate = false">Cancel</UiButton>
      </div>
    </form>

    <section class="card" style="padding: 0">
      <table class="tbl">
        <thead
          ><tr
            ><th>Name</th><th>Scope</th><th>Username</th><th>Revision</th><th>Used by</th
            ><th></th></tr
        ></thead>
        <tbody>
          <UiSkeletonRows v-if="pending && !data" :cols="6" label="Loading credentials…" />
          <tr v-else-if="error"
            ><td colspan="6" style="padding: 18px; color: var(--err)">{{ error.message }}</td></tr
          >
          <tr v-else-if="credentials.length === 0"
            ><td colspan="6" class="muted" style="padding: 18px"
              >No registry credentials. Public images need none.</td
            ></tr
          >
          <tr v-for="c in credentials" :key="c.credentialRef" :data-credential="c.name">
            <td>
              <div class="nm">{{ c.name }}</div>
              <div class="sm mono">{{ c.credentialRef }}</div>
            </td>
            <td class="mono">{{ c.registry }}/{{ c.repositoryPrefix }}</td>
            <td class="mono">{{ c.username }}</td>
            <td>{{ c.revision }}</td>
            <td class="muted">{{ usedLabel(c) }}</td>
            <td style="text-align: right; white-space: nowrap">
              <template v-if="rotating === c.credentialRef">
                <input
                  v-model="rotatePassword"
                  type="password"
                  class="inp mono"
                  style="width: 180px"
                  placeholder="new password"
                  autocomplete="new-password"
                  aria-label="New password"
                />
                <UiButton
                  variant="primary"
                  size="sm"
                  type="button"
                  :disabled="!rotatePassword || action.pending.value"
                  @click="rotate(c)"
                  >Rotate</UiButton
                >
                <UiButton variant="secondary" size="sm" type="button" @click="rotating = null"
                  >Cancel</UiButton
                >
              </template>
              <template v-else>
                <UiButton
                  variant="secondary"
                  size="sm"
                  type="button"
                  @click="
                    rotating = c.credentialRef
                    rotatePassword = ''
                  "
                  >Rotate</UiButton
                >
                <UiButton
                  variant="secondary"
                  size="sm"
                  type="button"
                  :disabled="!!c.usedBy?.length"
                  :title="c.usedBy?.length ? 'In use by a container' : undefined"
                  @click="remove(c)"
                  >Delete</UiButton
                >
              </template>
            </td>
          </tr>
        </tbody>
      </table>
    </section>
  </div>
</template>
