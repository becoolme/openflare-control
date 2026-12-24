<script setup lang="ts">
import { formatDate } from '~/utils/format'
import { ConsoleApiError } from '~/composables/useConsoleApi'
import { useI18n } from '~/composables/useI18n'
import { useDirtyGuard } from '~/composables/useDirtyGuard'
import { statusLabel } from '~/utils/statusLabel'
definePageMeta({ nav: 'Resources', crumbs: () => [{ label: 'storage', to: '/storage' }, { label: 'binding resources' }] })
const { t } = useI18n()
const { activeCell, resolving: cellResolving } = useCellSelection()
const { activeTeam, resolving: teamResolving } = useTeamSelection()
const action = useAction()
const PRODUCTS = ['Vectorize', 'K2', 'Secrets Store', 'Flagship', 'mTLS'] as const
type Product = (typeof PRODUCTS)[number]
interface Resource {
  id: string
  name: string
  detail: string
  store?: string
  config?: unknown
}

function baseFor(product: Product): string {
  const cell = '/api/v1/cells/' + encodeURIComponent(activeCell.value)
  const team = cell + '/teams/' + encodeURIComponent(activeTeam.value)
  return {
    Vectorize: cell + '/vectorize/indexes',
    K2: cell + '/k2/streams',
    'Secrets Store': team + '/secrets-store',
    Flagship: team + '/flagship/apps',
    mTLS: '/api/v1/teams/' + encodeURIComponent(activeTeam.value) + '/mtls-certificates',
  }[product]
}
function scopeReadyFor(product: Product) {
  return Boolean(activeTeam.value && (product === 'mTLS' || activeCell.value))
}
function scopeResolvingFor(product: Product) {
  return Boolean(teamResolving?.value) || (product !== 'mTLS' && Boolean(cellResolving?.value))
}
async function loadResources(product: Product): Promise<Resource[] | null> {
  if (!scopeReadyFor(product)) return null
  const base = baseFor(product)
  const scoped = base + '?teamId=' + encodeURIComponent(activeTeam.value)
  switch (product) {
    case 'Vectorize': {
      const { indexes } = await consoleApi<{ indexes: { index_id: string; name: string; dimensions: number; metric: string }[] }>(scoped)
      return indexes.map(i => ({ id: i.index_id, name: i.name, detail: t('bindingResources.vectorDetail', { dimensions: i.dimensions, metric: i.metric }) }))
    }
    case 'K2': {
      const { streams } = await consoleApi<{ streams: { stream_id: string; name: string }[] }>(scoped)
      return streams.map(s => ({ id: s.stream_id, name: s.name, detail: s.stream_id }))
    }
    case 'Secrets Store': {
      const { secrets } = await consoleApi<{ secrets: { store_id: string; secret_name: string; workers?: string[] }[] }>(base)
      return secrets.map(s => ({ id: s.store_id + '/' + s.secret_name, store: s.store_id, name: s.secret_name, detail: s.workers?.join(', ') || t('bindingResources.noReferences') }))
    }
    case 'Flagship': {
      const { apps } = await consoleApi<{ apps: { appId: string; config: unknown; updatedAt: string }[] }>(base)
      return apps.map(a => ({ id: a.appId, name: a.appId, config: a.config, detail: formatDate(a.updatedAt) }))
    }
    case 'mTLS': {
      const { certificates } = await consoleApi<{ certificates: {
        certificateId: string
        name: string
        notAfter: string
        status: 'not-yet-valid' | 'active' | 'expired'
        revision: number
      }[] }>(base)
      return certificates.map(c => ({
        id: c.certificateId,
        name: c.name,
        detail: t(c.status === 'expired' ? 'bindingResources.mtlsDetailExpired' : 'bindingResources.mtlsDetail', {
          status: c.status,
          time: formatDate(c.notAfter),
          revision: c.revision,
        }),
      }))
    }
  }
}
function useProductList(product: Product) {
  const { data, pending, error, refresh } = useLazyAsyncData(
    () => `${product}:${activeCell.value}:${activeTeam.value}`,
    () => loadResources(product),
    { watch: [activeCell, activeTeam] }
  )
  return { data, pending, error, refresh }
}
const lists = reactive({
  Vectorize: useProductList('Vectorize'),
  K2: useProductList('K2'),
  'Secrets Store': useProductList('Secrets Store'),
  Flagship: useProductList('Flagship'),
  mTLS: useProductList('mTLS'),
})

const notices = reactive<Record<Product, string>>({
  Vectorize: '',
  K2: '',
  'Secrets Store': '',
  Flagship: '',
  mTLS: '',
})
const editing = ref(false)
const editingProduct = ref<Product>('Vectorize')
const editingExisting = ref(false)
const editingId = ref('')
const name = ref('')
const store = ref('')
const secret = ref('')
const certificatePem = ref('')
const privateKeyPem = ref('')
const dimensions = ref(3)
const metric = ref('cosine')
const config = ref('')
const removing = ref<Resource | null>(null)
const removingProduct = ref<Product>('Vectorize')
const discardIntent = ref<null | { kind: 'close' } | { kind: 'open'; product: Product; row?: Resource }>(null)
const secretEtag = ref('')
const secretReferenced = ref(false)
const secretConflict = ref('')
const editSnapshot = ref('')
const secretTouched = ref(false)
const secretSubmitAttempted = ref(false)
const rotates = computed(() => editingProduct.value === 'Secrets Store' || editingProduct.value === 'mTLS')
const secretError = computed(() =>
  editing.value &&
  editingProduct.value === 'Secrets Store' &&
  (secretTouched.value || secretSubmitAttempted.value) &&
  !secret.value
    ? t('bindingResources.secretRequired')
    : ''
)
function formSnapshot() {
  return JSON.stringify({
    existing: editingExisting.value,
    name: name.value,
    store: store.value,
    secret: secret.value,
    certificatePem: certificatePem.value,
    privateKeyPem: privateKeyPem.value,
    dimensions: dimensions.value,
    metric: metric.value,
    config: config.value,
  })
}
const formDirty = computed(() => editing.value && formSnapshot() !== editSnapshot.value)
useDirtyGuard(formDirty)
function loadedReferences(etag: string, referenced: boolean) {
  secretEtag.value = etag
  secretReferenced.value = referenced
}
function confirmDelete(product: Product, row: Resource) {
  loadedReferences('', false)
  secretConflict.value = ''
  removingProduct.value = product
  removing.value = row
}
function close(force = false) {
  if (!force && action.pending.value) return
  if (formDirty.value && !force) {
    discardIntent.value = { kind: 'close' }
    return
  }
  editing.value = false
  editingExisting.value = false
  editingId.value = ''
  secret.value = ''
  certificatePem.value = ''
  privateKeyPem.value = ''
  secretTouched.value = false
  secretSubmitAttempted.value = false
  config.value = ''
  removing.value = null
  secretConflict.value = ''
  editSnapshot.value = ''
}

function confirmDiscard() {
  const intent = discardIntent.value
  if (!intent) return
  discardIntent.value = null
  close(true)
  if (intent.kind === 'open') edit(intent.product, intent.row)
}
/** After a 412 on a Secrets Store save/delete, reload the secret's current
 *  etag (and referenced flag) from its references endpoint without touching
 *  the typed value, so a reviewed re-submit uses the fresh token instead of
 *  dead-looping on the stale one. */
async function refreshSecretEtag(secretPath: string): Promise<'refreshed' | 'gone' | 'failed'> {
  try {
    const refs = await consoleApi<{ etag: string; workers?: unknown[] }>(secretPath + '/references')
    if (!refs.etag) return 'failed'
    loadedReferences(refs.etag, Boolean(refs.workers?.length))
    return 'refreshed'
  } catch (e) {
    if (e instanceof ConsoleApiError && e.status === 404) return 'gone'
    return 'failed'
  }
}
function conflictMessage(): string {
  return action.errorDetail.value?.message ?? action.error.value ?? t('bindingResources.secretChanged')
}
watch([activeCell, activeTeam], () => {
  close(true)
  for (const product of PRODUCTS) notices[product] = ''
})
function rowEditLabel(product: Product) {
  return product === 'Secrets Store' || product === 'mTLS'
    ? t('bindingResources.rotate')
    : t('common.edit')
}
function openEdit(product: Product, row?: Resource) {
  if (editing.value && formDirty.value) {
    discardIntent.value = { kind: 'open', product, row }
    return
  }
  if (editing.value) close(true)
  edit(product, row)
}
const editBase = ref('')
const editTeamId = ref('')
function edit(product: Product, row?: Resource) {
  loadedReferences('', false)
  secretConflict.value = ''
  editingProduct.value = product
  editBase.value = baseFor(product)
  editTeamId.value = activeTeam.value
  editingExisting.value = Boolean(row)
  editingId.value = row?.id ?? ''
  name.value = row?.name ?? ''
  store.value = row?.store ?? ''
  secret.value = ''
  certificatePem.value = ''
  privateKeyPem.value = ''
  secretTouched.value = false
  secretSubmitAttempted.value = false
  config.value = JSON.stringify(row?.config ?? { flags: {} }, null, 2)
  editing.value = true
  editSnapshot.value = formSnapshot()
}
async function save() {
  const product = editingProduct.value
  if (product === 'Secrets Store' && !secret.value) {
    secretSubmitAttempted.value = true
    return
  }
  // Snapshot the scope the form was opened in: if the operator kept the
  // dialog open across a cell/team switch, the save still lands where the
  // values were typed instead of leaking into the newly selected scope.
  const targetBase = editBase.value || baseFor(product)
  const result = await action.run(async () => {
    const teamId = editTeamId.value || activeTeam.value
    switch (product) {
      case 'Vectorize': return consoleApi(targetBase, { method: 'POST', body: { name: name.value, teamId, metric: metric.value, dimensions: dimensions.value } })
      case 'K2': return editingExisting.value
        ? consoleApi(targetBase + '/' + encodeURIComponent(editingId.value), { method: 'PATCH', body: { name: name.value } })
        : consoleApi(targetBase, { method: 'POST', body: { name: name.value, teamId } })
      case 'Secrets Store': return consoleApi(targetBase + '/' + encodeURIComponent(store.value) + '/' + encodeURIComponent(name.value), {
        method: 'PUT', headers: editingExisting.value ? { 'If-Match': '"' + secretEtag.value + '"' } : { 'If-None-Match': '*' }, body: { value: secret.value },
      })
      case 'Flagship': return consoleApi(targetBase + '/' + encodeURIComponent(name.value), { method: 'PUT', body: { config: JSON.parse(config.value) } })
      case 'mTLS': {
        const body = { name: name.value, certificatePem: certificatePem.value, privateKeyPem: privateKeyPem.value }
        return editingExisting.value
          ? consoleApi(targetBase + '/' + encodeURIComponent(editingId.value), { method: 'PUT', body })
          : consoleApi(targetBase, { method: 'POST', body })
      }
    }
  }, { success: t('bindingResources.saved') })
  if (result !== undefined) { close(true); await lists[product].refresh(); return }
  if (product === 'Secrets Store' && editing.value && action.errorDetail.value?.status === 412) {
    const secretPath = targetBase + '/' + encodeURIComponent(store.value) + '/' + encodeURIComponent(name.value)
    const outcome = await refreshSecretEtag(secretPath)
    if (!editing.value) return
    const message = conflictMessage()
    if (outcome === 'refreshed') {
      // A create that collided with a secret saved in the meantime becomes
      // a rotate of that secret; the typed value is kept either way.
      editingExisting.value = true
      secretConflict.value = message + ' ' + t('bindingResources.conflict.saveRefreshed')
    } else if (outcome === 'gone') {
      loadedReferences('', false)
      editingExisting.value = false
      secretConflict.value = message + ' ' + t('bindingResources.conflict.saveGone')
    } else {
      secretConflict.value = message + ' ' + t('bindingResources.conflict.saveFailed')
    }
  }
}
function secretResourcePath(cell: string, teamId: string, storeId: string, secretName: string): string {
  return (
    '/api/v1/cells/' +
    encodeURIComponent(cell) +
    '/teams/' +
    encodeURIComponent(teamId) +
    '/secrets-store/' +
    encodeURIComponent(storeId) +
    '/' +
    encodeURIComponent(secretName)
  )
}

function removalPath(product: Product, row: Resource, cell: string): string {
  const cellBase = '/api/v1/cells/' + encodeURIComponent(cell)
  const teamBase = cellBase + '/teams/' + encodeURIComponent(activeTeam.value)
  switch (product) {
    case 'Vectorize': return cellBase + '/vectorize/indexes/' + encodeURIComponent(row.id)
    case 'K2': return cellBase + '/k2/streams/' + encodeURIComponent(row.id)
    case 'Secrets Store':
      return secretResourcePath(cell, activeTeam.value, row.store ?? '', row.name)
    case 'Flagship': return teamBase + '/flagship/apps/' + encodeURIComponent(row.id)
    case 'mTLS':
      return '/api/v1/teams/' + encodeURIComponent(activeTeam.value) + '/mtls-certificates/' + encodeURIComponent(row.id)
  }
}

async function remove() {
  if (!removing.value) return
  const row = removing.value
  const product = removingProduct.value
  const cell = activeCell.value
  const path = removalPath(product, row, cell)
  const result = await action.run(async () => {
    const response = await consoleApi<{ opId?: string }>(path, {
      method: 'DELETE', headers: product === 'Secrets Store' ? { 'If-Match': '"' + secretEtag.value + '"' } : undefined,
    })
    if (!response.opId) return t('bindingResources.deleted')
    const op = await waitForOp(cell, response.opId, 12000)
    return `${statusLabel('operation', op.status).label} · ${response.opId}${op.error ? ' · ' + op.error : ''}`
  })
  if (result !== undefined) { notices[product] = result; close(true); await lists[product].refresh(); return }
  if (product === 'Secrets Store' && action.errorDetail.value?.status === 412 && removing.value === row) {
    const outcome = await refreshSecretEtag(
      secretResourcePath(cell, activeTeam.value, row.store ?? '', row.name)
    )
    if (removing.value !== row) return
    const message = conflictMessage()
    if (outcome === 'refreshed') {
      secretConflict.value = message + ' ' + t('bindingResources.conflict.deleteRefreshed')
    } else if (outcome === 'gone') {
      notices[product] = message + ' ' + t('bindingResources.conflict.deleteGone')
      close(true)
      await lists[product].refresh()
    } else {
      secretConflict.value = message + ' ' + t('bindingResources.conflict.deleteFailed')
    }
  }
}
</script>

<template>
  <div class="wrap resources">
    <h1>{{ t('bindingResources.title') }}</h1>
    <section v-for="p in PRODUCTS" :key="p" class="card binding-section" :data-product="p">
      <header>
        <h2>{{ p }}</h2>
        <UiButton :disabled="!scopeReadyFor(p)" @click="openEdit(p)">{{ t('bindingResources.add') }}</UiButton>
        <UiButton @click="lists[p].refresh()">{{ t('common.refresh') }}</UiButton>
      </header>
      <p v-if="notices[p]" role="status">{{ notices[p] }}</p>
      <p v-if="lists[p].error" role="alert">{{ lists[p].error.message }}</p>
      <UiSkeleton v-else-if="scopeResolvingFor(p) || (lists[p].pending && !lists[p].data)" :lines="4" />
      <p v-else-if="!lists[p].data?.length" class="muted">{{ scopeReadyFor(p) ? t('bindingResources.empty') : t('bindingResources.selectScope') }}</p>
      <table v-else class="tbl"><tbody><tr v-for="r in lists[p].data ?? []" :key="r.id">
        <td>{{ r.store ? r.store + ' / ' : '' }}{{ r.name }}</td><td class="mono">{{ r.detail }}</td>
        <td><UiButton v-if="p !== 'Vectorize'" size="sm" @click="openEdit(p, r)">{{ rowEditLabel(p) }}</UiButton>
        <UiButton size="sm" @click="confirmDelete(p, r)">{{ t('common.delete') }}</UiButton></td>
      </tr></tbody></table>
    </section>
    <CachePurges v-if="activeTeam && activeCell" :key="activeCell + ':' + activeTeam" :team="activeTeam" :cell="activeCell" />
    <UiDialog :open="!!editing" :label="editingProduct" width="460px" :static="action.pending.value" @close="close()">
      <template #title>{{ editingExisting ? (rotates ? t('bindingResources.rotate') : t('common.edit')) : t('bindingResources.add') }} · {{ editingProduct }}</template>
      <form v-if="editing" class="dlg-body resource-form" @submit.prevent="save">
          <label v-if="editingProduct === 'Secrets Store'">{{ t('bindingResources.store') }} <input v-model="store" class="inp" :readonly="editingExisting" required></label>
          <label>{{ t('common.name') }} <input v-model="name" class="inp" :readonly="editingExisting && (editingProduct === 'Secrets Store' || editingProduct === 'Flagship')" required></label>
          <template v-if="editingProduct === 'Vectorize'">
            <div class="dlg-row">
              <label class="dlg-field">{{ t('bindingResources.dimensions') }} <input v-model.number="dimensions" type="number" min="1" max="1536" required></label>
              <label class="dlg-field">{{ t('bindingResources.metric') }} <UiSelect v-model="metric"><option v-for="m in ['cosine','euclidean','dot-product']" :key="m">{{ m }}</option></UiSelect></label>
            </div>
          </template>
          <SecretReferences v-if="editingProduct === 'Secrets Store' && editingExisting" :cell="activeCell" :store="store" :secret="name" :team="activeTeam" @loaded="loadedReferences" />
          <label v-if="editingProduct === 'Secrets Store'">{{ t('bindingResources.value') }}
            <input
              id="binding-secret-value"
              v-model="secret"
              :aria-label="t('bindingResources.value')"
              type="password"
              autocomplete="new-password"
              class="inp"
              :aria-invalid="!!secretError"
              @input="secretTouched = true"
              :aria-describedby="secretError ? 'binding-secret-value-error' : undefined"
            >
            <span
              v-if="secretError"
              id="binding-secret-value-error"
              class="resource-error"
              role="alert"
              >{{ secretError }}</span
            >
          </label>
          <template v-if="editingProduct === 'mTLS'">
            <label>{{ t('bindingResources.mtlsChainPem') }}
              <textarea v-model="certificatePem" rows="8" class="inp mono" spellcheck="false" autocomplete="off" required />
            </label>
            <label>{{ t('bindingResources.mtlsPrivateKeyPem') }}
              <textarea v-model="privateKeyPem" rows="8" class="inp mono" spellcheck="false" autocomplete="off" required />
            </label>
            <p class="muted" style="font-size: 12.5px; margin: 0">{{ t('bindingResources.mtlsWriteOnlyHint') }}</p>
          </template>
          <label v-if="editingProduct === 'Flagship'">{{ t('bindingResources.configuration') }} <textarea v-model="config" rows="8" class="inp mono" required /></label>
            <p v-if="secretConflict" role="alert" class="resource-error" data-test="secret-conflict">{{ secretConflict }}</p>
            <div class="dlg-acts">
              <UiButton variant="secondary" type="button" :disabled="action.pending.value" @click="close()">{{ t('common.cancel') }}</UiButton>
              <UiButton type="submit" variant="primary" :disabled="action.pending.value || (editingProduct === 'Secrets Store' && editingExisting && !secretEtag)">{{ t('common.save') }}</UiButton>
            </div>
          </form>
    </UiDialog>
    <UiDialog :open="!!removing" alert width="420px" :static="action.pending.value" @close="close()">
      <template #title>{{ t('bindingResources.deleteTitle', { name: removing?.name ?? '' }) }}</template>
      <div v-if="removing" class="dlg-body">
            <SecretReferences v-if="removingProduct === 'Secrets Store'" :cell="activeCell" :store="removing.store ?? ''" :secret="removing.name" :team="activeTeam" @loaded="loadedReferences" />
            <p v-else class="muted" style="font-size: 13px">{{ t('bindingResources.deleteBody') }}</p>
            <p v-if="secretConflict" role="alert" class="resource-error" data-test="secret-conflict">{{ secretConflict }}</p>
            <div class="dlg-acts">
              <UiButton variant="secondary" :disabled="action.pending.value" @click="close()">{{ t('common.cancel') }}</UiButton>
              <UiButton variant="primary" style="background: var(--err)" :disabled="action.pending.value || (removingProduct === 'Secrets Store' && (!secretEtag || secretReferenced))" @click="remove">{{ t('common.delete') }}</UiButton>
            </div>
          </div>
    </UiDialog>
    <UiDialog
      :open="!!discardIntent"
      :title="t('common.discardUnsavedTitle')"
      width="420px"
      alert
      :static="action.pending.value"
      @close="discardIntent = null"
    >
      <div class="dlg-body" data-test="binding-discard-dialog">
        <p class="muted" style="font-size: 13px; margin: 0">{{
          t('bindingResources.discardBody')
        }}</p>
        <div class="dlg-acts">
          <UiButton
            variant="secondary"
            :disabled="action.pending.value"
            @click="discardIntent = null"
            >{{ t('common.cancel') }}</UiButton
          >
          <UiButton
            variant="primary"
            style="background: var(--err)"
            :disabled="action.pending.value"
            @click="confirmDiscard"
            >{{ t('common.discard') }}</UiButton
          >
        </div>
      </div>
    </UiDialog>
  </div>
</template>

<style scoped>
.resource-error {
  display: block;
  margin-top: 4px;
  color: var(--err);
  font-size: 12px;
}
.resources { display:grid;gap:12px }
.resources header { display:flex;align-items:center;gap:8px;flex-wrap:wrap }
.resources section { padding:16px }
.resources h1,.resources h2 { margin:0 }
.resources h2 { margin-right:auto;font-size:16px }
</style>
