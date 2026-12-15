<script setup lang="ts">
import type { OpInfo } from '~/composables/useConsoleApi'
const props = defineProps<{ cell: string; team: string; worker?: string }>()
const action = useAction()
const mode = ref<'tags' | 'pathPrefix' | 'all'>('tags')
const input = ref('')
const confirming = ref(false)
const busy = ref(false)
const loaded = ref(false)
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
    loaded.value = true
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
  await action.run(
    async () => {
      const { opId } = await consoleApi<{ opId: string }>(base.value + '/purge', {
        method: 'POST',
        body,
      })
      confirming.value = false
      await refresh()
      const op = await waitForOp(props.cell, opId, 5000)
      if (op.status !== 'DONE' && op.status !== 'PENDING') {
        throw new Error(
          op.error
            ? `Cache purge failed: ${op.error}`
            : `Cache purge ${op.status.toLowerCase()} (op ${op.id})`
        )
      }
      return op
    },
    {
      success: (op) =>
        op.status === 'DONE'
          ? 'cache purge complete'
          : `cache purge submitted — waiting for the cell (op ${op.id})`,
    }
  )
  await refresh()
}
watch(mode, () => {
  input.value = ''
  confirming.value = false
})
onMounted(refresh)
</script>
<template>
  <section class="card pnl cache-purge">
    <header class="pnl-h"
      ><h3 class="pnl-t">Workers Cache</h3><span class="pnl-sub">Purge cached responses</span>
      <div class="pnl-acts"
        ><UiButton size="sm" :disabled="busy" @click="refresh"
          ><UiIcon name="redo" :size="12" />Refresh</UiButton
        ></div
      ></header
    >
    <div class="pnl-form control-row">
      <template v-if="!worker">
        <label class="control-field"
          >Team {{ team }}
          <UiSelect v-model="mode" aria-label="Purge mode" :disabled="confirming"
            ><option value="tags">Tags</option><option value="pathPrefix">Path prefix</option
            ><option value="all">All entries</option></UiSelect
          ></label
        >
        <input
          v-if="mode !== 'all'"
          v-model="input"
          :disabled="confirming"
          :aria-label="mode === 'tags' ? 'Cache tags to purge' : 'Path prefix to purge'"
          :placeholder="mode === 'tags' ? 'static, images' : '/assets/'"
        />
      </template>
      <template v-if="confirming"
        ><span class="cp-confirm"
          >Purge
          {{
            worker ? team + '/' + worker : team + ' · ' + (mode === 'all' ? 'all entries' : input)
          }}?</span
        >
        <UiButton variant="primary" class="danger" :disabled="action.pending.value" @click="purge"
          >Confirm purge</UiButton
        >
        <UiButton size="sm" @click="confirming = false">Cancel</UiButton></template
      >
      <UiButton
        v-else
        variant="primary"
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
          ><td
            ><UiBadge
              :tone="op.status === 'DONE' ? 'ok' : op.status === 'FAILED' ? 'err' : 'warn'"
              dot
              >{{ op.status }}</UiBadge
            >
            {{ op.error }}</td
          ></tr
        ></tbody
      >
    </table>
    <p v-else-if="busy && !history.length" role="status" class="pnl-empty">
      Loading purge history…
    </p>
    <p v-else-if="loaded && !error" class="pnl-empty">No purges yet.</p>
  </section>
</template>
<style scoped>
.cp-confirm {
  align-self: center;
  color: var(--t1);
  font-size: 13px;
}
</style>
