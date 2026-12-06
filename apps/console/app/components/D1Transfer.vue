<script setup lang="ts">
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
import { consoleApi, waitForOp } from '~/composables/useConsoleApi'

const props = defineProps<{
  cell: string
  db: { database_id: string; team_id: string; cluster_id: string; name: string }
}>()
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
const downloadNote = ref('')

function parseTables(raw: string): string[] | null {
  const tables = raw
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean)
  if (tables.length === 0) return null
  if (tables.length > 256) throw new Error('at most 256 tables')
  if (new Set(tables).size !== tables.length) throw new Error('duplicate table names')
  for (const t of tables) if (t.length > 256) throw new Error('table names must be 1-256 bytes')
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
      exportError.value = `export ${op.status}${op.error ? `: ${op.error}` : ''}`
      return
    }
    const result = op.result as {
      bytes?: number
      sha256?: string
      tables?: number
      artifactRef?: { opId?: string }
    } | null
    if (!result?.sha256 || !result.bytes || !result.artifactRef?.opId) {
      exportError.value = 'export finished but the outcome is missing its artifact reference'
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
  }
}

async function downloadExport() {
  if (!exportDone.value) return
  exportError.value = ''
  downloadNote.value = ''
  try {
    const minted = await consoleApi<{ path: string }>(
      `${base.value}/exports/${encodeURIComponent(exportDone.value.opId)}/download-url`,
      { method: 'POST', body: {} }
    )
    // The signed URL is served by the plane through the console proxy like
    // every other /api path; the expiring signature is the credential.
    const res = await fetch(minted.path)
    if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`)
    const bytes = new Uint8Array(await res.arrayBuffer())
    if (bytes.byteLength !== exportDone.value.bytes) {
      throw new Error(
        'downloaded byte count does not match the export outcome — refusing torn output'
      )
    }
    // crypto.subtle exists only in secure contexts; a plain-HTTP self-hosted
    // console cannot run the browser-side digest check. Degrade honestly:
    // the plane already verified the digest when the cell uploaded, so the
    // download stays attested — just say what was and was not verified.
    if (crypto.subtle) {
      const digest = await sha256hex(bytes)
      if (digest !== exportDone.value.sha256) {
        throw new Error(
          'downloaded bytes do not match the cell-generated digest — refusing torn output'
        )
      }
    } else {
      downloadNote.value =
        'browser-side sha256 verification unavailable on plain HTTP — byte count verified, plane attestation trusted'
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
    importError.value = 'the script is empty'
    return
  }
  if (importFile.value.size > IMPORT_CAP) {
    importError.value = 'the script exceeds the 256 MiB transfer cap'
    return
  }
  importBusy.value = true
  importPending.value = false
  try {
    const bytes = new Uint8Array(await importFile.value.arrayBuffer())
    // Upload the artifact bytes first — the op payload carries only the
    // digest-checked reference, never the script itself.
    const uploadRes = await fetch(`${base.value}/import-assets`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: bytes,
      credentials: 'same-origin',
    })
    if (!uploadRes.ok) {
      const text = await uploadRes.text()
      throw new Error(`asset upload failed: HTTP ${uploadRes.status} ${text.slice(0, 200)}`)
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
      importError.value = `import ${op.status}${op.error ? `: ${op.error}` : ''} — the database is untouched unless the op reports DONE`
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
  }
}

const fmtBytes = (n: number) => {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`
  return `${(n / 1024 / 1024).toFixed(2)} MiB`
}
</script>

<template>
  <div class="transfer">
    <section class="panel">
      <h3>Export</h3>
      <p class="hint">
        Stream a consistent snapshot of the database as a standard SQLite SQL script — writers keep
        working while the dump is generated. Bytes are verified against the cell-generated sha256
        before the download is offered.
      </p>
      <div class="row">
        <label>
          Mode
          <select v-model="exportMode" :disabled="exportBusy">
            <option value="full">full — schema + data</option>
            <option value="schema">schema only</option>
            <option value="data">data only</option>
          </select>
        </label>
        <label class="grow">
          Tables (optional, comma-separated — empty exports everything)
          <input
            v-model="exportTables"
            type="text"
            placeholder="users, orders"
            :disabled="exportBusy"
          />
        </label>
        <button class="primary" :disabled="exportBusy" @click="runExport">
          {{ exportPending ? 'exporting…' : exportBusy ? 'working…' : 'Run export' }}
        </button>
      </div>
      <p v-if="exportPending" class="pending">
        The export op is still pending — no cell has finished it yet. This page keeps waiting; the
        op continues even if you leave.
      </p>
      <div v-if="exportDone" class="done">
        <p>
          Export finished: {{ fmtBytes(exportDone.bytes) }}, {{ exportDone.tables }} table(s),
          sha256 <code>{{ exportDone.sha256.slice(0, 16) }}…</code>
        </p>
        <button class="primary" @click="downloadExport">Download .sql</button>
        <p v-if="downloadNote" class="pending">{{ downloadNote }}</p>
      </div>
      <p v-if="exportError" class="error">{{ exportError }}</p>
    </section>

    <section class="panel">
      <h3>Import</h3>
      <p class="hint">
        Apply a SQL script in ONE transaction — either every statement lands or the database is
        untouched. Foreign keys are enforced at commit, so dumps with cyclic references load
        cleanly. Bounded by the 256 MiB transfer cap.
      </p>
      <div class="row">
        <input
          type="file"
          accept=".sql,text/sql,application/sql,text/plain"
          :disabled="importBusy"
          @change="pickImportFile"
        />
      </div>
      <div v-if="importFile" class="row">
        <label class="grow">
          Type <strong>{{ props.db.name }}</strong> to confirm importing
          {{ fmtBytes(importFile.size) }} into this database
          <input v-model="importConfirm" type="text" :disabled="importBusy" />
        </label>
        <button class="danger" :disabled="!importReady" @click="runImport">
          {{ importPending ? 'importing…' : importBusy ? 'working…' : 'Run import' }}
        </button>
      </div>
      <p v-if="importPending" class="pending">
        The import op is still pending — the database is unchanged unless the op acks DONE. This
        page keeps waiting; the op continues even if you leave.
      </p>
      <p v-if="importDone" class="done">
        Import finished: {{ importDone.statements }} statement(s),
        {{ importDone.rowsWritten }} row(s) written.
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
  border: 1px solid var(--of-border, #2a2f3a);
  border-radius: 8px;
  padding: 1rem;
}
.hint {
  color: var(--of-muted, #93a0b4);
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
label {
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
  font-size: 0.85rem;
}
input[type='text'],
select {
  background: var(--of-bg, #12151c);
  color: inherit;
  border: 1px solid var(--of-border, #2a2f3a);
  border-radius: 6px;
  padding: 0.4rem 0.6rem;
}
button {
  border-radius: 6px;
  padding: 0.45rem 0.9rem;
  border: 1px solid var(--of-border, #2a2f3a);
  background: var(--of-bg, #12151c);
  color: inherit;
  cursor: pointer;
}
button.primary {
  background: var(--of-accent, #3b82f6);
  border-color: transparent;
  color: #fff;
}
button.danger {
  background: var(--of-danger, #dc2626);
  border-color: transparent;
  color: #fff;
}
button:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.error {
  color: var(--of-danger, #f87171);
  font-size: 0.85rem;
}
.pending {
  color: var(--of-warn, #fbbf24);
  font-size: 0.85rem;
}
.done {
  font-size: 0.9rem;
}
code {
  font-size: 0.8rem;
}
</style>
