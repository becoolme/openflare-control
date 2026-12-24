<script setup lang="ts">
import { useI18n } from '~/composables/useI18n'
const props = defineProps<{ cell: string; revision: number | null }>()
const status = ref('')
const error = ref<unknown>(null)
const checking = ref(false)
const refreshKey = ref(0)
const { t } = useI18n()
const STATUS_KEYS: Record<string, string> = {
  PENDING: 'configPublication.status.pending',
  PARTIAL: 'configPublication.status.partial',
  APPLIED: 'configPublication.status.applied',
  REJECTED: 'configPublication.status.rejected',
  SUPERSEDED: 'configPublication.status.superseded',
}
/** Poll delays grow up to one minute so a slow publication keeps being
 *  tracked instead of falling back to an unknown state after 30 seconds. */
const POLL_DELAYS_MS = [2_000, 4_000, 8_000, 15_000, 30_000, 60_000]
const stateText = computed(() => {
  if (error.value) return t('configPublication.statusUnavailable')
  if (checking.value) return t('configPublication.checking')
  if (!status.value) return t('configPublication.status.unknown')
  const key = STATUS_KEYS[status.value]
  return key ? t(key) : status.value.toLowerCase()
})
/** Terminal states stop the automatic poll and need no manual retry. */
const TERMINAL_STATUSES = ['APPLIED', 'REJECTED', 'SUPERSEDED']
const canCheckAgain = computed(
  () => !!error.value || (!checking.value && !TERMINAL_STATUSES.includes(status.value))
)
watch(
  () => [props.cell, props.revision, refreshKey.value] as const,
  ([cell, revision], _, onCleanup) => {
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    onCleanup(() => {
      stopped = true
      if (timer !== undefined) clearTimeout(timer)
    })
    status.value = ''
    error.value = null
    checking.value = revision !== null && !!cell
    if (revision === null || !cell) return
    const schedule = (nextAttempt: number) => {
      const delay = POLL_DELAYS_MS[Math.min(nextAttempt - 1, POLL_DELAYS_MS.length - 1)]!
      timer = setTimeout(() => {
        timer = undefined
        void read(nextAttempt)
      }, delay)
    }
    async function read(attempt: number) {
      try {
        const { publication } = await consoleApi<{ publication: { ackStatus: string } }>(
          `/api/v1/cells/${encodeURIComponent(cell)}/publications/${revision}`
        )
        if (stopped) return
        checking.value = false
        error.value = null
        status.value = publication.ackStatus
        if (['PENDING', 'PARTIAL'].includes(status.value)) schedule(attempt + 1)
      } catch (e) {
        if (!stopped) {
          checking.value = false
          error.value = e
        }
      }
    }
    void read(0)
  },
  { immediate: true }
)
</script>

<template>
  <div class="card cfgpub-bar" role="status" :aria-busy="checking || undefined">
    <span v-if="revision === null" class="cfgpub-txt">{{
      t('configPublication.unpublished')
    }}</span>
    <template v-else>
      <span class="cfgpub-txt">{{
        t('configPublication.revision', { revision, state: stateText })
      }}</span>
      <UiErrorInline v-if="error" :error="error" role="status" />
      <div v-if="canCheckAgain" class="pnl-acts">
        <UiButton variant="secondary" size="sm" @click="refreshKey++"
          ><UiIcon name="redo" :size="12" />{{ t('configPublication.checkAgain') }}</UiButton
        >
      </div>
    </template>
  </div>
</template>
<style scoped>
.cfgpub-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 12px;
  padding: 10px 16px;
}
.cfgpub-txt {
  color: var(--t2);
  font-size: 13px;
}
</style>
