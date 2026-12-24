<script setup lang="ts">
import { useI18n } from '~/composables/useI18n'

/** Team-owner membership management in the member workspace. Owners can
 *  change grants of member accounts that already exist; account creation and
 *  invitations stay with the instance owner/admin. */
type TeamRole = 'viewer' | 'deployer' | 'owner'
type Member = { login: string; role: TeamRole; revokedAt: string | null }

const props = defineProps<{ team: string }>()
const { t } = useI18n()
const members = ref<Member[] | null>(null)
const error = ref('')
const note = ref('')
const busy = ref(false)
const login = ref('')
const role = ref<TeamRole>('viewer')
const confirmRemove = ref('')

const memberPath = (name: string) =>
  `/api/v1/teams/${encodeURIComponent(props.team)}/members/${encodeURIComponent(name)}`

async function reload() {
  try {
    const result = await consoleApi<{ members: Member[] }>(
      `/api/v1/teams/${encodeURIComponent(props.team)}/members`
    )
    members.value = result.members
    error.value = ''
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  }
}

onMounted(reload)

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

function edit(member: Member) {
  login.value = member.login
  role.value = member.role
  confirmRemove.value = ''
}

async function save() {
  const name = login.value
  await run(async () => {
    await consoleApi(memberPath(name), { method: 'PUT', body: { role: role.value } })
    note.value = t('workspace.teamMembership.saved', {
      login: name,
      role: role.value,
      team: props.team,
    })
    login.value = ''
    role.value = 'viewer'
    await reload()
  })
}

async function remove(member: Member) {
  confirmRemove.value = ''
  await run(async () => {
    await consoleApi(memberPath(member.login), { method: 'DELETE' })
    note.value = t('workspace.teamMembership.removed', { login: member.login, team: props.team })
    if (login.value === member.login) login.value = ''
    await reload()
  })
}
</script>

<template>
  <section class="card tom" :aria-busy="busy">
    <div class="tom-head">
      <div>
        <h3>{{ t('workspace.teamMembership.title') }} · {{ team }}</h3>
        <p class="muted">
          {{ t('workspace.teamMembership.description') }}
        </p>
      </div>
      <UiButton size="sm" :disabled="busy" @click="reload()">
        <UiIcon name="redo" :size="12" /> {{ t('common.refresh') }}
      </UiButton>
    </div>

    <UiBanner v-if="error" tone="err" icon="warn" role="alert">{{ error }}</UiBanner>
    <UiSkeleton v-if="members === null && !error" :lines="4" />
    <template v-if="members !== null">
      <form class="tom-form" @submit.prevent="save">
        <label class="control-field">
          {{ t('workspace.teamMembership.memberLogin') }}
          <input
            v-model.trim="login"
            required
            autocomplete="off"
            pattern="[a-z][a-z0-9_\-]{0,62}"
            :placeholder="t('workspace.teamMembership.loginPlaceholder')"
          />
        </label>
        <label class="control-field">
          {{ t('users.invites.teamRole') }}
          <UiSelect v-model="role">
            <option value="viewer">{{ t('users.teamRoles.viewer') }}</option>
            <option value="deployer">{{ t('users.teamRoles.deployer') }}</option>
            <option value="owner">{{ t('users.teamRoles.owner') }}</option>
          </UiSelect>
        </label>
        <UiButton variant="primary" type="submit" :loading="busy" :disabled="!login">
          {{ t('workspace.teamMembership.saveRole') }}
        </UiButton>
      </form>
      <p v-if="note" role="status" class="tom-note">{{ note }}</p>

      <div class="tbl-wrap">
        <table class="tbl">
          <thead>
            <tr
              ><th>{{ t('workspace.teamMembership.member') }}</th
              ><th>{{ t('workspace.teamMembership.role') }}</th
              ><th>{{ t('common.status') }}</th
              ><th>{{ t('common.actions') }}</th></tr
            >
          </thead>
          <tbody>
            <tr v-if="members.length === 0">
              <td colspan="4" class="muted">{{ t('workspace.teamMembership.empty') }}</td>
            </tr>
            <tr v-for="member in members" :key="member.login">
              <td class="mono">{{ member.login }}</td>
              <td>
                <UiBadge
                  :tone="
                    member.role === 'owner' ? 'warn' : member.role === 'deployer' ? 'info' : 'neu'
                  "
                >
                  {{ t(`users.teamRoles.${member.role}`) }}
                </UiBadge>
              </td>
              <td>
                <UiBadge :tone="member.revokedAt ? 'err' : 'ok'" dot>
                  {{
                    member.revokedAt
                      ? t('workspace.teamMembership.revoked')
                      : t('workspace.teamMembership.active')
                  }}
                </UiBadge>
              </td>
              <td>
                <div class="tbl-acts">
                  <UiButton size="sm" :disabled="busy" @click="edit(member)">{{
                    t('common.edit')
                  }}</UiButton>
                  <template v-if="confirmRemove === member.login">
                    <UiButton size="sm" class="tom-danger" :disabled="busy" @click="remove(member)">
                      {{ t('common.confirmRemove') }}
                    </UiButton>
                    <UiButton size="sm" :disabled="busy" @click="confirmRemove = ''">{{
                      t('common.cancel')
                    }}</UiButton>
                  </template>
                  <UiButton v-else size="sm" :disabled="busy" @click="confirmRemove = member.login">
                    {{ t('workspace.teamMembership.remove') }}
                  </UiButton>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </template>
  </section>
</template>

<style scoped>
.tom {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.tom-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
}
.tom-head h3 {
  margin: 0 0 4px;
  font-size: 15px;
}
.tom-head p {
  margin: 0;
  font-size: 12.5px;
}
.tom-form {
  display: grid;
  grid-template-columns: minmax(180px, 1fr) 150px auto;
  align-items: end;
  gap: 10px;
}
.tom-note {
  margin: 0;
  color: var(--ok);
  font-size: 12.5px;
}
.tbl-wrap {
  overflow-x: auto;
}
.tbl-acts {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}
.tom-danger {
  background: var(--err);
}
@media (max-width: 680px) {
  .tom-form {
    grid-template-columns: 1fr;
  }
}
</style>
