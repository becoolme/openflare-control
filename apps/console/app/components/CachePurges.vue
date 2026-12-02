<script setup lang="ts">
import type { OpInfo } from '~/composables/useConsoleApi'
const props = defineProps<{ cell: string; team: string; worker?: string }>()
const action = useAction()
const mode = ref<'tags' | 'pathPrefix' | 'all'>('tags')
const input = ref('')
const confirming = ref(false)
const busy = ref(false)
const history = ref<
  (OpInfo & { target: { workerId?: string; tags?: string[]; pathPrefix?: string } })[]
>([])
const error = ref('')
const base = computed(
  () =>
    '/api/v1/cells/' +
    encodeURIComponent(props.cell) +
    '/teams/' +
    encodeURIComponent(props.team) +
    '/cache'
)
async function refresh() {
  busy.value = true
  error.value = ''
  try {
    const query = props.worker ? '?workerName=' + encodeURIComponent(props.worker) : ''
    const result = await consoleApi<{ purges: typeof history.value }>(
      base.value + '/purges' + query
    )
    history.value = result.purges
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    busy.value = false
  }
}
async function purge() {
  const body = props.worker
    ? { workerName: props.worker }
    : mode.value === 'all'
      ? { all: true }
      : mode.value === 'tags'
        ? {
            tags: input.value
              .split(',')
              .map((t) => t.trim())
              .filter(Boolean),
          }
        : { pathPrefix: input.value.trim() }
  await action.run(async () => {
    const { opId } = await consoleApi<{ opId: string }>(base.value + '/purge', {
      method: 'POST',
      body,
    })
    confirming.value = false
    await refresh()
    await waitForOp(props.cell, opId, 5000)
  })
  await refresh()
}
watch(mode, () => {
  input.value = ''
  confirming.value = false
})
onMounted(refresh)
</script>
<template>
  <section class="card cache-purge">
    <header
      ><h2 class="h2">Workers Cache</h2
      ><UiButton size="sm" :disabled="busy" @click="refresh">Refresh</UiButton></header
    >
    <div v-if="!worker" class="controls">
      <label
        >Team {{ team }} ·
        <select v-model="mode" :disabled="confirming"
          ><option value="tags">Tags</option
          ><option value="pathPrefix">Path prefix</option
          ><option value="all">All entries</option></select
        ></label
      >
      <input
        v-if="mode !== 'all'"
        v-model="input"
        :disabled="confirming"
        :aria-label="mode"
        :placeholder="mode === 'tags' ? 'static, images' : '/assets/'"
      />
    </div>
    <div class="controls">
      <template v-if="confirming"
        ><span
          >Purge
          {{
            worker ? team + '/' + worker : team + ' · ' + (mode === 'all' ? 'all entries' : input)
          }}?</span
        >
        <UiButton :disabled="action.pending.value" size="sm" @click="purge">Confirm purge</UiButton>
        <UiButton size="sm" @click="confirming = false">Cancel</UiButton></template
      >
      <UiButton
        v-else
        size="sm"
        :disabled="action.pending.value || (!worker && mode !== 'all' && !input.trim())"
        @click="confirming = true"
        >Purge cache</UiButton
      >
    </div>
    <p v-if="error || action.error.value" role="alert">{{ error || action.error.value }}</p>
    <table v-if="history.length" class="tbl"
      ><thead
        ><tr><th>Requested</th><th>Target</th><th>Status</th></tr></thead
      >
      <tbody
        ><tr v-for="op in history" :key="op.id"
          ><td>{{ op.createdAt && new Date(op.createdAt).toLocaleString() }}</td
          ><td>{{
            op.target.workerId ??
            op.target.tags?.join(', ') ??
            op.target.pathPrefix ??
            'All team entries'
          }}</td
          ><td>{{ op.status }} {{ op.error }}</td></tr
        ></tbody
      >
    </table>
  </section>
</template>
<style scoped>
.cache-purge {
  padding: 14px 16px;
}
.cache-purge header,
.controls {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.cache-purge header {
  justify-content: space-between;
}
.controls {
  margin: 10px 0;
}
</style>
