<script setup lang="ts">
import { useI18n } from '~/composables/useI18n'

definePageMeta({ layout: false })
const { t } = useI18n()
const auth = useConsoleAuth()
const signingOut = ref(false)
const signOutFailed = ref(false)
onMounted(() => void auth.refresh())
async function signOut() {
  if (signingOut.value) return
  signingOut.value = true
  signOutFailed.value = false
  // Only a confirmed sign-out redirects (see useConsoleAuth.signOut). When
  // the request did not land, the session is still valid: say so here (this
  // page has no toast host), keep the account presented as signed in, and
  // re-enable the button for a retry.
  if (!(await auth.signOut())) {
    signingOut.value = false
    signOutFailed.value = true
  }
}
interface Worker {
  cellId: string
  teamId: string
  workerId: string
  name: string
  role: 'viewer' | 'deployer'
}
const { data, error, pending, refresh } = useLazyAsyncData('member-workers', () =>
  consoleApi<{ workers: Worker[]; teams: {teamId:string}[] }>('/api/v1/identity/workers')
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
watch(data, (value)=>{
  if(!value?.teams?.some(t=>t.teamId===selectedTeam.value))selectedTeam.value=value?.teams?.[0]?.teamId ?? ''
},{immediate:true})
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
    <UiBanner v-if="signOutFailed" tone="err" icon="warn" role="alert">{{
      t('common.signOutFailed')
    }}</UiBanner>
    <UiBanner v-if="error" tone="err" icon="warn">{{ error.message }}</UiBanner>
    <UiSkeleton v-else-if="pending && !data" :lines="2" />
    <section v-else-if="!data?.workers.length" class="card pnl"
      ><p class="pnl-empty">No assigned workers</p></section
    >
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
    <SecurityTwoFactor />
    <SecurityApiKeys />
    <SecuritySessions />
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
