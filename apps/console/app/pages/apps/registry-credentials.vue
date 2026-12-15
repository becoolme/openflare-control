<script setup lang="ts">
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

const { activeTeam, teams, refresh: refreshTeams } = useTeamSelection()
const team = ref(activeTeam.value)
watch(activeTeam, (t) => {
  if (!team.value) team.value = t
})
const teamsError = ref<string | null>(null)
async function loadTeams() {
  if (teams.value.length) return
  teamsError.value = null
  try {
    await refreshTeams()
  } catch (e) {
    teamsError.value = e instanceof Error ? e.message : String(e)
  }
}
onMounted(() => void loadTeams())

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
function startRotate(c: RegistryCredential) {
  rotating.value = c.credentialRef
  rotatePassword.value = ''
}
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

function usedLabels(c: RegistryCredential): string[] {
  return (c.usedBy ?? []).map((u) => `${u.kind === 'worker' ? 'worker ' : ''}${u.name}`)
}
</script>

<template>
  <div class="wrap" style="display: flex; flex-direction: column; gap: 18px; max-width: 1120px">
    <div style="display: flex; align-items: flex-end; justify-content: space-between; gap: 16px">
      <div>
        <div class="gl" style="margin-bottom: 6px">Apps</div>
        <h1 style="margin: 0; font-size: 26px; font-weight: 600; letter-spacing: -0.03em"
          >Registry credentials</h1
        >
        <p class="muted" style="margin: 6px 0 0; font-size: 13.5px">
          Pull private images. A credential only authorizes images under its registry and repository
          prefix, and only for containers of its own team.
        </p>
      </div>
      <div style="display: flex; gap: 8px; align-items: center; flex-wrap: wrap">
        <span v-if="teamsError" role="alert" style="color: var(--err); font-size: 12.5px"
          >Team list could not be loaded — it may be incomplete: {{ teamsError }}
          <UiButton size="sm" type="button" @click="loadTeams">Retry</UiButton></span
        >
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

    <form v-if="showCreate" class="card csf-sec" novalidate @submit.prevent="create">
      <div class="ch-h"><span class="t">New credential</span></div>
      <div class="csf-row csf-row-top">
        <label class="csf-f"
          >Name<input
            v-model="form.name"
            class="inp mono"
            placeholder="ghcr-acme"
            aria-label="Credential name"
            spellcheck="false"
          /><span class="csf-hint"
            >Lowercase letters, digits, <span class="mono">. _ -</span></span
          ></label
        >
        <label class="csf-f"
          >Registry<input
            v-model="form.registry"
            class="inp mono"
            placeholder="ghcr.io"
            aria-label="Registry"
            spellcheck="false"
          /><span class="csf-hint">Host only, no scheme.</span></label
        >
        <label class="csf-f"
          >Repository prefix<input
            v-model="form.repositoryPrefix"
            class="inp mono"
            placeholder="acme/"
            aria-label="Repository prefix"
            spellcheck="false"
          /><span class="csf-hint"
            >Ends with <span class="mono">/</span>; images must sit under it.</span
          ></label
        >
      </div>
      <div class="csf-row csf-row-top">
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
          /><span class="csf-hint"
            >Write-only. Rotate it later without touching containers.</span
          ></label
        >
      </div>
      <ul v-if="submitted && createErrors.length" role="alert" class="nc-errs">
        <li v-for="e in createErrors" :key="e">{{ e }}</li>
      </ul>
      <div style="display: flex; gap: 8px; justify-content: flex-end">
        <UiButton variant="secondary" type="button" @click="showCreate = false">Cancel</UiButton>
        <UiButton variant="primary" type="submit" :disabled="action.pending.value"
          >Save credential</UiButton
        >
      </div>
    </form>

    <section class="card rc-card" style="padding: 0">
      <table class="tbl rc-tbl">
        <thead
          ><tr
            ><th>Name</th><th>Scope</th><th>Username</th><th>Revision</th><th>Used by</th
            ><th></th></tr
        ></thead>
        <tbody>
          <UiSkeletonRows v-if="pending && !data" :cols="6" label="Loading credentials…" />
          <tr v-else-if="error"
            ><td colspan="6" style="padding: 18px; color: var(--err)"><span role="alert">{{ error.message }}</span><UiButton variant="secondary" size="sm" style="margin-left: 10px" :disabled="pending" @click="refresh()">Retry</UiButton></td></tr
          >
          <tr v-else-if="credentials.length === 0"
            ><td colspan="6" class="muted" style="padding: 18px"
              >No registry credentials. Public images need none.</td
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
              <span v-else class="dim">unused</span>
            </td>
            <td class="rc-actions">
              <div class="tbl-acts">
                <UiButton
                  variant="secondary"
                  size="sm"
                  type="button"
                  :aria-expanded="rotating === c.credentialRef"
                  @click="rotating === c.credentialRef ? (rotating = null) : startRotate(c)"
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
              </div>
            </td>
          </tr>
          <tr v-if="rotating === c.credentialRef" class="tbl-sub">
            <td colspan="6">
              <form class="rc-rotate" @submit.prevent="rotate(c)">
                <span class="muted"
                  >New password for <b>{{ c.name }}</b></span
                >
                <input
                  v-model="rotatePassword"
                  type="password"
                  class="inp mono rc-rotate-inp"
                  placeholder="new password or token"
                  autocomplete="new-password"
                  aria-label="New password"
                />
                <UiButton variant="secondary" size="sm" type="button" @click="rotating = null"
                  >Cancel</UiButton
                >
                <UiButton
                  variant="primary"
                  size="sm"
                  type="submit"
                  :disabled="!rotatePassword || action.pending.value"
                  >Rotate</UiButton
                >
              </form>
            </td>
          </tr>
        </tbody>
      </table>
    </section>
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
