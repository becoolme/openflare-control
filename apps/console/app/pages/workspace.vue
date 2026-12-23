<script setup lang="ts">
import { confirmDirtyDiscard, dirtyGuardActive } from '~/composables/useDirtyGuard'
import { useI18n } from '~/composables/useI18n'

definePageMeta({ layout: false })
const { t } = useI18n()
const auth = useConsoleAuth()
const toasts = useToasts()
const signingOut = ref(false)
onMounted(() => void auth.refresh())
async function signOut() {
  signingOut.value = true
  try {
    if (!(await auth.signOut())) {
      toasts.err('Sign-out failed: the session is still active. Check the connection and try again.')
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
    <div class="pg-head">
      <div>
        <div class="gl" style="margin-bottom: 6px">Member workspace</div>
        <h1 class="ws-title">My workers</h1>
        <p class="muted ws-sub">Workers your membership grants access to, with recent activity and team usage.</p>
      </div>
      <div class="pg-head-acts">
        <UiSelect
          v-if="!error && data?.workers.length"
          v-model="id"
          :before-change="guardWorkerSelection"
          aria-label="Worker"
          style="min-width: 260px"
          ><option v-for="w in data.workers" :key="w.workerId" :value="w.workerId"
            >{{ w.teamId }} / {{ w.name }} · {{ w.cellId }}</option
          ></UiSelect
        >
        <UiButton :disabled="pending" @click="refresh()"
          ><UiIcon name="redo" :size="13" /> Refresh workers</UiButton
        >
        <UiButton
          v-if="auth.principal.value"
          data-test="sign-out"
          :disabled="signingOut"
          :title="`Signed in as ${auth.principal.value.login}`"
          @click="signOut"
          >Sign out</UiButton
        >
      </div>
    </div>
    <UiBanner v-if="error" tone="err" icon="warn">{{ error.message }}</UiBanner>
    <UiSkeleton v-else-if="pending && !data" :lines="2" />
    <section v-else-if="!data?.workers.length" class="card pnl">
      <p class="pnl-empty">No assigned workers</p>
      <p class="muted" style="margin: 0; font-size: 13px; max-width: 560px">
        A team owner or admin grants worker access by assigning your account a worker role.
        Contact them directly, then refresh this page.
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
    <div v-if="data && data.teams.length > 1" class="pnl-h">
      <h2 class="pnl-t">Team usage</h2>
      <div class="pnl-acts"
        ><UiSelect v-model="selectedTeam" aria-label="Usage team" style="min-width: 200px"
          ><option v-for="t in data.teams" :key="t.teamId" :value="t.teamId">{{
            t.teamId
          }}</option></UiSelect
        ></div
      >
    </div>
    <TeamMonthlyUsage v-if="selectedTeam" :key="selectedTeam" :team="selectedTeam" />
    <template v-if="ownedTeams.length">
      <div class="pnl-h">
        <h2 class="pnl-t">{{ t('workspace.teamMembership.title') }}</h2>
      </div>
      <TeamOwnerMembers v-for="team in ownedTeams" :key="team.teamId" :team="team.teamId" />
      <div class="pnl-h">
        <h2 class="pnl-t">{{ t('workspace.teamFeatures.title') }}</h2>
      </div>
      <TeamFeatures v-for="team in ownedTeams" :key="`features-${team.teamId}`" :team="team.teamId" />
    </template>
    <SecurityTwoFactor />
    <SecurityApiKeys />
    <SecuritySessions />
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
.ws-title {
  margin: 0;
  font-size: 26px;
  font-weight: 600;
  letter-spacing: -0.03em;
}
.ws-sub {
  margin: 6px 0 0;
  font-size: 13.5px;
}
</style>
