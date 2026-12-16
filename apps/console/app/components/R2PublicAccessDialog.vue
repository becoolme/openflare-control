<script setup lang="ts">
import { useCloudflareDns, type DnsAttachment } from '~/composables/useCloudflareDns'
import CloudflareDnsResult from './CloudflareDnsResult.vue'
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

const domainPath = () =>
  `/api/v1/cells/${encodeURIComponent(props.cell)}/r2/buckets/${encodeURIComponent(current.value.bucket_name)}/domains`
const dns = useCloudflareDns(domainPath, refreshBucket)
watch(() => current.value.bucket_id, dns.reset)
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
async function mutate<T>(
  call: () => Promise<T>,
  success: string | ((result: T) => string)
): Promise<boolean> {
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
  if (busy.value || action.pending.value) return
  dns.reset()
  emit('close')
}
async function togglePublic(enabled: boolean) {
  confirmPublic.value = false
  const changed = await mutate(
    () => bucketApi('/public-access', { method: 'PUT', body: { enabled } }),
    enabled ? t('r2PublicAccess.enabled') : t('r2PublicAccess.disabled')
  )
  if (changed && !enabled) dns.reset()
}
async function addDomain() {
  const body = newDomain.value.trim() ? { hostname: newDomain.value.trim() } : {}
  const path = domainPath()
  const done = await mutate(
    async () => {
      const result = await bucketApi<DnsAttachment>('/domains', {
        method: 'POST',
        body,
      })
      dns.track(path, result)
      return result
    },
    (result) => dns.message(result, t('r2PublicAccess.domainAttached'))
  )
  if (done) newDomain.value = ''
}
async function verifyDomain(hostname: string) {
  dns.pause(hostname)
  const path = domainPath()
  const done = await mutate(
    () => bucketApi('/domains/' + encodeURIComponent(hostname) + '/verify', { method: 'POST' }),
    t('cf.verifiedToast', { hostname })
  )
  if (done && path === domainPath()) dns.clear(hostname)
}
async function removeDomain(hostname: string) {
  dns.pause(hostname)
  confirmDomain.value = null
  const path = domainPath()
  const removed = await mutate(
    () => bucketApi(`/domains/${encodeURIComponent(hostname)}`, { method: 'DELETE' }),
    t('r2PublicAccess.domainRemoved')
  )
  if (removed && path === domainPath()) dns.clear(hostname)
}
</script>

<template>
  <UiDialog
    :open="true"
    :label="t('r2PublicAccess.title')"
    width="min(480px, 100%)"
    @close="closeDialog"
  >
    <template #title>{{ t('r2PublicAccess.title') }} · {{ current.bucket_name }}</template>
    <div class="dlg-body">
      <label>
        <input
          type="checkbox"
          :checked="current.public_access || confirmPublic"
          :disabled="busy || action.pending.value"
          @change="onPublicChange(($event.target as HTMLInputElement).checked)"
        />
        {{ t('r2PublicAccess.title') }}
      </label>
      <div
        v-if="confirmPublic"
        class="muted"
        role="alertdialog"
        :aria-label="t('r2PublicAccess.confirmEnableAria')"
        style="font-size: 12.5px"
      >
        {{ t('r2PublicAccess.confirmEnablePrompt', { bucket: current.bucket_name }) }}
        <UiButton
          size="sm"
          class="danger"
          :disabled="busy || action.pending.value"
          @click="togglePublic(true)"
          >{{ t('r2PublicAccess.enablePublicAccess') }}</UiButton
        >
        <UiButton
          size="sm"
          variant="secondary"
          :disabled="busy || action.pending.value"
          @click="confirmPublic = false"
          >{{ t('common.cancel') }}</UiButton
        >
      </div>
      <div class="domain-panel">
        <div class="domain-title">{{ t('r2PublicAccess.domains') }}</div>
        <div v-if="!current.public_access && current.domains?.length" class="muted domain-hint">
          {{ t('r2PublicAccess.domainsHint') }}
        </div>
        <div v-if="!current.domains?.length" class="muted domain-empty">
          {{ t('r2PublicAccess.noDomains') }}
        </div>
        <div v-for="d in current.domains ?? []" :key="d">
          <div class="domain-row">
            <span class="mono domain-name">{{ d }}</span>
            <template v-if="confirmDomain === d">
              <span class="muted" style="font-size: 12.5px">{{
                t('r2PublicAccess.removeDomainPrompt', { domain: d })
              }}</span>
              <UiButton
                size="sm"
                class="danger"
                :disabled="busy || action.pending.value"
                :aria-label="t('r2PublicAccess.confirmRemoveDomainAria', { domain: d })"
                @click="removeDomain(d)"
                >{{ t('common.confirmRemove') }}</UiButton
              >
              <UiButton
                size="sm"
                variant="secondary"
                :disabled="busy || action.pending.value"
                @click="confirmDomain = null"
                >{{ t('common.cancel') }}</UiButton
              >
            </template>
            <UiIconButton
              v-else
              icon="trash"
              :size="14"
              :label="t('r2PublicAccess.removeDomain', { domain: d })"
              :disabled="busy || action.pending.value"
              @click="confirmDomain = d"
            />
          </div>
          <template v-if="dns.states.has(d)">
            <CloudflareDnsResult :state="dns.states.get(d)">
              <code
                >{{ dns.states.get(d)?.verification?.name }}
                {{ dns.states.get(d)?.verification?.value }}</code
              >
            </CloudflareDnsResult>
            <UiButton
              v-if="dns.states.get(d)?.phase !== 'verified'"
              type="button"
              size="sm"
              :disabled="busy || dns.states.get(d)?.phase === 'checking'"
              @click="verifyDomain(d)"
              >{{ t('worker.hostnames.verifyDns') }}</UiButton
            >
          </template>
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
        <CloudflareTokens :key="current.team_id" :team="current.team_id" />
      </div>
      <div class="dlg-acts">
        <UiButton
          variant="secondary"
          :disabled="busy || action.pending.value"
          @click="closeDialog"
          >{{ t('common.close') }}</UiButton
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
