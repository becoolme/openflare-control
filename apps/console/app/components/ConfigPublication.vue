<script setup lang="ts">
const props = defineProps<{ cell: string; revision: number | null }>()
const status = ref('')
const error = ref('')
const checking = ref(false)
const refreshKey = ref(0)
watch(
  () => [props.cell, props.revision, refreshKey.value] as const,
  ([cell, revision], _, onCleanup) => {
    let stopped = false
    let timer: ReturnType<typeof setTimeout>
    onCleanup(() => {
      stopped = true
      clearTimeout(timer)
    })
    status.value = ''
    error.value = ''
    checking.value = revision !== null && !!cell
    if (revision === null || !cell) return
    async function read(attempt: number) {
      try {
        const { publication } = await consoleApi<{ publication: { ackStatus: string } }>(
          `/api/v1/cells/${encodeURIComponent(cell)}/publications/${revision}`
        )
        if (stopped) return
        checking.value = false
        status.value = publication.ackStatus
        if (['PENDING', 'PARTIAL'].includes(status.value) && attempt < 15)
          timer = setTimeout(() => void read(attempt + 1), 2000)
      } catch (e) {
        if (!stopped) {
          checking.value = false
          error.value = e instanceof Error ? e.message : 'Status unavailable'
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
    <span v-if="revision === null" class="cfgpub-txt">Saved · unpublished</span>
    <template v-else>
      <span class="cfgpub-txt"
        >Revision {{ revision }} ·
        {{
          error || (checking ? 'Checking publication…' : status.toLowerCase() || 'unknown')
        }}</span
      >
      <div v-if="error || ['PENDING', 'PARTIAL'].includes(status)" class="pnl-acts">
        <UiButton variant="secondary" size="sm" @click="refreshKey++"
          ><UiIcon name="redo" :size="12" />Refresh</UiButton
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
