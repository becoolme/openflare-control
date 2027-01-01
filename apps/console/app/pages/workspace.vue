<script setup lang="ts">
import { confirmDirtyDiscard, dirtyGuardActive } from '~/composables/useDirtyGuard'
import { useI18n } from '~/composables/useI18n'

definePageMeta({ layout: false })
const { t } = useI18n()
const auth = useConsoleAuth()
const toasts = useToasts()
const signingOut = ref(false)
/** Bumped to reload the session list after a password change ends sessions. */
const sessionsKey = ref(0)
onMounted(() => void auth.refresh())
async function signOut() {
  signingOut.value = true
  try {
    if (!(await auth.signOut())) {
      toasts.err(t('topbar.signOutFailed'))
    }
  } finally {
    signingOut.value = false
  }
}
interface Worker {
  cellId: string
  teamId: string
  workerId: string
  name: string
  role: 'viewer' | 'deployer' | 'owner'
}
interface TeamGrant {
  teamId: string
  role: 'viewer' | 'deployer' | 'owner'
}
const { data, error, pending, refresh } = useLazyAsyncData('member-workers', () =>
  consoleApi<{ workers: Worker[]; teams: TeamGrant[] }>('/api/v1/identity/workers')
)
const id = ref('')
const worker = computed(() => data.value?.workers.find((w) => w.workerId === id.value))
watch(
  data,
  (value) => {
    if (!value?.workers.some((w) => w.workerId === id.value))
      id.value = value?.workers[0]?.workerId ?? ''
  },
  { immediate: true }
)
const selectedTeam=ref('')
const ownedTeams = computed(() => data.value?.teams.filter((team) => team.role === 'owner') ?? [])
watch(data, (value)=>{
  if(!value?.teams?.some((team) => team.teamId === selectedTeam.value))selectedTeam.value=value?.teams?.[0]?.teamId ?? ''
},{immediate:true})
// Switching workers remounts the editor (keyed by workerId), so picking
// another worker discards unsaved edits exactly like a team/cell switch.
function guardWorkerSelection(value: unknown) {
  const selected = typeof value === 'string' ? value : ''
  if (selected === id.value) return true
  if (!dirtyGuardActive.value) return true
  const previous = id.value
  void confirmDirtyDiscard().then((confirmed) => {
    if (!confirmed || id.value !== previous) return
    if (data.value?.workers.some((w) => w.workerId === selected)) id.value = selected
  })
  return false
}
</script>
<template>
  <main class="wrap workspace">
    <UiPageHeader
      :eyebrow="t('workspace.eyebrow')"
      :title="t('workspace.title')"
      :subtitle="t('workspace.subtitle')"
    >
      <template #actions>
        <UiSelect
          v-if="!error && data?.workers.length"
          v-model="id"
          :before-change="guardWorkerSelection"
          :aria-label="t('workspace.workerSelect')"
          style="min-width: 260px"
          ><option v-for="w in data.workers" :key="w.workerId" :value="w.workerId"
            >{{ w.teamId }} / {{ w.name }} · {{ w.cellId }}</option
          ></UiSelect
        >
        <UiButton :disabled="pending" @click="refresh()"
          ><UiIcon name="redo" :size="13" /> {{ t('workspace.refreshWorkers') }}</UiButton
        >
        <UiButton
          v-if="auth.principal.value"
          data-test="sign-out"
          :disabled="signingOut"
          :title="t('topbar.signedInAs', { login: auth.principal.value.login })"
          @click="signOut"
          >{{ t('topbar.signOut') }}</UiButton
        >
      </template>
    </UiPageHeader>
    <UiErrorState v-if="error" :error="error" :retry="refresh" />
    <UiSkeleton v-else-if="pending && !data" :lines="2" />
    <section v-else-if="!data?.workers.length" class="card pnl">
      <p class="pnl-empty">{{ t('workspace.noWorkers') }}</p>
      <p class="muted" style="margin: 0; font-size: 13px; max-width: 560px">
        {{ t('workspace.noWorkersHint') }}
      </p>
    </section>
    <MemberWorker
      v-if="worker"
      :key="worker.workerId + ':' + worker.role"
      :cell="worker.cellId"
      :team="worker.teamId"
      :name="worker.name"
      :role="worker.role"
    />
    <UiPanelHeader
      v-if="data && data.teams.length > 1"
      tag="div"
      :title="t('workspace.teamUsage')"
    >
      <template #actions>
        <UiSelect v-model="selectedTeam" :aria-label="t('workspace.usageTeam')"
          style="min-width: 200px"
          ><option v-for="tm in data.teams" :key="tm.teamId" :value="tm.teamId">{{
            tm.teamId
          }}</option></UiSelect>
      </template>
    </UiPanelHeader>
    <TeamMonthlyUsage v-if="selectedTeam" :key="selectedTeam" :team="selectedTeam" />
    <template v-if="ownedTeams.length">
      <UiPanelHeader tag="div" :title="t('workspace.teamMembership.title')" />
      <TeamOwnerMembers v-for="team in ownedTeams" :key="team.teamId" :team="team.teamId" />
      <UiPanelHeader tag="div" :title="t('workspace.teamFeatures.title')" />
      <TeamFeatures v-for="team in ownedTeams" :key="`features-${team.teamId}`" :team="team.teamId" />
    </template>
    <SecurityProfile @password-changed="sessionsKey++" />
    <SecurityTwoFactor />
    <SecurityApiKeys />
    <SecuritySessions :key="sessionsKey" />
    <UiToasts />
    <StepUpDialog />
  </main>
</template>
<style scoped>
.workspace {
  max-width: 1040px;
  margin: auto;
  padding: 32px 20px;
  display: flex;
  flex-direction: column;
  gap: 20px;
}
</style>
