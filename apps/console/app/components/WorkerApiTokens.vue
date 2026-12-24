<script setup lang="ts">
import { formatDateOnly } from '~/utils/format'
import { useDirtyGuard } from '~/composables/useDirtyGuard'
import { useI18n } from '~/composables/useI18n'
const props = defineProps<{ cell: string; team: string; worker: string }>()
const { t, locale } = useI18n()
const path =
  '/api/v1/cells/' +
  encodeURIComponent(props.cell) +
  '/teams/' +
  encodeURIComponent(props.team) +
  '/workers/' +
  encodeURIComponent(props.worker) +
  '/api-tokens'
const grants = computed(
  () =>
    [
      ['logs:read', t('workerApiTokens.scope.logsRead')],
      ['metrics:read', t('workerApiTokens.scope.metricsRead')],
      ['code:deploy', t('workerApiTokens.scope.codeDeploy')],
    ] as const
)
type RecordInfo = {
  id: string
  label: string
  scopes: string[]
  createdAt: string
  expiresAt: string
  revokedAt: string | null
}
const tokens = ref<RecordInfo[]>([])
const loaded = ref(false)
const label = ref('')
const selected = ref<string[]>(['logs:read'])
const days = ref(30)
const secret = ref('')
const secretId = ref('')
const confirm = ref('')
const pending = ref(false)
const error = ref('')
const tokenDirty = computed(
  () =>
    label.value !== '' ||
    days.value !== 30 ||
    selected.value.length !== 1 ||
    selected.value[0] !== 'logs:read'
)
useDirtyGuard(tokenDirty)
const { copy } = useCopy()
async function load() {
  const result = await consoleApi<{ tokens: RecordInfo[] }>(path)
  tokens.value = result.tokens
  loaded.value = true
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
    /* Keep a newly issued token until Done is clicked: collapsing the panel
     * must not destroy the only copy. The revoke confirmation resets. */
    confirm.value = ''
  }
}
async function issue() {
  if (!label.value.trim() || !selected.value.length) return
  await run(async () => {
    const { token, record } = await consoleApi<{ token: string; record: RecordInfo }>(path, {
      method: 'POST',
      body: {
        label: label.value,
        scopes: selected.value,
        expiresAt: new Date(Date.now() + days.value * 86_400_000).toISOString(),
      },
    })
    tokens.value = [record, ...tokens.value]
    loaded.value = true
    secret.value = token
    secretId.value = record.id
    label.value = ''
  })
}
function dismissSecret() {
  secret.value = ''
  secretId.value = ''
}
async function revoke(id: string) {
  await run(async () => {
    const { record } = await consoleApi<{ record: RecordInfo }>(path + '/' + id, {
      method: 'DELETE',
    })
    tokens.value = tokens.value.map((r) => (r.id === id ? record : r))
    confirm.value = ''
    if (secretId.value === id) dismissSecret()
  })
}
</script>
<template>
  <details class="card pnl tokens" @toggle="toggle"
    ><summary
      ><span>{{ t('workerApiTokens.title') }}</span
      ><span class="pnl-sub">{{ t('workerApiTokens.subtitle') }}</span></summary
    >
    <form class="pnl-form" @submit.prevent="issue"
      ><fieldset :disabled="pending || !!secret" class="control-row tok-fields">
        <label class="control-field"
          >{{ t('workerApiTokens.label') }} <input v-model.trim="label" required maxlength="80"
        /></label>
        <label class="control-field"
          >{{ t('workerApiTokens.expiresIn') }}
          <UiSelect v-model.number="days"
            ><option v-for="n in [7, 30, 90]" :key="n" :value="n">{{
              t('workerApiTokens.days', { count: n })
            }}</option></UiSelect
          ></label
        >
        <div class="tok-scopes">
          <label v-for="[scope, title] in grants" :key="scope" class="tok-check"
            ><input v-model="selected" type="checkbox" :value="scope" /> {{ title }}</label
          >
        </div>
        <p class="muted" style="font-size: 12.5px; margin: 0">
          <I18nText keypath="workerApiTokens.deployHookNote"
            ><template #endpoint
              ><span class="mono">POST …/workers/{{ worker }}/deploy-hook</span></template
            ></I18nText
          >
        </p>
        <UiButton variant="primary" type="submit" :disabled="!label || !selected.length">{{
          t('workerApiTokens.create')
        }}</UiButton>
      </fieldset></form
    >
    <div v-if="secret" class="pnl-secret"
      ><label class="control-field"
        >{{ t('workerApiTokens.newToken') }}
        <input class="mono" readonly :value="secret" autocomplete="off"
      /></label>
      <div class="pnl-acts tok-secret-acts"
        ><UiButton size="sm" @click="copy(secret)"
          ><UiIcon name="copy" :size="12" />{{ t('workerApiTokens.copy') }}</UiButton
        ><UiButton size="sm" variant="primary" @click="dismissSecret">{{
          t('adminApiKeys.done')
        }}</UiButton></div
      ></div
    >
    <p v-if="error" role="alert">{{ error }}</p>
    <table v-if="tokens.length" class="tbl"
      ><thead
        ><tr
          ><th>{{ t('workerApiTokens.col.label') }}</th
          ><th>{{ t('workerApiTokens.col.permissions') }}</th
          ><th>{{ t('workerApiTokens.col.expiry') }}</th
          ><th class="tok-right" :aria-label="t('common.actions')"></th></tr
      ></thead>
      <tbody
        ><tr v-for="r in tokens" :key="r.id"
          ><td
            >{{ r.label }}<div class="sm mono">{{ r.id }}</div></td
          ><td
            ><span class="tok-scopes-list"
              ><UiBadge v-for="s in r.scopes" :key="s" tone="neu">{{ s }}</UiBadge></span
            ></td
          ><td>{{ formatDateOnly(r.expiresAt) }}</td>
          <td v-if="r.revokedAt" class="tok-right"
            ><UiBadge tone="err" dot>{{ t('workspace.teamMembership.revoked') }}</UiBadge></td
          ><td v-else-if="Date.parse(r.expiresAt) <= Date.now()" class="tok-right"
            ><UiBadge tone="warn" dot>{{ t('workerApiTokens.expired') }}</UiBadge></td
          >
          <td v-else-if="confirm === r.id" class="tok-right"
            ><span class="pnl-acts tok-row-acts"
              ><UiButton size="sm" class="danger" :disabled="pending" @click="revoke(r.id)">{{
                t('sessions.confirmRevoke')
              }}</UiButton
              ><UiButton size="sm" @click="confirm = ''">{{ t('common.cancel') }}</UiButton></span
            ></td
          >
          <td v-else class="tok-right"
            ><UiButton size="sm" class="danger" :disabled="pending" @click="confirm = r.id">{{
              t('sessions.revoke')
            }}</UiButton></td
          >
        </tr></tbody
      ></table
    >
    <UiSkeleton v-else-if="!loaded && !error" :lines="3" :label="t('workerApiTokens.loading')" />
    <p v-else-if="loaded && !error" class="pnl-empty">{{ t('workerApiTokens.empty') }}</p>
  </details>
</template>
<style scoped>
.tokens {
  overflow-x: auto;
}
.tok-fields {
  border: 0;
  margin: 0;
  padding: 0;
  min-width: 0;
}
.tok-scopes {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 14px;
  align-items: center;
  min-height: 32px;
}
.tok-check {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: var(--t2);
  font-size: 12.5px;
}
.tok-scopes-list {
  display: inline-flex;
  flex-wrap: wrap;
  gap: 4px;
}
.tok-right {
  width: 1%;
  white-space: nowrap;
  text-align: right;
}
.tok-row-acts {
  justify-content: flex-end;
  margin-left: 0;
  flex-wrap: nowrap;
}
.tok-secret-acts {
  justify-content: flex-end;
}
</style>
