<script setup lang="ts">
/** Quick row inserts for one D1 table: a generated single-row form and a
 *  multi-row grid with CSV/JSON paste. Writes are parameterized statements
 *  through the same audited query path as the SQL console; client validation
 *  and SQLite errors stay inline so the entered values survive a failure. */
import { useDirtyGuard } from '~/composables/useDirtyGuard'
import { useI18n } from '~/composables/useI18n'
import { sameVersionValue } from '~/utils/versionDiff'
import { createRowKeyer } from '~/utils/rowKeys'
import { followD1Op, newD1SubmissionKey, opFailure, runD1Query } from '../utils/d1'
import type { D1OpResult } from '../utils/d1'
import {
  buildInsertStatements,
  clearInsertValues,
  copyRowsAsSql,
  fieldsFromPastedRows,
  hasDefault,
  initialInsertFields,
  inputKind,
  insertGuardReason,
  isAutoKey,
  parsePastedRows,
  validateInsertRow,
  type D1Column,
  type FieldMode,
  type InsertField,
} from '../utils/d1Insert'

interface ForeignKey {
  table: string
  from: string
  to: string | null
}

const props = defineProps<{
  cell: string
  database: string
  table: string
  columns: D1Column[]
  foreignKeys: ForeignKey[]
  createSql: string | null
  tableType: string | null
  readOnly?: boolean
  snapshot?: boolean
  canWrite?: boolean
}>()
const emit = defineEmits<{ inserted: [rows: number]; viewRows: [] }>()
const { t } = useI18n()
const rowKey = createRowKeyer()

const guard = computed(() =>
  insertGuardReason(
    {
      tableType: props.tableType,
      createSql: props.createSql,
      readOnly: props.readOnly,
      snapshot: props.snapshot,
      canWrite: props.canWrite,
    },
    t
  )
)

const mode = ref<'single' | 'multiple'>('single')
const single = ref<InsertField[]>(initialInsertFields(props.columns))
const grid = ref<InsertField[][]>([])
const singleBaseline = ref<InsertField[]>([])
const gridBaseline = ref<InsertField[][]>([])
function cloneInsertRows(rows: InsertField[][]): InsertField[][] {
  return rows.map((row) => row.map((field) => ({ ...field })))
}
const fieldErrors = ref<Record<string, string>>({})
const gridErrors = ref<Record<string, string>>({})
/** Rows the user edited, even if the edit left every value empty. */
const gridTouched = ref<Record<number, boolean>>({})
const formError = ref<string | null>(null)
const success = ref<string | null>(null)
const busy = ref(false)
/** A statement was accepted but is still running on the cell: shown instead
 *  of an error so the operator does not resend the same rows. */
const pendingNotice = ref<string | null>(null)
/** Per-statement idempotency keys for the in-flight submission intent. They
 *  survive an unknown-outcome exit (so a retry replays instead of
 *  duplicating) and are dropped once every statement is known-terminal. */
const insertKeys = ref<string[]>([])
/** Per-statement sql+params prints the keys were minted for: a key is only
 *  reused when its statement is unchanged, so editing one row cannot turn
 *  an already-committed prefix into duplicate inserts on retry. */
const insertKeyPrints = ref<string[]>([])
interface PendingInsert {
  statements: ReturnType<typeof buildInsertStatements>
  index: number
  committed: number
  opId: string
  expiresAt?: string | null
}
const pendingInsert = ref<PendingInsert | null>(null)
let insertGen = 0
onBeforeUnmount(() => {
  insertGen += 1
})
const expanded = ref<Record<string, boolean>>({})

const GRID_ROWS = 3
const makeGrid = () => Array.from({ length: GRID_ROWS }, () => initialInsertFields(props.columns))
function resetForms() {
  insertGen += 1
  pendingInsert.value = null
  pendingNotice.value = null
  insertKeys.value = []
  insertKeyPrints.value = []
  busy.value = false
  single.value = initialInsertFields(props.columns)
  singleBaseline.value = cloneInsertRows([single.value])[0]!
  grid.value = makeGrid()
  gridBaseline.value = cloneInsertRows(grid.value)
  fieldErrors.value = {}
  gridErrors.value = {}
  gridTouched.value = {}
  formError.value = null
  success.value = null
  expanded.value = {}
}
watch(() => [props.table, props.cell, props.database], resetForms, { immediate: true })

const columnFor = (name: string) => props.columns.find((c) => c.name === name)
const foreignKeyFor = (name: string) => props.foreignKeys.find((fk) => fk.from === name)
const fieldFor = (name: string) =>
  single.value.find((f) => f.column === name) ??
  ({ column: name, mode: 'default', value: '' } satisfies InsertField)
const gridField = (row: number, name: string) =>
  grid.value[row]?.find((f) => f.column === name) ??
  ({ column: name, mode: 'default', value: '' } satisfies InsertField)

function setMode(field: InsertField, next: FieldMode) {
  field.mode = next
  formError.value = null
  success.value = null
  if (next !== 'value') {
    delete fieldErrors.value[field.column]
  }
}

const isNumeric = (column: D1Column) =>
  inputKind(column) === 'integer' || inputKind(column) === 'number'
const inputType = (column: D1Column) => (isNumeric(column) ? 'number' : 'text')
const inputStep = (column: D1Column) => (inputKind(column) === 'integer' ? '1' : 'any')
const inputPlaceholder = (column: D1Column) => {
  const kind = inputKind(column)
  if (kind === 'blob') return t('d1Insert.phBlob')
  if (kind === 'integer') return t('d1Insert.phInteger')
  if (kind === 'number') return t('d1Insert.phNumber')
  return ''
}
const defaultHint = (column: D1Column) => {
  if (isAutoKey(column)) return t('d1Insert.auto')
  return column.dflt_value === null || column.dflt_value === undefined
    ? ''
    : String(column.dflt_value)
}
const fkHint = (name: string) => {
  const fk = foreignKeyFor(name)
  if (!fk) return ''
  return `${fk.table}${fk.to ? `.${fk.to}` : ''}`
}
const canNull = (column: D1Column) => !column.notnull || isAutoKey(column)

function toggleExpanded(column: D1Column) {
  expanded.value = { ...expanded.value, [column.name]: !expanded.value[column.name] }
}

/* ---------- validation ---------- */
function validateSingle() {
  fieldErrors.value = validateInsertRow(props.columns, single.value, t)
  return Object.keys(fieldErrors.value).length === 0
}
/** Rows the user actually touched. Fresh empty grid rows are ignored so three
 *  blank rows do not turn a one-row insert into a NOT NULL failure. */
const gridRowTouched = (row: InsertField[], index: number) =>
  gridTouched.value[index] === true ||
  row.some((f) => {
    if (f.mode === 'null') return true
    if (f.mode !== 'value') return false
    const column = columnFor(f.column)
    if (!column) return false
    return f.value !== ''
  })
const activeGridRows = () => grid.value.filter((row, index) => gridRowTouched(row, index))
const activeCount = computed(
  () => grid.value.filter((row, index) => gridRowTouched(row, index)).length
)
function touchGridRow(index: number) {
  if (gridTouched.value[index]) return
  gridTouched.value = { ...gridTouched.value, [index]: true }
  success.value = null
}

function validateGrid() {
  const errors: Record<string, string> = {}
  grid.value.forEach((row, i) => {
    if (!gridRowTouched(row, i)) return
    for (const [column, message] of Object.entries(validateInsertRow(props.columns, row, t))) {
      errors[`${i}:${column}`] = message
    }
  })
  gridErrors.value = errors
  return Object.keys(errors).length === 0
}

/* ---------- submit ---------- */
type InsertStatements = ReturnType<typeof buildInsertStatements>

function failInsert(op: D1OpResult, committed: number) {
  formError.value = `${opFailure(op, t)} ${
    committed
      ? t(committed === 1 ? 'd1Insert.partialOne' : 'd1Insert.partialMany', { count: committed })
      : t('d1Insert.noneCommitted')
  }`
  if (committed) emit('inserted', committed)
}

async function followPendingInsert(gen: number) {
  const pending = pendingInsert.value
  if (!pending) return
  const latest = await followD1Op(props.cell, pending.opId, {
    isAborted: () => gen !== insertGen,
    expiresAt: pending.expiresAt ?? null,
  })
  if (latest === null || gen !== insertGen) return
  if (latest.status === 'DONE') {
    const committed = pending.committed + pending.statements[pending.index]!.rows
    pendingInsert.value = null
    pendingNotice.value = null
    await runStatements(pending.statements, pending.index + 1, committed, gen)
    return
  }
  if (latest.status === 'PENDING') {
    // Follow bound passed with the ack still missing: keep the submitted
    // state (and busy) rather than inviting a duplicate resend.
    pendingNotice.value = t('d1Insert.stillRunning', { op: pending.opId })
    return
  }
  const committed = pending.committed
  pendingInsert.value = null
  pendingNotice.value = null
  insertKeys.value = []
  insertKeyPrints.value = []
  busy.value = false
  failInsert(latest, committed)
}

async function runStatements(
  statements: InsertStatements,
  startIndex: number,
  committedStart: number,
  gen: number
) {
  let committed = committedStart
  for (let i = startIndex; i < statements.length; i++) {
    const statement = statements[i]!
    const op = await runD1Query(props.cell, props.database, statement.sql, {
      params: statement.params,
      idempotencyKey: insertKeys.value[i],
    })
    if (gen !== insertGen) return
    if (op.status === 'DONE') {
      committed += statement.rows
      continue
    }
    if (op.id && (op.status === 'PENDING' || op.outcomeUnknown)) {
      // Accepted but not finished: never report this as "no rows
      // committed". Follow it in the background and resume the remaining
      // statements when it lands; busy stays set so no resend is possible.
      pendingInsert.value = {
        statements,
        index: i,
        committed,
        opId: op.id,
        expiresAt: op.expiresAt ?? null,
      }
      pendingNotice.value = op.outcomeUnknown
        ? opFailure(op, t)
        : t('d1Insert.stillRunningRemaining', { op: op.id })
      void followPendingInsert(gen)
      return
    }
    if (!op.id) {
      // The submit itself failed without an op id: the plane may still
      // have accepted it. Keep the keys (tied to these exact statements)
      // so pressing Insert again replays instead of duplicating, and say
      // so instead of claiming nothing was committed.
      busy.value = false
      formError.value = `${opFailure(op, t)} ${
        committed
          ? t(committed === 1 ? 'd1Insert.unknownOutcomeOne' : 'd1Insert.unknownOutcomeMany', {
              count: committed,
            })
          : t('d1Insert.unknownOutcome')
      }`
      if (committed) emit('inserted', committed)
      return
    }
    // Terminal FAILED/EXPIRED op: known-finished, next submit is a new intent.
    insertKeys.value = []
    insertKeyPrints.value = []
    busy.value = false
    failInsert(op, committed)
    return
  }
  if (gen !== insertGen) return
  busy.value = false
  insertKeys.value = []
  insertKeyPrints.value = []
  success.value = t(committed === 1 ? 'd1Insert.insertedOne' : 'd1Insert.insertedMany', {
    count: committed,
  })
  emit('inserted', committed)
  single.value = clearInsertValues(single.value)
  grid.value = grid.value.map(clearInsertValues)
  singleBaseline.value = cloneInsertRows([single.value])[0]!
  gridBaseline.value = cloneInsertRows(grid.value)
  gridTouched.value = {}
  fieldErrors.value = {}
  gridErrors.value = {}
}

async function insertRows(rows: InsertField[][]) {
  formError.value = null
  success.value = null
  pendingNotice.value = null
  busy.value = true
  const gen = ++insertGen
  try {
    const statements = buildInsertStatements(props.table, props.columns, rows, undefined, t)
    const prints = statements.map((s) => JSON.stringify([s.sql, s.params]))
    insertKeys.value = statements.map((_, i) =>
      insertKeyPrints.value[i] === prints[i] && insertKeys.value[i]
        ? insertKeys.value[i]!
        : newD1SubmissionKey()
    )
    insertKeyPrints.value = prints
    await runStatements(statements, 0, 0, gen)
  } catch (e) {
    if (gen !== insertGen) return
    busy.value = false
    formError.value = e instanceof Error ? e.message : String(e)
  }
}

function submitSingle() {
  if (busy.value || !validateSingle()) return
  void insertRows([single.value])
}

function submitGrid() {
  if (busy.value || !validateGrid()) return
  const rows = activeGridRows()
  if (rows.length === 0) {
    formError.value = t('d1Insert.enterRow')
    return
  }
  void insertRows(rows)
}

function addGridRow() {
  grid.value = [...grid.value, initialInsertFields(props.columns)]
}
function removeGridRow(index: number) {
  if (grid.value.length <= 1) return
  grid.value = grid.value.filter((_, i) => i !== index)
  gridTouched.value = {}
  gridErrors.value = {}
}

/* ---------- copy as SQL ---------- */
const manualSql = ref('')
const clipboardError = () => t('d1Insert.copyFailed')
async function copySql() {
  formError.value = null
  manualSql.value = ''
  const rows = mode.value === 'single' ? [single.value] : activeGridRows()
  if (rows.length === 0) {
    formError.value = t('d1Insert.enterRow')
    return
  }
  const valid = mode.value === 'single' ? validateSingle() : validateGrid()
  if (!valid) return
  const sql = copyRowsAsSql(props.table, props.columns, rows, t)
  try {
    await navigator.clipboard.writeText(sql)
    useToasts().ok(t('d1Insert.sqlCopied'))
  } catch {
    // Any writeText rejection (denied, unavailable, plain HTTP) is a
    // clipboard failure: show the exact SQL so it can be copied manually.
    manualSql.value = sql
    formError.value = clipboardError()
  }
}

/* ---------- paste CSV / JSON ---------- */
const pasteOpen = ref(false)
const pasteText = ref('')
const pasteError = ref('')
const pasteRows = ref<InsertField[][] | null>(null)
function openPaste() {
  pasteOpen.value = true
  pasteText.value = ''
  pasteError.value = ''
  pasteRows.value = null
}
function readPaste() {
  pasteError.value = ''
  pasteRows.value = null
  if (!pasteText.value.trim()) return
  try {
    const parsed = parsePastedRows(pasteText.value, t)
    if (parsed.rows.length === 0) throw new Error(t('d1Insert.pasteNoRows'))
    pasteRows.value = fieldsFromPastedRows(props.columns, parsed, t)
  } catch (e) {
    pasteError.value = e instanceof Error ? e.message : String(e)
  }
}
watch(pasteText, readPaste)
function applyPaste() {
  if (!pasteRows.value || pasteRows.value.length === 0) return
  grid.value = pasteRows.value
  gridTouched.value = Object.fromEntries(pasteRows.value.map((_, i) => [i, true]))
  mode.value = 'multiple'
  formError.value = null
  success.value = null
  pasteOpen.value = false
}
const insertDirty = computed(
  () =>
    !sameVersionValue(single.value, singleBaseline.value) ||
    !sameVersionValue(grid.value, gridBaseline.value) ||
    (pasteOpen.value && pasteText.value !== '')
)
useDirtyGuard(insertDirty)

const pasteCell = (row: InsertField[], column: D1Column) => {
  const field = row.find((f) => f.column === column.name)
  if (!field || field.mode === 'default') return ''
  if (field.mode === 'null') return 'NULL'
  return field.value
}
</script>

<template>
  <div v-if="guard" class="d1i-guard" role="note">{{ guard }}</div>
  <div v-else class="d1i">
    <div class="d1i-bar">
      <UiSegmented :aria-label="t('d1Insert.modeAria')">
        <UiSegment :pressed="mode === 'single'" :disabled="busy" @click="mode = 'single'">{{
          t('d1Insert.singleRow')
        }}</UiSegment>
        <UiSegment :pressed="mode === 'multiple'" :disabled="busy" @click="mode = 'multiple'">{{
          t('d1Insert.multipleRows')
        }}</UiSegment>
      </UiSegmented>
      <div style="flex: 1"></div>
      <UiButton variant="secondary" size="sm" :disabled="busy" @click="openPaste">{{
        t('d1Insert.pasteCsvJson')
      }}</UiButton>
      <UiButton variant="secondary" size="sm" @click="copySql">{{
        t('d1Insert.copyAsSql')
      }}</UiButton>
    </div>

    <div v-if="success" class="d1i-ok" role="status">
      {{ success }}
      <button type="button" class="lnk" @click="emit('viewRows')">{{
        t('d1Insert.viewRows')
      }}</button>
    </div>
    <div v-if="pendingNotice" class="muted d1i-note" role="status">{{ pendingNotice }}</div>
    <div v-if="formError" class="d1i-err" role="alert">{{ formError }}</div>
    <label v-if="manualSql" class="control-field"
      >{{ t('d1Insert.manualSqlLabel') }}
      <textarea
        :value="manualSql"
        class="inp mono"
        rows="6"
        readonly
        :aria-label="t('d1Insert.manualSqlAria')"
        @focus="($event.target as HTMLTextAreaElement).select()"
      />
    </label>

    <!-- single row -->
    <form v-if="mode === 'single'" class="d1i-form" @submit.prevent="submitSingle">
      <div v-if="columns.length === 0" class="muted d1i-empty">
        {{ t('d1Insert.noColumns') }}
      </div>
      <div
        v-for="column in columns"
        :key="column.cid"
        class="d1i-field"
        :class="{ 'is-bad': fieldErrors[column.name] }"
      >
        <div class="d1i-field-h">
          <label class="mono d1i-label" :for="`d1i-${column.cid}`">{{ column.name }}</label>
          <span class="d1i-chips">
            <span class="d1i-chip mono">{{ column.type || t('d1Insert.noType') }}</span>
            <!-- i18n-ignore: SQL constraint keyword -->
            <span v-if="column.notnull" class="d1i-chip">NOT NULL</span>
            <span v-if="column.pk" class="d1i-chip">PK</span>
            <span v-if="hasDefault(column)" class="d1i-chip"
              >DEFAULT {{ defaultHint(column) }}</span
            >
            <span v-if="fkHint(column.name)" class="d1i-chip mono"
              >→ {{ fkHint(column.name) }}</span
            >
          </span>
        </div>
        <div class="d1i-field-c">
          <template v-if="fieldFor(column.name).mode === 'value'">
            <textarea
              v-if="inputKind(column) === 'text' && expanded[column.name]"
              :id="`d1i-${column.cid}`"
              v-model="fieldFor(column.name).value"
              class="inp mono d1i-input"
              rows="3"
              :disabled="busy"
              :placeholder="inputPlaceholder(column)"
            ></textarea>
            <input
              v-else
              :id="`d1i-${column.cid}`"
              v-model="fieldFor(column.name).value"
              class="inp mono d1i-input"
              :type="inputType(column)"
              :step="inputStep(column)"
              :inputmode="isNumeric(column) ? 'numeric' : undefined"
              :disabled="busy"
              :placeholder="inputPlaceholder(column)"
            />
            <UiIconButton
              v-if="inputKind(column) === 'text'"
              icon="chev"
              :size="12"
              :label="
                t(expanded[column.name] ? 'd1Insert.collapseAria' : 'd1Insert.expandAria', {
                  column: column.name,
                })
              "
              class="d1i-expand"
              :disabled="busy"
              @click="toggleExpanded(column)"
            />
          </template>
          <span v-else class="muted d1i-state">{{
            fieldFor(column.name).mode === 'null' ? 'NULL' : t('d1Insert.defaultFromSchema')
          }}</span>
          <div
            class="d1i-modes"
            role="group"
            :aria-label="t('d1Insert.inputStateAria', { column: column.name })"
          >
            <button
              type="button"
              class="d1i-mode"
              :class="{ on: fieldFor(column.name).mode === 'value' }"
              :aria-pressed="fieldFor(column.name).mode === 'value'"
              :aria-label="t('d1Insert.valueAria', { column: column.name })"
              :disabled="busy"
              @click="setMode(fieldFor(column.name), 'value')"
              >{{ t('d1Insert.value') }}</button
            >
            <button
              type="button"
              class="d1i-mode"
              :class="{ on: fieldFor(column.name).mode === 'null' }"
              :aria-pressed="fieldFor(column.name).mode === 'null'"
              :disabled="busy || !canNull(column)"
              :title="canNull(column) ? t('d1Insert.insertNull') : t('d1Insert.columnNotNull')"
              :aria-label="`${column.name} NULL`"
              @click="setMode(fieldFor(column.name), 'null')"
              >NULL</button
            >
            <button
              type="button"
              class="d1i-mode"
              :class="{ on: fieldFor(column.name).mode === 'default' }"
              :aria-pressed="fieldFor(column.name).mode === 'default'"
              :aria-label="t('d1Insert.defaultAria', { column: column.name })"
              :disabled="busy"
              @click="setMode(fieldFor(column.name), 'default')"
              >{{ t('d1Insert.default') }}</button
            >
          </div>
        </div>
        <div v-if="fieldErrors[column.name]" class="d1i-field-err" role="alert">
          {{ fieldErrors[column.name] }}
        </div>
      </div>
      <div class="d1i-acts">
        <UiButton variant="primary" size="sm" type="submit" :loading="busy">{{
          t('d1Insert.insert')
        }}</UiButton>
        <UiButton variant="secondary" size="sm" :disabled="busy" @click="submitSingle">{{
          t('d1Insert.insertAddAnother')
        }}</UiButton>
        <span class="muted d1i-note">{{ t('d1Insert.singleNote') }}</span>
      </div>
    </form>

    <!-- multiple rows -->
    <div v-else class="d1i-multi">
      <div class="d1i-scroll">
        <table class="tbl d1i-grid">
          <thead>
            <tr>
              <th class="d1i-rownum">#</th>
              <th v-for="column in columns" :key="column.cid" class="mono">
                {{ column.name }}
                <!-- i18n-ignore: SQL constraint keyword -->
                <span v-if="column.notnull" class="d1i-req" title="NOT NULL">*</span>
              </th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(row, ri) in grid" :key="rowKey(row)">
              <td class="dim d1i-rownum">{{ ri + 1 }}</td>
              <td v-for="column in columns" :key="column.cid" class="d1i-gcell">
                <div class="d1i-gc">
                  <select
                    v-model="gridField(ri, column.name).mode"
                    class="d1i-gmode"
                    :aria-label="t('d1Insert.gridStateAria', { row: ri + 1, column: column.name })"
                    :disabled="busy"
                    @change="touchGridRow(ri)"
                  >
                    <option value="value">{{ t('d1Insert.modeValue') }}</option>
                    <option value="null" :disabled="!canNull(column)">NULL</option>
                    <option value="default">{{ t('d1Insert.modeDefault') }}</option>
                  </select>
                  <input
                    v-if="gridField(ri, column.name).mode === 'value'"
                    v-model="gridField(ri, column.name).value"
                    class="inp mono d1i-ginput"
                    :type="inputType(column)"
                    :step="inputStep(column)"
                    :inputmode="isNumeric(column) ? 'numeric' : undefined"
                    :placeholder="inputPlaceholder(column)"
                    :aria-label="t('d1Insert.gridValueAria', { row: ri + 1, column: column.name })"
                    :disabled="busy"
                    @input="touchGridRow(ri)"
                  />
                  <span v-else class="muted d1i-gstate">{{
                    gridField(ri, column.name).mode === 'null' ? 'NULL' : t('d1Insert.modeDefault')
                  }}</span>
                </div>
                <div v-if="gridErrors[`${ri}:${column.name}`]" class="d1i-field-err" role="alert">
                  {{ gridErrors[`${ri}:${column.name}`] }}
                </div>
              </td>
              <td>
                <UiIconButton
                  icon="trash"
                  :size="12"
                  :label="t('d1Insert.removeRow', { row: ri + 1 })"
                  :disabled="busy || grid.length <= 1"
                  @click="removeGridRow(ri)"
                />
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <div class="d1i-acts">
        <UiButton variant="secondary" size="sm" :disabled="busy" @click="addGridRow">{{
          t('d1Insert.addRow')
        }}</UiButton>
        <UiButton
          variant="primary"
          size="sm"
          :loading="busy"
          :disabled="activeCount === 0"
          @click="submitGrid"
          >{{
            t(activeCount === 1 ? 'd1Insert.insertRowsOne' : 'd1Insert.insertRowsMany', {
              count: activeCount,
            })
          }}</UiButton
        >
        <span class="muted d1i-note">{{ t('d1Insert.multiNote') }}</span>
      </div>
    </div>

    <UiDialog
      :open="pasteOpen"
      :label="t('d1Insert.pasteRows')"
      width="640px"
      @close="pasteOpen = false"
    >
      <template #title>{{ t('d1Insert.pasteTitle') }}</template>
      <div class="dlg-body">
        <p class="muted d1i-paste-h">
          {{ t('d1Insert.pasteHint') }}
        </p>
        <textarea
          v-model="pasteText"
          class="inp mono"
          rows="8"
          spellcheck="false"
          :aria-label="t('d1Insert.pasteAria')"
          placeholder="name,email&#10;ada,ada@example.com"
        ></textarea>
        <div v-if="pasteError" class="d1i-err" role="alert">{{ pasteError }}</div>
        <div v-if="pasteRows" class="d1i-preview" :aria-label="t('d1Insert.previewAria')">
          <div class="d1i-preview-h">
            {{
              t(pasteRows.length === 1 ? 'd1Insert.previewOne' : 'd1Insert.previewMany', {
                count: pasteRows.length,
              })
            }}
          </div>
          <div class="d1i-scroll">
            <table class="tbl">
              <thead>
                <tr>
                  <th v-for="column in columns" :key="column.cid" class="mono">{{
                    column.name
                  }}</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="(row, ri) in pasteRows.slice(0, 5)" :key="ri">
                  <td v-for="column in columns" :key="column.cid" class="mono sm">
                    {{ pasteCell(row, column) }}
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
          <div v-if="pasteRows.length > 5" class="muted d1i-note">
            {{ t('d1Insert.previewMore', { count: pasteRows.length - 5 }) }}
          </div>
        </div>
        <div class="dlg-acts">
          <UiButton variant="secondary" @click="pasteOpen = false">{{
            t('d1Insert.cancel')
          }}</UiButton>
          <UiButton variant="primary" :disabled="!pasteRows" @click="applyPaste">{{
            t(pasteRows?.length === 1 ? 'd1Insert.useRowsOne' : 'd1Insert.useRowsMany', {
              count: pasteRows?.length ?? 0,
            })
          }}</UiButton>
        </div>
      </div>
    </UiDialog>
  </div>
</template>

<style scoped>
.d1i {
  padding: 14px;
  min-width: 0;
}
.d1i-guard {
  padding: 14px;
  font-size: 12.5px;
  color: var(--t2);
}
.d1i-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  padding-bottom: 12px;
  border-bottom: 1px solid var(--b1);
}
.d1i-form {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding-top: 12px;
}
.d1i-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding-bottom: 10px;
  border-bottom: 1px solid var(--b1);
}
.d1i-field:last-of-type {
  border-bottom: 0;
}
.d1i-field.is-bad .d1i-input {
  border-color: var(--err);
}
.d1i-field-h {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.d1i-label {
  font-size: 12.5px;
  font-weight: 600;
}
.d1i-chips {
  display: flex;
  gap: 4px;
  flex-wrap: wrap;
}
.d1i-chip {
  padding: 1px 5px;
  border-radius: 4px;
  border: 1px solid var(--b1);
  color: var(--t3);
  font-size: 10.5px;
  line-height: 16px;
}
.d1i-field-c {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.d1i-input {
  flex: 1 1 auto;
  min-width: 0;
}
.d1i-expand {
  flex: none;
}
.d1i-state {
  flex: 1 1 auto;
  font-size: 12.5px;
  padding: 7px 0;
}
.d1i-modes {
  display: inline-flex;
  flex: none;
  border: 1px solid var(--b1);
  border-radius: 6px;
  overflow: hidden;
}
.d1i-mode {
  padding: 4px 7px;
  border: 0;
  border-left: 1px solid var(--b1);
  background: none;
  color: var(--t3);
  font-size: 11px;
  cursor: pointer;
}
.d1i-mode:first-child {
  border-left: 0;
}
.d1i-mode:hover:not(:disabled) {
  background: var(--s2);
  color: var(--t1);
}
.d1i-mode.on {
  background: var(--s3);
  color: var(--t1);
}
.d1i-mode:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.d1i-field-err {
  font-size: 11.5px;
  color: var(--err);
}
.d1i-acts {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  padding-top: 4px;
}
.d1i-note {
  font-size: 11.5px;
}
.d1i-err {
  color: var(--err);
  font-size: 12.5px;
  padding: 8px 0;
  white-space: pre-wrap;
}
.d1i-ok {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 0;
  font-size: 12.5px;
  color: var(--ok, var(--t1));
}
.d1i-empty {
  font-size: 13px;
}
.d1i-scroll {
  overflow-x: auto;
}
.d1i-grid {
  min-width: 100%;
}
.d1i-grid th,
.d1i-grid td {
  vertical-align: top;
}
.d1i-rownum {
  width: 28px;
  text-align: right;
}
.d1i-req {
  color: var(--err);
}
.d1i-gcell {
  min-width: 150px;
}
.d1i-gc {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.d1i-gmode {
  height: 22px;
  padding: 0 4px;
  border: 1px solid var(--b1);
  border-radius: 4px;
  background: var(--s1);
  color: var(--t2);
  font-size: 10.5px;
}
.d1i-ginput {
  height: 26px;
  font-size: 11.5px;
}
.d1i-gstate {
  font-size: 11.5px;
  padding: 6px 0;
}
.d1i-paste-h {
  margin: 0;
  font-size: 12px;
}
.d1i-preview {
  border: 1px solid var(--b1);
  border-radius: 6px;
  overflow: hidden;
}
.d1i-preview-h {
  padding: 7px 10px;
  border-bottom: 1px solid var(--b1);
  font-size: 12px;
  color: var(--t2);
}
</style>
