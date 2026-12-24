<script setup lang="ts">
import { ConsoleApiError } from '~/composables/useConsoleApi'
import { useI18n } from '~/composables/useI18n'
import { useDirtyGuard } from '~/composables/useDirtyGuard'
import { statusLabel } from '~/utils/statusLabel'
definePageMeta({ nav: 'Resources', crumbs: () => [{ label: 'storage', to: '/storage' }, { label: 'binding resources' }] })
const { t, locale } = useI18n()
const { activeCell, resolving: cellResolving } = useCellSelection()
const { activeTeam, resolving: teamResolving } = useTeamSelection()
const action = useAction()
const products = ['Vectorize', 'K2', 'Secrets Store', 'Flagship', 'mTLS'] as const
const product = ref<typeof products[number]>('Vectorize')
const rotates = computed(() => product.value === 'Secrets Store' || product.value === 'mTLS')
const base = computed(() => {
  const cell = '/api/v1/cells/' + encodeURIComponent(activeCell.value)
  const team = cell + '/teams/' + encodeURIComponent(activeTeam.value)
  return {
    Vectorize: cell + '/vectorize/indexes',
    K2: cell + '/k2/streams',
    'Secrets Store': team + '/secrets-store',
    Flagship: team + '/flagship/apps',
    mTLS: '/api/v1/teams/' + encodeURIComponent(activeTeam.value) + '/mtls-certificates',
  }[product.value]
})
interface Resource {
  id: string
  name: string
  detail: string
  store?: string
  config?: unknown
}
const listKey = computed(() => [base.value, activeTeam.value].join(':'))
const scopeReady = computed(() =>
  Boolean(activeTeam.value && (product.value === 'mTLS' || activeCell.value))
)
const scopeResolving = computed(
  () => Boolean(teamResolving?.value) || (product.value !== 'mTLS' && Boolean(cellResolving?.value))
)
const { data, refresh, pending, error } = useLazyAsyncData(listKey, async (): Promise<Resource[] | null> => {
  if (!scopeReady.value) return null
  const scoped = base.value + '?teamId=' + encodeURIComponent(activeTeam.value)
  switch (product.value) {
    case 'Vectorize': {
      const { indexes } = await consoleApi<{ indexes: { index_id: string; name: string; dimensions: number; metric: string }[] }>(scoped)
      return indexes.map(i => ({ id: i.index_id, name: i.name, detail: t('bindingResources.vectorDetail', { dimensions: i.dimensions, metric: i.metric }) }))
    }
    case 'K2': {
      const { streams } = await consoleApi<{ streams: { stream_id: string; name: string }[] }>(scoped)
      return streams.map(s => ({ id: s.stream_id, name: s.name, detail: s.stream_id }))
    }
    case 'Secrets Store': {
      const { secrets } = await consoleApi<{ secrets: { store_id: string; secret_name: string; workers?: string[] }[] }>(base.value)
      return secrets.map(s => ({ id: s.store_id + '/' + s.secret_name, store: s.store_id, name: s.secret_name, detail: s.workers?.join(', ') || t('bindingResources.noReferences') }))
    }
    case 'Flagship': {
      const { apps } = await consoleApi<{ apps: { appId: string; config: unknown; updatedAt: string }[] }>(base.value)
      return apps.map(a => ({ id: a.appId, name: a.appId, config: a.config, detail: new Date(a.updatedAt).toLocaleString(locale.value) }))
    }
    case 'mTLS': {
      const { certificates } = await consoleApi<{ certificates: {
        certificateId: string
        name: string
        notAfter: string
        status: 'not-yet-valid' | 'active' | 'expired'
        revision: number
      }[] }>(base.value)
      return certificates.map(c => ({
        id: c.certificateId,
        name: c.name,
        detail: t(c.status === 'expired' ? 'bindingResources.mtlsDetailExpired' : 'bindingResources.mtlsDetail', {
          status: c.status,
          time: new Date(c.notAfter).toLocaleString(locale.value),
          revision: c.revision,
        }),
      }))
    }
  }
})
const editing = ref(false)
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
const discardIntent = ref<'close' | { product: typeof products[number] } | null>(null)
const notice = ref('')
const secretEtag = ref('')
const secretReferenced = ref(false)
const secretConflict = ref('')
const editSnapshot = ref('')
const secretTouched = ref(false)
const secretSubmitAttempted = ref(false)
const secretError = computed(() =>
  editing.value &&
  product.value === 'Secrets Store' &&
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
function confirmDelete(row: Resource) {
  loadedReferences('', false)
  secretConflict.value = ''
  removing.value = row
}
function close(force = false) {
  if (!force && action.pending.value) return
  if (formDirty.value && !force) {
    discardIntent.value = 'close'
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
  if (intent !== 'close') product.value = intent.product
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
watch(listKey, () => { close(true); notice.value = '' })
function chooseProduct(next: typeof products[number]) {
  if (next === product.value) return
  if (formDirty.value) {
    discardIntent.value = { product: next }
    return
  }
  close(true)
  product.value = next
}
const editBase = ref('')
const editTeamId = ref('')
function edit(row?: Resource) {
  loadedReferences('', false)
  secretConflict.value = ''
  editBase.value = base.value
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
  if (product.value === 'Secrets Store' && !secret.value) {
    secretSubmitAttempted.value = true
    return
  }
  // Snapshot the scope the form was opened in: if the operator kept the
  // dialog open across a cell/team switch, the save still lands where the
  // values were typed instead of leaking into the newly selected scope.
  const targetBase = editBase.value || base.value
  const result = await action.run(async () => {
    const teamId = editTeamId.value || activeTeam.value
    switch (product.value) {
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
  if (result !== undefined) { close(true); await refresh(); return }
  if (product.value === 'Secrets Store' && editing.value && action.errorDetail.value?.status === 412) {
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

function removalPath(row: Resource, cell: string): string {
  const cellBase = '/api/v1/cells/' + encodeURIComponent(cell)
  const teamBase = cellBase + '/teams/' + encodeURIComponent(activeTeam.value)
  switch (product.value) {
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
  const cell = activeCell.value
  const path = removalPath(row, cell)
  const result = await action.run(async () => {
    const response = await consoleApi<{ opId?: string }>(path, {
      method: 'DELETE', headers: product.value === 'Secrets Store' ? { 'If-Match': '"' + secretEtag.value + '"' } : undefined,
    })
    if (!response.opId) return t('bindingResources.deleted')
    const op = await waitForOp(cell, response.opId, 12000)
    return `${statusLabel('operation', op.status).label} · ${response.opId}${op.error ? ' · ' + op.error : ''}`
  })
  if (result !== undefined) { notice.value = result; close(true); await refresh(); return }
  if (product.value === 'Secrets Store' && action.errorDetail.value?.status === 412 && removing.value === row) {
    const outcome = await refreshSecretEtag(
      secretResourcePath(cell, activeTeam.value, row.store ?? '', row.name)
    )
    if (removing.value !== row) return
    const message = conflictMessage()
    if (outcome === 'refreshed') {
      secretConflict.value = message + ' ' + t('bindingResources.conflict.deleteRefreshed')
    } else if (outcome === 'gone') {
      notice.value = message + ' ' + t('bindingResources.conflict.deleteGone')
      close(true)
      await refresh()
    } else {
      secretConflict.value = message + ' ' + t('bindingResources.conflict.deleteFailed')
    }
  }
}
</script>

<template>
  <div class="wrap resources">
    <h1>{{ t('bindingResources.title') }}</h1>
    <nav :aria-label="t('bindingResources.resourceType')"><UiButton v-for="p in products" :key="p" :variant="product === p ? 'primary' : 'secondary'" @click="chooseProduct(p)">{{ p }}</UiButton></nav>
    <section class="card" style="padding: 14px 16px">
      <header><h2>{{ product }}</h2><UiButton :disabled="!scopeReady" @click="edit()">{{ t('bindingResources.add') }}</UiButton><UiButton @click="refresh()">{{ t('common.refresh') }}</UiButton></header>
      <p v-if="notice" role="status">{{ notice }}</p><p v-if="error" role="alert">{{ error.message }}</p>
      <UiSkeleton v-else-if="scopeResolving || (pending && !data)" :lines="4" /><p v-else-if="!data?.length">{{ t('bindingResources.empty') }}</p>
      <table v-else class="tbl"><tbody><tr v-for="r in data" :key="r.id">
        <td>{{ r.store ? r.store + ' / ' : '' }}{{ r.name }}</td><td class="mono">{{ r.detail }}</td>
        <td><UiButton v-if="product === 'Secrets Store' || product === 'Flagship' || product === 'K2' || product === 'mTLS'" size="sm" @click="edit(r)">{{ rotates ? t('bindingResources.rotate') : t('common.edit') }}</UiButton>
        <UiButton size="sm" @click="confirmDelete(r)">{{ t('common.delete') }}</UiButton></td>
      </tr></tbody></table>
    </section>
    <CachePurges v-if="activeTeam && activeCell" :key="activeCell + ':' + activeTeam" :team="activeTeam" :cell="activeCell" />
    <UiDialog :open="!!editing" :label="product" width="460px" :static="action.pending.value" @close="close()">
      <template #title>{{ editingExisting ? (rotates ? t('bindingResources.rotate') : t('common.edit')) : t('bindingResources.add') }} · {{ product }}</template>
      <form v-if="editing" class="dlg-body resource-form" @submit.prevent="save">
          <label v-if="product === 'Secrets Store'">{{ t('bindingResources.store') }} <input v-model="store" class="inp" :readonly="editingExisting" required></label>
          <label>{{ t('common.name') }} <input v-model="name" class="inp" :readonly="editingExisting && (product === 'Secrets Store' || product === 'Flagship')" required></label>
          <template v-if="product === 'Vectorize'">
            <div class="dlg-row">
              <label class="dlg-field">{{ t('bindingResources.dimensions') }} <input v-model.number="dimensions" type="number" min="1" max="1536" required></label>
              <label class="dlg-field">{{ t('bindingResources.metric') }} <UiSelect v-model="metric"><option v-for="m in ['cosine','euclidean','dot-product']" :key="m">{{ m }}</option></UiSelect></label>
            </div>
          </template>
          <SecretReferences v-if="product === 'Secrets Store' && editingExisting" :cell="activeCell" :store="store" :secret="name" :team="activeTeam" @loaded="loadedReferences" />
          <label v-if="product === 'Secrets Store'">{{ t('bindingResources.value') }}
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
          <template v-if="product === 'mTLS'">
            <label>{{ t('bindingResources.mtlsChainPem') }}
              <textarea v-model="certificatePem" rows="8" class="inp mono" spellcheck="false" autocomplete="off" required />
            </label>
            <label>{{ t('bindingResources.mtlsPrivateKeyPem') }}
              <textarea v-model="privateKeyPem" rows="8" class="inp mono" spellcheck="false" autocomplete="off" required />
            </label>
            <p class="muted" style="font-size: 12.5px; margin: 0">{{ t('bindingResources.mtlsWriteOnlyHint') }}</p>
          </template>
          <label v-if="product === 'Flagship'">{{ t('bindingResources.configuration') }} <textarea v-model="config" rows="8" class="inp mono" required /></label>
            <p v-if="secretConflict" role="alert" class="resource-error" data-test="secret-conflict">{{ secretConflict }}</p>
            <div class="dlg-acts">
              <UiButton variant="secondary" type="button" :disabled="action.pending.value" @click="close()">{{ t('common.cancel') }}</UiButton>
              <UiButton type="submit" variant="primary" :disabled="action.pending.value || (product === 'Secrets Store' && editingExisting && !secretEtag)">{{ t('common.save') }}</UiButton>
            </div>
          </form>
    </UiDialog>
    <UiDialog :open="!!removing" alert width="420px" :static="action.pending.value" @close="close()">
      <template #title>{{ t('bindingResources.deleteTitle', { name: removing?.name ?? '' }) }}</template>
      <div v-if="removing" class="dlg-body">
            <SecretReferences v-if="product === 'Secrets Store'" :cell="activeCell" :store="removing.store ?? ''" :secret="removing.name" :team="activeTeam" @loaded="loadedReferences" />
            <p v-else class="muted" style="font-size: 13px">{{ t('bindingResources.deleteBody') }}</p>
            <p v-if="secretConflict" role="alert" class="resource-error" data-test="secret-conflict">{{ secretConflict }}</p>
            <div class="dlg-acts">
              <UiButton variant="secondary" :disabled="action.pending.value" @click="close()">{{ t('common.cancel') }}</UiButton>
              <UiButton variant="primary" style="background: var(--err)" :disabled="action.pending.value || (product === 'Secrets Store' && (!secretEtag || secretReferenced))" @click="remove">{{ t('common.delete') }}</UiButton>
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
.resources header,.resources nav { display:flex;align-items:center;gap:8px;flex-wrap:wrap }
.resources section { padding:16px }
.resources h1,.resources h2 { margin:0 }
.resources h2 { margin-right:auto;font-size:16px }
</style>
