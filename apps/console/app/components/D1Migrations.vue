<script setup lang="ts">
const props = defineProps<{ cell: string; database: string }>()
const base = computed(
  () =>
    `/api/v1/cells/${encodeURIComponent(props.cell)}/d1/databases/${encodeURIComponent(props.database)}/migrations`
)
const { data, pending, error, refresh } = useLazyAsyncData(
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
/** True while the plane refuses the apply because another op is pending. */
const waiting = ref(false)
async function apply() {
  const sqlFile = file.value
  if (!sqlFile) return
  note.value = ''
  const done = await action.run(async () => {
    if (sqlFile.size > 1024 * 1024) throw new Error('SQL file exceeds 1 MiB')
    const migration = { name: sqlFile.name, sql: await sqlFile.text() }
    // The plane refuses MIGRATIONS_APPLY with 409 OF_D1_OPS_PENDING while any
    // op is pending, and the detail page fires a schema query on load, so an
    // early click races it. The refused request enqueued nothing and applying
    // is idempotent per migration name: wait for the database and resubmit.
    let result: { status: string; opId?: string }
    try {
      result = await retryWhileD1OpsPending(
        () =>
          consoleApi<{ status: string; opId?: string }>(base.value, {
            method: 'POST',
            body: { migrations: [migration] },
          }),
        { onWait: () => (waiting.value = true) }
      )
    } catch (e) {
      if (isD1OpsPending(e))
        throw new Error(
          'another operation is still pending on this database — apply again once it finishes'
        )
      throw e
    } finally {
      waiting.value = false
    }
    if (!result.opId) return 'Already applied'
    const op = await waitForOp(props.cell, result.opId, 12000)
    if (op.status === 'DONE') return 'Applied'
    if (op.status === 'FAILED')
      return `FAILED${op.error ? `: ${op.error}` : ''} — fix the SQL and reapply`
    // waitForOp returns PENDING on timeout: the op may still land, so this
    // is neither a success nor a failure the operator should fix in the SQL.
    return `${op.status}${op.error ? `: ${op.error}` : ''} — still not finished; check the database state before reapplying`
  })
  if (done !== undefined) {
    note.value = done
    if (done === 'Applied' || done === 'Already applied') {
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
    <p v-if="waiting" class="pnl-note" role="status"
      >Waiting for a pending operation on this database to finish…</p
    >
    <UiBanner v-if="note.startsWith('FAILED')" tone="err" icon="warn" role="alert"
      >Last apply failed · <span class="mono">{{ note }}</span> Fix the SQL file and reapply the
      migration.</UiBanner
    >
    <p v-else-if="note" class="pnl-note" role="status"
      >Last apply · <span class="mono">{{ note }}</span><template v-if="note === 'Applied'">
        — migration applied successfully.</template
      ></p
    >
    <UiBanner v-if="error" tone="err" icon="warn" role="alert">{{ error.message }}</UiBanner>
    <UiSkeleton v-else-if="pending && !data" :lines="3" />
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
