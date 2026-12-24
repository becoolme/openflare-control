<script setup lang="ts">
import { formatDate } from '~/utils/format'
/** Console users and the one-time links that let them in. Open invites are
 *  listed for management, but a newly minted invite or reset URL exists only
 *  in this page's memory until the operator copies or dismisses it. */
import { computed, onMounted, reactive, ref, watch } from 'vue'
import { consoleApi } from '~/composables/useConsoleApi'
import { useAction } from '~/composables/useAction'
import { useCopy } from '~/composables/useCopy'
import { useI18n } from '~/composables/useI18n'
import { useDirtyGuard } from '~/composables/useDirtyGuard'
import {
  presentAccountLink,
  type ConsoleUser,
  type InviteInfo,
  type IssuedAccountLink,
} from '~/utils/accountLinks'

definePageMeta({
  nav: 'Users',
  crumbs: () => [{ label: 'users' }],
})

interface TeamInfo {
  teamId: string
  name: string
}

interface CreateInviteResult extends IssuedAccountLink {
  invite: InviteInfo
  emailSent: boolean
}

interface ResetLinkResult extends IssuedAccountLink {
  login: string
}

type ShownLink = {
  kind: 'invite' | 'reset'
  subject: string
  link: string
  expiresAt: string | null
  emailed: boolean
}

const { t } = useI18n()
const { copy } = useCopy()

const loading = ref(true)
const users = ref<ConsoleUser[]>([])
const invites = ref<InviteInfo[]>([])
const teams = ref<TeamInfo[]>([])
const usersError = ref<string | null>(null)
const invitesError = ref<string | null>(null)
const teamsError = ref<string | null>(null)

const createAction = useAction()
const revokeAction = useAction()
const resetAction = useAction()
const inviteDialogOpen = ref(false)
const inviteForm = reactive({
  email: '',
  platformRole: 'member' as 'admin' | 'member',
  teamId: '',
  teamRole: 'viewer' as 'deployer' | 'owner' | 'viewer',
})
const shownLink = ref<ShownLink | null>(null)
const inviteDirty = computed(
  () =>
    inviteDialogOpen.value &&
    (inviteForm.email !== '' ||
      inviteForm.platformRole !== 'member' ||
      inviteForm.teamId !== '' ||
      inviteForm.teamRole !== 'viewer')
)
useDirtyGuard(inviteDirty, { contextSensitive: false })

const openInvites = computed(() => invites.value.filter((invite) => invite.status === 'pending'))
const teamName = (teamId: string | null) =>
  teamId ? (teams.value.find((team) => team.teamId === teamId)?.name ?? teamId) : null

watch(
  () => inviteForm.platformRole,
  (role) => {
    if (role === 'admin') inviteForm.teamId = ''
  }
)

function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

async function loadUsers() {
  try {
    const result = await consoleApi<{ users: ConsoleUser[] }>('/api/v1/users')
    users.value = result.users
    usersError.value = null
  } catch (error) {
    usersError.value = errorText(error)
  }
}

async function loadInvites() {
  try {
    const result = await consoleApi<{ invites: InviteInfo[] }>('/api/v1/invites')
    invites.value = result.invites
    invitesError.value = null
  } catch (error) {
    invitesError.value = errorText(error)
  }
}

async function loadTeams() {
  try {
    const result = await consoleApi<{ teams: TeamInfo[] }>('/api/v1/teams')
    teams.value = result.teams
    teamsError.value = null
  } catch (error) {
    teamsError.value = errorText(error)
  }
}

async function refresh() {
  await Promise.all([loadUsers(), loadInvites(), loadTeams()])
}

onMounted(async () => {
  await refresh()
  loading.value = false
})

function fmtDate(value: string | null) {
  return value ? formatDate(value) : '—'
}

function openInviteDialog() {
  inviteForm.email = ''
  inviteForm.platformRole = 'member'
  inviteForm.teamId = ''
  inviteForm.teamRole = 'viewer'
  createAction.error.value = null
  inviteDialogOpen.value = true
}

async function createInvite() {
  const platformRole = inviteForm.platformRole
  const result = await createAction.run(
    () =>
      consoleApi<CreateInviteResult>('/api/v1/invites', {
        method: 'POST',
        body: {
          email: inviteForm.email.trim(),
          platformRole,
          ...(platformRole === 'member' && inviteForm.teamId
            ? { teamId: inviteForm.teamId, teamRole: inviteForm.teamRole }
            : {}),
        },
      }),
    { silent: true }
  )
  if (!result) return
  shownLink.value = {
    kind: 'invite',
    subject: result.invite.email,
    link: presentAccountLink(result),
    expiresAt: result.invite.expiresAt,
    emailed: result.emailSent === true,
  }
  inviteDialogOpen.value = false
  await loadInvites()
}

/** The invitation whose Revoke was pressed once; the second press confirms. */
const confirmRevoke = ref('')

async function revokeInvite(invite: InviteInfo) {
  confirmRevoke.value = ''
  const result = await revokeAction.run(
    () =>
      consoleApi<{ invite: InviteInfo }>(`/api/v1/invites/${encodeURIComponent(invite.id)}`, {
        method: 'DELETE',
      }),
    { success: () => t('users.invites.revoked') }
  )
  if (!result) return
  await loadInvites()
}

async function issueResetLink(user: ConsoleUser) {
  const result = await resetAction.run(
    () =>
      consoleApi<ResetLinkResult>(
        `/api/v1/users/${encodeURIComponent(user.login)}/password-reset-link`,
        {
          method: 'POST',
        }
      ),
    { silent: true }
  )
  if (!result) return
  shownLink.value = {
    kind: 'reset',
    subject: result.login,
    link: presentAccountLink(result),
    expiresAt: result.expiresAt ?? null,
    emailed: false,
  }
}

function closeShownLink() {
  shownLink.value = null
}

function roleLabel(role: string) {
  return ['owner', 'admin', 'member'].includes(role) ? t(`users.roles.${role}`) : role
}

function inviteRoleLabel(invite: InviteInfo) {
  if (invite.platformRole === 'admin') return t('users.invites.roleAdmin')
  const team = teamName(invite.teamId)
  if (!team) return t('users.invites.roleMember')
  return t('users.invites.roleTeam', {
    team,
    role: invite.teamRole ? t(`users.teamRoles.${invite.teamRole}`) : '',
  })
}
</script>

<template>
  <section class="pnl">
    <div class="pnl-h">
      <div>
        <h2 class="pnl-t">{{ t('users.title') }}</h2>
        <p class="pnl-sub">{{ t('users.subtitle') }}</p>
      </div>
      <div class="pnl-acts">
        <UiButton variant="primary" data-test="create-invite" @click="openInviteDialog">{{
          t('users.invites.create')
        }}</UiButton>
      </div>
    </div>

    <UiSkeleton v-if="loading" :lines="6" />

    <template v-else>
      <section class="users-section" data-test="users-table">
        <div class="users-section-head">
          <h3>{{ t('users.accountsTitle') }}</h3>
        </div>
        <p v-if="usersError" class="users-error" role="alert">{{ usersError }}</p>
        <p v-if="resetAction.error.value" class="users-error" role="alert">
          {{ resetAction.error.value }}
        </p>
        <div v-if="!usersError" class="tbl-wrap">
          <table class="tbl">
            <thead>
              <tr>
                <th>{{ t('users.table.login') }}</th>
                <th>{{ t('users.table.displayName') }}</th>
                <th>{{ t('users.table.email') }}</th>
                <th>{{ t('users.table.role') }}</th>
                <th>{{ t('users.table.status') }}</th>
                <th>{{ t('users.table.lastSignIn') }}</th>
                <th>{{ t('users.table.actions') }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="users.length === 0">
                <td colspan="7" class="users-empty">{{ t('users.empty') }}</td>
              </tr>
              <tr v-for="user in users" :key="user.login">
                <td class="users-strong">{{ user.login }}</td>
                <td>{{ user.displayName ?? '—' }}</td>
                <td>{{ user.email ?? '—' }}</td>
                <td>{{ roleLabel(user.role) }}</td>
                <td>
                  <UiBadge :tone="user.disabled ? 'err' : 'ok'" dot>{{
                    user.disabled ? t('users.status.disabled') : t('users.status.active')
                  }}</UiBadge>
                </td>
                <td>{{ fmtDate(user.lastSignInAt) }}</td>
                <td>
                  <div class="tbl-acts">
                    <UiButton
                      size="sm"
                      :disabled="user.disabled || resetAction.pending.value"
                      @click="issueResetLink(user)"
                      >{{ t('users.issueReset') }}</UiButton
                    >
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <section class="users-section" data-test="open-invites">
        <div class="users-section-head">
          <h3>{{ t('users.invites.openTitle') }}</h3>
          <span class="muted">{{ t('users.invites.count', { count: openInvites.length }) }}</span>
        </div>
        <p v-if="invitesError" class="users-error" role="alert">{{ invitesError }}</p>
        <p v-if="teamsError" class="users-error" role="alert">{{ teamsError }}</p>
        <p v-if="revokeAction.error.value" class="users-error" role="alert">
          {{ revokeAction.error.value }}
        </p>
        <div v-if="!invitesError" class="tbl-wrap">
          <table class="tbl">
            <thead>
              <tr>
                <th>{{ t('users.invites.table.email') }}</th>
                <th>{{ t('users.invites.table.access') }}</th>
                <th>{{ t('users.invites.table.createdBy') }}</th>
                <th>{{ t('users.invites.table.expires') }}</th>
                <th>{{ t('users.invites.table.actions') }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="openInvites.length === 0">
                <td colspan="5" class="users-empty">{{ t('users.invites.empty') }}</td>
              </tr>
              <tr v-for="invite in openInvites" :key="invite.id">
                <td class="users-strong">{{ invite.email }}</td>
                <td>{{ inviteRoleLabel(invite) }}</td>
                <td>{{ invite.createdBy }}</td>
                <td>{{ fmtDate(invite.expiresAt) }}</td>
                <td>
                  <div class="tbl-acts">
                    <template v-if="confirmRevoke === invite.id">
                      <UiButton
                        size="sm"
                        class="danger"
                        data-test="confirm-revoke-invite"
                        :disabled="revokeAction.pending.value"
                        :aria-label="t('users.invites.confirmRevokeLabel', { email: invite.email })"
                        @click="revokeInvite(invite)"
                        >{{ t('users.invites.confirmRevoke') }}</UiButton
                      >
                      <UiButton
                        size="sm"
                        :disabled="revokeAction.pending.value"
                        @click="confirmRevoke = ''"
                        >{{ t('common.cancel') }}</UiButton
                      >
                    </template>
                    <UiButton
                      v-else
                      size="sm"
                      data-test="revoke-invite"
                      :disabled="revokeAction.pending.value"
                      @click="confirmRevoke = invite.id"
                      >{{ t('users.invites.revoke') }}</UiButton
                    >
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
    </template>

    <UiDialog
      :open="inviteDialogOpen"
      :title="t('users.invites.dialogTitle')"
      width="440px"
      @close="inviteDialogOpen = false"
    >
      <form class="dlg-body" @submit.prevent="createInvite">
        <label
          >{{ t('users.invites.email')
          }}<input
            v-model.trim="inviteForm.email"
            type="email"
            class="inp"
            autocomplete="off"
            required
            maxlength="254"
        /></label>
        <label
          >{{ t('users.invites.platformRole')
          }}<UiSelect v-model="inviteForm.platformRole">
            <option value="member">{{ t('users.roles.member') }}</option>
            <option value="admin">{{ t('users.roles.admin') }}</option>
          </UiSelect></label
        >
        <template v-if="inviteForm.platformRole === 'member'">
          <label
            >{{ t('users.invites.team')
            }}<UiSelect v-model="inviteForm.teamId">
              <option value="">{{ t('users.invites.noTeam') }}</option>
              <option v-if="loading && !teams.length" value="__loading" disabled>{{
                t('common.loading')
              }}</option>
              <option v-for="team in teams" :key="team.teamId" :value="team.teamId">{{
                team.name
              }}</option>
            </UiSelect></label
          >
          <label v-if="inviteForm.teamId"
            >{{ t('users.invites.teamRole')
            }}<UiSelect v-model="inviteForm.teamRole">
              <option value="viewer">{{ t('users.teamRoles.viewer') }}</option>
              <option value="deployer">{{ t('users.teamRoles.deployer') }}</option>
              <option value="owner">{{ t('users.teamRoles.owner') }}</option>
            </UiSelect></label
          >
        </template>
        <p class="muted">{{ t('users.invites.expiryNote') }}</p>
        <p v-if="createAction.error.value" role="alert" class="users-error">
          {{ createAction.error.value }}
        </p>
        <div class="dlg-acts">
          <UiButton type="button" @click="inviteDialogOpen = false">{{
            t('common.cancel')
          }}</UiButton>
          <UiButton variant="primary" type="submit" :disabled="createAction.pending.value">{{
            createAction.pending.value ? t('users.invites.creating') : t('users.invites.create')
          }}</UiButton>
        </div>
      </form>
    </UiDialog>

    <UiDialog
      :open="shownLink"
      :title="
        shownLink?.kind === 'invite' ? t('users.link.inviteTitle') : t('users.link.resetTitle')
      "
      width="520px"
      static
      @close="closeShownLink"
    >
      <div v-if="shownLink" class="dlg-body" data-test="one-time-link">
        <p class="users-link-warning">{{ t('users.link.onceWarning') }}</p>
        <p class="muted">
          {{
            shownLink.kind === 'invite'
              ? t('users.link.inviteFor', { email: shownLink.subject })
              : t('users.link.resetFor', { login: shownLink.subject })
          }}
        </p>
        <input
          class="inp users-link-input"
          readonly
          autocomplete="off"
          :aria-label="t('users.link.value')"
          :value="shownLink.link"
          @focus="($event.target as HTMLInputElement).select()"
        />
        <p class="muted">{{ t('users.link.expires', { at: fmtDate(shownLink.expiresAt) }) }}</p>
        <p v-if="shownLink.emailed" class="muted">{{ t('users.link.emailed') }}</p>
        <p v-else-if="shownLink.kind === 'invite'" class="muted">{{
          t('users.link.notEmailed')
        }}</p>
        <div class="dlg-acts">
          <UiButton type="button" variant="primary" @click="copy(shownLink.link)">{{
            t('users.link.copy')
          }}</UiButton>
          <UiButton type="button" @click="closeShownLink">{{ t('users.link.done') }}</UiButton>
        </div>
      </div>
    </UiDialog>
  </section>
</template>

<style scoped>
.users-section {
  margin-top: 22px;
  /* Flex item of .pnl: allow shrinking below the wide tables' min-content so
     the scroll wrappers below contain the overflow instead of the page. */
  min-width: 0;
}
/* Wide tables scroll inside their own region; the document never widens and
   the action column stays reachable by scrolling the region (or tabbing to
   the button, which scrolls it into view). */
.tbl-wrap {
  overflow-x: auto;
  max-width: 100%;
}
.users-section:first-of-type {
  margin-top: 8px;
}
.users-section-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 10px;
}
.users-section-head h3 {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
}
.users-error {
  margin: 0 0 10px;
  color: var(--err);
  font-size: 12.5px;
}
.users-empty {
  color: var(--t3);
}
.users-strong {
  font-weight: 500;
}
.users-link-warning {
  margin: 0;
  color: var(--warn);
  font-size: 13px;
  line-height: 1.5;
}
.users-link-input {
  width: 100%;
  box-sizing: border-box;
  font-family: 'Geist Mono', monospace;
  font-size: 12px;
}
</style>
