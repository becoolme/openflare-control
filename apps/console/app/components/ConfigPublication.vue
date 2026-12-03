<script setup lang="ts">
const props = defineProps<{ cell: string; revision: number | null }>()
const status = ref('')
const error = ref('')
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
    if (revision === null || !cell) return
    async function read(attempt: number) {
      try {
        const { publication } = await consoleApi<{ publication: { ackStatus: string } }>(
          `/api/v1/cells/${encodeURIComponent(cell)}/publications/${revision}`
        )
        if (stopped) return
        status.value = publication.ackStatus
        if (['PENDING', 'PARTIAL'].includes(status.value) && attempt < 15)
          timer = setTimeout(() => void read(attempt + 1), 2000)
      } catch (e) {
        if (!stopped) error.value = e instanceof Error ? e.message : 'Status unavailable'
      }
    }
    void read(0)
  },
  { immediate: true }
)
</script>

<template>
  <div class="card" style="padding: 12px 16px" role="status">
    <span v-if="revision === null">Saved · unpublished</span>
    <template v-else>
      <span>Revision {{ revision }} · {{ error || status.toLowerCase() || 'published' }}</span>
      <UiButton
        v-if="error || ['PENDING', 'PARTIAL'].includes(status)"
        variant="secondary"
        size="sm"
        @click="refreshKey++"
        >Refresh</UiButton
      >
    </template>
  </div>
</template>
