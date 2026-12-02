<script setup lang="ts">
import { formatEnvFile, parseEnvFile } from '~/utils/envFile'
definePageMeta({
  nav: 'Workers',
  crumbs: (r) => [{ label: 'workers', to: '/workers' }, { label: decodeURIComponent(String(r.params.name ?? '')), to: `/workers/${encodeURIComponent(String(r.params.name))}?team=${encodeURIComponent(String(r.query.team ?? ''))}` }, { label: 'variables' }],
})
const route = useRoute()
const name = computed(() => String((route.params as { name?: string }).name))
const { detail, pending, refresh } = useWorkerDetail(name)
const { activeCell, cells } = useCellSelection()
const jsonSupported = computed(() => cells.value.find(cell => cell.cellId === activeCell.value)?.capabilities?.jsonBindings === true)
const action = useAction()
const toasts = useToasts()
const { copy } = useCopy()
onMounted(() => void refresh())

const worker = computed(() => detail.value?.worker ?? null)
const varsList = computed(() => detail.value?.vars ?? [])
const secretKeys = computed(() => detail.value?.secretKeys ?? [])

const wpath = () => {
  const w = worker.value!
  return `/api/v1/cells/${encodeURIComponent(activeCell.value)}/teams/${encodeURIComponent(w.teamId)}/workers/${encodeURIComponent(w.name)}`
}

const keyRe = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/
function validKey(key: string) {
  return keyRe.test(key)
}

// The write endpoints already publish the config and return its revision.
const publication = ref<{ cell: string; revision: number | null } | null>(null)
async function writeEnv(path: string, method: 'PUT' | 'DELETE', body?: { value: string }) {
  const cell = activeCell.value
  const result = await consoleApi<{ revision: number | null }>(path, { method, body })
  if (activeCell.value === cell) publication.value = { cell, revision: result.revision }
  return result
}

/* ---------- vars ---------- */
const newVarKey = ref('')
const newVarValue = ref('')
async function addVar() {
  const key = newVarKey.value.trim()
  if (!validKey(key)) {
    toasts.err('Var keys start with a letter or underscore; letters, digits, underscores.')
    return
  }
  const done = await action.run(
    () => writeEnv(`${wpath()}/vars/${encodeURIComponent(key)}`, 'PUT', { value: newVarValue.value }),
    { success: `var ${key} saved` }
  )
  if (done !== undefined) {
    newVarKey.value = ''
    newVarValue.value = ''
    await refresh()
  }
}
async function removeVar(key: string) {
  const done = await action.run(() => writeEnv(`${wpath()}/vars/${encodeURIComponent(key)}`, 'DELETE'), { success: `var ${key} removed` })
  if (done !== undefined) {
    await refresh()
  }
}

async function jsonPublished(revision: number | null) {
  publication.value = { cell: activeCell.value, revision }
  await refresh()
}

/* ---------- secrets ---------- */
const newSecretKey = ref('')
const newSecretValue = ref('')
async function addSecret() {
  const key = newSecretKey.value.trim()
  if (!validKey(key)) {
    toasts.err('Secret keys start with a letter or underscore; letters, digits, underscores.')
    return
  }
  if (!newSecretValue.value) {
    toasts.err('Secret value is empty.')
    return
  }
  const done = await action.run(
    () => writeEnv(`${wpath()}/secrets/${encodeURIComponent(key)}`, 'PUT', { value: newSecretValue.value }),
    { success: `secret ${key} saved` }
  )
  if (done !== undefined) {
    newSecretKey.value = ''
    newSecretValue.value = ''
    await refresh()
  }
}
async function removeSecret(key: string) {
  const done = await action.run(() => writeEnv(`${wpath()}/secrets/${encodeURIComponent(key)}`, 'DELETE'), { success: `secret ${key} removed` })
  if (done !== undefined) {
    await refresh()
  }
}

/* ---------- .env bulk paste ---------- */
const pasteOpen = ref(false)
const pasteText = ref('')
const pasteError = ref<string | null>(null)
const pasteTarget = ref<'vars' | 'secrets'>('vars')

const parsedFile = computed(() => parseEnvFile(pasteText.value))
async function applyPaste() {
  pasteError.value = null
  const { entries, errors } = parsedFile.value
  if (!entries.length || errors.length) return
  const base = wpath()
  const kind = pasteTarget.value
  const failed: string[] = []
  for (const entry of entries) {
    const done = await action.run(() =>
      writeEnv(`${base}/${kind === 'vars' ? 'vars' : 'secrets'}/${encodeURIComponent(entry.key)}`, 'PUT', { value: entry.value })
    )
    if (done === undefined) failed.push(entry.key)
  }
  if (failed.length) {
    pasteError.value = `Failed: ${failed.join(', ')}`
    pasteText.value = formatEnvFile(entries.filter((entry) => failed.includes(entry.key)))
    await refresh()
    return
  }
  pasteOpen.value = false
  pasteText.value = ''
  toasts.ok(`${entries.length} ${kind === 'vars' ? 'vars' : 'secrets'} saved`)
  await refresh()
}

/* ---------- copy as .env ---------- */
async function copyEnv() {
  const text = formatEnvFile(varsList.value)
  if (!text) {
    toasts.err('No vars to copy.')
    return
  }
  await copy(text)
}

const inpStyle = 'padding: 7px 10px; background: var(--s2); border: 1px solid var(--b1); border-radius: 6px; color: inherit; font: inherit; outline: none'
</script>

<template>
  <div v-if="pending && !detail" class="muted" style="padding: 20px 0">Loading…</div>
  <div v-else style="display: flex; flex-direction: column; gap: 16px">

    <ConfigPublication v-if="publication" v-bind="publication" />
    <section class="card" style="padding: 0">
      <div style="padding: 12px 16px; border-bottom: 1px solid var(--b1); display: flex; align-items: center; justify-content: space-between">
        <div><span class="sec-t" style="font-size: 14px">Environment variables</span><span class="mono dim" style="font-size: 12px; margin-left: 8px">{{ varsList.length }}</span><span class="muted" style="font-size: 12px; margin-left: 8px">runtime — per-request env binding</span></div>
        <div style="display: flex; gap: 8px">
          <UiButton variant="secondary" size="sm" :disabled="varsList.length === 0" @click="copyEnv"><UiIcon name="copy" :size="12" />Copy as .env</UiButton>
          <UiButton variant="secondary" size="sm" @click="pasteTarget = 'vars'; pasteText = ''; pasteError = null; pasteOpen = true"><UiIcon name="upload" :size="12" />Paste .env</UiButton>
        </div>
      </div>
      <table class="tbl">
        <tbody>
          <tr v-if="varsList.length === 0"><td class="muted" style="padding: 14px 16px">No vars yet.</td></tr>
          <tr v-for="v in varsList" :key="v.key">
            <td class="mono" style="width: 220px">{{ v.key }}</td>
            <td class="mono sm" style="word-break: break-all">{{ v.value }}</td>
            <td style="text-align: right; width: 80px"><UiButton variant="secondary" size="sm" @click="removeVar(v.key)">Remove</UiButton></td>
          </tr>
          <tr>
            <td><input v-model="newVarKey" placeholder="KEY" :style="inpStyle" style="width: 100%" class="mono" /></td>
            <td><input v-model="newVarValue" placeholder="value" :style="inpStyle" style="width: 100%" class="mono" @keydown.enter="addVar" /></td>
            <td style="text-align: right"><UiButton variant="primary" size="sm" :disabled="action.pending.value" @click="addVar">Add var</UiButton></td>
          </tr>
        </tbody>
      </table>
    </section>

    <WorkerJsonVariables v-if="worker" :path="wpath()" :supported="jsonSupported" :version="worker.activeVersionId" :values="detail?.jsonVars ?? null" @saved="jsonPublished" @reload="refresh" />

    <section class="card" style="padding: 0">
      <div style="padding: 12px 16px; border-bottom: 1px solid var(--b1); display: flex; align-items: center; justify-content: space-between">
        <div><span class="sec-t" style="font-size: 14px">Secrets</span><span class="mono dim" style="font-size: 12px; margin-left: 8px">{{ secretKeys.length }}</span><span class="muted" style="font-size: 12px; margin-left: 8px">write-only — values are never readable back</span></div>
        <UiButton variant="secondary" size="sm" @click="pasteTarget = 'secrets'; pasteText = ''; pasteError = null; pasteOpen = true"><UiIcon name="upload" :size="12" />Paste .env</UiButton>
      </div>
      <table class="tbl">
        <tbody>
          <tr v-if="secretKeys.length === 0"><td class="muted" style="padding: 14px 16px">No secrets yet.</td></tr>
          <tr v-for="k in secretKeys" :key="k">
            <td class="mono" style="width: 220px">{{ k }}</td>
            <td class="mono sm dim">••••••••</td>
            <td style="text-align: right; width: 80px"><UiButton variant="secondary" size="sm" @click="removeSecret(k)">Remove</UiButton></td>
          </tr>
          <tr>
            <td><input v-model="newSecretKey" placeholder="KEY" :style="inpStyle" style="width: 100%" class="mono" /></td>
            <td><input v-model="newSecretValue" type="password" placeholder="secret value" :style="inpStyle" style="width: 100%" class="mono" @keydown.enter="addSecret" /></td>
            <td style="text-align: right"><UiButton variant="primary" size="sm" :disabled="action.pending.value" @click="addSecret">Add secret</UiButton></td>
          </tr>
        </tbody>
      </table>
    </section>

    <!-- .env bulk paste dialog -->
    <Teleport to="body">
      <div v-if="pasteOpen" class="dlg-backdrop" @click.self="pasteOpen = false">
        <div class="dlg" role="dialog" aria-label="Paste .env" style="width: 520px">
          <div style="padding: 16px 18px; border-bottom: 1px solid var(--b1); font-weight: 600">Paste .env into {{ pasteTarget }}</div>
          <div style="padding: 16px 18px; display: flex; flex-direction: column; gap: 12px">
            <textarea
              v-model="pasteText"
              rows="10"
              spellcheck="false"
              class="mono"
              placeholder="KEY=value&#10;OTHER=some value&#10;# comments and blank lines are ignored"
            />
            <div class="muted" style="font-size: 12px">{{ parsedFile.entries.length }} valid entries detected</div>
            <p v-if="parsedFile.errors.length" role="alert">{{ parsedFile.errors.join('; ') }}</p>
            <p v-if="pasteError" style="color: var(--err); font-size: 12.5px; margin: 0">{{ pasteError }}</p>
            <div style="display: flex; justify-content: flex-end; gap: 8px">
              <UiButton variant="secondary" @click="pasteOpen = false">Cancel</UiButton>
              <UiButton variant="primary" :disabled="action.pending.value || !parsedFile.entries.length || parsedFile.errors.length > 0" @click="applyPaste">{{ action.pending.value ? 'Saving…' : 'Save entries' }}</UiButton>
            </div>
          </div>
        </div>
      </div>
    </Teleport>



  </div>
</template>
