<script setup lang="ts">
import type { R2BucketInfo } from '~/composables/useConsoleApi'

/** Shared bucket public-access dialog. The component owns the small mutation
 * sequence and emits the refreshed bucket row so list and detail pages can
 * keep their local copy current. */
const props = defineProps<{ cell: string; bucket: R2BucketInfo }>()
const emit = defineEmits<{
  close: []
  updated: [bucket: R2BucketInfo]
}>()
const action = useAction()
const toasts = useToasts()
const busy = ref(false)
const confirmPublic = ref(false)
const confirmDomain = ref<string | null>(null)
const newDomain = ref('')
const current = ref<R2BucketInfo>({ ...props.bucket })
watch(
  () => props.bucket,
  (bucket) => {
    current.value = { ...bucket }
    confirmPublic.value = false
    confirmDomain.value = null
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
function onPublicChange(enabled: boolean) {
  // Enabling exposes every object in the bucket; disabling is the safe direction.
  if (enabled && !current.value.public_access) {
    confirmPublic.value = true
    return
  }
  // Unchecking while the enable-confirmation is armed just disarms it — the
  // bucket was never enabled, so there is nothing to PUT.
  if (!enabled && confirmPublic.value && !current.value.public_access) {
    confirmPublic.value = false
    return
  }
  void togglePublic(enabled)
}
function closeDialog() {
  if (!busy.value && !action.pending.value) emit('close')
}
async function togglePublic(enabled: boolean) {
  confirmPublic.value = false
  await mutate(
    () => bucketApi('/public-access', { method: 'PUT', body: { enabled } }),
    enabled ? 'Public access enabled' : 'Public access disabled'
  )
}
async function addDomain() {
  const body = newDomain.value.trim() ? { hostname: newDomain.value.trim() } : {}
  const done = await mutate(
    () => bucketApi<{ hostname: string }>('/domains', { method: 'POST', body }),
    'Domain attached'
  )
  if (done) newDomain.value = ''
}
async function removeDomain(hostname: string) {
  confirmDomain.value = null
  await mutate(
    () => bucketApi(`/domains/${encodeURIComponent(hostname)}`, { method: 'DELETE' }),
    'Domain removed'
  )
}
</script>

<template>
  <UiDialog :open="true" label="Public access" width="min(480px, 100%)" @close="closeDialog">
    <template #title>Public access · {{ current.bucket_name }}</template>
    <div class="dlg-body">
      <label>
        <input
          type="checkbox"
          :checked="current.public_access || confirmPublic"
          :disabled="busy || action.pending.value"
          @change="onPublicChange(($event.target as HTMLInputElement).checked)"
        />
        Public access
      </label>
      <div
        v-if="confirmPublic"
        class="muted"
        role="alertdialog"
        aria-label="Confirm public access"
        style="font-size: 12.5px"
      >
        Enable public access for {{ current.bucket_name }}? Every object in this bucket becomes
        publicly reachable.
        <UiButton
          size="sm"
          class="danger"
          :disabled="busy || action.pending.value"
          @click="togglePublic(true)"
          >Enable public access</UiButton
        >
        <UiButton
          size="sm"
          variant="secondary"
          :disabled="busy || action.pending.value"
          @click="confirmPublic = false"
          >Cancel</UiButton
        >
      </div>
      <div class="domain-panel">
        <div class="domain-title">Domains</div>
        <div v-if="!current.public_access && current.domains?.length" class="muted domain-hint">
          Domains serve objects only while public access is on.
        </div>
        <div v-if="!current.domains?.length" class="muted domain-empty">No domains attached.</div>
        <div v-for="d in current.domains ?? []" :key="d" class="domain-row">
          <span class="mono domain-name">{{ d }}</span>
          <template v-if="confirmDomain === d">
            <span class="muted" style="font-size: 12.5px">Remove {{ d }}?</span>
            <UiButton
              size="sm"
              class="danger"
              :disabled="busy || action.pending.value"
              :aria-label="`Confirm remove domain ${d}`"
              @click="removeDomain(d)"
              >Confirm remove</UiButton
            >
            <UiButton
              size="sm"
              variant="secondary"
              :disabled="busy || action.pending.value"
              @click="confirmDomain = null"
              >Cancel</UiButton
            >
          </template>
          <UiIconButton
            v-else
            icon="trash"
            :size="14"
            :label="`Remove ${d}`"
            :disabled="busy || action.pending.value"
            @click="confirmDomain = d"
          />
        </div>
        <form class="domain-add" @submit.prevent="addDomain">
          <input
            v-model="newDomain"
            class="inp"
            placeholder="Automatic hostname"
            aria-label="Domain hostname (leave blank for automatic)"
            :disabled="busy || action.pending.value"
          />
          <UiButton type="submit" variant="secondary" :disabled="busy || action.pending.value"
            >Add</UiButton
          >
        </form>
      </div>
      <div class="dlg-acts">
        <UiButton variant="secondary" :disabled="busy || action.pending.value" @click="closeDialog"
          >Close</UiButton
        >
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
