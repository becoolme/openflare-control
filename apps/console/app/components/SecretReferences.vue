<script setup lang="ts">
import { workerPath } from '~/utils/workerPath'
const props = defineProps<{ path: string; team: string }>()
const emit = defineEmits<{ loaded: [etag: string, referenced: boolean] }>()
interface WorkerReference {
  workerId: string
  name: string
  cellId: string
  status: string
  selected: boolean
  versionCount: number
}
const { data, error, status, refresh } = useAsyncData(
  () => 'secret-references:' + props.path,
  () => consoleApi<{ etag: string; workers: WorkerReference[] }>(props.path + '/references'),
  { server: false, getCachedData: () => undefined }
)
watchEffect(() => {
  const current = status.value === 'success' ? data.value : undefined
  emit('loaded', current?.etag ?? '', !!current?.workers.length)
})
const { cellId } = useCellSelection()
const router = useRouter()
async function openWorker(ref: WorkerReference) {
  cellId.value = ref.cellId
  await router.push(workerPath({ name: ref.name, teamId: props.team }, '/deployments'))
}
</script>
<template>
  <section class="sr-box" aria-label="Worker references">
    <header class="pnl-h"
      ><h4 class="pnl-t">Worker references</h4>
      <div class="pnl-acts"
        ><UiButton size="sm" :loading="status === 'pending'" @click="refresh()"
          ><UiIcon name="redo" :size="12" />Refresh</UiButton
        ></div
      ></header
    >
    <p v-if="error" role="alert">{{ error.message }}</p>
    <UiSkeleton v-if="!data && status === 'pending'" :lines="2" />
    <p v-else-if="data && !data.workers?.length" class="pnl-empty"
      >No saved or selected worker versions reference this secret.</p
    >
    <table v-else-if="data" class="tbl">
      <thead
        ><tr><th>Worker</th><th>Cell</th><th>Reference</th><th>Versions</th></tr></thead
      >
      <tbody
        ><tr v-for="w in data.workers" :key="w.workerId">
          <td
            ><UiButton size="sm" @click="openWorker(w)">{{ w.name }}</UiButton></td
          >
          <td class="mono">{{ w.cellId }}</td><td
            ><UiBadge :tone="w.selected ? (w.status === 'ACTIVE' ? 'ok' : 'warn') : 'neu'">{{
              w.selected
                ? w.status === 'ACTIVE'
                  ? 'Selected version'
                  : 'Selected · ' + w.status
                : 'Saved versions only'
            }}</UiBadge></td
          >
          <td>{{ w.versionCount }}</td>
        </tr></tbody
      >
    </table>
  </section>
</template>
<style scoped>
.sr-box {
  display: flex;
  flex-direction: column;
  gap: 10px;
  max-height: 16rem;
  overflow: auto;
}
.sr-box [role='alert'] {
  margin: 0;
  color: var(--err);
  font-size: 13px;
}
</style>
