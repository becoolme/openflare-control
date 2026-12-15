<script setup lang="ts">
import type {
  GitBuildVariable,
  GitPreviewInfo,
  GitPreviewSettingsInfo,
} from '~/composables/useConsoleApi'
/* Pull request previews for one project (a Worker with a git binding):
 * opt-in settings, the per-PR list, approval of fork heads, share links and
 * teardown. Everything is operator-only on the plane (`git-deploy` scope). */
const props = defineProps<{ cell: string; team: string; worker: string }>()
const base =
  '/api/v1/cells/' +
  encodeURIComponent(props.cell) +
  '/teams/' +
  encodeURIComponent(props.team) +
  '/workers/' +
  encodeURIComponent(props.worker) +
  '/git-deploy'
const LIVE = ['AWAITING_APPROVAL', 'QUOTA_BLOCKED', 'BLOCKED', 'ACTIVE', 'TEARDOWN_PENDING']
const APPROVABLE = ['AWAITING_APPROVAL', 'QUOTA_BLOCKED', 'BLOCKED']
const settings = ref<GitPreviewSettingsInfo | null>(null)
const form = reactive({
  enabled: false,
  ttlDays: 7,
  approvalLabel: '',
  accessMode: 'TOKEN' as 'TOKEN' | 'PUBLIC',
  allowResourceBindings: false,
})
const environment = ref<GitBuildVariable[]>([])
const previews = ref<GitPreviewInfo[]>([])
const showClosed = ref(false)
const confirm = ref('')
const pending = ref(false)
const error = ref('')
const saved = ref(false)
const tornDownCount = ref(0)
const confirmSave = ref(false)
const { copy } = useCopy()

const visible = computed(() =>
  showClosed.value ? previews.value : previews.value.filter((p) => LIVE.includes(p.status))
)
const liveCount = computed(() => previews.value.filter((p) => LIVE.includes(p.status)).length)
/** Saving while turning previews off, or shortening the lifetime below the
 *  saved one, tears existing previews down on the server. */
const saveRisk = computed(() => {
  if (!settings.value?.enabled) return ''
  if (!form.enabled) return 'turns previews off'
  const nextSeconds = Math.min(90, Math.max(1, Math.round(form.ttlDays))) * 86400
  if (nextSeconds < settings.value.ttlSeconds) return 'shortens the preview lifetime'
  return ''
})

function fill(next: GitPreviewSettingsInfo) {
  settings.value = next
  form.enabled = next.enabled
  form.ttlDays = Math.max(1, Math.round(next.ttlSeconds / 86400))
  form.approvalLabel = next.approvalLabel ?? ''
  form.accessMode = next.accessMode
  form.allowResourceBindings = next.allowResourceBindings
  environment.value = next.environment.map((v) => ({ ...v }))
}

async function load() {
  const [s, list] = await Promise.all([
    consoleApi<{ settings: GitPreviewSettingsInfo }>(base + '/preview-settings'),
    consoleApi<{ previews: GitPreviewInfo[] }>(base + '/previews?state=all&limit=100'),
  ])
  fill(s.settings)
  previews.value = list.previews
}

async function run(fn: () => Promise<void>) {
  if (pending.value) return
  error.value = ''
  pending.value = true
  try {
    await fn()
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    pending.value = false
  }
}

async function toggle(event: Event) {
  if ((event.target as HTMLDetailsElement).open) await run(load)
  else {
    confirm.value = ''
    confirmSave.value = false
    saved.value = false
    tornDownCount.value = 0
  }
}

function invalidateSave() {
  confirmSave.value = false
  saved.value = false
  tornDownCount.value = 0
}
async function reloadPreviews() {
  invalidateSave()
  await run(load)
}
async function save() {
  if (saveRisk.value && !confirmSave.value) {
    confirmSave.value = true
    return
  }
  confirmSave.value = false
  await run(async () => {
    const result = await consoleApi<{ settings: GitPreviewSettingsInfo; tornDown: number }>(
      base + '/preview-settings',
      {
        method: 'PUT',
        body: {
          enabled: form.enabled,
          ttlSeconds: Math.min(90, Math.max(1, Math.round(form.ttlDays))) * 86400,
          approvalLabel: form.approvalLabel.trim() || null,
          accessMode: form.accessMode,
          allowResourceBindings: form.allowResourceBindings,
          environment: environment.value,
        },
      }
    )
    fill(result.settings)
    saved.value = true
    tornDownCount.value = result.tornDown
    if (result.tornDown) await load()
  })
}

function replace(next: GitPreviewInfo) {
  previews.value = previews.value.map((p) => (p.previewId === next.previewId ? next : p))
}

async function approve(preview: GitPreviewInfo) {
  await run(async () => {
    const result = await consoleApi<{ preview: GitPreviewInfo }>(
      base + '/previews/' + encodeURIComponent(preview.previewId) + '/approve',
      { method: 'POST', body: { headSha: preview.headSha } }
    )
    replace(result.preview)
  })
}

async function share(preview: GitPreviewInfo) {
  if (preview.accessMode === 'PUBLIC') return copy(preview.url)
  await run(async () => {
    const result = await consoleApi<{ accessUrl: string }>(
      base + '/previews/' + encodeURIComponent(preview.previewId) + '/link',
      { method: 'POST', body: {} }
    )
    await copy(result.accessUrl)
  })
}

async function remove(preview: GitPreviewInfo) {
  confirm.value = ''
  await run(async () => {
    const result = await consoleApi<{ preview: GitPreviewInfo | null }>(
      base + '/previews/' + encodeURIComponent(preview.previewId),
      { method: 'DELETE' }
    )
    if (result.preview) replace(result.preview)
  })
}

function tone(status: string): 'ok' | 'warn' | 'err' | 'neu' {
  if (status === 'ACTIVE') return 'ok'
  if (APPROVABLE.includes(status)) return 'warn'
  if (status === 'ORPHANED') return 'err'
  return 'neu'
}
const label = (status: string) => status.toLowerCase().replaceAll('_', ' ')
</script>
<template>
  <details class="card pnl previews" @toggle="toggle"
    ><summary
      ><span>Pull request previews</span
      ><span class="pnl-sub">One isolated Worker per open pull request</span></summary
    >
    <form class="pnl-form" @submit.prevent="save"
      ><fieldset
        :disabled="pending || !settings"
        class="pv-fields"
        @input="saved = false"
        @change="saved = false"
      >
        <label class="pv-check"
          ><input v-model="form.enabled" type="checkbox" name="enabled" @change="invalidateSave" />
          Build previews for pull requests to the production branch</label
        >
        <div class="control-row">
          <label class="control-field"
            >Lifetime (days)
            <input
              v-model.number="form.ttlDays"
              type="number"
              min="1"
              max="90"
              name="ttl"
              @input="invalidateSave"
          /></label>
          <label class="control-field"
            >Fork approval label
            <input
              v-model="form.approvalLabel"
              maxlength="100"
              name="approvalLabel"
              placeholder="none (approve in console)"
              @input="invalidateSave"
          /></label>
          <label class="control-field"
            >Access
            <UiSelect
              v-model="form.accessMode"
              name="accessMode"
              @update:model-value="invalidateSave"
              ><option value="TOKEN">Protected (share link)</option
              ><option value="PUBLIC">Public</option></UiSelect
            ></label
          >
        </div>
        <label class="pv-check"
          ><input
            v-model="form.allowResourceBindings"
            type="checkbox"
            name="resources"
            @change="invalidateSave"
          />
          Allow KV, R2, D1, queue producer, service and Hyperdrive bindings (shared with
          production)</label
        >
        <p v-if="saveRisk" class="pnl-note" role="alert">
          Warning: saving {{ saveRisk }}. Existing previews may be torn down.
        </p>
        <p class="pnl-note"
          >Previews never receive production variables or build secrets. Only the preview variables
          below are injected.</p
        >
        <GitBuildVariables v-model="environment" @update:model-value="invalidateSave" />
      </fieldset>
      <div class="pv-foot">
        <span v-if="settings?.previewDomain" class="pnl-note mono"
          >pr-&lt;n&gt;--{{ worker }}.{{ settings.previewDomain }}</span
        ><span v-else-if="settings" class="pnl-note" role="alert"
          >No preview domain configured (PLANE_PREVIEW_DOMAIN)</span
        >
        <span v-if="saved" class="pnl-note" role="status"
          >Saved<template v-if="tornDownCount">
            — {{ tornDownCount }} preview{{ tornDownCount === 1 ? '' : 's' }} torn down</template
          ></span
        >
        <div class="pnl-acts">
          <UiButton size="sm" :disabled="pending" @click="reloadPreviews">Reload</UiButton>
          <UiButton variant="primary" type="submit" :disabled="pending || !settings"
            >Save preview settings</UiButton
          >
        </div>
      </div>
      <div
        v-if="confirmSave && saveRisk"
        class="pv-confirm"
        role="alertdialog"
        aria-label="Confirm preview settings save"
      >
        <span>
          Save anyway? This {{ saveRisk }} and tears down existing previews{{
            liveCount ? ` (${liveCount} live)` : ''
          }}.
        </span>
        <UiButton size="sm" class="danger" type="submit" :disabled="pending">Confirm save</UiButton>
        <UiButton size="sm" type="button" :disabled="pending" @click="confirmSave = false"
          >Cancel</UiButton
        >
      </div></form
    >
    <p v-if="error" role="alert">{{ error }}</p>
    <label v-if="previews.length" class="pv-check pv-filter"
      ><input v-model="showClosed" type="checkbox" name="showClosed" /> Show closed and expired
      previews</label
    >
    <table v-if="visible.length" class="tbl"
      ><thead
        ><tr
          ><th>Pull request</th><th>Status</th><th>Preview</th><th>Expires</th
          ><th class="pv-right" aria-label="Actions"></th></tr
      ></thead>
      <tbody
        ><tr v-for="p in visible" :key="p.previewId" :data-preview="p.prNumber"
          ><td
            >#{{ p.prNumber }}
            <UiBadge v-if="p.isFork" tone="warn">fork</UiBadge>
            <div class="sm mono">{{ p.headBranch ?? '' }} · {{ p.headSha.slice(0, 7) }}</div></td
          ><td
            ><UiBadge :tone="tone(p.status)" dot>{{ label(p.status) }}</UiBadge>
            <div v-if="p.statusReason" class="sm">{{ p.statusReason }}</div></td
          ><td class="mono sm">{{ p.hostname }}</td
          ><td class="sm">{{
            LIVE.includes(p.status) && p.expiresAt
              ? new Date(p.expiresAt).toLocaleDateString()
              : '—'
          }}</td>
          <td class="pv-right"
            ><span v-if="confirm === p.previewId" class="pnl-acts"
              ><UiButton size="sm" class="danger" :disabled="pending" @click="remove(p)"
                >Confirm delete</UiButton
              ><UiButton size="sm" @click="confirm = ''">Cancel</UiButton></span
            ><span v-else-if="LIVE.includes(p.status)" class="pnl-acts"
              ><UiButton
                v-if="APPROVABLE.includes(p.status)"
                size="sm"
                variant="primary"
                :disabled="pending"
                :title="'Build commit ' + p.headSha"
                @click="approve(p)"
                >{{ p.status === 'AWAITING_APPROVAL' ? 'Approve' : 'Retry' }}
                {{ p.headSha.slice(0, 7) }}</UiButton
              ><UiButton
                v-if="p.status === 'ACTIVE'"
                size="sm"
                :disabled="pending"
                @click="share(p)"
                ><UiIcon name="copy" :size="12" />Copy link</UiButton
              ><UiButton
                v-if="p.status !== 'TEARDOWN_PENDING'"
                size="sm"
                class="danger"
                :disabled="pending"
                @click="confirm = p.previewId"
                >Delete</UiButton
              ></span
            ></td
          >
        </tr></tbody
      ></table
    >
    <p v-else-if="settings && !error" class="pnl-empty">{{
      settings.enabled ? 'No open pull request previews.' : 'Previews are off for this project.'
    }}</p>
  </details>
</template>
<style scoped>
.previews {
  overflow-x: auto;
}
.pv-fields {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
  margin: 0;
  padding: 0;
  border: 0;
}
.pv-check {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
}
.pv-filter {
  margin: 12px 0 4px;
}
.pv-foot {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 12px;
  padding-top: 12px;
  margin-top: 12px;
  border-top: 1px solid var(--b1);
}
.pv-foot .pnl-acts {
  margin-left: auto;
}
.pv-confirm {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 12px;
  padding-top: 10px;
  font-size: 13px;
}
.pv-right {
  text-align: right;
  white-space: nowrap;
}
</style>
