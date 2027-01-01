<script setup lang="ts">
import { formatBytes } from '~/utils/format'
/** D1 Transfer: bulk export/import through the control-plane artifact channel.
 *
 *  Honesty constraints the UI is built around:
 *  - both directions are ops on the cell-op ledger: nothing is presented as
 *    finished before the op acks DONE, and a still-PENDING op means "no cell
 *    has executed this yet" — never a partial result.
 *  - export bytes are downloaded through a short-lived signed URL and carry
 *    the cell-generated sha256 in the op result; the download link is only
 *    offered once that outcome exists.
 *  - import applies the whole script in ONE transaction. The confirm copy
 *    says so — a halfway import is never "mostly applied".
 *  - cells without the d1Transfer capability fail closed server-side (409);
 *    the UI surfaces that instead of pretending the feature exists. */
import { consoleApi, stepUpFetch, waitForOp } from '~/composables/useConsoleApi'
import I18nText from '~/components/I18nText.vue'
import { useI18n } from '~/composables/useI18n'

const props = defineProps<{
  cell: string
  db: { database_id: string; team_id: string; cluster_id: string; name: string }
}>()
const { t, plural } = useI18n()
const base = computed(
  () =>
    `/api/v1/cells/${encodeURIComponent(props.cell)}/d1/databases/${encodeURIComponent(props.db.database_id)}`
)

/* ---------- export ---------- */
const exportMode = ref<'full' | 'schema' | 'data'>('full')
const exportTables = ref('')
const exportBusy = ref(false)
const exportError = ref('')
const exportDone = ref<{ bytes: number; sha256: string; tables: number; opId: string } | null>(null)
const exportPending = ref(false)
const downloading = ref(false)
const downloadNote = ref('')

function parseTables(raw: string): string[] | null {
  const tables = raw
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean)
  if (tables.length === 0) return null
  if (tables.length > 256) throw new Error(t('d1Transfer.tooManyTables'))
  if (new Set(tables).size !== tables.length) throw new Error(t('d1Transfer.duplicateTables'))
  for (const name of tables) if (name.length > 256) throw new Error(t('d1Transfer.tableNameLength'))
  return tables
}

async function runExport() {
  exportError.value = ''
  exportDone.value = null
  exportBusy.value = true
  exportPending.value = false
  try {
    const body: Record<string, unknown> = { mode: exportMode.value }
    const tables = parseTables(exportTables.value)
    if (tables) body.tables = tables
    const submitted = await consoleApi<{ opId: string }>(`${base.value}/export`, {
      method: 'POST',
      body,
    })
    exportPending.value = true
    const op = await waitForOp(props.cell, submitted.opId, 5 * 60_000)
    exportPending.value = false
    if (op.status !== 'DONE') {
      exportError.value = t('d1Transfer.exportStatus', { status: opStatus(op) })
      return
    }
    const result = op.result as {
      bytes?: number
      sha256?: string
      tables?: number
      artifactRef?: { opId?: string }
    } | null
    if (!result?.sha256 || !result.bytes || !result.artifactRef?.opId) {
      exportError.value = t('d1Transfer.exportMissingArtifact')
      return
    }
    exportDone.value = {
      bytes: Number(result.bytes),
      sha256: String(result.sha256),
      tables: Number(result.tables ?? 0),
      opId: String(result.artifactRef.opId),
    }
  } catch (e) {
    exportError.value = e instanceof Error ? e.message : String(e)
  } finally {
    exportBusy.value = false
    exportPending.value = false
  }
}

async function downloadExport() {
  if (!exportDone.value || downloading.value) return
  exportError.value = ''
  downloadNote.value = ''
  downloading.value = true
  try {
    const minted = await consoleApi<{ path: string }>(
      `${base.value}/exports/${encodeURIComponent(exportDone.value.opId)}/download-url`,
      { method: 'POST', body: {} }
    )
    // The signed URL is served by the plane through the console proxy like
    // every other /api path; the expiring signature is the credential.
    const res = await fetch(minted.path)
    if (!res.ok) throw new Error(t('d1Transfer.downloadFailed', { status: res.status }))
    const bytes = new Uint8Array(await res.arrayBuffer())
    if (bytes.byteLength !== exportDone.value.bytes) {
      throw new Error(t('d1Transfer.byteCountMismatch'))
    }
    // crypto.subtle exists only in secure contexts; a plain-HTTP self-hosted
    // console cannot run the browser-side digest check. Degrade honestly:
    // the plane already verified the digest when the cell uploaded, so the
    // download stays attested — just say what was and was not verified.
    if (crypto.subtle) {
      const digest = await sha256hex(bytes)
      if (digest !== exportDone.value.sha256) {
        throw new Error(t('d1Transfer.digestMismatch'))
      }
    } else {
      downloadNote.value = t('d1Transfer.noSubtleDownload')
    }
    const blob = new Blob([bytes], { type: 'application/sql' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `${props.db.name}-${exportMode.value}.sql`
    a.click()
    URL.revokeObjectURL(url)
  } catch (e) {
    exportError.value = e instanceof Error ? e.message : String(e)
  } finally {
    downloading.value = false
  }
}

async function sha256hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes.slice().buffer as ArrayBuffer)
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/* ---------- import ---------- */
const importFile = ref<File | null>(null)
const importConfirm = ref('')
const importBusy = ref(false)
const importError = ref('')
const importDone = ref<{ statements: number; rowsWritten: number } | null>(null)
const importPending = ref(false)
const IMPORT_CAP = 256 * 1024 * 1024

function pickImportFile(event: Event) {
  const input = event.target as HTMLInputElement
  importFile.value = input.files?.[0] ?? null
  importDone.value = null
  importError.value = ''
}

const importReady = computed(
  () => importFile.value !== null && importConfirm.value === props.db.name && !importBusy.value
)

async function runImport() {
  if (!importFile.value) return
  importError.value = ''
  importDone.value = null
  if (importFile.value.size === 0) {
    importError.value = t('d1Transfer.scriptEmpty')
    return
  }
  if (importFile.value.size > IMPORT_CAP) {
    importError.value = t('d1Transfer.scriptTooLarge')
    return
  }
  importBusy.value = true
  importPending.value = false
  try {
    const bytes = new Uint8Array(await importFile.value.arrayBuffer())
    // Upload the artifact bytes first — the op payload carries only the
    // digest-checked reference, never the script itself.
    const uploadRes = await stepUpFetch(`${base.value}/import-assets`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: bytes,
      credentials: 'same-origin',
    })
    if (!uploadRes.ok) {
      const text = await uploadRes.text()
      throw new Error(
        t('d1Transfer.assetUploadFailed', { status: uploadRes.status, body: text.slice(0, 200) })
      )
    }
    const asset = (await uploadRes.json()) as { data: { assetId: string } }
    const submitted = await consoleApi<{ opId: string }>(`${base.value}/import`, {
      method: 'POST',
      body: { assetId: asset.data.assetId },
    })
    importPending.value = true
    const op = await waitForOp(props.cell, submitted.opId, 15 * 60_000)
    importPending.value = false
    if (op.status !== 'DONE') {
      importError.value = t('d1Transfer.importStatus', { status: opStatus(op) })
      return
    }
    const result = op.result as { statements?: number; rowsWritten?: number } | null
    importDone.value = {
      statements: Number(result?.statements ?? 0),
      rowsWritten: Number(result?.rowsWritten ?? 0),
    }
    importFile.value = null
    importConfirm.value = ''
  } catch (e) {
    importError.value = e instanceof Error ? e.message : String(e)
  } finally {
    importBusy.value = false
    importPending.value = false
  }
}

/* ---------- CSV import ---------- */
const csvFile = ref<File | null>(null)
const csvTable = ref('')
const csvNullMode = ref<'none' | 'empty' | 'marker'>('none')
const csvNullMarker = ref('\\N')
const csvConfirm = ref('')
const csvBusy = ref(false)
const csvError = ref('')
const csvDone = ref<{
  convertedRows: number
  columns: string[]
  statements: number
  rowsWritten: number
  inputDigestVerified: boolean
} | null>(null)
const csvPending = ref(false)

function pickCsvFile(event: Event) {
  const input = event.target as HTMLInputElement
  csvFile.value = input.files?.[0] ?? null
  csvDone.value = null
  csvError.value = ''
}

const csvTableValid = computed(
  () =>
    csvTable.value.length > 0 && csvTable.value.length <= 256 && !csvTable.value.includes('\u0000')
)

const csvNullValue = computed(() => {
  if (csvNullMode.value === 'empty') return ''
  if (csvNullMode.value === 'marker') return csvNullMarker.value
  return null
})

const csvMarkerValid = computed(
  () =>
    csvNullMode.value !== 'marker' ||
    (csvNullMarker.value.length > 0 && csvNullMarker.value.length <= 128)
)
const csvBlockedReason = computed(() => {
  if (csvFile.value === null) return ''
  if (!csvTableValid.value) return t('d1Transfer.csvNeedTable')
  if (!csvMarkerValid.value) return t('d1Transfer.csvNeedMarker')
  if (csvConfirm.value !== props.db.name)
    return t('d1Transfer.csvNeedConfirm', { name: props.db.name })
  return ''
})

const csvReady = computed(() => {
  if (csvFile.value === null || csvConfirm.value !== props.db.name || csvBusy.value) return false
  return csvTableValid.value && csvMarkerValid.value
})

async function responseFailure(res: Response, prefix: string): Promise<Error> {
  const text = await res.text()
  try {
    const parsed = JSON.parse(text) as { error?: { code?: string; message?: string } }
    if (parsed.error?.code) {
      return new Error(`${prefix}: ${parsed.error.code}: ${parsed.error.message ?? ''}`.trim())
    }
  } catch {
    // Fall through to the bounded raw response below.
  }
  return new Error(`${prefix}: HTTP ${res.status} ${text.slice(0, 240)}`)
}

async function runCsvImport() {
  if (!csvFile.value) return
  csvError.value = ''
  csvDone.value = null
  if (csvFile.value.size === 0) {
    csvError.value = t('d1Transfer.csvEmpty')
    return
  }
  if (csvFile.value.size > IMPORT_CAP) {
    csvError.value = t('d1Transfer.csvTooLarge')
    return
  }
  csvBusy.value = true
  csvPending.value = false
  try {
    const bytes = new Uint8Array(await csvFile.value.arrayBuffer())
    // The plane converts the CSV into an ordinary SQL import artifact. It
    // also attests the exact input bytes it observed; verify that attestation
    // before allowing those bytes anywhere near execution.
    const localDigest = crypto.subtle ? await sha256hex(bytes) : null
    const params = new URLSearchParams({ table: csvTable.value })
    const nullValue = csvNullValue.value
    if (nullValue !== null) params.set('nullValue', nullValue)
    const uploadRes = await stepUpFetch(`${base.value}/import-assets/csv?${params.toString()}`, {
      method: 'POST',
      headers: { 'content-type': 'text/csv; charset=utf-8' },
      body: bytes,
      credentials: 'same-origin',
    })
    if (!uploadRes.ok) throw await responseFailure(uploadRes, t('d1Transfer.csvConversionFailed'))
    const asset = (await uploadRes.json()) as {
      data: {
        assetId: string
        inputSha256: string
        inputBytes: number
        rows: number
        columns: string[]
      }
    }
    if (asset.data.inputBytes !== bytes.byteLength) {
      throw new Error(t('d1Transfer.csvByteMismatch'))
    }
    if (localDigest !== null && asset.data.inputSha256 !== localDigest) {
      throw new Error(t('d1Transfer.csvDigestMismatch'))
    }
    const submitted = await consoleApi<{ opId: string }>(`${base.value}/import`, {
      method: 'POST',
      body: { assetId: asset.data.assetId },
    })
    csvPending.value = true
    const op = await waitForOp(props.cell, submitted.opId, 15 * 60_000)
    csvPending.value = false
    if (op.status !== 'DONE') {
      csvError.value = t('d1Transfer.csvImportStatus', { status: opStatus(op) })
      return
    }
    const result = op.result as { statements?: number; rowsWritten?: number } | null
    csvDone.value = {
      convertedRows: asset.data.rows,
      columns: asset.data.columns,
      statements: Number(result?.statements ?? 0),
      rowsWritten: Number(result?.rowsWritten ?? 0),
      inputDigestVerified: localDigest !== null,
    }
    csvFile.value = null
    csvConfirm.value = ''
  } catch (e) {
    csvError.value = e instanceof Error ? e.message : String(e)
  } finally {
    csvBusy.value = false
    csvPending.value = false
  }
}

/** Op status plus its error, e.g. `FAILED: no such table`. */
const opStatus = (op: { status: string; error?: string | null }) =>
  op.error ? `${op.status}: ${op.error}` : op.status
</script>

<template>
  <div class="transfer">
    <section class="card panel">
      <h3>{{ t('d1Transfer.exportTitle') }}</h3>
      <p class="hint">{{ t('d1Transfer.exportHint') }}</p>
      <div class="row">
        <UiField :label="t('d1Transfer.mode')">
          <select v-model="exportMode" :disabled="exportBusy">
            <option value="full">{{ t('d1Transfer.modeFull') }}</option>
            <option value="schema">{{ t('d1Transfer.modeSchema') }}</option>
            <option value="data">{{ t('d1Transfer.modeData') }}</option>
          </select>
        </UiField>
        <UiField class="grow" :label="t('d1Transfer.tablesLabel')">
          <input
            v-model="exportTables"
            type="text"
            :placeholder="t('d1Transfer.tablesPlaceholder')"
            :disabled="exportBusy"
          />
        </UiField>
        <button class="btn btn-p" :disabled="exportBusy" @click="runExport">
          {{
            exportPending
              ? t('d1Transfer.exporting')
              : exportBusy
                ? t('d1Transfer.working')
                : t('d1Transfer.runExport')
          }}
        </button>
      </div>
      <p v-if="exportPending" class="pending">
        {{ t('d1Transfer.exportPending') }}
      </p>
      <div v-if="exportDone" class="done">
        <p>
          <I18nText
            keypath="d1Transfer.exportDone"
            :params="{
              size: formatBytes(exportDone.bytes),
              tables: plural('d1Transfer.tableCount', exportDone.tables),
            }"
            ><template #sha
              ><code>{{ exportDone.sha256.slice(0, 16) }}…</code></template
            ></I18nText
          >
        </p>
        <button
          class="btn btn-p"
          :disabled="downloading"
          :aria-busy="downloading"
          @click="downloadExport"
          >{{ downloading ? t('d1Transfer.downloading') : t('d1Transfer.downloadSql') }}</button
        >
        <p v-if="downloadNote" class="pending">{{ downloadNote }}</p>
      </div>
      <p v-if="exportError" class="error">{{ exportError }}</p>
    </section>

    <section class="card panel">
      <h3>{{ t('d1Transfer.csvTitle') }}</h3>
      <p class="hint">
        <I18nText keypath="d1Transfer.csvHint"
          ><template #existing
            ><strong>{{ t('d1Transfer.csvHintExisting') }}</strong></template
          ></I18nText
        >
      </p>
      <div class="row">
        <input
          type="file"
          accept=".csv,text/csv,text/plain"
          :aria-label="t('d1Transfer.csvFileAria')"
          :disabled="csvBusy"
          @change="pickCsvFile"
        />
        <UiField :label="t('d1Transfer.targetTable')">
          <input
            v-model="csvTable"
            type="text"
            maxlength="256"
            :placeholder="t('d1Transfer.targetTablePlaceholder')"
            required
            :disabled="csvBusy"
            :aria-invalid="!csvTableValid"
          />
        </UiField>
        <UiField :label="t('d1Transfer.nullHandling')">
          <select v-model="csvNullMode" :disabled="csvBusy">
            <option value="none">{{ t('d1Transfer.nullNone') }}</option>
            <option value="empty">{{ t('d1Transfer.nullEmpty') }}</option>
            <option value="marker">{{ t('d1Transfer.nullMarkerOption') }}</option>
          </select>
        </UiField>
        <UiField v-if="csvNullMode === 'marker'" :label="t('d1Transfer.nullMarker')">
          <input
            v-model="csvNullMarker"
            type="text"
            maxlength="128"
            required
            :disabled="csvBusy"
            :aria-invalid="!csvMarkerValid"
          />
        </UiField>
      </div>
      <p v-if="csvNullMode !== 'none'" class="hint">
        {{ t('d1Transfer.nullHint') }}
      </p>
      <div v-if="csvFile" class="row">
        <UiField class="grow">
          <template #label
            ><I18nText keypath="d1Transfer.csvConfirm" :params="{ size: formatBytes(csvFile.size) }"
              ><template #name
                ><strong>{{ props.db.name }}</strong></template
              ><template #table
                ><strong>{{ csvTable || '…' }}</strong></template
              ></I18nText
            ></template
          >
          <input v-model="csvConfirm" type="text" :disabled="csvBusy" />
        </UiField>
        <button
          class="btn btn-s danger"
          :disabled="!csvReady"
          :aria-describedby="csvBlockedReason ? 'csv-blocked-reason' : undefined"
          @click="runCsvImport"
        >
          {{
            csvPending
              ? t('d1Transfer.importing')
              : csvBusy
                ? t('d1Transfer.converting')
                : t('d1Transfer.csvTitle')
          }}
        </button>
      </div>
      <p v-if="csvFile && csvBlockedReason" id="csv-blocked-reason" class="hint" role="status">
        {{ csvBlockedReason }}
      </p>
      <p v-if="csvPending" class="pending">
        {{ t('d1Transfer.csvPending') }}
      </p>
      <div v-if="csvDone" class="done">
        <p>
          {{
            t('d1Transfer.csvDone', {
              rows: plural('d1Transfer.rowCount', csvDone.convertedRows),
              columns: plural('d1Transfer.columnCount', csvDone.columns.length),
              statements: plural('d1Transfer.statementCount', csvDone.statements),
              written: plural('d1Transfer.rowCount', csvDone.rowsWritten),
            })
          }}
        </p>
        <p v-if="!csvDone.inputDigestVerified" class="pending">
          {{ t('d1Transfer.noSubtleCsv') }}
        </p>
      </div>
      <p v-if="csvError" class="error">{{ csvError }}</p>
    </section>

    <section class="card panel">
      <h3>{{ t('d1Transfer.sqlTitle') }}</h3>
      <p class="hint">{{ t('d1Transfer.sqlHint') }}</p>
      <div class="row">
        <input
          type="file"
          accept=".sql,text/sql,application/sql,text/plain"
          :aria-label="t('d1Transfer.sqlFileAria')"
          :disabled="importBusy"
          @change="pickImportFile"
        />
      </div>
      <div v-if="importFile" class="row">
        <UiField class="grow">
          <template #label
            ><I18nText
              keypath="d1Transfer.sqlConfirm"
              :params="{ size: formatBytes(importFile.size) }"
              ><template #name
                ><strong>{{ props.db.name }}</strong></template
              ></I18nText
            ></template
          >
          <input v-model="importConfirm" type="text" :disabled="importBusy" />
        </UiField>
        <button class="btn btn-s danger" :disabled="!importReady" @click="runImport">
          {{
            importPending
              ? t('d1Transfer.importing')
              : importBusy
                ? t('d1Transfer.working')
                : t('d1Transfer.runImport')
          }}
        </button>
      </div>
      <p v-if="importPending" class="pending">
        {{ t('d1Transfer.sqlPending') }}
      </p>
      <p v-if="importDone" class="done">
        {{
          t('d1Transfer.sqlDone', {
            statements: plural('d1Transfer.statementCount', importDone.statements),
            written: plural('d1Transfer.rowCount', importDone.rowsWritten),
          })
        }}
      </p>
      <p v-if="importError" class="error">{{ importError }}</p>
    </section>
  </div>
</template>

<style scoped>
.transfer {
  display: flex;
  flex-direction: column;
  gap: 1rem;
}
.panel {
  padding: 1rem;
}
.hint {
  color: var(--t3);
  font-size: 0.85rem;
  margin-top: 0;
}
.row {
  display: flex;
  gap: 0.75rem;
  align-items: flex-end;
  margin: 0.5rem 0;
  flex-wrap: wrap;
}
.grow {
  flex: 1;
  min-width: 16rem;
}
.error {
  color: var(--err);
  font-size: 0.85rem;
}
.pending {
  color: var(--warn);
  font-size: 0.85rem;
}
.done {
  font-size: 0.9rem;
}
code {
  font-size: 0.8rem;
}
</style>
