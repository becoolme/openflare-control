<script setup lang="ts">
/**
 * Variables tab: runtime vars + write-only secrets. Bulk paste accepts
 * .env-formatted text; copy exports the current vars in .env format.
 * Every mutation offers a one-click redeploy, which re-deploys the active
 * version's bundle by content reference — the new version inherits the
 * worker's current vars rows (plane-side inheritance), so the edited values
 * become live without re-uploading source.
 */
definePageMeta({
  nav: 'Workers',
  crumbs: () => [{ label: 'workers', to: '/workers' }, { label: 'variables' }],
})
const route = useRoute()
const name = computed(() => String((route.params as { name?: string }).name))
const { detail, pending, refresh } = useWorkerDetail(name)
const { activeCell } = useCellSelection()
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

/* ---------- redeploy prompt: shown after any mutation, one-click deploy ---------- */
const redeployOpen = ref(false)
const redeployError = ref<string | null>(null)
function offerRedeploy() {
  redeployError.value = null
  redeployOpen.value = true
}
async function redeployNow() {
  redeployError.value = null
  const w = worker.value
  if (!w || !activeCell.value) return
  const activeVersion = (detail.value?.versions ?? []).find(
    (v) => v.versionId === w.activeVersionId
  )
  if (!activeVersion?.bundleSha256) {
    redeployError.value = 'No deployable version found — deploy source first.'
    return
  }
  const done = await action.run(
    () =>
      consoleApi(`${wpath()}/deploy`, {
        method: 'POST',
        body: {
          versionId: `v-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 8)}`,
          bundleSha256: activeVersion.bundleSha256,
          mainModule: w.entrypoint || 'main.js',
          activate: true,
          publish: true,
        },
      }),
    { success: `redeployed ${w.name} — vars are live` }
  )
  if (done !== undefined) {
    redeployOpen.value = false
    await refresh()
  } else {
    redeployError.value = action.error.value ?? 'Redeploy failed.'
  }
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
    () => consoleApi(`${wpath()}/vars/${encodeURIComponent(key)}`, { method: 'PUT', body: { value: newVarValue.value } }),
    { success: `var ${key} saved` }
  )
  if (done !== undefined) {
    newVarKey.value = ''
    newVarValue.value = ''
    await refresh()
    offerRedeploy()
  }
}
async function removeVar(key: string) {
  const done = await action.run(() => consoleApi(`${wpath()}/vars/${encodeURIComponent(key)}`, { method: 'DELETE' }), { success: `var ${key} removed` })
  if (done !== undefined) {
    await refresh()
    offerRedeploy()
  }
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
    () => consoleApi(`${wpath()}/secrets/${encodeURIComponent(key)}`, { method: 'PUT', body: { value: newSecretValue.value } }),
    { success: `secret ${key} saved` }
  )
  if (done !== undefined) {
    newSecretKey.value = ''
    newSecretValue.value = ''
    await refresh()
    offerRedeploy()
  }
}
async function removeSecret(key: string) {
  const done = await action.run(() => consoleApi(`${wpath()}/secrets/${encodeURIComponent(key)}`, { method: 'DELETE' }), { success: `secret ${key} removed` })
  if (done !== undefined) {
    await refresh()
    offerRedeploy()
  }
}

/* ---------- .env bulk paste ---------- */
const pasteOpen = ref(false)
const pasteText = ref('')
const pasteError = ref<string | null>(null)
const pasteTarget = ref<'vars' | 'secrets'>('vars')

/** Parse .env text: KEY=value lines, ignores blanks/# comments, strips
 *  optional `export ` prefix and surrounding quotes. */
function parseEnvText(text: string): Array<{ key: string; value: string }> {
  const out: Array<{ key: string; value: string }> = []
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const stripped = line.startsWith('export ') ? line.slice(7).trim() : line
    const eq = stripped.indexOf('=')
    if (eq < 1) continue
    const key = stripped.slice(0, eq).trim()
    let value = stripped.slice(eq + 1).trim()
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1)
    }
    if (validKey(key)) out.push({ key, value })
  }
  return out
}

async function applyPaste() {
  pasteError.value = null
  const entries = parseEnvText(pasteText.value)
  if (entries.length === 0) {
    pasteError.value = 'No valid KEY=value lines found.'
    return
  }
  const kind = pasteTarget.value
  let failed = 0
  for (const entry of entries) {
    const done = await action.run(() =>
      consoleApi(`${wpath()}/${kind === 'vars' ? 'vars' : 'secrets'}/${encodeURIComponent(entry.key)}`, {
        method: 'PUT',
        body: { value: entry.value },
      })
    )
    if (done === undefined) failed += 1
  }
  if (failed > 0) {
    pasteError.value = `${failed} of ${entries.length} entries failed — check keys and retry.`
    await refresh()
    return
  }
  pasteOpen.value = false
  pasteText.value = ''
  toasts.ok(`${entries.length} ${kind === 'vars' ? 'vars' : 'secrets'} saved`)
  await refresh()
  offerRedeploy()
}

/* ---------- copy as .env ---------- */
async function copyEnv() {
  const text = varsList.value.map((v) => `${v.key}=${v.value}`).join('\n')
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
              style="padding: 10px; background: var(--s2); border: 1px solid var(--b1); border-radius: 6px; color: inherit; font-size: 12px; resize: vertical"
            />
            <div class="muted" style="font-size: 12px">{{ parseEnvText(pasteText).length }} valid entries detected</div>
            <p v-if="pasteError" style="color: var(--err); font-size: 12.5px; margin: 0">{{ pasteError }}</p>
            <div style="display: flex; justify-content: flex-end; gap: 8px">
              <UiButton variant="secondary" @click="pasteOpen = false">Cancel</UiButton>
              <UiButton variant="primary" :disabled="action.pending.value || parseEnvText(pasteText).length === 0" @click="applyPaste">{{ action.pending.value ? 'Saving…' : 'Save entries' }}</UiButton>
            </div>
          </div>
        </div>
      </div>
    </Teleport>

    <!-- redeploy prompt -->
    <Teleport to="body">
      <div v-if="redeployOpen" class="dlg-backdrop" @click.self="redeployOpen = false">
        <div class="dlg" role="alertdialog" aria-label="Redeploy" style="width: 420px">
          <div style="padding: 16px 18px; border-bottom: 1px solid var(--b1); font-weight: 600">Redeploy to apply changes?</div>
          <div style="padding: 16px 18px; display: flex; flex-direction: column; gap: 12px">
            <p class="muted" style="font-size: 13px; margin: 0">Variable changes take effect on the next deployment. Redeploy now with the same build to apply them immediately.</p>
            <p v-if="redeployError" style="color: var(--err); font-size: 12.5px; margin: 0">{{ redeployError }}</p>
            <div style="display: flex; justify-content: flex-end; gap: 8px">
              <UiButton variant="secondary" @click="redeployOpen = false">Later</UiButton>
              <UiButton variant="primary" :disabled="action.pending.value" @click="redeployNow">{{ action.pending.value ? 'Redeploying…' : 'Redeploy now' }}</UiButton>
            </div>
          </div>
        </div>
      </div>
    </Teleport>

  </div>
</template>
