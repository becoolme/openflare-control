<script setup lang="ts">
import { formatDate } from '~/utils/format'
import I18nText from '~/components/I18nText.vue'
import { useI18n } from '~/composables/useI18n'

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
const { t, locale } = useI18n()
const file = shallowRef<File | null>(null)
const input = ref<HTMLInputElement | null>(null)
/**
 * Outcome of the last apply. `kind` drives styling; the visible text is
 * rendered through the catalog so it follows the active locale.
 */
type ApplyNote =
  | { kind: 'applied' }
  | { kind: 'already' }
  | { kind: 'failed'; error: string }
  | { kind: 'unfinished'; status: string; error: string }
const note = ref<ApplyNote | null>(null)
/** True while the plane refuses the apply because another op is pending. */
const waiting = ref(false)
async function apply() {
  const sqlFile = file.value
  if (!sqlFile) return
  note.value = null
  const done = await action.run(async () => {
    if (sqlFile.size > 1024 * 1024) throw new Error(t('d1Migrations.tooLarge'))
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
      if (isD1OpsPending(e)) throw new Error(t('d1Migrations.opsPending'))
      throw e
    } finally {
      waiting.value = false
    }
    if (!result.opId) return { kind: 'already' } satisfies ApplyNote
    const op = await waitForOp(props.cell, result.opId, 12000)
    if (op.status === 'DONE') return { kind: 'applied' } satisfies ApplyNote
    if (op.status === 'FAILED') return { kind: 'failed', error: op.error ?? '' } satisfies ApplyNote
    // waitForOp returns PENDING on timeout: the op may still land, so this
    // is neither a success nor a failure the operator should fix in the SQL.
    return { kind: 'unfinished', status: op.status, error: op.error ?? '' } satisfies ApplyNote
  })
  if (done !== undefined) {
    note.value = done
    if (done.kind === 'applied' || done.kind === 'already') {
      file.value = null
      if (input.value) input.value.value = ''
    }
  }
  await refresh()
}

/** Mono detail shown after "Last apply ·" for the current note. */
const noteText = computed(() => {
  const n = note.value
  if (!n) return ''
  if (n.kind === 'applied') return t('d1Migrations.statusApplied')
  if (n.kind === 'already') return t('d1Migrations.statusAlreadyApplied')
  const prefix = n.kind === 'failed' ? 'FAILED' : n.status // i18n-ignore: op status code
  const head = n.error ? `${prefix}: ${n.error}` : prefix
  return n.kind === 'failed'
    ? t('d1Migrations.failedNote', { status: head })
    : t('d1Migrations.unfinishedNote', { status: head })
})
</script>

<template>
  <section class="card pnl">
    <header class="pnl-h"
      ><h3 class="pnl-t">{{ t('d1Migrations.title') }}</h3
      ><span class="pnl-sub">{{ t('d1Migrations.subtitle') }}</span>
      <div class="pnl-acts"
        ><UiButton size="sm" @click="refresh()"
          ><UiIcon name="redo" :size="12" />{{ t('d1Migrations.refresh') }}</UiButton
        ></div
      ></header
    >
    <form class="pnl-form control-row" @submit.prevent="apply">
      <input
        ref="input"
        type="file"
        accept=".sql,text/plain"
        :aria-label="t('d1Migrations.fileAria')"
        style="flex: 1"
        @change="file = ($event.target as HTMLInputElement).files?.[0] ?? null"
      />
      <UiButton variant="primary" type="submit" :disabled="!file || action.pending.value">{{
        t('d1Migrations.apply')
      }}</UiButton>
    </form>
    <p v-if="waiting" class="pnl-note" role="status">{{ t('d1Migrations.waiting') }}</p>
    <UiBanner v-if="note?.kind === 'failed'" tone="err" icon="warn" role="alert"
      ><I18nText keypath="d1Migrations.lastFailed"
        ><template #note
          ><span class="mono">{{ noteText }}</span></template
        ></I18nText
      ></UiBanner
    >
    <p v-else-if="note" class="pnl-note" role="status"
      ><I18nText v-if="note.kind === 'applied'" keypath="d1Migrations.lastAppliedOk"
        ><template #note
          ><span class="mono">{{ noteText }}</span></template
        ></I18nText
      ><I18nText v-else keypath="d1Migrations.lastApply"
        ><template #note
          ><span class="mono">{{ noteText }}</span></template
        ></I18nText
      ></p
    >
    <UiBanner v-if="error" tone="err" icon="warn" role="alert">{{ error.message }}</UiBanner>
    <UiSkeleton v-else-if="pending && !data" :lines="3" />
    <table
      v-if="data && (data.applied.length || data.pending.length || data.failed?.length)"
      class="tbl"
      ><thead
        ><tr
          ><th>{{ t('d1Migrations.colMigration') }}</th
          ><th>{{ t('d1Migrations.colStatus') }}</th
          ><th>{{ t('d1Migrations.colDetail') }}</th></tr
        ></thead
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
          ><td
            ><UiBadge tone="ok" dot>{{ t('d1Migrations.statusApplied') }}</UiBadge></td
          ><td class="muted">{{ formatDate(m.appliedAt) }}</td></tr
        >
      </tbody></table
    >
    <p v-else-if="data" class="pnl-empty">{{ t('d1Migrations.empty') }}</p>
  </section>
</template>
