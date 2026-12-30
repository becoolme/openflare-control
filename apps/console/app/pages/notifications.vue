<script setup lang="ts">
import { formatDate } from '~/utils/format'
import { useConsoleAuth } from '~/composables/useConsoleAuth'
import { useI18n } from '~/composables/useI18n'
import { useDirtyGuard } from '~/composables/useDirtyGuard'
import { statusLabel } from '~/utils/statusLabel'
import { notificationEventDescription } from '~/utils/serverCopy'
import { useCopy } from '~/composables/useCopy'
/** Notification channels: signed webhooks, Slack, Discord, Gotify, Telegram, ntfy,
 *  Pushover, Lark, Mattermost and email, per team or
 *  installation-wide. Events fan out through the plane's outbox with retries;
 *  see docs/notifications.md for payloads and signature verification. */
definePageMeta({
  nav: 'Notifications',
  crumbs: () => [{ label: 'notifications' }],
})

const { t } = useI18n()
const { copy } = useCopy()

interface EventType {
  type: string
  scope: 'team' | 'global'
  severity: 'info' | 'warning' | 'error'
  emitted: boolean
  description: string
}
interface Channel {
  id: string
  teamId: string | null
  kind:
    | 'webhook'
    | 'slack'
    | 'discord'
    | 'gotify'
    | 'telegram'
    | 'ntfy'
    | 'pushover'
    | 'lark'
    | 'mattermost'
    | 'email'
  name: string
  enabled: boolean
  events: string[]
  url?: string
  recipients?: string[]
  createdAt: string
  lastDelivery: { status: string; at: string; error: string | null } | null
}
interface Delivery {
  id: string
  eventType: string
  status: string
  attempts: number
  maxAttempts: number
  lastStatusCode: number | null
  lastError: string | null
  createdAt: string
}

const {
  activeTeam,
  teams,
  pending: teamsPending,
  error: teamsError,
  refresh: refreshTeams,
} = useTeamSelection()
onMounted(() => {
  if (teams.value.length === 0) void refreshTeams()
})

// '' = installation-wide (operator) channels; otherwise a team id.
const scope = ref<string>('')
const base = computed(() =>
  scope.value
    ? `/api/v1/teams/${encodeURIComponent(scope.value)}/notifications/channels`
    : '/api/v1/notifications/channels'
)

/* One runner per operation kind: a shared runner drops a second click
 * while its first run is pending (see useAction), so concurrent actions
 * on other channels would vanish silently. Row buttons also disable
 * while their own kind — or any action for their channel — is busy. */
const createAction = useAction()
const editAction = useAction()
const testAction = useAction()
const toggleAction = useAction()
const rotateAction = useAction()
const revealAction = useAction()
const removeAction = useAction()
const deliveriesAction = useAction()
const busyChannels = reactive<Record<string, boolean>>({})
const channelBusy = (channel: Channel) => busyChannels[channel.id] === true
async function withChannelBusy<T>(channel: Channel, run: () => Promise<T>): Promise<T | undefined> {
  const epoch = generation
  if ((channel.teamId ?? '') !== scope.value || channelBusy(channel)) return undefined
  busyChannels[channel.id] = true
  try {
    const result = await run()
    return epoch === generation ? result : undefined
  } finally {
    if (epoch === generation) busyChannels[channel.id] = false
  }
}
const {
  data: catalog,
  pending: catalogPending,
  error: catalogError,
  refresh: refreshCatalog,
} = useLazyAsyncData('notification-event-types', () =>
  consoleApi<{ smtpConfigured: boolean; eventTypes: EventType[] }>(
    '/api/v1/notifications/event-types'
  )
)
const { data, pending, error, refresh } = useLazyAsyncData(
  // Keyed per scope, so one scope's channels never stand in for another's.
  () => `notification-channels:${scope.value}`,
  () => consoleApi<Channel[]>(base.value),
  { watch: [base] }
)
const channels = computed(() =>
  (data.value ?? []).filter((channel) => (channel.teamId ?? '') === scope.value)
)
const { principal, legacyBasicAuth } = useConsoleAuth()
const isAdmin = computed(
  () => legacyBasicAuth.value || principal.value?.kind === 'admin'
)
const smtpConfigured = computed(() => catalog.value?.smtpConfigured === true)
// Team channels only see team-scoped events; global channels see everything.
const eventTypes = computed(() =>
  (catalog.value?.eventTypes ?? []).filter((e) => !scope.value || e.scope === 'team')
)

const showCreate = ref(false)
/** The channel the form edits, or null when it creates one. */
const editing = ref<Channel | null>(null)
const kind = ref<Channel['kind']>('webhook')
const name = ref('')
const url = ref('')
const recipients = ref('')
const picked = reactive<Record<string, boolean>>({})
const createError = ref<string | null>(null)
const pickedEvents = () => Object.keys(picked).filter((key) => picked[key])
const splitRecipients = (text: string) =>
  text
    .split(/[\s,;]+/)
    .map((r) => r.trim())
    .filter(Boolean)
const editDirty = (channel: Channel) =>
  name.value !== channel.name ||
  url.value !== '' ||
  (channel.kind === 'email' &&
    splitRecipients(recipients.value).join(',') !== (channel.recipients ?? []).join(',')) ||
  pickedEvents().sort().join(' ') !== channel.events.slice().sort().join(' ')
const createDirty = computed(() => {
  if (!showCreate.value) return false
  if (editing.value) return editDirty(editing.value)
  return (
    kind.value !== 'webhook' ||
    name.value !== '' ||
    url.value !== '' ||
    recipients.value !== '' ||
    Object.values(picked).some(Boolean)
  )
})
const { confirmDiscard } = useDirtyGuard(createDirty, { contextSensitive: false })
let generation = 0
let secretRequest = 0
let deliveryRequest = 0
let formGeneration = 0
let scopeRequest = 0
async function switchScope(next: unknown) {
  if (typeof next !== 'string') return
  const request = ++scopeRequest
  if (
    next === scope.value ||
    (createDirty.value && !(await confirmDiscard())) ||
    request !== scopeRequest
  )
    return
  generation++
  closeForm()
  revealed.value = null
  copied.value = false
  openDeliveries.value = null
  deliveries.value = []
  channelConfirm.value = null
  for (const id of Object.keys(busyChannels)) delete busyChannels[id]
  scope.value = next
}
const revealed = ref<{ name: string; secret: string } | null>(null)

const URL_PLACEHOLDERS: Record<string, string> = {
  webhook: 'https://hooks.example.com/openflare',
  slack: 'https://hooks.slack.com/services/T…/B…/…',
  discord: 'https://discord.com/api/webhooks/…/…',
  gotify: 'https://gotify.example/message?token=…',
  telegram: 'https://api.telegram.org/bot<token>/sendMessage?chat_id=<id>',
  ntfy: 'https://ntfy.sh/<topic>',
  pushover: 'https://api.pushover.net/1/messages.json?token=<app>&user=<user>',
  lark: 'https://open.larksuite.com/open-apis/bot/v2/hook/…',
  mattermost: 'https://mattermost.example/hooks/…',
}
const urlPlaceholder = computed(() => URL_PLACEHOLDERS[kind.value] ?? URL_PLACEHOLDERS.webhook!)
const urlHint = computed(() =>
  t(`notifications.hint.${URL_PLACEHOLDERS[kind.value] ? kind.value : 'webhook'}`)
)

function resetForm() {
  formGeneration++
  editing.value = null
  kind.value = 'webhook'
  name.value = ''
  url.value = ''
  recipients.value = ''
  for (const key of Object.keys(picked)) delete picked[key]
  createError.value = null
}

function openCreate() {
  resetForm()
  showCreate.value = true
}

function closeForm() {
  showCreate.value = false
  resetForm()
}

/** Edit a channel in place: its id, delivery history and signing secret
 *  stay. The plane never returns a stored URL in full, so the URL field
 *  starts empty and is sent only when filled in. */
function startEdit(channel: Channel) {
  if (channelBusy(channel)) return
  resetForm()
  editing.value = channel
  kind.value = channel.kind
  name.value = channel.name
  recipients.value = (channel.recipients ?? []).join(', ')
  for (const event of channel.events) picked[event] = true
  showCreate.value = true
}

function submitChannel() {
  return editing.value ? saveChannel(editing.value) : createChannel()
}

async function saveChannel(channel: Channel) {
  const form = formGeneration
  createError.value = null
  const body: Record<string, unknown> = { name: name.value, events: pickedEvents() }
  if (channel.kind === 'email') body.recipients = splitRecipients(recipients.value)
  else if (url.value.trim()) body.url = url.value.trim()
  const saved = await withChannelBusy(channel, () =>
    editAction.run(
      () =>
        consoleApi<Channel>(channelPath(channel), {
          method: 'PATCH',
          body: JSON.stringify(body),
        }),
      { success: t('notifications.channelSaved', { name: name.value }) }
    )
  )
  if (form !== formGeneration) return
  if (saved === undefined) {
    createError.value = editAction.error.value
    return
  }
  closeForm()
  await refresh()
}

async function createChannel() {
  const form = formGeneration
  const token = ++secretRequest
  createError.value = null
  const events = pickedEvents()
  const body =
    kind.value === 'email'
      ? {
          kind: 'email',
          name: name.value,
          recipients: splitRecipients(recipients.value),
          events,
        }
      : { kind: kind.value, name: name.value, url: url.value, events }
  const created = await createAction.run(
    () =>
      consoleApi<Channel & { secret?: string }>(base.value, {
        method: 'POST',
        body: JSON.stringify(body),
      }),
    { success: t('notifications.channelCreated') }
  )
  if (form !== formGeneration) return
  if (created === undefined) {
    createError.value = createAction.error.value
    return
  }
  if (created.secret && token === secretRequest)
    revealed.value = { name: created.name, secret: created.secret }
  closeForm()
  await refresh()
}

const channelPath = (channel: Channel) => `${base.value}/${encodeURIComponent(channel.id)}`

async function toggle(channel: Channel) {
  if (channelBusy(channel)) return
  const epoch = generation
  await withChannelBusy(channel, () =>
    toggleAction.run(
      () =>
        consoleApi(channelPath(channel), {
          method: 'PATCH',
          body: JSON.stringify({ enabled: !channel.enabled }),
        }),
      {
        success: channel.enabled
          ? t('notifications.channelDisabled', { name: channel.name })
          : t('notifications.channelEnabled', { name: channel.name }),
      }
    )
  )
  if (epoch === generation) await refresh()
}

async function sendTest(channel: Channel) {
  const result = await withChannelBusy(channel, () =>
    testAction.run(() =>
      consoleApi<{ ok: boolean; statusCode: number | null; error: string | null }>(
        `${channelPath(channel)}/test`,
        { method: 'POST' }
      )
    )
  )
  if (result === undefined) return
  const toast = useToasts()
  if (result.ok) toast.ok(t('notifications.testDelivered', { name: channel.name }))
  else
    toast.err(
      t('notifications.testFailed', { detail: result.error ?? `HTTP ${result.statusCode}` })
    )
  await refresh()
}

type ChannelConfirm = { kind: 'rotate' | 'delete'; channel: Channel }
const channelConfirm = ref<ChannelConfirm | null>(null)
const channelConfirmCopy = computed(() => {
  const pending = channelConfirm.value
  if (!pending) return null
  const name = pending.channel.name
  if (pending.kind === 'rotate') {
    return {
      title: t('notifications.rotateSecretTitle'),
      body: t('notifications.rotateSecretConfirm', { name }),
      confirm: t('notifications.confirmRotateAction'),
    }
  }
  return {
    title: t('notifications.deleteTitle'),
    body: t('notifications.deleteConfirm', { name }),
    confirm: t('notifications.confirmDeleteAction'),
  }
})
const channelConfirmPending = computed(() => {
  const pending = channelConfirm.value
  if (!pending) return false
  return (
    channelBusy(pending.channel) ||
    (pending.kind === 'rotate' ? rotateAction.pending.value : removeAction.pending.value)
  )
})
function requestRotate(channel: Channel) {
  if (channelBusy(channel)) return
  channelConfirm.value = { kind: 'rotate', channel }
}

function requestRemove(channel: Channel) {
  if (channelBusy(channel)) return
  channelConfirm.value = { kind: 'delete', channel }
}

function cancelChannelConfirm() {
  if (channelConfirmPending.value) return
  channelConfirm.value = null
}

async function confirmChannelAction() {
  const pending = channelConfirm.value
  if (!pending || channelConfirmPending.value) return
  const channel = pending.channel
  if (pending.kind === 'rotate') {
    const token = ++secretRequest
    const result = await withChannelBusy(channel, () =>
      rotateAction.run(
        () =>
          consoleApi<{ secret: string }>(`${channelPath(channel)}/rotate-secret`, {
            method: 'POST',
          }),
        { success: t('notifications.secretRotated') }
      )
    )
    if (result === undefined) return
    channelConfirm.value = null
    if (token === secretRequest) revealed.value = { name: channel.name, secret: result.secret }
    return
  }
  const done = await withChannelBusy(channel, () =>
    removeAction.run(
      async () => {
        await consoleApi(channelPath(channel), { method: 'DELETE' })
        return true
      },
      { success: t('notifications.channelDeleted', { name: channel.name }) }
    )
  )
  if (done === undefined) return
  channelConfirm.value = null
  if (openDeliveries.value === channel.id) openDeliveries.value = null
  if (editing.value?.id === channel.id) closeForm()
  await refresh()
}

async function revealSecret(channel: Channel) {
  const token = ++secretRequest
  const result = await withChannelBusy(channel, () =>
    revealAction.run(() =>
      consoleApi<{ secret: string }>(`${channelPath(channel)}/reveal-secret`, { method: 'POST' })
    )
  )
  if (result !== undefined && token === secretRequest)
    revealed.value = { name: channel.name, secret: result.secret }
}

const openDeliveries = ref<string | null>(null)
const deliveries = ref<Delivery[]>([])
async function showDeliveries(channel: Channel) {
  const token = ++deliveryRequest
  if (openDeliveries.value === channel.id) {
    openDeliveries.value = null
    return
  }
  const list = await withChannelBusy(channel, () =>
    deliveriesAction.run(() => consoleApi<Delivery[]>(`${channelPath(channel)}/deliveries`))
  )
  if (list === undefined || token !== deliveryRequest) return
  deliveries.value = list
  openDeliveries.value = channel.id
}

const fmtDate = (iso: string | null) => (iso ? formatDate(iso) : '—')
const copied = ref(false)
async function copySecret(secret: string) {
  const epoch = generation
  const ok = await copy(secret)
  if (epoch !== generation) return
  if (!ok) {
    copied.value = false
    return
  }
  copied.value = true
  setTimeout(() => (copied.value = false), 1500)
}
</script>

<template>
  <div class="wrap pg-notifications" style="display: flex; flex-direction: column; gap: 20px">
    <div class="pg-head">
      <div>
        <div class="gl" style="margin-bottom: 6px">{{ t('nav.Operations') }}</div>
        <h1 style="margin: 0; font-size: 26px; font-weight: 600; letter-spacing: -0.03em">
          {{ t('notifications.title') }}
        </h1>
        <p class="muted" style="margin: 6px 0 0; font-size: 13.5px; max-width: 720px">
          {{ t('notifications.subtitle') }}
        </p>
      </div>
      <UiButton v-if="!showCreate" variant="primary" @click="openCreate">
        <UiIcon name="plus" />{{ t('notifications.addChannel') }}
      </UiButton>
    </div>

    <div style="display: flex; gap: 10px; align-items: center; flex-wrap: wrap">
      <span class="muted sm">{{ t('notifications.scope') }}</span>
      <UiSelect :model-value="scope" @update:model-value="switchScope" :aria-label="t('notifications.scopeAria')" style="width: 260px">
        <option value="">{{ t('notifications.installationWide') }}</option>
        <option v-if="teamsPending && !teams.length" disabled value="__loading">{{ t('common.loading') }}</option>
        <option v-for="team in teams" :key="team.teamId" :value="team.teamId">{{ t('notifications.teamOption', { name: team.name || team.teamId }) }}</option>
      </UiSelect>
      <UiButton v-if="!scope && activeTeam" @click="switchScope(activeTeam)">{{ t('notifications.useActiveTeam') }}</UiButton>
    </div>

    <div v-if="teamsError" role="alert" data-test="notification-team-scope-error" class="card" style="padding: 12px 16px; color: var(--err); font-size: 13px">
      {{ t('notifications.teamScopesLoadFailed', { message: teamsError }) }}
      <UiButton variant="secondary" size="sm" style="margin-left: 10px" :disabled="teamsPending" @click="refreshTeams()">{{ t('common.retry') }}</UiButton>
    </div>

    <section v-if="revealed" class="card pnl">
      <div class="pnl-secret">
        <h2 class="pnl-t">{{ t('notifications.secretTitle', { name: revealed.name }) }}</h2>
        <div style="display: flex; gap: 8px; align-items: center; flex-wrap: wrap">
          <code class="mono" style="flex: 1 1 280px; font-size: 13px; word-break: break-all">{{ revealed.secret }}</code>
          <UiButton variant="secondary" size="sm" @click="copySecret(revealed.secret)"><UiIcon name="copy" :size="12" />{{ copied ? t('common.copied') : t('common.copy') }}</UiButton>
          <UiButton variant="secondary" size="sm" @click="revealed = null">{{ t('notifications.done') }}</UiButton>
        </div>
      </div>
    </section>

    <section v-if="showCreate" class="card pnl">
      <header class="pnl-h">
        <h2 class="pnl-t">{{ editing ? t('notifications.editChannel', { name: editing.name }) : t('notifications.newChannel') }}</h2>
        <p v-if="editing" class="muted sm" style="margin: 4px 0 0" data-test="notification-edit-keeps">{{ t('notifications.editKeeps') }}</p>
      </header>
      <form class="pnl-form notif-form" data-test="notification-channel-form" @submit.prevent="submitChannel">
        <UiFormGrid>
          <UiField
            :label="t('notifications.type')"
            :hint="catalog && !smtpConfigured && !isAdmin ? t('notifications.emailAskAdmin') : ''"
          >
            <UiSelect v-model="kind" :aria-label="t('notifications.typeAria')" :disabled="!!editing">
              <option value="webhook">Webhook</option>
              <option value="slack">Slack</option>
              <option value="discord">Discord</option>
              <option value="gotify">Gotify</option>
              <option value="telegram">Telegram</option>
              <option value="ntfy">ntfy</option>
              <option value="pushover">Pushover</option>
              <option value="lark">Lark</option>
              <option value="mattermost">Mattermost</option>
              <option value="email" :disabled="!smtpConfigured">{{
                !catalog || smtpConfigured
                  ? t('notifications.email')
                  : t('notifications.emailNotConfigured')
              }}</option>
            </UiSelect>
          </UiField>
          <UiField :label="t('common.name')">
            <input v-model="name" required maxlength="80" class="inp" placeholder="ops-alerts">
          </UiField>
          <UiField
            v-if="kind !== 'email'"
            :label="t('notifications.urlLabel')"
            :hint="editing ? t('notifications.urlKeep') : urlHint"
            span
          >
            <input v-model="url" :required="!editing" type="url" class="inp" name="url" :placeholder="editing ? editing.url : urlPlaceholder">
          </UiField>
          <UiField v-else :label="t('notifications.recipientsLabel')" span>
            <input v-model="recipients" required class="inp" placeholder="oncall@example.com, ops@example.com">
          </UiField>
        </UiFormGrid>
        <p
          v-if="catalog && !smtpConfigured && isAdmin"
          class="pnl-note"
          data-test="notification-smtp-setup"
          >{{ t('notifications.emailSetup') }}
          <NuxtLink class="lnk" to="/settings?tab=platform">{{
            t('notifications.emailSetupLink')
          }}</NuxtLink></p
        >

        <fieldset class="events">
          <legend class="sm muted">{{ t('notifications.events') }}</legend>
          <div v-if="catalogError" role="alert" class="events-err">{{ t('notifications.catalogLoadFailed', { message: catalogError.message }) }}<UiButton size="sm" class="events-retry" @click="refreshCatalog()">{{ t('common.retry') }}</UiButton></div>
          <p v-else-if="catalogPending && !catalog" class="muted sm">{{ t('notifications.catalogLoading') }}</p>
          <p v-else-if="eventTypes.length === 0" class="muted sm">{{ t('notifications.catalogEmpty') }}</p>
          <label v-for="e in eventTypes" :key="e.type" class="chk-inline ntf-ev">
            <input v-model="picked[e.type]" type="checkbox">
            <span class="ntf-ev-text"><span class="mono">{{ e.type }}</span> <span class="ntf-ev-desc">— {{ notificationEventDescription(t, e) }}</span></span>
          </label>
        </fieldset>

        <UiFormActions>
          <template v-if="createError" #start><span role="alert">{{ createError }}</span></template>
          <UiButton size="sm" @click="closeForm">{{ t('common.cancel') }}</UiButton>
          <UiButton v-if="editing" variant="primary" size="sm" type="submit" data-test="notification-save" :disabled="!!catalogError || (catalogPending && !catalog) || channelBusy(editing)" :loading="editAction.pending.value">{{ t('notifications.saveChannel') }}</UiButton>
          <UiButton v-else variant="primary" size="sm" type="submit" :disabled="createAction.pending.value || !!catalogError || (catalogPending && !catalog)">{{ t('notifications.createChannel') }}</UiButton>
        </UiFormActions>
      </form>
    </section>

    <section class="card" style="padding: 0">
      <table class="tbl">
        <thead>
          <tr><th>{{ t('notifications.table.channel') }}</th><th>{{ t('notifications.table.target') }}</th><th>{{ t('notifications.events') }}</th><th>{{ t('notifications.table.lastDelivery') }}</th><th style="text-align: right"></th></tr>
        </thead>
        <tbody v-if="(pending && !data) || error || channels.length === 0">
          <UiSkeletonRows v-if="pending && !data" :cols="5" />
          <tr v-else-if="error"><td colspan="5" style="padding: 18px; color: var(--err)"><div role="alert" data-test="notification-channels-error">{{ error.message }}<UiButton size="sm" style="margin-left: 10px" @click="refresh()">{{ t('common.retry') }}</UiButton></div></td></tr>
          <tr v-else-if="channels.length === 0">
            <td colspan="5" class="muted" style="padding: 18px">{{ t('notifications.empty') }}</td>
          </tr>
        </tbody>
        <template v-else>
          <tbody v-for="channel in channels" :key="channel.id" class="tbl-grp">
            <tr>
              <td>
                <div class="nm" style="font-weight: 500">{{ channel.name }}</div>
                <div class="sm">{{
                  channel.enabled
                    ? statusLabel('notificationKind', channel.kind).label
                    : t('notifications.channelDisabled', {
                        channel: statusLabel('notificationKind', channel.kind).label,
                      })
                }}</div>
              </td>
              <td class="sm mono" style="max-width: 260px; word-break: break-all">
                {{ channel.kind === 'email' ? (channel.recipients ?? []).join(', ') : channel.url }}
              </td>
              <td class="sm mono" style="max-width: 260px">{{ channel.events.join(' ') || '—' }}</td>
              <td class="sm">
                <template v-if="channel.lastDelivery">
                  <UiBadge :tone="statusLabel('notificationDelivery', channel.lastDelivery.status).tone" dot>{{
                    statusLabel('notificationDelivery', channel.lastDelivery.status).label
                  }}</UiBadge>
                  · {{ fmtDate(channel.lastDelivery.at) }}
                  <div v-if="channel.lastDelivery.error" class="muted" style="font-size: 12px">{{ channel.lastDelivery.error }}</div>
                </template>
                <span v-else class="muted">—</span>
              </td>
              <td><div class="tbl-acts">
                <UiButton size="sm" :disabled="channelBusy(channel) || testAction.pending.value" :loading="channelBusy(channel) && testAction.pending.value" @click="sendTest(channel)" :aria-label="t('notifications.aria.test', { name: channel.name })">{{ t('notifications.sendTest') }}</UiButton>
                <UiButton size="sm" :disabled="channelBusy(channel) || deliveriesAction.pending.value" :loading="channelBusy(channel) && deliveriesAction.pending.value" @click="showDeliveries(channel)" :aria-label="t('notifications.aria.history', { name: channel.name })" :aria-expanded="openDeliveries === channel.id">{{ t('notifications.history') }}</UiButton>
                <UiButton size="sm" :disabled="channelBusy(channel) || toggleAction.pending.value" :loading="channelBusy(channel) && toggleAction.pending.value" @click="toggle(channel)" :aria-label="channel.enabled ? t('notifications.aria.disable', { name: channel.name }) : t('notifications.aria.enable', { name: channel.name })">{{ channel.enabled ? t('common.disable') : t('common.enable') }}</UiButton>
                <UiButton v-if="channel.kind === 'webhook'" size="sm" :disabled="channelBusy(channel) || revealAction.pending.value" :loading="channelBusy(channel) && revealAction.pending.value" @click="revealSecret(channel)" :aria-label="t('notifications.aria.reveal', { name: channel.name })">{{ t('notifications.revealSecret') }}</UiButton>
                <UiButton v-if="channel.kind === 'webhook'" size="sm" :disabled="channelBusy(channel) || rotateAction.pending.value" :loading="channelBusy(channel) && rotateAction.pending.value" @click="requestRotate(channel)" :aria-label="t('notifications.aria.rotate', { name: channel.name })">{{ t('notifications.rotateSecret') }}</UiButton>
                <UiButton size="sm" data-test="notification-edit" :disabled="channelBusy(channel) || editAction.pending.value" :aria-label="t('notifications.aria.edit', { name: channel.name })" @click="startEdit(channel)">{{ t('common.edit') }}</UiButton>
                <UiButton size="sm" class="danger" :aria-label="t('notifications.aria.delete', { name: channel.name })" :disabled="channelBusy(channel) || removeAction.pending.value" :loading="channelBusy(channel) && removeAction.pending.value" @click="requestRemove(channel)">{{ t('common.delete') }}</UiButton>
              </div></td>
            </tr>
            <tr v-if="openDeliveries === channel.id" class="tbl-sub">
              <td colspan="5">
                <div class="tbl-nest">
                <table class="tbl">
                  <thead><tr><th>{{ t('notifications.delivery.event') }}</th><th>{{ t('common.status') }}</th><th>{{ t('notifications.delivery.attempts') }}</th><th>{{ t('notifications.delivery.result') }}</th><th>{{ t('common.created') }}</th></tr></thead>
                  <tbody>
                    <tr v-if="deliveries.length === 0"><td colspan="5" class="muted">{{ t('notifications.noDeliveries') }}</td></tr>
                    <tr v-for="d in deliveries" :key="d.id">
                      <td class="sm mono">{{ d.eventType }}</td>
                      <td class="sm">
                        <UiBadge :tone="statusLabel('notificationDelivery', d.status).tone" dot>{{
                          statusLabel('notificationDelivery', d.status).label
                        }}</UiBadge>
                      </td>
                      <td class="sm">{{ d.attempts }} / {{ d.maxAttempts }}</td>
                      <td class="sm">{{ d.lastError ?? (d.lastStatusCode ? `HTTP ${d.lastStatusCode}` : '—') }}</td>
                      <td class="sm">{{ fmtDate(d.createdAt) }}</td>
                    </tr>
                  </tbody>
                </table>
                </div>
              </td>
            </tr>
          </tbody>
        </template>
      </table>
    </section>

    <UiDialog
      :open="!!channelConfirm && !!channelConfirmCopy"
      :title="channelConfirmCopy?.title"
      width="420px"
      alert
      :static="channelConfirmPending"
      @close="cancelChannelConfirm"
    >
      <div v-if="channelConfirmCopy" class="dlg-body">
        <p class="muted" style="font-size: 13px; margin: 0">{{ channelConfirmCopy.body }}</p>
        <div class="dlg-acts">
          <UiButton
            variant="secondary"
            :disabled="channelConfirmPending"
            @click="cancelChannelConfirm"
            >{{ t('common.cancel') }}</UiButton
          >
          <UiButton
            variant="danger"
            :disabled="channelConfirmPending"
            @click="confirmChannelAction"
            >{{ channelConfirmCopy.confirm }}</UiButton
          >
        </div>
      </div>
    </UiDialog>
  </div>
</template>

<style scoped>
.notif-form {
  display: grid;
  gap: 14px;
}
.events {
  display: grid;
  gap: 6px;
  margin: 0;
  padding: 0;
  border: 0;
}
.events legend {
  margin-bottom: 6px;
}
.events p {
  margin: 0;
}
.events-err {
  color: var(--err);
  font-size: 12.5px;
}
.events-retry {
  margin-left: 10px;
}
/* Event rows wrap inside the form box: the checkbox stays on the first
   line and the description is prose, not mono. */
.ntf-ev {
  display: flex;
  align-items: flex-start;
  min-width: 0;
}
.ntf-ev > input {
  flex: none;
  margin-top: 3px;
}
.ntf-ev-text {
  min-width: 0;
  overflow-wrap: anywhere;
  line-height: 1.5;
}
.ntf-ev-desc {
  color: var(--t3);
  font-size: 12.5px;
}
</style>
