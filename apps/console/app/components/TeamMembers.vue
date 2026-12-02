<script setup lang="ts">
type Member = { login: string; grants: Record<string, string>; revokedAt: string | null }
const members = ref<Member[]>([])
const teams = ref<{ teamId: string }[]>([])
const team = ref('')
const role = ref('viewer')
const login = ref('')
const secret = ref('')
const subject = ref('')
const busy = ref(false)
const error = ref('')
const selected = computed(() => members.value.find((member) => member.login === login.value))
const base = '/api/v1/members'
async function reload() {
  const result = await consoleApi<{ members: Member[] }>(base)
  members.value = result.members
}
async function run(action: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try {
    await action()
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    busy.value = false
  }
}
async function toggle(event: Event) {
  if (!(event.target as HTMLDetailsElement).open) {
    secret.value = ''
    return
  }
  await run(async () => {
    const result = await consoleApi<{ teams: { teamId: string }[] }>('/api/v1/teams')
    teams.value = result.teams
    if (!team.value) team.value = result.teams[0]?.teamId ?? ''
    await reload()
  })
}
async function change(action: 'save' | 'remove' | 'rotate' | 'revoke') {
  const name = login.value
  if (
    ['rotate', 'revoke', 'remove'].includes(action) &&
    !window.confirm(
      action === 'remove'
        ? 'Remove ' + name + ' from ' + team.value + '?'
        : (action === 'rotate' ? 'Replace the login credential for ' : 'Revoke all access for ') +
            name +
            '?'
    )
  )
    return
  await run(async () => {
    const grantPath =
      '/api/v1/teams/' + encodeURIComponent(team.value) + '/members/' + encodeURIComponent(name)
    const accountPath = base + '/' + encodeURIComponent(name)
    secret.value = ''
    if ((action === 'save' && !selected.value) || action === 'rotate') {
      const result = await consoleApi<{ credential: string }>(
        action === 'save' ? base : accountPath + '/rotate',
        {
          method: 'POST',
          ...(action === 'save'
            ? { body: { teamId: team.value, login: name, role: role.value } }
            : {}),
        }
      )
      subject.value = name
      secret.value = result.credential
    } else if (action === 'save')
      await consoleApi(grantPath, { method: 'PUT', body: { role: role.value } })
    else await consoleApi(action === 'remove' ? grantPath : accountPath, { method: 'DELETE' })
    await reload()
  })
}
watch([team, selected], () => {
  role.value = selected.value?.grants[team.value] ?? 'viewer'
})
</script>
<template>
  <details class="card members" @toggle="toggle"
    ><summary>Team members</summary>
    <form @submit.prevent="change('save')"
      ><fieldset :disabled="busy || !!secret">
        <label
          >Member login
          <input
            v-model.trim="login"
            required
            pattern="[a-z][a-z0-9_\-]{0,62}"
            list="member-logins"
        /></label>
        <datalist id="member-logins"
          ><option v-for="m in members" :key="m.login" :value="m.login"
        /></datalist>
        <label
          >Membership team
          <select v-model="team" required
            ><option v-for="t in teams" :key="t.teamId">{{ t.teamId }}</option></select
          ></label
        >
        <label
          >Team role
          <select v-model="role"
            ><option value="viewer">Viewer</option
            ><option value="deployer">Deployer</option></select
          ></label
        >
        <UiButton type="submit" :disabled="!team || !login || !!selected?.revokedAt">{{
          selected ? 'Save team role' : 'Create member'
        }}</UiButton>
        <template v-if="selected && !selected.revokedAt">
          <UiButton v-if="selected.grants[team]" type="button" @click="change('remove')"
            >Remove from team</UiButton
          >
          <UiButton type="button" @click="change('rotate')">Rotate credential</UiButton>
          <UiButton type="button" @click="change('revoke')">Revoke all access</UiButton>
        </template>
      </fieldset></form
    >
    <div v-if="secret"
      ><label
        >Login credential for {{ subject }} · shown once <input readonly :value="secret"
      /></label>
      <UiButton @click="secret = ''">Done</UiButton></div
    >
    <p v-if="error" role="alert">{{ error }}</p>
    <table v-if="members.length"
      ><thead
        ><tr><th>Member</th><th>Teams and roles</th></tr></thead
      ><tbody>
        <tr v-for="m in members" :key="m.login"
          ><td
            ><button type="button" @click="login = m.login">{{ m.login }}</button></td
          ><td>{{
            m.revokedAt
              ? 'Revoked'
              : Object.entries(m.grants)
                  .map(([teamId, r]) => teamId + ' · ' + r)
                  .join(', ') || 'No teams'
          }}</td></tr
        >
      </tbody></table
    >
  </details>
</template>
<style scoped>
.members {
  padding: 16px;
}
summary {
  cursor: pointer;
  font-weight: 600;
}
fieldset {
  border: 0;
  padding: 12px 0;
  display: flex;
  gap: 12px;
  align-items: end;
  flex-wrap: wrap;
}
label {
  display: grid;
  gap: 4px;
}
td,
th {
  padding: 4px 12px 4px 0;
  text-align: left;
}
</style>
