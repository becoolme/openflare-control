<script setup lang="ts">
/** Console users and the one-time links that let them in. Open invites are
 *  listed for management, but a newly minted invite or reset URL exists only
 *  in this page's memory until the operator copies or dismisses it. */
import { computed, onMounted, reactive, ref, watch } from 'vue'
import type { RowMenuAction } from '~/components/RowMenu.vue'
import { consoleApi } from '~/composables/useConsoleApi'
import { useAction } from '~/composables/useAction'
import { useConsoleAuth } from '~/composables/useConsoleAuth'
import { useCopy } from '~/composables/useCopy'
import { useI18n } from '~/composables/useI18n'
import { useDirtyGuard } from '~/composables/useDirtyGuard'
import {
  presentAccountLink,
  type ConsoleUser,
  type InviteInfo,
  type IssuedAccountLink,
} from '~/utils/accountLinks'
import {
  PLATFORM_ROLES,
  USER_LOGIN_PATTERN,
  isLastEnabledOwner,
  isSelfUser,
  roleRank,
  userDetailsPatch,
  type ConsoleUserRole,
} from '~/utils/userAdmin'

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
const { principal, legacyBasicAuth, refresh: refreshAuth } = useConsoleAuth()
const operatorLogin = computed(() =>
  principal.value?.login ?? (legacyBasicAuth.value ? 'admin' : null)
)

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
const roleAction = useAction()
const statusAction = useAction()
const detailsAction = useAction()
const renameAction = useAction()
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
  return value ? new Date(value).toLocaleString() : '—'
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

/* ---------- per-user row menu ---------- */

const rowMenu = reactive<{
  open: boolean
  x: number
  y: number
  user: ConsoleUser | null
}>({ open: false, x: 0, y: 0, user: null })

function openRowMenu(event: MouseEvent, user: ConsoleUser) {
  event.preventDefault()
  event.stopPropagation()
  rowMenu.x = Math.min(event.clientX, window.innerWidth - 220)
  rowMenu.y = Math.min(event.clientY, window.innerHeight - 240)
  rowMenu.user = user
  rowMenu.open = true
}

const rowActions = computed<RowMenuAction[]>(() => {
  const user = rowMenu.user
  if (!user) return []
  const actions: RowMenuAction[] = [
    { key: 'role', label: t('users.actions.changeRole'), icon: 'shield' },
    { key: 'details', label: t('users.actions.editDetails'), icon: 'edit' },
    { key: 'rename', label: t('users.actions.rename'), icon: 'user' },
  ]
  if (user.disabled) {
    actions.push({ key: 'enable', label: t('users.actions.enable'), icon: 'check' })
  } else {
    actions.push({ key: 'disable', label: t('users.actions.disable'), icon: 'lock', danger: true })
    actions.push({ key: 'reset', label: t('users.actions.resetLink'), icon: 'key' })
  }
  return actions
})

function pickRowAction(key: string) {
  const user = rowMenu.user
  rowMenu.open = false
  if (!user) return
  if (key === 'role') openRoleDialog(user)
  else if (key === 'details') openDetailsDialog(user)
  else if (key === 'rename') openRenameDialog(user)
  else if (key === 'disable' || key === 'enable') openStatusDialog(user)
  else if (key === 'reset') openResetDialog(user)
}

/* ---------- change role ---------- */

const roleTarget = ref<ConsoleUser | null>(null)
const roleValue = ref<ConsoleUserRole>('member')
const roleSelf = computed(() =>
  Boolean(roleTarget.value && isSelfUser(roleTarget.value, operatorLogin.value))
)
const roleLastOwner = computed(() =>
  Boolean(roleTarget.value && isLastEnabledOwner(roleTarget.value, users.value))
)
const roleBlocked = computed(
  () =>
    Boolean(roleTarget.value && roleValue.value !== 'owner' && roleLastOwner.value)
)
const roleSelfDemotion = computed(() => {
  const target = roleTarget.value
  return Boolean(
    target &&
      roleSelf.value &&
      roleValue.value !== target.role &&
      roleRank(roleValue.value) < roleRank(target.role)
  )
})

function openRoleDialog(user: ConsoleUser) {
  roleTarget.value = user
  roleValue.value = user.role
  roleAction.error.value = null
}

function closeRoleDialog() {
  if (roleAction.pending.value) return
  roleTarget.value = null
}

async function submitRole() {
  const target = roleTarget.value
  if (!target || roleBlocked.value || roleValue.value === target.role) return
  const role = roleValue.value
  const result = await roleAction.run(
    () =>
      consoleApi<ConsoleUser>(`/api/v1/users/${encodeURIComponent(target.login)}`, {
        method: 'PATCH',
        body: { role },
      }),
    { success: t('users.roleChanged', { login: target.login, role: roleLabel(role) }) }
  )
  if (!result) return
  roleTarget.value = null
  await loadUsers()
}

/* ---------- disable / enable ---------- */

const statusTarget = ref<ConsoleUser | null>(null)
const statusDisabling = computed(() => Boolean(statusTarget.value && !statusTarget.value.disabled))
const statusSelf = computed(() =>
  Boolean(statusTarget.value && isSelfUser(statusTarget.value, operatorLogin.value))
)
const statusLastOwner = computed(() =>
  Boolean(
    statusTarget.value &&
      !statusTarget.value.disabled &&
      isLastEnabledOwner(statusTarget.value, users.value)
  )
)
const statusBlocked = computed(
  () => statusDisabling.value && (statusSelf.value || statusLastOwner.value)
)
const statusWarning = computed(() => {
  const target = statusTarget.value
  if (!target) return ''
  if (target.disabled) return t('users.enableNote', { login: target.login })
  if (statusSelf.value) return t('users.selfDisableBlocked')
  if (statusLastOwner.value) return t('users.lastOwnerDisableBlocked')
  return t('users.disableWarning', { login: target.login })
})
const statusDialogTitle = computed(() => {
  const target = statusTarget.value
  if (!target) return ''
  return target.disabled
    ? t('users.enableTitle', { login: target.login })
    : t('users.disableTitle', { login: target.login })
})
const statusConfirmLabel = computed(() => {
  const target = statusTarget.value
  if (!target) return ''
  if (statusAction.pending.value)
    return target.disabled ? t('users.enabling') : t('users.disabling')
  return target.disabled ? t('users.enableConfirm') : t('users.disableConfirm')
})

function openStatusDialog(user: ConsoleUser) {
  statusTarget.value = user
  statusAction.error.value = null
}

function closeStatusDialog() {
  if (statusAction.pending.value) return
  statusTarget.value = null
}

async function submitStatus() {
  const target = statusTarget.value
  if (!target || statusBlocked.value) return
  const disabling = !target.disabled
  const result = await statusAction.run(
    () =>
      consoleApi<ConsoleUser>(`/api/v1/users/${encodeURIComponent(target.login)}`, {
        method: 'PATCH',
        body: { disabled: disabling },
      }),
    {
      success: disabling
        ? t('users.disabledToast', { login: target.login })
        : t('users.enabledToast', { login: target.login }),
    }
  )
  if (!result) return
  statusTarget.value = null
  await loadUsers()
}

/* ---------- edit email and display name ---------- */

const detailsTarget = ref<ConsoleUser | null>(null)
const detailsForm = reactive({ email: '', displayName: '' })
const detailsPatch = computed(() =>
  detailsTarget.value ? userDetailsPatch(detailsTarget.value, detailsForm) : null
)
const detailsEmailError = computed(() => {
  const email = detailsForm.email.trim().toLowerCase()
  if (!email) return ''
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
    return t('users.emailInvalid')
  return ''
})
const detailsDisplayNameError = computed(() =>
  detailsForm.displayName.trim().length > 100 ? t('users.displayNameTooLong') : ''
)
const detailsSaveDisabled = computed(
  () =>
    !detailsPatch.value ||
    Boolean(detailsEmailError.value) ||
    Boolean(detailsDisplayNameError.value) ||
    detailsAction.pending.value
)

function openDetailsDialog(user: ConsoleUser) {
  detailsTarget.value = user
  detailsForm.email = user.email ?? ''
  detailsForm.displayName = user.displayName ?? ''
  detailsAction.error.value = null
}

function closeDetailsDialog() {
  if (detailsAction.pending.value) return
  detailsTarget.value = null
}

async function submitDetails() {
  const target = detailsTarget.value
  const patch = detailsPatch.value
  if (!target || !patch || detailsEmailError.value || detailsDisplayNameError.value) return
  const result = await detailsAction.run(
    () =>
      consoleApi<ConsoleUser>(`/api/v1/users/${encodeURIComponent(target.login)}`, {
        method: 'PATCH',
        body: patch,
      }),
    { success: t('users.detailsSaved', { login: target.login }) }
  )
  if (!result) return
  detailsTarget.value = null
  await loadUsers()
}

/* ---------- rename ---------- */

const renameTarget = ref<ConsoleUser | null>(null)
const renameInput = ref('')
const renameBlocked = computed(() => renameTarget.value?.login === 'admin')
const renameError = computed(() => {
  const target = renameTarget.value
  if (!target) return ''
  const login = renameInput.value.trim()
  if (!login) return ''
  if (login === target.login) return t('users.renameSame')
  if (!USER_LOGIN_PATTERN.test(login) || login === 'admin' || login === 'master')
    return t('users.renameInvalid')
  return ''
})
const renameSaveDisabled = computed(
  () =>
    !renameTarget.value ||
    renameBlocked.value ||
    !renameInput.value.trim() ||
    Boolean(renameError.value) ||
    renameAction.pending.value
)

function openRenameDialog(user: ConsoleUser) {
  renameTarget.value = user
  renameInput.value = ''
  renameAction.error.value = null
}

function closeRenameDialog() {
  if (renameAction.pending.value) return
  renameTarget.value = null
}

async function submitRename() {
  const target = renameTarget.value
  if (!target || renameBlocked.value || renameSaveDisabled.value) return
  const login = renameInput.value.trim()
  const wasSelf = isSelfUser(target, operatorLogin.value)
  const result = await renameAction.run(
    () =>
      consoleApi<{ user: ConsoleUser; sessionsRevoked?: number; sessionContinues?: boolean }>(
        `/api/v1/users/${encodeURIComponent(target.login)}/rename`,
        { method: 'POST', body: { login } }
      ),
    { success: t('users.renamed', { from: target.login, to: login }) }
  )
  if (!result) return
  renameTarget.value = null
  await loadUsers()
  if (wasSelf) await refreshAuth()
}

/* ---------- reset link ---------- */

const resetTarget = ref<ConsoleUser | null>(null)

function openResetDialog(user: ConsoleUser) {
  resetTarget.value = user
  resetAction.error.value = null
}

function closeResetDialog() {
  if (resetAction.pending.value) return
  resetTarget.value = null
}

async function issueResetLink() {
  const user = resetTarget.value
  if (!user) return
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
  resetTarget.value = null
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
        <div v-if="usersError" class="users-load-error" data-test="users-load-error">
          <UiError :message="t('users.loadError', { error: usersError })" />
          <UiButton size="sm" data-test="retry-users" @click="loadUsers">{{
            t('common.retry')
          }}</UiButton>
        </div>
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
              <tr
                v-for="user in users"
                :key="user.login"
                @contextmenu="openRowMenu($event, user)"
              >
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
                    <UiIconButton
                      icon="more"
                      :size="15"
                      :label="t('common.moreActionsFor', { name: user.login })"
                      data-test="user-actions"
                      @click.stop="openRowMenu($event, user)"
                    />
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
        <div v-if="invitesError" class="users-load-error">
          <UiError :message="t('users.loadInvitesError', { error: invitesError })" />
          <UiButton size="sm" data-test="retry-invites" @click="loadInvites">{{
            t('common.retry')
          }}</UiButton>
        </div>
        <div v-if="teamsError" class="users-load-error">
          <UiError :message="t('users.loadTeamsError', { error: teamsError })" />
          <UiButton size="sm" data-test="retry-teams" @click="loadTeams">{{
            t('common.retry')
          }}</UiButton>
        </div>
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
      :open="roleTarget"
      :title="t('users.roleDialogTitle', { login: roleTarget?.login ?? '' })"
      width="440px"
      :static="roleAction.pending.value"
      @close="closeRoleDialog"
    >
      <form class="dlg-body" data-test="role-dialog" @submit.prevent="submitRole">
        <p class="muted">{{ t('users.roleHint') }}</p>
        <label
          >{{ t('users.roleLabel')
          }}<UiSelect
            v-model="roleValue"
            data-test="role-select"
            :aria-label="t('users.roleLabel')"
          >
            <option v-for="role in PLATFORM_ROLES" :key="role" :value="role">
              {{ roleLabel(role) }}
            </option>
          </UiSelect></label
        >
        <p v-if="roleBlocked" class="users-warning users-blocked" role="alert">
          {{ t('users.lastOwnerBlocked') }}
        </p>
        <p v-else-if="roleSelfDemotion" class="users-warning" role="alert">
          {{ t('users.selfDemoteWarning') }}
        </p>
        <p v-if="roleAction.error.value" class="users-error" role="alert">
          {{ roleAction.error.value }}
        </p>
        <div class="dlg-acts">
          <UiButton
            type="button"
            :disabled="roleAction.pending.value"
            @click="closeRoleDialog"
            >{{ t('common.cancel') }}</UiButton
          >
          <UiButton
            variant="primary"
            type="submit"
            data-test="submit-role"
            :disabled="
              !roleTarget ||
              roleValue === roleTarget.role ||
              roleBlocked ||
              roleAction.pending.value
            "
            >{{
              roleAction.pending.value ? t('users.changingRole') : t('users.actions.changeRole')
            }}</UiButton
          >
        </div>
      </form>
    </UiDialog>

    <UiDialog
      :open="statusTarget"
      :title="statusDialogTitle"
      width="440px"
      alert
      :static="statusAction.pending.value"
      @close="closeStatusDialog"
    >
      <div class="dlg-body" data-test="status-dialog">
        <p
          class="users-warning"
          :class="{ 'users-blocked': statusBlocked }"
          role="alert"
        >
          {{ statusWarning }}
        </p>
        <p v-if="statusAction.error.value" class="users-error" role="alert">
          {{ statusAction.error.value }}
        </p>
        <div class="dlg-acts">
          <UiButton
            type="button"
            :disabled="statusAction.pending.value"
            @click="closeStatusDialog"
            >{{ t('common.cancel') }}</UiButton
          >
          <UiButton
            variant="primary"
            data-test="confirm-status"
            :style="statusDisabling ? 'background: var(--err)' : undefined"
            :disabled="statusBlocked || statusAction.pending.value"
            @click="submitStatus"
            >{{ statusConfirmLabel }}</UiButton
          >
        </div>
      </div>
    </UiDialog>

    <UiDialog
      :open="detailsTarget"
      :title="t('users.detailsTitle', { login: detailsTarget?.login ?? '' })"
      width="440px"
      :static="detailsAction.pending.value"
      @close="closeDetailsDialog"
    >
      <form class="dlg-body" data-test="details-dialog" @submit.prevent="submitDetails">
        <p class="muted">{{ t('users.detailsHint') }}</p>
        <label
          >{{ t('users.detailsEmail')
          }}<input
            v-model="detailsForm.email"
            data-test="details-email"
            type="email"
            class="inp"
            autocomplete="off"
            maxlength="254"
            :aria-invalid="detailsEmailError ? 'true' : undefined"
            :aria-describedby="detailsEmailError ? 'users-details-email-error' : undefined"
        /></label>
        <p
          v-if="detailsEmailError"
          id="users-details-email-error"
          class="users-error"
          role="alert"
        >
          {{ detailsEmailError }}
        </p>
        <label
          >{{ t('users.detailsDisplayName')
          }}<input
            v-model="detailsForm.displayName"
            data-test="details-display-name"
            type="text"
            class="inp"
            autocomplete="off"
            maxlength="100"
            :aria-invalid="detailsDisplayNameError ? 'true' : undefined"
            :aria-describedby="
              detailsDisplayNameError ? 'users-details-display-name-error' : undefined
            "
        /></label>
        <p
          v-if="detailsDisplayNameError"
          id="users-details-display-name-error"
          class="users-error"
          role="alert"
        >
          {{ detailsDisplayNameError }}
        </p>
        <p v-if="detailsAction.error.value" class="users-error" role="alert">
          {{ detailsAction.error.value }}
        </p>
        <div class="dlg-acts">
          <UiButton
            type="button"
            :disabled="detailsAction.pending.value"
            @click="closeDetailsDialog"
            >{{ t('common.cancel') }}</UiButton
          >
          <UiButton
            variant="primary"
            type="submit"
            data-test="save-details"
            :disabled="detailsSaveDisabled"
            >{{ detailsAction.pending.value ? t('common.saving') : t('common.save') }}</UiButton
          >
        </div>
      </form>
    </UiDialog>

    <UiDialog
      :open="renameTarget"
      :title="t('users.renameTitle', { login: renameTarget?.login ?? '' })"
      width="440px"
      :static="renameAction.pending.value"
      @close="closeRenameDialog"
    >
      <form class="dlg-body" data-test="rename-dialog" @submit.prevent="submitRename">
        <p v-if="renameBlocked" class="users-warning users-blocked" role="alert">
          {{ t('users.renameReserved') }}
        </p>
        <p v-else class="users-warning">{{ t('users.renameWarning') }}</p>
        <label
          >{{ t('users.newLogin')
          }}<input
            v-model="renameInput"
            data-test="rename-input"
            type="text"
            class="inp mono"
            autocomplete="off"
            autocapitalize="none"
            spellcheck="false"
            maxlength="63"
            :placeholder="renameTarget?.login ?? ''"
            :aria-invalid="renameError ? 'true' : undefined"
            :aria-describedby="renameError ? 'users-rename-error' : 'users-rename-hint'"
            autofocus
        /></label>
        <p v-if="renameError" id="users-rename-error" class="users-error" role="alert">
          {{ renameError }}
        </p>
        <p v-else id="users-rename-hint" class="muted">{{ t('users.newLoginHint') }}</p>
        <p v-if="renameAction.error.value" class="users-error" role="alert">
          {{ renameAction.error.value }}
        </p>
        <div class="dlg-acts">
          <UiButton
            type="button"
            :disabled="renameAction.pending.value"
            @click="closeRenameDialog"
            >{{ t('common.cancel') }}</UiButton
          >
          <UiButton
            variant="primary"
            type="submit"
            data-test="submit-rename"
            :disabled="renameSaveDisabled"
            >{{ renameAction.pending.value ? t('users.renaming') : t('users.renameAction') }}</UiButton
          >
        </div>
      </form>
    </UiDialog>

    <UiDialog
      :open="resetTarget"
      :title="t('users.resetConfirmTitle', { login: resetTarget?.login ?? '' })"
      width="480px"
      alert
      :static="resetAction.pending.value"
      @close="closeResetDialog"
    >
      <div class="dlg-body" data-test="reset-confirm">
        <p class="users-warning">{{ t('users.resetConfirmBody') }}</p>
        <p class="muted">{{ t('users.resetConfirmEffect') }}</p>
        <p class="muted">{{ t('users.resetExpiry') }}</p>
        <p v-if="resetAction.error.value" class="users-error" role="alert">
          {{ resetAction.error.value }}
        </p>
        <div class="dlg-acts">
          <UiButton
            type="button"
            :disabled="resetAction.pending.value"
            @click="closeResetDialog"
            >{{ t('common.cancel') }}</UiButton
          >
          <UiButton
            variant="primary"
            type="button"
            data-test="confirm-reset"
            :disabled="resetAction.pending.value"
            @click="issueResetLink"
            >{{ resetAction.pending.value ? t('users.resetCreating') : t('users.resetConfirm') }}
          </UiButton>
        </div>
      </div>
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

    <RowMenu
      v-if="rowMenu.open"
      :actions="rowActions"
      :x="rowMenu.x"
      :y="rowMenu.y"
      @pick="pickRowAction"
      @close="rowMenu.open = false"
    />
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
.users-load-error {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 10px;
}
.users-load-error > :first-child {
  flex: 1;
  min-width: 0;
}
.users-empty {
  color: var(--t3);
}
.users-strong {
  font-weight: 500;
}
.users-warning {
  margin: 0;
  color: var(--warn);
  font-size: 13px;
  line-height: 1.5;
}
.users-warning.users-blocked {
  color: var(--err);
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
