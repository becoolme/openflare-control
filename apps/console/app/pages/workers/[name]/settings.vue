<script setup lang="ts">
import type {
  GitBindingInput,
  GitRepositoryBindingInfo,
} from '~/composables/useConsoleApi'
import type { ActionErrorInfo } from '~/composables/useAction'
import { normalizeGitBindingDraft, validateGitBindingDraft } from '~/utils/gitDeploy'
import { hasObviousHostnameInputError } from '~/utils/hostnames'

/** Real settings: vars, secrets and hostnames CRUD against the plane.
 *  Secrets are write-only — the API never returns their values, only keys. */
definePageMeta({
  nav: 'Workers',
  crumbs: () => [{ label: 'workers', to: '/workers' }, { label: 'settings' }],
})
const route = useRoute()
const name = computed(() => String((route.params as { name?: string }).name))
const { detail, pending, refresh } = useWorkerDetail(name)
const { activeCell } = useCellSelection()
const action = useAction()
onMounted(() => void refresh())

const worker = computed(() => detail.value?.worker ?? null)
const varsList = computed(() => detail.value?.vars ?? [])
const secretKeys = computed(() => detail.value?.secretKeys ?? [])
const hostnames = computed(() => detail.value?.hostnames ?? [])

/* GitHub deployment binding. The plane has no delete endpoint yet; disconnect
 * writes the binding's DISABLED state through the existing PUT endpoint. */
const git = useWorkerGitDeploy(worker)
const gitEditing = ref(false)
const gitError = ref<string | null>(null)
const gitActionError = ref<ActionErrorInfo | null>(null)
const gitForm = reactive({
  installationId: '',
  repository: '',
  branch: 'main',
  rootDirectory: '.',
  installCommand: '',
  buildCommand: '',
})

function fillGitForm(binding: GitRepositoryBindingInfo | null = git.binding.value) {
  gitForm.installationId =
    binding?.installationId ?? git.activeInstallations.value[0]?.installationId ?? ''
  gitForm.repository = binding?.repository ?? ''
  gitForm.branch = binding?.branch ?? 'main'
  gitForm.rootDirectory = binding?.rootDirectory ?? '.'
  gitForm.installCommand = binding?.installCommand ?? ''
  gitForm.buildCommand = binding?.buildCommand ?? ''
}

watch(
  () => git.binding.value,
  (binding) => {
    if (!gitEditing.value) fillGitForm(binding)
  }
)
watch(
  () => git.activeInstallations.value,
  () => {
    if (!gitForm.installationId) fillGitForm(git.binding.value)
  }
)

function startGitEdit() {
  fillGitForm(git.binding.value)
  gitError.value = null
  gitActionError.value = null
  gitEditing.value = true
}
function cancelGitEdit() {
  fillGitForm(git.binding.value)
  gitError.value = null
  gitActionError.value = null
  gitEditing.value = false
}

function bindingInputFrom(
  binding: GitRepositoryBindingInfo,
  status: 'ACTIVE' | 'DISABLED'
): GitBindingInput {
  return {
    installationId: binding.installationId,
    repository: binding.repository,
    branch: binding.branch,
    rootDirectory: binding.rootDirectory,
    installCommand: binding.installCommand,
    buildCommand: binding.buildCommand,
    status,
  }
}

async function saveGitBinding() {
  const current = worker.value
  if (!current) return
  gitActionError.value = null
  gitError.value = validateGitBindingDraft(gitForm)
  if (gitError.value) return
  const hadBinding = Boolean(git.binding.value)
  const input: GitBindingInput = normalizeGitBindingDraft(gitForm)
  const done = await action.run(
    () => apiPutGitBinding(activeCell.value, current.teamId, current.name, input),
    { success: hadBinding ? 'GitHub binding updated' : 'GitHub repository connected' }
  )
  if (done !== undefined) {
    gitEditing.value = false
    await git.refresh()
  } else {
    gitActionError.value = action.errorDetail.value
  }
}

async function setGitBindingStatus(status: 'ACTIVE' | 'DISABLED') {
  const current = worker.value
  const binding = git.binding.value
  if (!current || !binding) return
  gitError.value = null
  gitActionError.value = null
  const done = await action.run(
    () =>
      apiPutGitBinding(
        activeCell.value,
        current.teamId,
        current.name,
        bindingInputFrom(binding, status)
      ),
    { success: status === 'ACTIVE' ? 'GitHub repository connected' : 'GitHub repository disconnected' }
  )
  if (done !== undefined) {
    gitEditing.value = false
    await git.refresh()
  } else {
    gitActionError.value = action.errorDetail.value
  }
}

/* Actions refresh the binding+jobs even when the plane rejects them: a typed
 * 409 means the local view is stale (the job turned terminal, the binding was
 * disabled), and re-reading is the only honest response. */
async function redeployGit() {
  const current = worker.value
  if (!current) return
  gitError.value = null
  gitActionError.value = null
  const done = await action.run(
    () => apiGitRedeploy(activeCell.value, current.teamId, current.name),
    { success: 'Redeployment queued' }
  )
  await git.refresh()
  if (done === undefined) gitActionError.value = action.errorDetail.value
}

async function cancelGitJob() {
  const current = worker.value
  const job = git.latestJob.value
  if (!current || !job) return
  gitError.value = null
  gitActionError.value = null
  const done = await action.run(
    () =>
      apiGitCancelDeploymentJob(activeCell.value, current.teamId, current.name, job.deploymentId),
    {
      success: (result) =>
        result.outcome === 'CANCELED' ? 'Deployment canceled' : 'Cancellation requested',
    }
  )
  await git.refresh()
  if (done === undefined) gitActionError.value = action.errorDetail.value
}

const gitInlineError = computed(
  () => gitActionError.value?.message ?? gitError.value ?? git.error.value
)

const wpath = () => {
  const w = worker.value!
  return `/api/v1/cells/${encodeURIComponent(activeCell.value)}/teams/${encodeURIComponent(w.teamId)}/workers/${encodeURIComponent(w.name)}`
}

/* vars */
const newVarKey = ref('')
const newVarValue = ref('')
const keyRe = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/
async function addVar() {
  const key = newVarKey.value.trim()
  if (!keyRe.test(key)) {
    useToasts().err('Var keys start with a letter or underscore; letters, digits, underscores.')
    return
  }
  const done = await action.run(
    () => consoleApi(`${wpath()}/vars/${encodeURIComponent(key)}`, { method: 'PUT', body: { value: newVarValue.value } }),
    { success: `var ${key} saved — takes effect on next deploy` }
  )
  if (done !== undefined) {
    newVarKey.value = ''
    newVarValue.value = ''
    await refresh()
  }
}
async function removeVar(key: string) {
  const done = await action.run(() => consoleApi(`${wpath()}/vars/${encodeURIComponent(key)}`, { method: 'DELETE' }), { success: `var ${key} removed` })
  if (done !== undefined) await refresh()
}

/* secrets */
const newSecretKey = ref('')
const newSecretValue = ref('')
async function addSecret() {
  const key = newSecretKey.value.trim()
  if (!keyRe.test(key)) {
    useToasts().err('Secret keys start with a letter or underscore; letters, digits, underscores.')
    return
  }
  if (!newSecretValue.value) {
    useToasts().err('Secret value is empty.')
    return
  }
  const done = await action.run(
    () => consoleApi(`${wpath()}/secrets/${encodeURIComponent(key)}`, { method: 'PUT', body: { value: newSecretValue.value } }),
    { success: `secret ${key} saved — takes effect on next deploy` }
  )
  if (done !== undefined) {
    newSecretKey.value = ''
    newSecretValue.value = ''
    await refresh()
  }
}
async function removeSecret(key: string) {
  const done = await action.run(() => consoleApi(`${wpath()}/secrets/${encodeURIComponent(key)}`, { method: 'DELETE' }), { success: `secret ${key} removed` })
  if (done !== undefined) await refresh()
}

/* hostnames */
const { copy } = useCopy()
const newHostname = ref('')
const hostError = ref<string | null>(null)
async function addHostname() {
  hostError.value = null
  const host = newHostname.value.trim().toLowerCase()
  if (hasObviousHostnameInputError(newHostname.value)) {
    hostError.value = 'Enter a valid hostname like api.example.com'
    return
  }
  const done = await action.run(
    () => consoleApi(`${wpath()}/hostnames`, { method: 'POST', body: { hostname: host } }),
    { success: `hostname ${host} attached` }
  )
  if (done !== undefined) {
    newHostname.value = ''
    await refresh()
  } else {
    hostError.value = action.error.value
  }
}
async function removeHostname(host: string) {
  hostError.value = null
  const done = await action.run(
    () => consoleApi(`${wpath()}/hostnames/${encodeURIComponent(host)}`, { method: 'DELETE' }),
    { success: `hostname ${host} detached` }
  )
  if (done !== undefined) await refresh()
  else hostError.value = action.error.value
}
async function copyHostname(host: string) {
  await copy(workerUrl(host))
}

const inpStyle = 'padding: 7px 10px; background: var(--s2); border: 1px solid var(--b1); border-radius: 6px; color: inherit; font: inherit; outline: none'
</script>

<template>
  <div v-if="pending && !detail" class="muted" style="padding: 20px 0">Loading…</div>
  <div v-else style="display: flex; flex-direction: column; gap: 16px">

    <WorkerGitDeploy
      v-model:installation-id="gitForm.installationId"
      v-model:repository="gitForm.repository"
      v-model:branch="gitForm.branch"
      v-model:root-directory="gitForm.rootDirectory"
      v-model:install-command="gitForm.installCommand"
      v-model:build-command="gitForm.buildCommand"
      :installations="git.installations.value"
      :binding="git.binding.value"
      :latest-job="git.latestJob.value"
      :loading="git.pending.value"
      :unavailable="git.unavailable.value"
      :error="gitInlineError"
      :error-code="gitActionError?.code ?? null"
      :pending="action.pending.value"
      :editing="gitEditing"
      @edit="startGitEdit"
      @cancel="cancelGitEdit"
      @save="saveGitBinding"
      @disconnect="setGitBindingStatus('DISABLED')"
      @reconnect="setGitBindingStatus('ACTIVE')"
      @redeploy="redeployGit"
      @cancel-job="cancelGitJob"
    />

    <section class="card" style="padding: 0">
      <div style="padding: 12px 16px; border-bottom: 1px solid var(--b1)"><span class="sec-t" style="font-size: 14px">Environment variables</span><span class="mono dim" style="font-size: 12px; margin-left: 8px">{{ varsList.length }}</span></div>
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
      <div style="padding: 12px 16px; border-bottom: 1px solid var(--b1)"><span class="sec-t" style="font-size: 14px">Secrets</span><span class="mono dim" style="font-size: 12px; margin-left: 8px">{{ secretKeys.length }}</span><span class="muted" style="font-size: 12px; margin-left: 8px">write-only — values are never readable back</span></div>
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

    <WorkerHostnames
      v-model:draft="newHostname"
      :hostnames="hostnames"
      :error="hostError"
      :pending="action.pending.value"
      @add="addHostname"
      @remove="removeHostname"
      @copy="copyHostname"
    />

  </div>
</template>
