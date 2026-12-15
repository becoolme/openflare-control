<script setup lang="ts">
import type { R2BucketInfo } from '~/composables/useConsoleApi'
import { useI18n } from '~/composables/useI18n'

/** Shared bucket public-access dialog. The component owns the small mutation
 * sequence and emits the refreshed bucket row so list and detail pages can
 * keep their local copy current. */
const props = defineProps<{ cell: string; bucket: R2BucketInfo }>()
const emit = defineEmits<{
  close: []
  updated: [bucket: R2BucketInfo]
}>()
const { t } = useI18n()
const action = useAction()
const toasts = useToasts()
const busy = ref(false)
const newDomain = ref('')
const current = ref<R2BucketInfo>({ ...props.bucket })
watch(
  () => props.bucket,
  (bucket) => {
    current.value = { ...bucket }
  }
)

function bucketApi<T = unknown>(path: string, init?: Record<string, unknown>) {
  return consoleApi<T>(
    `/api/v1/cells/${encodeURIComponent(props.cell)}/r2/buckets/${encodeURIComponent(current.value.bucket_name)}${path}`,
    init
  )
}
async function refreshBucket() {
  try {
    const result = await consoleApi<{ buckets: R2BucketInfo[] }>(
      `/api/v1/cells/${encodeURIComponent(props.cell)}/r2/buckets`
    )
    const updated = result.buckets.find((b) => b.bucket_name === current.value.bucket_name)
    if (!updated) return
    current.value = { ...updated }
    emit('updated', { ...updated })
  } catch (e) {
    toasts.err(e instanceof Error ? e.message : String(e))
  }
}
async function mutate(call: () => Promise<unknown>, success: string): Promise<boolean> {
  if (busy.value) return false
  busy.value = true
  try {
    const result = await action.run(call, { success })
    if (result === undefined) return false
    await refreshBucket()
    return true
  } finally {
    busy.value = false
  }
}
async function togglePublic(enabled: boolean) {
  await mutate(
    () => bucketApi('/public-access', { method: 'PUT', body: { enabled } }),
    enabled ? t('r2PublicAccess.enabled') : t('r2PublicAccess.disabled')
  )
}
async function addDomain() {
  const body = newDomain.value.trim() ? { hostname: newDomain.value.trim() } : {}
  const done = await mutate(
    () => bucketApi<{ hostname: string }>('/domains', { method: 'POST', body }),
    t('r2PublicAccess.domainAttached')
  )
  if (done) newDomain.value = ''
}
async function removeDomain(hostname: string) {
  await mutate(
    () => bucketApi(`/domains/${encodeURIComponent(hostname)}`, { method: 'DELETE' }),
    t('r2PublicAccess.domainRemoved')
  )
}
</script>

<template>
  <UiDialog
    :open="true"
    :label="t('r2PublicAccess.title')"
    width="min(480px, 100%)"
    @close="emit('close')"
  >
    <template #title>{{ t('r2PublicAccess.title') }} · {{ current.bucket_name }}</template>
    <div class="dlg-body">
      <label>
        <input
          type="checkbox"
          :checked="current.public_access"
          :disabled="busy || action.pending.value"
          @change="togglePublic(($event.target as HTMLInputElement).checked)"
        />
        {{ t('r2PublicAccess.title') }}
      </label>
      <div class="domain-panel">
        <div class="domain-title">{{ t('r2PublicAccess.domains') }}</div>
        <div v-if="!current.public_access && current.domains?.length" class="muted domain-hint">
          {{ t('r2PublicAccess.domainsHint') }}
        </div>
        <div v-if="!current.domains?.length" class="muted domain-empty">
          {{ t('r2PublicAccess.noDomains') }}
        </div>
        <div v-for="d in current.domains ?? []" :key="d" class="domain-row">
          <span class="mono domain-name">{{ d }}</span>
          <UiIconButton
            icon="trash"
            :size="14"
            :label="t('r2PublicAccess.removeDomain', { domain: d })"
            :disabled="busy || action.pending.value"
            @click="removeDomain(d)"
          />
        </div>
        <form class="domain-add" @submit.prevent="addDomain">
          <input
            v-model="newDomain"
            class="inp"
            :placeholder="t('r2PublicAccess.automaticHostname')"
            :aria-label="t('r2PublicAccess.hostnameAria')"
            :disabled="busy || action.pending.value"
          />
          <UiButton type="submit" variant="secondary" :disabled="busy || action.pending.value">{{
            t('r2PublicAccess.add')
          }}</UiButton>
        </form>
      </div>
      <div class="dlg-acts">
        <UiButton variant="secondary" @click="emit('close')">{{ t('common.close') }}</UiButton>
      </div>
    </div>
  </UiDialog>
</template>

<style scoped>
.domain-title {
  margin-bottom: 6px;
  color: var(--t2);
  font-size: 12.5px;
  font-weight: 500;
}
.domain-hint {
  margin-bottom: 6px;
  font-size: 12.5px;
}
.domain-empty {
  padding: 6px 0;
  font-size: 13px;
}
.domain-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 0;
  border-bottom: 1px solid var(--b1);
}
.domain-name {
  flex: 1;
  min-width: 0;
  font-size: 13px;
  overflow-wrap: anywhere;
}
.domain-add {
  display: flex;
  gap: 8px;
  margin-top: 10px;
}
.domain-add .inp {
  flex: 1;
  min-width: 0;
}
</style>
