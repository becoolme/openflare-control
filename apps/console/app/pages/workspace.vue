<script setup lang="ts">
definePageMeta({ layout: false })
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
  <main class="wrap workspace"
    ><h1>My workers</h1>
    <UiButton size="sm" :disabled="pending" @click="refresh()">Refresh workers</UiButton>
    <UiBanner v-if="error" tone="err" icon="warn">{{ error.message }}</UiBanner>
    <label v-else-if="data?.workers.length"
      >Worker
      <UiSelect v-model="id" aria-label="Worker"
        ><option v-for="w in data.workers" :key="w.workerId" :value="w.workerId"
          >{{ w.teamId }} / {{ w.name }} · {{ w.cellId }}</option
        ></UiSelect
      ></label
    >
    <UiSkeleton v-else-if="pending && !data" :lines="2" />
    <p v-else>No assigned workers</p>
    <MemberWorker
      v-if="worker"
      :key="worker.workerId + ':' + worker.role"
      :cell="worker.cellId"
      :team="worker.teamId"
      :name="worker.name"
      :role="worker.role"
    />
    <label v-if="data && data.teams.length>1">Usage team
      <UiSelect v-model="selectedTeam"><option v-for="t in data.teams" :key="t.teamId" :value="t.teamId">{{t.teamId}}</option></UiSelect>
    </label>
    <TeamMonthlyUsage v-if="selectedTeam" :key="selectedTeam" :team="selectedTeam" />
  </main>
</template>
<style scoped>
.workspace {
  max-width: 960px;
  margin: auto;
  padding: 32px 20px;
  display: grid;
  gap: 16px;
  justify-items: start;
}
</style>
