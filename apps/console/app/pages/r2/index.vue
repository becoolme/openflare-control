<script setup lang="ts">
import { usePendingPurges } from '~/composables/usePendingPurges'
import { useVisiblePolling } from '~/composables/useVisiblePolling'
import { useI18n } from '~/composables/useI18n'
import { useDirtyGuard } from '~/composables/useDirtyGuard'
import { sameVersionValue } from '~/utils/versionDiff'
import { statusLabel } from '~/utils/statusLabel'
import { useResourceListFilter } from '~/composables/useResourceListFilter'

definePageMeta({
  nav: 'R2',
  crumbs: () => [{ label: 'storage', to: '/storage' }, { label: 'r2' }],
})
const { t, locale } = useI18n()
// i18n-ignore: provider product names stay untranslated
const BACKEND_NAMES = { 'cloudflare-r2': 'Cloudflare R2', s3: 'Amazon S3' } as const
const { activeCell, resolving: cellResolving } = useCellSelection()
const { activeTeam, teams, refresh: refreshTeams } = useTeamSelection()
const features = useFeatures()
void features.resolve()
const action = useAction()
onMounted(() => {
  if (teams.value.length === 0) void refreshTeams()
})

const { data, pending, error, refresh } = useLazyAsyncData(
  () => `r2:${activeCell.value}`,
  () =>
    activeCell.value
      ? consoleApi<{ buckets: R2BucketInfo[] }>(
          `/api/v1/cells/${encodeURIComponent(activeCell.value)}/r2/buckets`
        )
      : Promise.resolve(null),
  { watch: [activeCell] }
)
const items = computed(() => data.value?.buckets ?? [])

const query = useResourceListFilter('r2', activeCell)
const filtered = computed(() => {
  const q = query.value.trim().toLowerCase()
  if (!q) return items.value
  return items.value.filter(
    (it) =>
      String(it.bucket_name).toLowerCase().includes(q) ||
      it.backend?.bucket.toLowerCase().includes(q)
  )
})

const createOpen = ref(false)
const createName = ref('')
const backendType = ref<'default' | 'cloudflare-r2' | 's3'>('default')
const remote = reactive({
  bucket: '',
  prefix: '',
  accountId: '',
  region: 'us-east-1',
  jurisdiction: 'default',
  accessKeyId: '',
  secretAccessKey: '',
})
const rotate = ref<R2BucketInfo | null>(null)
const writeTest = ref(false)
function createSnapshot() {
  return {
    createName: createName.value,
    backendType: backendType.value,
    writeTest: writeTest.value,
    remote: JSON.parse(JSON.stringify(remote)) as typeof remote,
  }
}
const createBaseline = ref(createSnapshot())
const r2FormDirty = computed(
  () =>
    (createOpen.value && !sameVersionValue(createSnapshot(), createBaseline.value)) ||
    (rotate.value !== null && (remote.accessKeyId !== '' || remote.secretAccessKey !== ''))
)
useDirtyGuard(r2FormDirty)
const clearCredentials = () => {
  remote.accessKeyId = ''
  remote.secretAccessKey = ''
}
function openCreate() {
  createBaseline.value = createSnapshot()
  createError.value = null
  createOpen.value = true
}
watch(createOpen, (open) => {
  if (open) return
  clearCredentials()
  // Never let the comparison snapshot retain a secret after the dialog closes.
  createBaseline.value = createSnapshot()
})
watch(rotate, (item) => {
  if (!item) clearCredentials()
})
// Poll only while a backend is pending/detaching/unchecked, and pause
// while the tab is hidden (refreshing once when it becomes visible again).
const backendPending = computed(() =>
  items.value.some(
    (b) =>
      b.backend_state === 'pending' ||
      b.backend_state === 'detaching' ||
      (b.backend && !b.checked_at)
  )
)
const purges = usePendingPurges('r2')
const purgePending = computed(() =>
  purges.anyListed(items.value.filter((b) => !b.backend).map((b) => b.bucket_name))
)
useVisiblePolling(
  () => refresh(),
  3000,
  computed(() => backendPending.value || purgePending.value)
)
async function probe(it: R2BucketInfo, update = false) {
  const result = await action.run(
    () =>
      consoleApi(
        `/api/v1/cells/${encodeURIComponent(activeCell.value)}/r2/buckets/${encodeURIComponent(it.bucket_name)}/probe`,
        {
          method: 'POST',
          body: update
            ? {
                credentials: {
                  accessKeyId: remote.accessKeyId,
                  secretAccessKey: remote.secretAccessKey,
                },
              }
            : {},
        }
      ),
    { success: t('r2.connectionTestQueued') }
  )
  if (result !== undefined) {
    rotate.value = null
    await refresh()
  }
}

const probeMessage = ref('')
const testing = ref(false)
function closeCreate() {
  if (!action.pending.value && !testing.value) createOpen.value = false
}
function closeRotate() {
  if (!action.pending.value) rotate.value = null
}
let testGeneration = 0
watch(
  [remote, backendType, writeTest, createOpen, activeCell, activeTeam],
  () => {
    testGeneration++
    probeMessage.value = ''
    testing.value = false
  },
  { deep: true }
)
function backendInput() {
  return backendType.value === 'default'
    ? undefined
    : {
        type: backendType.value,
        bucket: remote.bucket.trim(),
        prefix: remote.prefix.trim() || undefined,
        ...(backendType.value === 's3'
          ? { region: remote.region.trim() }
          : { accountId: remote.accountId.trim(), jurisdiction: remote.jurisdiction }),
        credentials: {
          accessKeyId: remote.accessKeyId.trim(),
          secretAccessKey: remote.secretAccessKey,
        },
      }
}
async function testDraft() {
  const backend = backendInput()
  if (!backend || !remote.bucket || !remote.accessKeyId || !remote.secretAccessKey) return
  const generation = ++testGeneration
  const cell = activeCell.value
  probeMessage.value = t('r2.testing')
  testing.value = true
  try {
    const { opId } = await consoleApi<{ opId: string }>(
      `/api/v1/cells/${encodeURIComponent(cell)}/r2/backend-tests`,
      { method: 'POST', body: { backend, teamId: activeTeam.value, writeTest: writeTest.value } }
    )
    const result = await waitForOp(cell, opId, 45000)
    if (generation === testGeneration)
      probeMessage.value =
        result.status === 'DONE'
          ? (result.result as { empty?: boolean } | null)?.empty === false
            ? t('r2.prefixNotEmpty')
            : writeTest.value
            ? t('r2.readWriteVerified')
            : t('r2.listVerified')
          : (result.error ?? result.status)
  } catch (e) {
    if (generation === testGeneration)
      probeMessage.value = e instanceof Error ? e.message : String(e)
  } finally {
    if (generation === testGeneration) testing.value = false
  }
}
const createError = ref<string | null>(null)
async function submitCreate() {
  createError.value = null
  const name = createName.value.trim()
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(name)) {
    createError.value = t('r2.error.invalidBucketName')
    return
  }
  const backend = backendInput()
  const done = await action.run(
    () => apiCreateR2(activeCell.value, activeTeam.value, name, backend),
    { success: t('r2.bucketCreated') }
  )
  if (done !== undefined) {
    createName.value = ''
    createOpen.value = false

    await refresh()
  } else createError.value = action.error.value ?? t('r2.createFailed')
}

const rowMenu = reactive<{ open: boolean; x: number; y: number; item: R2BucketInfo | null }>({
  open: false,
  x: 0,
  y: 0,
  item: null,
})
function openRowMenu(event: MouseEvent, it: R2BucketInfo) {
  event.preventDefault()
  event.stopPropagation()
  rowMenu.x = Math.min(event.clientX, window.innerWidth - 200)
  rowMenu.y = Math.min(event.clientY, window.innerHeight - 150)
  rowMenu.item = it
  rowMenu.open = true
}
const rowActions = computed(() => [
  { key: 'open', label: t('r2.open'), icon: 'chev' },
  ...(rowMenu.item?.backend
    ? [
        { key: 'probe', label: t('r2.testConnection'), icon: 'redo' },
        { key: 'rotate', label: t('r2.rotateCredentials'), icon: 'key' },
      ]
    : []),
  ...(features.on('r2PublicAccess')
    ? [{ key: 'public', label: t('r2.publicAccess'), icon: 'globe' }]
    : []),
  { key: 'delete', label: rowMenu.item?.backend ? t('r2.detach') : t('common.delete'), icon: 'trash', danger: true },
])
const router = useRouter()
const confirmDelete = ref(false)
function closeConfirmDelete() {
  if (!action.pending.value) confirmDelete.value = false
}
function pickRowAction(key: string) {
  const it = rowMenu.item
  rowMenu.open = false
  if (!it) return
  if (key === 'open') void router.push(`/r2/${encodeURIComponent(it.bucket_name)}/objects`)
  if (key === 'probe') void probe(it)
  if (key === 'rotate') {
    clearCredentials()
    rotate.value = it
  }
  if (key === 'delete') confirmDelete.value = true
  if (key === 'public') publicAccess.value = { ...it }
}
async function submitDelete() {
  const it = rowMenu.item
  if (!it) return
  const done = await action.run(() => apiDeleteR2(activeCell.value, rowMenu.item!.bucket_name), {
    success: (result) =>
      it.backend
        ? t('r2.detachRequested')
        : result.opId
          ? t('r2.deleteStarted')
          : t('r2.bucketDeleted'),
  })
  if (done !== undefined) {
    confirmDelete.value = false
    if (!it.backend && done.opId) purges.mark(it.bucket_name)
    await refresh()
  }
}

const publicAccess = ref<R2BucketInfo | null>(null)
function syncPublicAccess(updated: R2BucketInfo) {
  if (data.value) {
    const index = data.value.buckets.findIndex((b) => b.bucket_name === updated.bucket_name)
    if (index >= 0) data.value.buckets[index] = { ...updated }
  }
  if (publicAccess.value?.bucket_name === updated.bucket_name) publicAccess.value = { ...updated }
}
</script>

<template><div class="wrap pg-r2-list" style="display: flex; flex-direction: column; gap: 20px">
    <div style="display: flex; align-items: flex-end; justify-content: space-between; gap: 16px">
      <div>
        <div class="gl" style="margin-bottom: 6px">{{ t('nav.group.storage') }}</div>
        <h1 style="margin: 0; font-size: 26px; font-weight: 600; letter-spacing: -0.03em">{{ t('r2.title') }}</h1>
        <p class="muted" style="margin: 6px 0 0; font-size: 13.5px">{{ t('r2.subtitle') }}</p>
      </div>
      <UiButton variant="primary" @click="openCreate"><UiIcon name="plus" />{{ t('r2.create') }}</UiButton>
    </div>

    <section class="card" style="padding: 0">
      <div style="display: flex; gap: 10px; align-items: center; padding: 12px 14px; border-bottom: 1px solid var(--b1)">
        <div class="inp" style="width: 280px; display: flex; align-items: center; gap: 8px; padding: 0 10px">
          <UiIcon name="search" />
          <input v-model="query" type="search" :placeholder="t('r2.filterPlaceholder')" :aria-label="t('r2.filterAria')" style="background: none; border: none; outline: none; color: inherit; font: inherit; width: 100%; padding: 7px 0" />
        </div>
        <div style="flex: 1"></div>
        <span v-if="data && !cellResolving" class="muted" style="font-size: 12.5px">{{ t('r2.filteredCount', { filtered: filtered.length, total: items.length }) }}</span>
      </div>
      <table class="tbl">
        <thead><tr><th>{{ t('r2.table.bucket') }}</th><th>{{ t('r2.table.backend') }}</th><th>{{ t('common.team') }}</th><th></th></tr></thead>
        <tbody>
          <UiSkeletonRows v-if="cellResolving || (pending && !data)" :cols="4" />
          <tr v-else-if="error"><td colspan="4" style="padding: 18px; color: var(--err)"><span role="alert">{{ error.message }}</span><UiButton variant="secondary" size="sm" style="margin-left: 10px" :disabled="pending" @click="refresh()">{{ t('common.retry') }}</UiButton></td></tr>
          <tr v-else-if="items.length === 0"><td colspan="4" class="muted" style="padding: 18px">{{ t('r2.empty') }}</td></tr>
          <UiNoMatchesRow v-else-if="filtered.length === 0" :colspan="4" @clear="query = ''" />
          <UiLinkRow v-for="b in filtered" :key="b.bucket_name" :to="`/r2/${encodeURIComponent(b.bucket_name)}/objects`" @contextmenu="openRowMenu($event, b)">
            <td><div class="nm"><NuxtLink :to="`/r2/${encodeURIComponent(b.bucket_name)}/objects`">{{ b.bucket_name }}</NuxtLink></div><div class="sm">{{ b.bucket_id }}</div><div v-if="b.shared_storage === false" class="sm">{{ t('r2.legacy') }}</div></td>
            <td><span>{{ b.backend ? BACKEND_NAMES[b.backend.type === 's3' ? 's3' : 'cloudflare-r2'] : t('r2.cellDefault') }}</span><div v-if="b.backend" class="sm" :title="b.checked_at ? new Date(b.checked_at).toLocaleString(locale) : undefined">{{ b.backend.bucket }}/{{ b.backend.prefix }} · {{ statusLabel('r2Backend', b.backend_state).label }}<span v-if="b.last_probe && b.last_probe !== 'connected'"> · {{ statusLabel('r2Probe', b.last_probe).label }}</span></div></td>
            <td><span class="wk">{{ b.team_id }}</span></td>
            <td style="text-align: right"><UiIconButton icon="more" :size="15" :label="t('common.moreActionsFor', { name: b.bucket_name })" @click.stop="openRowMenu($event, b)" /></td>
          </UiLinkRow>
        </tbody>
      </table>
    </section>

    <UiDialog :open="createOpen" :label="t('r2.createTitle')" width="min(420px, 100%)" :static="action.pending.value || testing" @close="closeCreate">
      <template #title>{{ t('r2.createTitle') }}</template>
      <form class="dlg-body" @submit.prevent="submitCreate">
            <label>{{ t('r2.bucketName') }} <input v-model="createName" class="inp mono" placeholder="my-bucket" autofocus required /></label>

            <label>{{ t('r2.backend') }} <UiSelect v-model="backendType" :aria-label="t('r2.backend')"><option value="default">{{ t('r2.cellDefault') }}</option><option value="cloudflare-r2">{{ BACKEND_NAMES['cloudflare-r2'] }}</option><option value="s3">{{ BACKEND_NAMES.s3 }}</option></UiSelect></label>
            <template v-if="backendType!=='default'">
              <div class="dlg-row">
                <label class="dlg-field">{{ t('r2.remoteBucket') }} <input v-model.trim="remote.bucket" class="inp" required></label>
                <label class="dlg-field">{{ t('r2.prefix') }} <input v-model.trim="remote.prefix" class="inp" :placeholder="t('r2.prefixPlaceholder')"></label>
              </div>
              <label v-if="backendType==='s3'">{{ t('r2.awsRegion') }} <input v-model.trim="remote.region" class="inp" required></label>
              <template v-else>
                <label>{{ t('r2.accountId') }} <input v-model.trim="remote.accountId" class="inp mono" pattern="[0-9a-f]{32}" required></label>
                <label>{{ t('r2.jurisdiction') }} <UiSelect v-model="remote.jurisdiction"><option v-for="j in ['default','eu','us','fedramp']" :key="j">{{ j }}</option></UiSelect></label>
              </template>
              <label>{{ t('r2.accessKeyId') }} <input v-model="remote.accessKeyId" class="inp mono" autocomplete="off" required></label>
              <label>{{ t('r2.secretAccessKey') }} <input v-model="remote.secretAccessKey" class="inp" type="password" autocomplete="new-password" required></label>
              <div class="probe">
                <label class="chk"><input v-model="writeTest" type="checkbox">{{ t('r2.testWrite') }}</label>
                <UiButton type="button" variant="secondary" size="sm" :disabled="testing || !remote.bucket || !remote.accessKeyId || !remote.secretAccessKey" @click="testDraft">{{ t('r2.testConnection') }}</UiButton>
              </div>
              <output v-if="probeMessage" role="status" class="probe-out">{{ probeMessage }}</output>
            </template>
            <p v-if="createError" style="color: var(--err); font-size: 12.5px; margin: 0">{{ createError }}</p>
            <div class="dlg-acts">
              <UiButton variant="secondary" type="button" :disabled="action.pending.value || testing" @click="closeCreate">{{ t('common.cancel') }}</UiButton>
              <UiButton variant="primary" type="submit" :disabled="action.pending.value || testing">{{ t('common.create') }}</UiButton>
            </div>
          </form>
    </UiDialog>
    <UiDialog :open="confirmDelete" width="400px" alert :static="action.pending.value" @close="closeConfirmDelete">
      <template #title>{{ rowMenu.item?.backend ? t('r2.detachTitle', { name: rowMenu.item?.bucket_name ?? '' }) : t('r2.deleteTitle', { name: rowMenu.item?.bucket_name ?? '' }) }}</template>
      <div class="dlg-body">
            <p class="muted" style="font-size: 13px; margin: 0">{{ rowMenu.item?.backend ? t('r2.detachBody') : t('r2.deleteBody') }}</p>
            <div class="dlg-acts">
              <UiButton variant="secondary" :disabled="action.pending.value" @click="closeConfirmDelete">{{ t('common.cancel') }}</UiButton>
              <UiButton variant="primary" style="background: var(--err)" :disabled="action.pending.value" @click="submitDelete">{{ rowMenu.item?.backend ? t('r2.detach') : t('common.delete') }}</UiButton>
            </div>
          </div>
    </UiDialog>
    <UiDialog :open="rotate" :label="t('r2.rotateCredentials')" width="min(440px, 100%)" :static="action.pending.value" @close="closeRotate">
      <template #title>{{ t('r2.rotateTitle', { name: rotate!.bucket_name }) }}</template>
      <form v-if="rotate" class="dlg-body proxy-rotate" @submit.prevent="probe(rotate, true)">
            <label>{{ t('r2.accessKeyId') }} <input v-model="remote.accessKeyId" class="inp mono" required autocomplete="off"></label>
            <label>{{ t('r2.secretAccessKey') }} <input v-model="remote.secretAccessKey" class="inp" required type="password" autocomplete="new-password"></label>
            <p class="dlg-hint">{{ t('r2.rotateHint') }}</p>
            <p v-if="action.error.value" style="color: var(--err); font-size: 12.5px">{{ action.error.value }}</p>
            <div class="dlg-acts">
              <UiButton variant="secondary" type="button" :disabled="action.pending.value" @click="closeRotate">{{ t('common.cancel') }}</UiButton>
              <UiButton variant="primary" type="submit" :disabled="action.pending.value">{{ t('r2.testAndRotate') }}</UiButton>
            </div>
          </form>
    </UiDialog>
    <R2PublicAccessDialog
      v-if="publicAccess && features.on('r2PublicAccess')"
      :cell="activeCell"
      :bucket="publicAccess"
      @close="publicAccess = null"
      @updated="syncPublicAccess"
    />
    <RowMenu v-if="rowMenu.open" :actions="rowActions" :x="rowMenu.x" :y="rowMenu.y" @pick="pickRowAction" @close="rowMenu.open = false" />
  </div></template>

<style scoped>
.dlg { max-height: calc(100dvh - 32px); overflow-y: auto; }
.probe {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.probe .chk {
  display: flex;
  align-items: center;
  gap: 8px;
  color: var(--t1);
  font-size: 13px;
  font-weight: 400;
}
.probe-out {
  padding: 8px 10px;
  border: 1px solid var(--b1);
  border-radius: 8px;
  background: var(--s2);
  font-size: 12.5px;
  overflow-wrap: anywhere;
}
</style>
