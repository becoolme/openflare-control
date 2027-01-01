<script setup lang="ts">
import { useI18n } from '~/composables/useI18n'
import { workerPath } from '~/utils/workerPath'

const props = defineProps<{ cell: string; store: string; secret: string; team: string }>()
const { t } = useI18n()
const emit = defineEmits<{ loaded: [etag: string, referenced: boolean] }>()
interface WorkerReference {
  workerId: string
  name: string
  cellId: string
  status: string
  selected: boolean
  versionCount: number
}
const secretPath = computed(
  () =>
    `/api/v1/cells/${encodeURIComponent(props.cell)}/teams/${encodeURIComponent(props.team)}/secrets-store/${encodeURIComponent(props.store)}/${encodeURIComponent(props.secret)}`
)
const { data, error, status, refresh } = useAsyncData(
  () => 'secret-references:' + secretPath.value,
  () => consoleApi<{ etag: string; workers: WorkerReference[] }>(secretPath.value + '/references'),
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
  <section class="sr-box" :aria-label="t('secretReferences.aria')">
    <header class="pnl-h"
      ><h4 class="pnl-t">{{ t('secretReferences.title') }}</h4>
      <div class="pnl-acts"
        ><UiButton size="sm" :loading="status === 'pending'" @click="refresh()"
          ><UiIcon name="redo" :size="12" />{{ t('common.refresh') }}</UiButton
        ></div
      ></header
    >
    <p v-if="error" role="alert">{{ error.message }}</p>
    <UiSkeleton v-if="!data && status === 'pending'" :lines="2" />
    <p v-else-if="data && !data.workers?.length" class="pnl-empty">{{
      t('secretReferences.empty')
    }}</p>
    <table v-else-if="data" class="tbl">
      <thead
        ><tr
          ><th>{{ t('secretReferences.worker') }}</th
          ><th>{{ t('common.cell') }}</th
          ><th>{{ t('secretReferences.reference') }}</th
          ><th>{{ t('secretReferences.versions') }}</th></tr
        ></thead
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
                  ? t('secretReferences.selectedVersion')
                  : t('secretReferences.selectedStatus', { status: w.status })
                : t('secretReferences.savedOnly')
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
