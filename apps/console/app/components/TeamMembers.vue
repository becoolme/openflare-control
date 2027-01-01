<script setup lang="ts">
import { useI18n } from '~/composables/useI18n'

type Member = { login: string; grants: Record<string, string>; revokedAt: string | null }
type ChangeAction = 'save' | 'remove' | 'rotate' | 'revoke'
type ConfirmableChange = Exclude<ChangeAction, 'save'>
const props = defineProps<{ deletedTeam?: string }>()
const { t } = useI18n()
const members = ref<Member[]>([])
const teams = ref<{ teamId: string }[]>([])
const team = ref('')
const role = ref('viewer')
const login = ref('')
const secret = ref('')
const subject = ref('')
const busy = ref(false)
const error = ref('')
const note = ref('')
const loaded = ref(false)
const { copy } = useCopy()
const root = ref<HTMLDetailsElement | null>(null)
const selected = computed(() => members.value.find((member) => member.login === login.value))
const initialLoading = computed(() => !loaded.value && !error.value)
const base = '/api/v1/members'
async function reload() {
  const result = await consoleApi<{ members: Member[] }>(base)
  members.value = result.members
  loaded.value = true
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
async function loadOpen() {
  await run(async () => {
    const result = await consoleApi<{ teams: { teamId: string }[] }>('/api/v1/teams')
    teams.value = result.teams
    if (!team.value) team.value = result.teams[0]?.teamId ?? ''
    await reload()
  })
}
async function toggle(event: Event) {
  if (!(event.target as HTMLDetailsElement).open) {
    /* Keep a newly issued credential: collapsing the panel must not destroy
     * the only copy. It stays available on reopen until Done is clicked. */
    return
  }
  await loadOpen()
}
onMounted(() => {
  // A host can render the panel already open (the dedicated Team settings
  // tab does). Setting the attribute does not fire `toggle`, so load the
  // same lazy data here instead of leaving an open but empty panel.
  if (root.value?.open) void loadOpen()
})
const pendingChange = ref<{
  action: ConfirmableChange
  name: string
  team: string
} | null>(null)
const pendingChangeCopy = computed(() => {
  const pending = pendingChange.value
  if (!pending) return null
  if (pending.action === 'remove') {
    return {
      title: t('teamMembers.confirmRemoveTitle', { name: pending.name, team: pending.team }),
      body: t('teamMembers.confirmRemoveBody'),
      confirm: t('teamMembers.confirmRemoveAction'),
    }
  }
  if (pending.action === 'rotate') {
    return {
      title: t('teamMembers.confirmRotateTitle', { name: pending.name }),
      body: t('teamMembers.confirmRotateBody'),
      confirm: t('teamMembers.confirmRotateAction'),
    }
  }
  return {
    title: t('teamMembers.confirmRevokeTitle', { name: pending.name }),
    body: t('teamMembers.confirmRevokeBody'),
    confirm: t('teamMembers.confirmRevokeAction'),
  }
})
function change(action: ChangeAction) {
  if (action !== 'save') {
    if (busy.value) return
    pendingChange.value = { action, name: login.value, team: team.value }
    return
  }
  void runChange('save', login.value, team.value)
}
async function confirmChange() {
  const pending = pendingChange.value
  if (!pending || busy.value) return
  pendingChange.value = null
  await runChange(pending.action, pending.name, pending.team)
}
async function runChange(action: ChangeAction, name: string, teamId: string) {
  await run(async () => {
    const grantPath =
      '/api/v1/teams/' + encodeURIComponent(teamId) + '/members/' + encodeURIComponent(name)
    const accountPath = base + '/' + encodeURIComponent(name)
    secret.value = ''
    if ((action === 'save' && !selected.value) || action === 'rotate') {
      const result = await consoleApi<{ credential: string }>(
        action === 'save' ? base : accountPath + '/rotate',
        {
          method: 'POST',
          ...(action === 'save' ? { body: { teamId, login: name, role: role.value } } : {}),
        }
      )
      subject.value = name
      secret.value = result.credential
    } else if (action === 'save') {
      await consoleApi(grantPath, { method: 'PUT', body: { role: role.value } })
      note.value = t('teamMembers.roleSaved', { name, team: teamId })
    } else {
      await consoleApi(action === 'remove' ? grantPath : accountPath, { method: 'DELETE' })
      note.value =
        action === 'remove'
          ? t('teamMembers.removed', { name, team: teamId })
          : t('teamMembers.revokedAll', { name })
    }
    await reload()
  })
}
function roleLabel(r: string) {
  return r === 'viewer' || r === 'deployer' || r === 'owner' ? t(`teamMembers.role.${r}`) : r
}
// The same tab can delete a team: stop offering it here.
watch(
  () => props.deletedTeam,
  (gone) => {
    if (!gone) return
    teams.value = teams.value.filter((entry) => entry.teamId !== gone)
    if (team.value === gone) team.value = teams.value[0]?.teamId ?? ''
    if (loaded.value) void run(reload)
  }
)
watch([team, selected], () => {
  role.value = selected.value?.grants[team.value] ?? 'viewer'
})
</script>
<template>
  <details ref="root" class="card members" @toggle="toggle"
    ><summary
      ><span class="tm-ttl"
        ><span class="tm-title">{{ t('teamMembers.title') }}</span
        ><span class="muted tm-sub">{{ t('teamMembers.subtitle') }}</span></span
      ><UiBadge v-if="loaded" tone="neu">{{ members.length }}</UiBadge></summary
    >
    <div class="tm-body">
      <UiSkeleton v-if="initialLoading" :lines="4" />
      <form v-if="!initialLoading" class="tm-editor" @submit.prevent="change('save')"
        ><fieldset :disabled="busy || !!secret">
          <div class="tm-fields">
            <UiField :label="t('teamMembers.memberLogin')">
              <input
                v-model.trim="login"
                required
                :placeholder="t('teamMembers.loginPlaceholder')"
                autocomplete="off"
                pattern="[a-z][a-z0-9_\-]{0,62}"
                list="member-logins"
              />
            </UiField>
            <datalist id="member-logins"
              ><option v-for="m in members" :key="m.login" :value="m.login"
            /></datalist>
            <UiField :label="t('teamMembers.membershipTeam')">
              <UiSelect v-model="team" required
                ><option v-for="tm in teams" :key="tm.teamId">{{ tm.teamId }}</option></UiSelect
              >
            </UiField>
            <UiField :label="t('teamMembers.teamRole')">
              <UiSelect v-model="role"
                ><option value="viewer">{{ t('teamMembers.role.viewer') }}</option
                ><option value="deployer">{{ t('teamMembers.role.deployer') }}</option
                ><option value="owner">{{ t('teamMembers.role.owner') }}</option></UiSelect
              >
            </UiField>
            <UiButton
              variant="primary"
              type="submit"
              :disabled="!team || !login || !!selected?.revokedAt"
              >{{ selected ? t('teamMembers.saveRole') : t('teamMembers.createMember') }}</UiButton
            >
          </div>
          <div v-if="selected && !selected.revokedAt" class="tm-acts">
            <span class="muted"
              ><I18nText keypath="teamMembers.account"
                ><template #login
                  ><b class="mono">{{ selected.login }}</b></template
                ></I18nText
              ></span
            >
            <span class="tm-grow"></span>
            <UiButton
              v-if="selected.grants[team]"
              size="sm"
              type="button"
              @click="change('remove')"
              >{{ t('teamMembers.removeFromTeam') }}</UiButton
            >
            <UiButton size="sm" type="button" @click="change('rotate')"
              ><UiIcon name="redo" :size="12" />{{ t('teamMembers.rotate') }}</UiButton
            >
            <UiButton size="sm" type="button" class="tm-danger" @click="change('revoke')">{{
              t('teamMembers.revokeAll')
            }}</UiButton>
          </div>
        </fieldset></form
      >
      <div v-if="secret" class="tm-secret">
        <UiField>
          <template #label
            ><span class="tm-lbl"
              ><UiIcon name="key" :size="13" />{{
                t('teamMembers.credentialFor', { name: subject })
              }}</span
            ></template
          >
          <input
            class="mono"
            readonly
            :value="secret"
            autocomplete="off"
            @focus="($event.target as HTMLInputElement).select()"
          />
        </UiField>
        <div class="tm-secret-acts">
          <span class="muted">{{ t('teamMembers.copyNow') }}</span>
          <span class="tm-grow"></span>
          <UiButton size="sm" @click="copy(secret)"
            ><UiIcon name="copy" :size="12" />{{ t('common.copy') }}</UiButton
          >
          <UiButton size="sm" variant="primary" @click="secret = ''">{{
            t('adminApiKeys.done')
          }}</UiButton>
        </div>
      </div>
      <p v-if="error" role="alert" class="tm-err">{{ error }}</p>
      <p v-else-if="note" role="status" class="tm-note">{{ note }}</p>
      <table v-if="members.length" class="tbl"
        ><thead
          ><tr
            ><th>{{ t('workspace.teamMembership.member') }}</th
            ><th>{{ t('teamMembers.teamsAndRoles') }}</th
            ><th class="tm-st">{{ t('common.status') }}</th></tr
          ></thead
        ><tbody>
          <tr
            v-for="m in members"
            :key="m.login"
            :class="{ sel: m.login === login, dim: !!m.revokedAt }"
            ><td
              ><button type="button" class="tm-who" @click="login = m.login"
                ><span class="tm-av" aria-hidden="true">{{
                  m.login.slice(0, 1).toUpperCase()
                }}</span
                ><span class="mono">{{ m.login }}</span></button
              ></td
            ><td
              ><span v-if="Object.keys(m.grants).length" class="tm-grants"
                ><UiBadge
                  v-for="(r, teamId) in m.grants"
                  :key="teamId"
                  :tone="r === 'owner' ? 'warn' : r === 'deployer' ? 'info' : 'neu'"
                  >{{ teamId }} · {{ roleLabel(r) }}</UiBadge
                ></span
              ><span v-else class="muted">{{ t('teamMembers.noTeams') }}</span></td
            ><td class="tm-st"
              ><UiBadge :tone="m.revokedAt ? 'err' : 'ok'" dot>{{
                m.revokedAt
                  ? t('workspace.teamMembership.revoked')
                  : t('workspace.teamMembership.active')
              }}</UiBadge></td
            ></tr
          >
        </tbody></table
      >
      <p v-else-if="loaded" class="muted tm-empty">{{ t('teamMembers.empty') }}</p>
    </div>
    <UiDialog
      :open="!!pendingChange && !!pendingChangeCopy"
      :title="pendingChangeCopy?.title"
      width="420px"
      alert
      :static="busy"
      @close="pendingChange = null"
    >
      <div v-if="pendingChangeCopy" class="dlg-body">
        <p class="muted" style="font-size: 13px; margin: 0">{{ pendingChangeCopy.body }}</p>
        <UiDialogActions>
          <UiButton variant="secondary" :disabled="busy" @click="pendingChange = null">{{
            t('common.cancel')
          }}</UiButton>
          <UiButton variant="danger" :disabled="busy" @click="confirmChange">{{
            pendingChangeCopy.confirm
          }}</UiButton>
        </UiDialogActions>
      </div>
    </UiDialog>
  </details>
</template>
<style scoped>
.members {
  padding: 0;
}
summary {
  padding: 14px 16px;
}
.members[open] > summary {
  margin-bottom: 0;
}
.tm-ttl {
  display: flex;
  align-items: baseline;
  gap: 10px;
  flex: 1;
  min-width: 0;
}
.tm-title {
  font-size: 14px;
  font-weight: 600;
}
.tm-sub {
  font-size: 12.5px;
  font-weight: 400;
}
.tm-body {
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 0 16px 16px;
}
.tm-editor {
  border: 1px solid var(--b1);
  border-radius: 10px;
  background: var(--s2);
}
.tm-fields {
  display: grid;
  grid-template-columns: minmax(160px, 1.4fr) minmax(130px, 1fr) minmax(120px, 0.8fr) auto;
  gap: 12px;
  align-items: end;
  padding: 14px;
}
.tm-acts,
.tm-secret-acts {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  font-size: 12.5px;
}
.tm-acts {
  padding: 10px 14px;
  border-top: 1px solid var(--b1);
}
.tm-acts b {
  color: var(--t1);
  font-weight: 500;
}
.tm-grow {
  flex: 1;
}
.tm-danger {
  color: var(--err);
}
.tm-secret {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 14px;
  border: 1px solid var(--b2);
  border-radius: 10px;
  background: var(--s1);
}
.tm-lbl {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: var(--t1);
}
.tm-secret input {
  font-size: 12.5px;
}
.tm-err {
  margin: 0;
  font-size: 13px;
}
.tm-note {
  margin: 0;
  font-size: 13px;
  color: var(--ok);
}
.tbl th:first-child,
.tbl td:first-child {
  width: 34%;
}
.tbl .tm-st {
  width: 1%;
  white-space: nowrap;
  text-align: right;
}
.tm-who {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 0;
  border: 0;
  background: none;
  color: var(--t1);
  font: inherit;
  cursor: pointer;
}
.tm-who:hover .mono {
  text-decoration: underline;
  text-underline-offset: 3px;
}
.tm-av {
  display: grid;
  place-items: center;
  width: 24px;
  height: 24px;
  border-radius: 50%;
  background: var(--s3);
  border: 1px solid var(--b1);
  color: var(--t2);
  font-size: 11px;
  font-weight: 600;
}
.tm-grants {
  display: inline-flex;
  flex-wrap: wrap;
  gap: 6px;
}
.tm-empty {
  margin: 0;
  font-size: 13px;
}
@media (max-width: 720px) {
  .tm-fields {
    grid-template-columns: 1fr 1fr;
  }
  .tm-sub {
    display: none;
  }
}
</style>
