<script setup lang="ts">
const props = defineProps<{ cell: string; database: string }>()
const base = computed(
  () =>
    `/api/v1/cells/${encodeURIComponent(props.cell)}/d1/databases/${encodeURIComponent(props.database)}/migrations`
)
const { data, error, refresh } = useLazyAsyncData(
  () => base.value,
  () =>
    consoleApi<{
      applied: { name: string; opId: string; appliedAt: string }[]
      pending: OpInfo[]
      failed: OpInfo[]
    }>(base.value + '/status')
)
const action = useAction()
const file = shallowRef<File | null>(null)
const input = ref<HTMLInputElement | null>(null)
const note = ref('')
async function apply() {
  const sqlFile = file.value
  if (!sqlFile) return
  note.value = ''
  const done = await action.run(async () => {
    if (sqlFile.size > 1024 * 1024) throw new Error('SQL file exceeds 1 MiB')
    const migration = { name: sqlFile.name, sql: await sqlFile.text() }
    const result = await consoleApi<{ status: string; opId?: string }>(base.value, {
      method: 'POST',
      body: { migrations: [migration] },
    })
    if (!result.opId) return 'Already applied'
    const op = await waitForOp(props.cell, result.opId, 12000)
    return op.error ?? op.status
  })
  if (done !== undefined) {
    note.value = done
    if (done === 'DONE' || done === 'Already applied') {
      file.value = null
      if (input.value) input.value.value = ''
    }
  }
  await refresh()
}
</script>

<template>
  <section class="card pnl">
    <header class="pnl-h"
      ><h3 class="pnl-t">Migrations</h3
      ><span class="pnl-sub">Apply a .sql file to this database (max 1 MiB)</span>
      <div class="pnl-acts"
        ><UiButton size="sm" @click="refresh()"
          ><UiIcon name="redo" :size="12" />Refresh</UiButton
        ></div
      ></header
    >
    <form class="pnl-form control-row" @submit.prevent="apply">
      <input
        ref="input"
        type="file"
        accept=".sql,text/plain"
        aria-label="Migration SQL file"
        style="flex: 1"
        @change="file = ($event.target as HTMLInputElement).files?.[0] ?? null"
      />
      <UiButton variant="primary" type="submit" :disabled="!file || action.pending.value"
        >Apply migration</UiButton
      >
    </form>
    <p v-if="note" class="pnl-note" role="status"
      >Last apply · <span class="mono">{{ note }}</span></p
    >
    <UiBanner v-if="error" tone="err" icon="warn" role="alert">{{ error.message }}</UiBanner>
    <table
      v-if="data && (data.applied.length || data.pending.length || data.failed?.length)"
      class="tbl"
      ><thead
        ><tr><th>Migration</th><th>Status</th><th>Detail</th></tr></thead
      ><tbody>
        <tr v-for="op in [...data.pending, ...(data.failed ?? [])]" :key="op.id"
          ><td class="mono">{{ op.id }}</td
          ><td
            ><UiBadge :tone="op.status === 'FAILED' ? 'err' : 'warn'" dot>{{
              op.status
            }}</UiBadge></td
          ><td>{{ op.error }}</td></tr
        >
        <tr v-for="m in data.applied" :key="m.name"
          ><td class="mono">{{ m.name }}</td
          ><td><UiBadge tone="ok" dot>Applied</UiBadge></td
          ><td class="muted">{{ new Date(m.appliedAt).toLocaleString() }}</td></tr
        >
      </tbody></table
    >
    <p v-else-if="data" class="pnl-empty">No migrations applied yet.</p>
  </section>
</template>
