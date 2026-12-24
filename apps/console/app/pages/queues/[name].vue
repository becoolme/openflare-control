<script setup lang="ts">
import I18nText from '~/components/I18nText.vue'
import { useI18n } from '~/composables/useI18n'
import { useDirtyGuard } from '~/composables/useDirtyGuard'
import { useCopy } from '~/composables/useCopy'
/** Real queue detail: live stats from the queue data plane, the Workers
 *  that produce to / consume from it, editable delivery delay, publish and
 *  HTTP pull consumer operations. */
import { ConsoleApiError, OpOutcomeUnknownError } from '~/composables/useConsoleApi'
import { formatBytes, formatDuration, formatSampleInterval, formatTime } from '~/utils/format'
import { paramText } from '~/utils/routeParam'
import {
  QUEUE_MESSAGE_MAX_BYTES,
  intInRange,
  queueBodyView,
  secondsHint,
  sendBodyError,
  sendPayloadBytes,
  utf8Length,
  type QueueSendEncoding,
} from '~/utils/queueMessage'

definePageMeta({
  nav: 'Queues',
  crumbs: (r) => [
    { label: 'storage', to: '/storage' },
    { label: 'queues', to: '/queues' },
    { label: paramText(r.params.name), dynamic: true },
  ],
})
const { t, locale, plural } = useI18n()
const route = useRoute()
const router = useRouter()
const qname = computed(() => String((route.params as { name?: string }).name))
const { activeCell } = useCellSelection()
const { has: cellHasCapability, resolving: capsResolving } = useCellCapabilities()
const action = useAction()
const toasts = useToasts()
const { copy } = useCopy()

/* The list endpoint also returns the resolved DLQ id; the shared type
 * predates it. Stats carry the Worker lists next to the counts. */
type Queue = QueueInfo & { http_dead_letter_queue_id?: string | null }
interface WorkerRef {
  workerId: string
  teamId: string
  name: string
}
interface ConsumerWorker extends WorkerRef {
  maxBatchSize: number | null
  maxBatchTimeoutMs: number | null
  maxRetries: number | null
  retryDelaySeconds: number | null
  maxConcurrency: number | null
  deadLetterQueueId: string | null
}
type QueueStats = QueueStatsInfo & {
  producerWorkers?: (WorkerRef & { bindings: string[] })[]
  consumerWorkers?: ConsumerWorker[]
}

const queue = ref<Queue | null>(null)
const stats = ref<QueueStats | null>(null)
const cellQueues = ref<Queue[]>([])
const notFound = ref(false)
const loadError = ref('')
const refreshing = ref(false)
const QNAME = /^[a-z0-9][a-z0-9-]{0,62}$/

const base = () => '/api/v1/cells/' + encodeURIComponent(activeCell.value) + '/queues'
const queuePath = (q: { name: string; queue_id: string }) =>
  `/queues/${encodeURIComponent(q.name)}?id=${encodeURIComponent(q.queue_id)}`

let loadSeq = 0
/** Initial load clears the view (skeleton); a background refresh keeps the
 *  current queue/stats on screen so saving never flashes the page or drops
 *  scroll position and in-progress form edits. */
async function load(background = false) {
  const seq = ++loadSeq
  const cell = activeCell.value
  const name = qname.value
  const id = route.query.id
  if (!background) {
    queue.value = null
    stats.value = null
    notFound.value = false
  }
  loadError.value = ''
  if (!cell) return
  try {
    const data = await consoleApi<{ queues: Queue[] }>(base())
    if (seq !== loadSeq) return
    cellQueues.value = data.queues
    const matches = data.queues.filter(
      (q) => q.name === name && (id === undefined || q.queue_id === id)
    )
    if (matches.length > 1) {
      loadError.value = t('queueDetail.error.chooseFromList')
      return
    }
    queue.value = matches[0] ?? null
    notFound.value = !queue.value
    if (queue.value) await loadStats(seq)
  } catch (e) {
    if (seq === loadSeq) loadError.value = e instanceof Error ? e.message : String(e)
  }
}
function isCurrent(cell: string, queueId: string) {
  return activeCell.value === cell && queue.value?.queue_id === queueId
}
/** Before the first snapshot there is nothing to report: neither zeros nor
 *  "not reported". */
const statsLoading = computed(() => !stats.value && !loadError.value)
async function loadStats(seq = loadSeq) {
  const target = queue.value
  if (!target) return
  try {
    const snapshot = await consoleApi<QueueStats>(
      base() + '/' + encodeURIComponent(target.queue_id) + '/stats'
    )
    if (seq === loadSeq && queue.value?.queue_id === target.queue_id) stats.value = snapshot
  } catch (e) {
    if (seq === loadSeq) loadError.value = e instanceof Error ? e.message : String(e)
  }
}
async function refresh() {
  refreshing.value = true
  try {
    await load(true)
  } finally {
    refreshing.value = false
  }
}

/** Snapshot freshness: when the gauges were sampled and how often the
 *  cell report that carries them arrives. */
const sampledLabel = computed(() => {
  const s = stats.value
  if (!s?.sampledAt)
    return s?.sampleIntervalMs
      ? t('queueDetail.sample.notReportedEvery', { interval: formatSampleInterval(s.sampleIntervalMs) })
      : t('queueDetail.sample.live')
  const parts = [t('queueDetail.sample.sampledAt', { time: formatTime(s.sampledAt) })]
  if (s.sampleIntervalMs)
    parts.push(t('queueDetail.sample.every', { interval: formatSampleInterval(s.sampleIntervalMs) }))
  if (s.nextExpectedSampleAt)
    parts.push(t('queueDetail.sample.nextAt', { time: formatTime(s.nextExpectedSampleAt) }))
  return parts.join(' · ')
})

const producerWorkers = computed(() => stats.value?.producerWorkers ?? [])
const consumerWorkers = computed(() => stats.value?.consumerWorkers ?? [])
const hasWorkerConsumer = computed(() => (stats.value?.consumers ?? 0) > 0)
const teamQueues = computed(() =>
  cellQueues.value.filter(
    (q) => q.team_id === queue.value?.team_id && q.queue_id !== queue.value?.queue_id
  )
)
function queueById(id: string | null | undefined) {
  return id ? (cellQueues.value.find((q) => q.queue_id === id) ?? null) : null
}
/** DLQ the dead-letter depth refers to: the HTTP pull DLQ, else the Worker consumer's. */
const deadLetterTarget = computed(() => {
  const q = queue.value
  if (!q) return null
  if (q.http_pull && q.http_dead_letter_queue)
    return (
      queueById(q.http_dead_letter_queue_id) ??
      cellQueues.value.find(
        (x) => x.team_id === q.team_id && x.name === q.http_dead_letter_queue
      ) ??
      null
    )
  return queueById(consumerWorkers.value.find((c) => c.deadLetterQueueId)?.deadLetterQueueId)
})

/* ---- delivery delay ---- */
const editing = ref(false)
const delayInput = ref<number | ''>(0)
const delayValid = computed(() => intInRange(delayInput.value, 0, 86400))
const delayDirty = computed(
  () => editing.value && delayInput.value !== (queue.value?.delivery_delay_seconds ?? 0)
)
function startEdit() {
  delayInput.value = queue.value?.delivery_delay_seconds ?? 0
  editing.value = true
}
async function saveDelay() {
  if (!queue.value || !delayValid.value) return
  const seconds = delayInput.value as number
  const done = await action.run(
    () =>
      consoleApi(base() + '/' + encodeURIComponent(queue.value!.queue_id), {
        method: 'PATCH',
        body: { deliveryDelaySeconds: seconds },
      }),
    { success: () => t('queueDetail.delaySaved', { seconds }) }
  )
  if (done !== undefined) {
    editing.value = false
    await load(true)
  }
}

/* ---- message retention: desired catalog value plus ordered QUEUE_CONFIG op ---- */
const DEFAULT_RETENTION_SECONDS = 345_600
const retentionEditing = ref(false)
const retentionInput = ref<number | ''>(DEFAULT_RETENTION_SECONDS)
const configuredRetentionSeconds = computed(
  () => queue.value?.message_retention_period_seconds ?? DEFAULT_RETENTION_SECONDS
)
const effectiveRetentionSeconds = computed(() =>
  stats.value?.messageRetentionMs == null ? null : Math.round(stats.value.messageRetentionMs / 1000)
)
const retentionValid = computed(() => intInRange(retentionInput.value, 60, 1_209_600))
const retentionDirty = computed(
  () => retentionEditing.value && retentionInput.value !== configuredRetentionSeconds.value
)
const retentionSupported = computed(() => cellHasCapability('queueMessageRetention'))
const retentionUnsupported = computed(() => !capsResolving.value && !retentionSupported.value)
const effectiveRetentionDiffers = computed(
  () =>
    effectiveRetentionSeconds.value != null &&
    effectiveRetentionSeconds.value !== configuredRetentionSeconds.value
)
function startRetentionEdit() {
  retentionInput.value = configuredRetentionSeconds.value
  retentionEditing.value = true
}
async function saveRetention() {
  const target = queue.value
  if (!target || !retentionValid.value || retentionUnsupported.value) return
  const seconds = retentionInput.value as number
  const cell = activeCell.value
  const done = await action.run(
    async () => {
      const updated = await consoleApi<{ configOp?: { opId: string } }>(
        base() + '/' + encodeURIComponent(target.queue_id),
        {
          method: 'PATCH',
          body: { messageRetentionPeriodSeconds: seconds },
        }
      )
      const opId = updated.configOp?.opId
      if (!opId) throw new Error(t('queueDetail.retention.opMissing'))
      let op
      try {
        op = await waitForOp(cell, opId, 8000)
      } catch (e) {
        if (e instanceof OpOutcomeUnknownError)
          throw new Error(t('queueDetail.operationOutcomeUnknown', { op: e.opId }))
        throw e
      }
      if (op.status !== 'DONE' && op.status !== 'PENDING') {
        throw new Error(
          t('queueDetail.retention.failed', {
            error: op.error ?? op.status,
            op: op.id,
          })
        )
      }
      return op.status
    },
    {
      success: (status) =>
        status === 'DONE'
          ? t('queueDetail.retention.saved', { seconds })
          : t('queueDetail.retention.pending', { seconds }),
    }
  )
  if (done !== undefined) {
    retentionEditing.value = false
    await load(true)
  }
}

/* ---- delete: type the name; the drop is an async PURGE ---- */
const confirmDelete = ref(false)
const deleteConfirmText = ref('')
function openDelete() {
  deleteConfirmText.value = ''
  confirmDelete.value = true
}
async function submitDelete() {
  const target = queue.value
  if (!target || deleteConfirmText.value !== target.name) return
  const done = await action.run(() => apiDeleteQueue(activeCell.value, target.queue_id), {
    success: () => t('queueDetail.deleteStarted', { name: target.name }),
  })
  if (done !== undefined) void router.push('/queues')
}

/* ---- send: QUEUE_SEND cell-op through the plane ---- */
const showSend = ref(false)
const sendBody = ref('')
const sendContentType = ref<'text' | 'json' | 'bytes'>('text')
const sendEncoding = ref<QueueSendEncoding>('utf8')
const sendDelay = ref<number | ''>(0)
// Base64 input only applies to bytes; switching away resets it to text.
watch(sendContentType, (t) => {
  if (t !== 'bytes') sendEncoding.value = 'utf8'
})
const sendWireBytes = computed(() => utf8Length(sendBody.value))
const sendBytes = computed(() => sendPayloadBytes(sendBody.value, sendEncoding.value))
const sendError = computed(() =>
  sendBodyError(sendBody.value, sendContentType.value, sendEncoding.value, {
    tooLarge: t('queueDetail.send.errorTooLarge'),
    base64Only: t('queueDetail.send.errorBase64Only'),
    invalidBase64: t('queueDetail.send.errorInvalidBase64'),
    invalidJson: (error) => t('queueDetail.send.errorInvalidJson', { error }),
  })
)
const sendDelayValid = computed(
  () => sendDelay.value === '' || intInRange(sendDelay.value, 0, 86400)
)
const canSend = computed(() => !!sendBody.value.trim() && !sendError.value && sendDelayValid.value)
const sendDirty = computed(() => showSend.value && sendBody.value !== '')
/** Idempotency key for the send intent in the open dialog. Kept across an
 *  unknown outcome so pressing Publish again (or a later retry with the
 *  same body) replays the original op instead of delivering twice; dropped
 *  once the op reaches a known terminal state. */
const sendKey = ref<string | null>(null)
function newSendKey(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `send-${Date.now()}-${Math.random().toString(36).slice(2)}`
}
/** A send was accepted but polling could not confirm it: the dialog stays
 *  open in this state (Publish disabled) until "Check status" resolves it. */
const sendUnknownOpId = ref<string | null>(null)
const sendChecking = ref(false)
const sendCheckError = ref<string | null>(null)
/** Editing the form after an ambiguous submit failure is a new intent:
 *  drop the retained key so the next Publish mints a fresh one instead of
 *  replaying a different payload under the old key (plane 409). While an
 *  unknown outcome is pending Publish is disabled, so edits keep the key. */
watch([sendBody, sendContentType, sendEncoding, sendDelay], () => {
  if (!sendUnknownOpId.value) sendKey.value = null
})
type SendOutcome = { kind: 'done' | 'pending' | 'unknown'; opId: string }
function closeSendDialog() {
  showSend.value = false
  sendBody.value = ''
  sendDelay.value = 0
  sendEncoding.value = 'utf8'
  sendKey.value = null
  sendUnknownOpId.value = null
  sendCheckError.value = null
}
async function checkSendStatus() {
  const opId = sendUnknownOpId.value
  if (!opId || sendChecking.value) return
  sendChecking.value = true
  sendCheckError.value = null
  try {
    const op = await waitForOp(activeCell.value, opId, 8000)
    if (op.status === 'DONE' || op.status === 'PENDING') {
      toasts.ok(
        op.status === 'DONE'
          ? t('queueDetail.messageSent')
          : t('queueDetail.messagePending', { op: op.id })
      )
      closeSendDialog()
      void loadStats()
    } else {
      // Known failure: the message was not delivered and a fresh send is a
      // new intent.
      sendKey.value = null
      sendUnknownOpId.value = null
      sendCheckError.value = t('queueDetail.sendFailed', {
        error: op.error ?? op.status,
        op: op.id,
      })
    }
  } catch (e) {
    // Still unknown: keep the op id and the do-not-resend state.
    sendCheckError.value =
      e instanceof OpOutcomeUnknownError
        ? e.message
        : e instanceof Error
          ? e.message
          : String(e)
  } finally {
    sendChecking.value = false
  }
}
async function submitSend() {
  const target = queue.value
  if (!target || !canSend.value || sendUnknownOpId.value) return
  const cell = activeCell.value
  const done = await action.run(
    async (): Promise<SendOutcome> => {
      const key = (sendKey.value ??= newSendKey())
      let submitted: { opId: string }
      try {
        submitted = await consoleApi<{ opId: string }>(
          base() + '/' + encodeURIComponent(target.queue_id) + '/messages',
          {
            method: 'POST',
            body: {
              messages: [
                {
                  body: sendBody.value,
                  contentType: sendContentType.value,
                  ...(sendEncoding.value === 'base64' ? { encoding: 'base64' } : {}),
                  delaySecs: sendDelay.value || 0,
                },
              ],
              idempotencyKey: key,
            },
          }
        )
      } catch (e) {
        // The plane refused this key for a different payload: the retained
        // key can never succeed for the current form, so drop it and let
        // the next Publish mint a fresh one.
        if (e instanceof ConsoleApiError && e.serverMessage.includes('different payload'))
          sendKey.value = null
        throw e
      }
      let op
      try {
        op = await waitForOp(cell, submitted.opId, 8000)
      } catch (e) {
        if (e instanceof OpOutcomeUnknownError) {
          sendUnknownOpId.value = e.opId
          return { kind: 'unknown', opId: e.opId }
        }
        throw e
      }
      if (op.status !== 'DONE' && op.status !== 'PENDING') {
        // Terminal failure is known: clear the key so a deliberate resend
        // is a new send, not a replay of the failed op.
        sendKey.value = null
        throw new Error(t('queueDetail.sendFailed', { error: op.error ?? op.status, op: op.id }))
      }
      return { kind: op.status === 'DONE' ? 'done' : 'pending', opId: op.id }
    },
    {
      success: (outcome) =>
        outcome.kind === 'unknown'
          ? ''
          : outcome.kind === 'done'
            ? t('queueDetail.messageSent')
            : t('queueDetail.messagePending', { op: outcome.opId }),
    }
  )
  if (!done || done.kind === 'unknown') return
  // Refreshes don't matter here; only a switch to another queue/cell does.
  if (isCurrent(cell, target.queue_id)) {
    closeSendDialog()
    void loadStats()
  } else {
    sendKey.value = null
  }
}

/* ---- queue cell-ops: PENDING after the wait means "submitted" ---- */
interface OpOutcome {
  status: 'DONE' | 'PENDING'
  result: unknown
  opId: string
}
async function queueOperation(
  endpoint: 'consumer/http' | 'messages/pull' | 'messages/ack',
  body: Record<string, unknown>,
  waitMs = 12000
): Promise<OpOutcome> {
  const cell = activeCell.value
  const target = queue.value!
  const submitted = await consoleApi<{ opId: string }>(
    base() + '/' + encodeURIComponent(target.queue_id) + '/' + endpoint,
    { method: 'POST', body }
  )
  let op
  try {
    op = await waitForOp(cell, submitted.opId, waitMs)
  } catch (e) {
    if (e instanceof OpOutcomeUnknownError)
      throw new Error(
        t('queueDetail.operationOutcomeUnknown', { op: e.opId })
      )
    throw e
  }
  if (op.status === 'DONE' || op.status === 'PENDING')
    return { status: op.status, result: op.result, opId: submitted.opId }
  throw new Error(op.error ?? t('queueDetail.operationStatus', { op: submitted.opId, status: op.status }))
}

/* ---- HTTP pull consumer config: one block, edits survive refreshes ---- */
const maxRetries = ref<number | ''>(3)
const deadLetterQueue = ref('')
const configDirty = ref(false)
const configBaseline = ref({ maxRetries: 3 as number | '', deadLetterQueue: '' })
watch(queue, (value, old) => {
  if (configDirty.value && value?.queue_id === old?.queue_id) return
  maxRetries.value = value?.http_max_retries ?? 3
  deadLetterQueue.value = value?.http_dead_letter_queue ?? ''
  configBaseline.value = {
    maxRetries: maxRetries.value,
    deadLetterQueue: deadLetterQueue.value,
  }
  configDirty.value = false
})
const pullConfigDirty = computed(
  () =>
    configDirty.value &&
    (maxRetries.value !== configBaseline.value.maxRetries ||
      deadLetterQueue.value !== configBaseline.value.deadLetterQueue)
)
useDirtyGuard(
  computed(() => delayDirty.value || retentionDirty.value || pullConfigDirty.value || sendDirty.value)
)
const dlqName = computed(() => deadLetterQueue.value.trim())
const dlqError = computed(() => {
  if (!dlqName.value) return ''
  if (!QNAME.test(dlqName.value)) return t('queueDetail.error.dlqName')
  if (dlqName.value === queue.value?.name) return t('queueDetail.error.dlqSame')
  return ''
})
const dlqExisting = computed(() => teamQueues.value.find((q) => q.name === dlqName.value) ?? null)
const maxRetriesError = computed(() =>
  intInRange(maxRetries.value, 0, 100) ? '' : t('queueDetail.error.maxRetries')
)
const configValid = computed(() => !maxRetriesError.value && !dlqError.value)
const pullBlocked = computed(() => !queue.value?.http_pull && hasWorkerConsumer.value)
async function setPull(enabled: boolean) {
  if (enabled && (!configValid.value || pullBlocked.value)) return
  const outcome = await action.run(
    () =>
      queueOperation(
        'consumer/http',
        enabled
          ? { enabled, max_retries: maxRetries.value, dead_letter_queue: dlqName.value || null }
          : { enabled: false }
      ),
    {
      success: (o) =>
        o.status === 'PENDING'
          ? t('queueDetail.pull.changePending')
          : enabled
            ? t('queueDetail.pull.saved')
            : t('queueDetail.pull.disabled'),
    }
  )
  if (outcome) configDirty.value = false
  // The plane commits the config before the cell applies it: always reload.
  await load(true)
}

/* ---- pull / ack / retry ---- */
interface PulledMessage {
  id: string
  body: string
  lease_id: string
  attempts: number
  metadata: Record<string, string> | null
  expiresAt: number
}
const pulled = ref<PulledMessage[]>([])
const batchSize = ref<number | ''>(5)
const visibilitySeconds = ref<number | ''>(30)
const leasedSentenceKey = computed(() =>
  intInRange(visibilitySeconds.value, 1, 43200) && visibilitySeconds.value >= 60
    ? 'queueDetail.pull.leasedTimed'
    : 'queueDetail.pull.leased'
)
const leasedTimeout = computed(() =>
  typeof visibilitySeconds.value === 'number' ? localizedSecondsHint(visibilitySeconds.value) : ''
)
const retryDelay = ref<number | ''>(0)
const pullStatus = ref('')
const expiredNote = ref('')
const now = ref(Date.now())
let ticker: ReturnType<typeof setInterval> | undefined
watch(
  () => pulled.value.length > 0,
  (active) => {
    if (ticker) clearInterval(ticker)
    ticker = active ? setInterval(tick, 1000) : undefined
  }
)
onBeforeUnmount(() => {
  if (ticker) clearInterval(ticker)
})
function tick() {
  now.value = Date.now()
  const expired = pulled.value.filter((m) => m.expiresAt <= now.value)
  if (!expired.length) return
  pulled.value = pulled.value.filter((m) => m.expiresAt > now.value)
  expiredNote.value = plural('queueDetail.pull.leaseExpired', expired.length)
}
function leaseLeft(m: PulledMessage) {
  return Math.max(0, Math.ceil((m.expiresAt - now.value) / 1000))
}
const batchSizeError = computed(() =>
  intInRange(batchSize.value, 1, 100) ? '' : t('queueDetail.error.batchSize')
)
const visibilityError = computed(() =>
  intInRange(visibilitySeconds.value, 1, 43200)
    ? ''
    : t('queueDetail.error.visibilityTimeout')
)
const pullValid = computed(() => !batchSizeError.value && !visibilityError.value)
const retryDelayError = computed(() =>
  intInRange(retryDelay.value, 0, 86400) ? '' : t('queueDetail.error.retryDelay')
)
const retryValid = computed(() => !retryDelayError.value)
const secondsHintUnits = computed(() => ({
  second: t('queueDetail.time.second'),
  minute: t('queueDetail.time.minute'),
  hour: t('queueDetail.time.hour'),
}))
function localizedSecondsHint(seconds: number | null | undefined) {
  return secondsHint(seconds, secondsHintUnits.value)
}
async function pullMessages() {
  if (pulled.value.length || !pullValid.value || !queue.value) return
  const cell = activeCell.value
  const queueId = queue.value.queue_id
  const visibilityMs = (visibilitySeconds.value as number) * 1000
  pullStatus.value = ''
  expiredNote.value = ''
  await action.run(async () => {
    const started = Date.now()
    const outcome = await queueOperation('messages/pull', {
      batch_size: batchSize.value,
      visibility_timeout_ms: visibilityMs,
    })
    if (outcome.status === 'PENDING')
      throw new Error(
        t('queueDetail.pull.stillPending')
      )
    // Only a navigation to another queue/cell discards the batch: a Refresh
    // or config save during the wait must not lose messages already leased.
    if (!isCurrent(cell, queueId)) return
    const messages =
      (outcome.result as { messages?: Omit<PulledMessage, 'expiresAt'>[] } | null)?.messages ?? []
    now.value = Date.now()
    pulled.value = messages.map((m) => ({ ...m, expiresAt: started + visibilityMs }))
    pullStatus.value = messages.length ? '' : t('queueDetail.pull.noneAvailable')
  })
  void loadStats()
}
const LEASE_GONE = /lease|expired|not found|unknown/i
async function settle(messages: PulledMessage[], retry: boolean) {
  if (!messages.length || (retry && !retryValid.value)) return
  const leases = new Set(messages.map((m) => m.lease_id))
  const n = messages.length
  const noun = plural(
    { one: 'queueDetail.pull.messageNoun', other: 'queueDetail.pull.messagesNoun' },
    n
  )
  const outcome = await action.run(
    () =>
      queueOperation(
        'messages/ack',
        retry
          ? {
              retries: messages.map((m) => ({
                lease_id: m.lease_id,
                delay_seconds: retryDelay.value,
              })),
            }
          : { acks: messages.map((m) => ({ lease_id: m.lease_id })) }
      ),
    {
      success: (o) =>
        o.status === 'PENDING'
          ? t(retry ? 'queueDetail.pull.retryPending' : 'queueDetail.pull.ackPending')
          : retry
            ? t('queueDetail.pull.retrySuccess', { noun })
            : t('queueDetail.pull.ackSuccess', { noun }),
    }
  )
  // A failed settle drops the message only when its lease is gone (expired or
  // unknown to the cell — it will be redelivered). Network and other errors
  // keep it so the user can try again; useAction has already toasted.
  const leaseGone =
    outcome === undefined &&
    (LEASE_GONE.test(action.error.value ?? '') ||
      messages.every((m) => m.expiresAt <= Date.now()))
  if (outcome !== undefined || leaseGone)
    pulled.value = pulled.value.filter((m) => !leases.has(m.lease_id))
  void loadStats()
}
function clearPulled() {
  pulled.value = []
  expiredNote.value =
    t('queueDetail.pull.cleared')
}

/* ---- message body rendering ---- */
function contentTypeOf(m: PulledMessage) {
  return m.metadata?.['CF-Content-Type']
}
const viewCache = new WeakMap<
  PulledMessage,
  { locale: string; view: ReturnType<typeof queueBodyView> }
>()
function bodyView(m: PulledMessage) {
  const cached = viewCache.get(m)
  if (cached?.locale === locale.value) return cached.view
  const view = queueBodyView(m.body, contentTypeOf(m), {
    jsonUnparsed: t('queueDetail.body.jsonUnparsed'),
    binaryHex: (type, count) => t('queueDetail.body.binaryHex', { type, count }),
    asDelivered: (type) => t('queueDetail.body.asDelivered', { type }),
    moreBytes: (count) => t('queueDetail.body.moreBytes', { count }),
  })
  viewCache.set(m, { locale: locale.value, view })
  return view
}
async function copyBody(m: PulledMessage) {
  await copy(m.body, { success: t('queueDetail.messageBodyCopied') })
}

watch(
  [activeCell, qname, () => route.query.id],
  () => {
    showSend.value = false
    sendKey.value = null
    sendUnknownOpId.value = null
    sendCheckError.value = null
    confirmDelete.value = false
    editing.value = false
    pulled.value = []
    pullStatus.value = ''
    expiredNote.value = ''
    configDirty.value = false
    void load()
  },
  { immediate: true }
)
</script>

<template>
  <div class="wrap pg-queue" style="display: flex; flex-direction: column; gap: 18px">
    <p v-if="loadError" role="alert">{{ loadError }} <UiButton variant="secondary" size="sm" style="margin-left: 10px" :disabled="refreshing" @click="refresh">{{ t('common.retry') }}</UiButton> <NuxtLink to="/queues">{{ t('nav.Queues') }}</NuxtLink></p>
    <div v-if="notFound" style="padding: 30px 0">
      <h1 style="font-size: 20px; margin: 0 0 8px">{{ t('queueDetail.notFoundTitle') }}</h1>
      <p class="muted" style="font-size: 13.5px">
        <I18nText keypath="queueDetail.notFoundBody">
          <template #name><span class="mono">{{ qname }}</span></template>
        </I18nText>
      </p>
      <NuxtLink class="lnk" to="/queues" style="font-size: 13.5px"
        >{{ t('queueDetail.back') }}</NuxtLink
      >
    </div>
    <template v-else-if="queue">
      <div class="q-head">
        <div style="min-width: 0">
          <div class="gl" style="margin-bottom: 6px; display: flex; gap: 8px; align-items: center"
            ><ResourceBindingChip kind="q" />{{ t('queueDetail.eyebrow') }}</div
          >
          <h1
            style="
              margin: 0;
              font-size: 26px;
              font-weight: 600;
              letter-spacing: -0.03em;
              font-family: 'Geist Mono', monospace;
              overflow-wrap: anywhere;
            "
            >{{ queue.name }}</h1
          >
          <p class="muted" style="margin: 6px 0 0; font-size: 13.5px; overflow-wrap: anywhere"
            ><span class="mono">{{ queue.queue_id }}</span> · {{ t('queueDetail.team') }}
            <span class="mono" style="color: var(--t2)">{{ queue.team_id }}</span></p
          >
        </div>
        <div class="q-acts">
          <UiButton variant="secondary" :disabled="refreshing" @click="refresh"
            ><UiIcon name="redo" :size="13" />{{ refreshing ? t('queueDetail.refreshing') : t('common.refresh') }}</UiButton
          >
          <UiButton variant="primary" @click="showSend = true">{{ t('queueDetail.sendMessage') }}</UiButton>
          <UiButton variant="secondary" style="color: var(--err)" @click="openDelete"
            ><UiIcon name="trash" :size="13" />{{ t('queueDetail.deleteQueue') }}</UiButton
          >
        </div>
      </div>

      <div class="q-metrics">
        <UiMetricCard :label="t('queueDetail.metric.backlog')"
          ><template #value
            ><UiSkeleton v-if="statsLoading" width="56px" height="22px" /><span v-else-if="stats && stats.backlog == null" class="q-nr">{{ t('queueDetail.notReported') }}</span
            ><UiNum v-else :value="stats?.backlog" /></template
          ><UiMetricFoot
            ><template v-if="stats?.backlogBytes != null"
              ><UiNum :value="stats.backlogBytes" kind="bytes" /></template
            ><template v-else-if="stats">{{ t('queueDetail.metric.sizeNotReported') }}</template><template v-else>{{ statsLoading ? t('common.loading') : t('common.unavailable') }}</template></UiMetricFoot
          ></UiMetricCard
        >
        <UiMetricCard :label="t('queueDetail.metric.inFlight')"
          ><template #value
            ><UiSkeleton v-if="statsLoading" width="56px" height="22px" /><span v-else-if="stats && stats.inFlight == null" class="q-nr">{{ t('queueDetail.notReported') }}</span
            ><UiNum v-else :value="stats?.inFlight" /></template
          ><UiMetricFoot v-if="stats?.visible != null || stats?.delayed != null"
            ><UiNum :value="stats?.visible" /> {{ t('queueDetail.metric.visible') }} ·
            <UiNum :value="stats?.delayed" /> {{ t('queueDetail.metric.delayed') }}</UiMetricFoot
          ></UiMetricCard
        >
        <UiMetricCard :label="t('queueDetail.metric.oldestMessage')"
          ><template #value
            ><UiSkeleton v-if="statsLoading" width="56px" height="22px" /><span v-else-if="stats && stats.oldestMessageAgeMs == null" class="q-nr">{{
              stats.backlog === 0 ? t('queueDetail.metric.queueEmpty') : t('queueDetail.notReported')
            }}</span
            ><UiNum v-else :value="stats?.oldestMessageAgeMs" kind="duration" /></template
          ><UiMetricFoot>{{ t('queueDetail.metric.oldestFoot') }}</UiMetricFoot></UiMetricCard
        >
        <UiMetricCard :label="t('queueDetail.metric.deadLetter')"
          ><template #value
            ><UiSkeleton v-if="statsLoading" width="56px" height="22px" /><span v-else-if="stats && stats.deadLetterDepth == null" class="q-nr">{{ t('queueDetail.notReported') }}</span
            ><UiNum v-else :value="stats?.deadLetterDepth" /></template
          ><UiMetricFoot
            ><NuxtLink v-if="deadLetterTarget" :to="queuePath(deadLetterTarget)" class="q-link"
              >→ {{ deadLetterTarget.name }}</NuxtLink
            ><template v-else>{{ t('queueDetail.metric.noDlq') }}</template></UiMetricFoot
          ></UiMetricCard
        >
        <UiMetricCard :label="t('queueDetail.metric.acknowledged')"
          ><template #value
            ><UiSkeleton v-if="statsLoading" width="56px" height="22px" /><span v-else-if="stats && stats.delivered == null" class="q-nr">{{ t('queueDetail.notReported') }}</span
            ><UiNum v-else :value="stats?.delivered" /></template
          ><UiMetricFoot>{{ statsLoading ? t('common.loading') : sampledLabel }}</UiMetricFoot></UiMetricCard
        >
        <UiMetricCard :label="t('queueDetail.retention.metric')"
          ><template #value
            ><UiSkeleton v-if="statsLoading" width="56px" height="22px" /><span v-else-if="stats && stats.messageRetentionMs == null" class="q-nr">{{ t('queueDetail.notReported') }}</span
            ><UiNum v-else :value="stats?.messageRetentionMs" kind="duration" /></template
          ><UiMetricFoot
            >{{ t('queueDetail.retention.configured') }}
            {{ localizedSecondsHint(configuredRetentionSeconds) }}<template v-if="queue.message_retention_period_seconds == null">
              ({{ t('queueDetail.retention.default') }})</template
            ><template v-if="effectiveRetentionDiffers">
              · {{ t('queueDetail.retention.effective') }}
              {{ localizedSecondsHint(effectiveRetentionSeconds) }}</template
            ></UiMetricFoot
          ></UiMetricCard
        >
      </div>
      <p v-if="stats?.note" class="muted" style="margin: -8px 0 0; font-size: 12px">{{
        stats.note
      }}</p>

      <ResourceMetricHistory
        kind="queue"
        :path="`/api/v1/cells/${encodeURIComponent(activeCell)}/queues/${encodeURIComponent(queue.queue_id)}/stats`"
      />

      <section class="card" style="padding: 16px">
        <div class="ch-h"><span class="t">{{ t('queueDetail.settings') }}</span></div>
        <form class="q-row" style="font-size: 13px" @submit.prevent="saveDelay">
          <span class="muted">{{ t('queueDetail.deliveryDelay') }}</span>
          <template v-if="editing">
            <input
              v-model.number="delayInput"
              class="inp"
              type="number"
              min="0"
              max="86400"
              step="1"
              required
              :aria-label="t('queueDetail.deliveryDelayAria')"
              style="width: 110px"
              :aria-invalid="!delayValid"
            />
            <span class="muted"
              >{{ t('queueDetail.seconds') }}{{
                delayValid && (delayInput as number) >= 60
                  ? ' · ' + localizedSecondsHint(delayInput as number)
                  : ''
              }}</span
            >
            <UiButton
              type="submit"
              variant="primary"
              :disabled="action.pending.value || !delayValid"
              >{{ t('common.save') }}</UiButton
            >
            <UiButton variant="secondary" @click="editing = false">{{ t('common.cancel') }}</UiButton>
            <span v-if="!delayValid" class="q-err">{{ t('queueDetail.error.delayRange') }}</span>
          </template>
          <template v-else>
            <span class="num">{{ localizedSecondsHint(queue.delivery_delay_seconds ?? 0) }}</span>
            <UiButton variant="secondary" @click="startEdit">{{ t('common.edit') }}</UiButton>
          </template>
        </form>
        <UiBanner v-if="retentionUnsupported" tone="info" icon="info" style="margin-top: 12px">
          {{ t('queueDetail.retention.unsupported') }}</UiBanner
        >
        <form class="q-row" style="font-size: 13px; margin-top: 10px" @submit.prevent="saveRetention">
          <span class="muted">{{ t('queueDetail.retention.label') }}</span>
          <template v-if="retentionEditing">
            <input
              v-model.number="retentionInput"
              class="inp"
              type="number"
              min="60"
              max="1209600"
              step="1"
              required
              :aria-label="t('queueDetail.retention.aria')"
              style="width: 110px"
              :aria-invalid="!retentionValid"
            />
            <span class="muted"
              >{{ t('queueDetail.seconds') }}{{
                retentionValid && (retentionInput as number) >= 60
                  ? ' · ' + localizedSecondsHint(retentionInput as number)
                  : ''
              }}</span
            >
            <UiButton
              type="submit"
              variant="primary"
              :disabled="action.pending.value || !retentionValid || retentionUnsupported"
              >{{ t('common.save') }}</UiButton
            >
            <UiButton variant="secondary" @click="retentionEditing = false">{{ t('common.cancel') }}</UiButton>
            <span v-if="!retentionValid" class="q-err">{{ t('queueDetail.retention.range') }}</span>
          </template>
          <template v-else>
            <span class="num">{{ localizedSecondsHint(configuredRetentionSeconds) }}</span>
            <span v-if="queue.message_retention_period_seconds == null" class="muted"
              >({{ t('queueDetail.retention.default') }})</span
            >
            <span v-if="effectiveRetentionDiffers" class="muted"
              >· {{ t('queueDetail.retention.effective') }}
              {{ localizedSecondsHint(effectiveRetentionSeconds) }}</span
            >
            <UiSkeleton v-if="capsResolving" width="64px" height="22px" />
            <UiButton
              v-else
              variant="secondary"
              :disabled="retentionUnsupported"
              @click="startRetentionEdit"
              >{{ t('common.edit') }}</UiButton
            >
          </template>
        </form>
      </section>

      <section class="card" style="padding: 16px">
        <div class="ch-h"><span class="t">{{ t('queueDetail.producersConsumers') }}</span></div>
        <div class="q-cols">
          <div>
            <h3 class="q-h3"
              >{{ t('queueDetail.producers') }} <span v-if="stats" class="muted">· {{ producerWorkers.length }}</span></h3
            >
            <UiSkeleton v-if="statsLoading" :lines="2" />
            <p v-else-if="!stats" class="muted q-empty">{{ t('common.unavailable') }}</p>
            <p v-else-if="!producerWorkers.length" class="muted q-empty"
              >{{ t('queueDetail.noProducers') }}</p
            >
            <ul v-else class="q-list">
              <li v-for="w in producerWorkers" :key="w.workerId">
                <NuxtLink :to="workerPath(w, '/bindings')" class="q-link mono">{{
                  w.name
                }}</NuxtLink>
                <span class="muted">
                  · {{ t('queueDetail.binding') }} <span class="mono">{{ w.bindings.join(', ') }}</span></span
                >
              </li>
            </ul>
          </div>
          <div>
            <h3 class="q-h3"
              >{{ t('queueDetail.workerConsumers') }} <span v-if="stats" class="muted">· {{ consumerWorkers.length }}</span></h3
            >
            <UiSkeleton v-if="statsLoading" :lines="2" />
            <p v-else-if="!stats" class="muted q-empty">{{ t('common.unavailable') }}</p>
            <p v-else-if="!consumerWorkers.length" class="muted q-empty"
              >{{ t('queueDetail.noConsumers') }}
              {{ queue.http_pull ? t('queueDetail.httpPullDelivers') : '' }}</p
            >
            <div v-for="c in consumerWorkers" :key="c.workerId" class="q-consumer">
              <div class="q-row"
                ><NuxtLink :to="workerPath(c)" class="q-link mono">{{ c.name }}</NuxtLink
                ><span class="muted" style="font-size: 12px"
                  ><I18nText keypath="queueDetail.workerSettings">
                    <template #edit
                      ><NuxtLink :to="workerPath(c)" class="q-link">{{
                        t('queueDetail.editOnWorker')
                      }}</NuxtLink></template
                    >
                  </I18nText></span
                ></div
              >
              <dl class="q-dl">
                <dt>{{ t('queueDetail.consumer.batchSize') }}</dt><dd>{{ c.maxBatchSize ?? t('queueDetail.default') }}</dd> <dt>{{ t('queueDetail.consumer.batchTimeout') }}</dt
                ><dd>{{
                  c.maxBatchTimeoutMs != null
                    ? formatDuration(c.maxBatchTimeoutMs)
                    : t('queueDetail.default')
                }}</dd>
                <dt>{{ t('queueDetail.consumer.retries') }}</dt><dd>{{ c.maxRetries ?? t('queueDetail.default') }}</dd> <dt>{{ t('queueDetail.consumer.retryDelay') }}</dt
                ><dd>{{
                  c.retryDelaySeconds != null ? localizedSecondsHint(c.retryDelaySeconds) : t('queueDetail.default')
                }}</dd>
                <dt>{{ t('queueDetail.consumer.concurrency') }}</dt><dd>{{ c.maxConcurrency ?? t('queueDetail.default') }}</dd>
                <dt>{{ t('queueDetail.consumer.dlq') }}</dt
                ><dd
                  ><NuxtLink
                    v-if="queueById(c.deadLetterQueueId)"
                    :to="queuePath(queueById(c.deadLetterQueueId)!)"
                    class="q-link mono"
                    >{{ queueById(c.deadLetterQueueId)!.name }}</NuxtLink
                  ><span v-else-if="c.deadLetterQueueId" class="mono">{{
                    c.deadLetterQueueId
                  }}</span
                  ><template v-else>{{ t('queueDetail.none') }}</template></dd
                >
              </dl>
            </div>
          </div>
        </div>
      </section>

      <section class="card" style="padding: 16px">
        <div class="ch-h" style="display: flex; align-items: center; gap: 10px"
          ><span class="t">{{ t('queueDetail.pull.title') }}</span
          ><UiBadge :tone="queue.http_pull ? 'ok' : 'neu'">{{
            queue.http_pull ? t('queueDetail.pull.enabled') : t('queueDetail.pull.disabledState')
          }}</UiBadge></div
        >
        <UiBanner v-if="pullBlocked" tone="info" icon="info" style="margin-top: 12px">
          <I18nText keypath="queueDetail.pull.blocked">
            <template #consumers>
              <template v-for="(c, i) in consumerWorkers" :key="c.workerId"
                ><template v-if="i">, </template
                ><NuxtLink :to="workerPath(c)" class="q-link mono">{{ c.name }}</NuxtLink></template
              >
            </template>
          </I18nText>
        </UiBanner>
        <form
          class="control-row"
          style="margin-top: 12px; align-items: flex-end"
          @submit.prevent="setPull(true)"
          @input="configDirty = true"
        >
          <label class="control-field"
            >{{ t('queueDetail.pull.maxRetries') }}
            <input
              v-model.number="maxRetries"
              class="inp"
              type="number"
              min="0"
              max="100"
              step="1"
              required
              style="width: 110px"
              :disabled="pullBlocked"
              :aria-invalid="!!maxRetriesError"
              :aria-describedby="maxRetriesError ? 'queue-max-retries-error' : undefined"
          />
            <span
              v-if="maxRetriesError"
              id="queue-max-retries-error"
              class="q-err"
              role="alert"
              >{{ maxRetriesError }}</span
            >
          </label>
          <label class="control-field"
            >{{ t('queueDetail.pull.dlq') }}
            <input
              v-model="deadLetterQueue"
              class="inp mono"
              type="text"
              list="q-dlq-options"
              autocomplete="off"
              :placeholder="t('queueDetail.none')"
              style="width: 220px"
              :disabled="pullBlocked"
          /></label>
          <datalist id="q-dlq-options"
            ><option v-for="q in teamQueues" :key="q.queue_id" :value="q.name"
          /></datalist>
          <UiButton
            type="submit"
            :variant="queue.http_pull ? 'secondary' : 'primary'"
            :disabled="action.pending.value || !configValid || pullBlocked"
            >{{ queue.http_pull ? t('queueDetail.pull.saveConsumer') : t('common.enable') }}</UiButton
          >
          <UiButton
            v-if="queue.http_pull"
            variant="secondary"
            :disabled="action.pending.value"
            @click="setPull(false)"
            >{{ t('common.disable') }}</UiButton
          >
        </form>
        <p v-if="dlqError" class="q-err" style="margin: 6px 0 0">{{ dlqError }}</p>
        <p
          v-else-if="dlqName && !dlqExisting"
          class="muted"
          style="margin: 6px 0 0; font-size: 12.5px"
          >
          <I18nText keypath="queueDetail.pull.dlqMissing">
            <template #name><span class="mono">{{ dlqName }}</span></template>
          </I18nText>
        </p>
        <p v-else-if="dlqExisting" class="muted" style="margin: 6px 0 0; font-size: 12.5px">
          <I18nText keypath="queueDetail.pull.dlqMove">
            <template #queue
              ><NuxtLink :to="queuePath(dlqExisting)" class="q-link mono">{{
                dlqExisting.name
              }}</NuxtLink></template
            >
          </I18nText>
        </p>
        <p
          v-if="!queue.http_pull && queue.http_dead_letter_queue && !configDirty"
          class="muted"
          style="margin: 6px 0 0; font-size: 12.5px"
          >{{ t('queueDetail.pull.settingsKept') }}</p
        >

        <template v-if="queue.http_pull">
          <div class="q-sep"></div>
          <form class="control-row" style="align-items: flex-end" @submit.prevent="pullMessages">
            <label class="control-field"
              >{{ t('queueDetail.consumer.batchSize') }}
              <input
                v-model.number="batchSize"
                class="inp"
                type="number"
                min="1"
                max="100"
                step="1"
                required
                style="width: 110px"
                :aria-invalid="!!batchSizeError"
                :aria-describedby="batchSizeError ? 'queue-batch-size-error' : undefined"
            />
              <span
                v-if="batchSizeError"
                id="queue-batch-size-error"
                class="q-err"
                role="alert"
                >{{ batchSizeError }}</span
              >
            </label>
            <label class="control-field"
              >{{ t('queueDetail.pull.visibilityTimeout') }}
              <input
                v-model.number="visibilitySeconds"
                class="inp"
                type="number"
                min="1"
                max="43200"
                step="1"
                required
                style="width: 150px"
                :aria-invalid="!!visibilityError"
                :aria-describedby="visibilityError ? 'queue-visibility-error' : undefined"
            />
              <span
                v-if="visibilityError"
                id="queue-visibility-error"
                class="q-err"
                role="alert"
                >{{ visibilityError }}</span
              >
            </label>
            <UiButton
              type="submit"
              size="sm"
              :disabled="action.pending.value || pulled.length > 0 || !pullValid"
              >{{ t('queueDetail.pull.pullMessages') }}</UiButton
            >
          </form>
          <p class="muted" style="margin: 6px 0 0; font-size: 12px">
            <I18nText
              v-if="leasedSentenceKey === 'queueDetail.pull.leasedTimed'"
              keypath="queueDetail.pull.leasedTimed"
              :params="{ timeout: leasedTimeout }"
            />
            <I18nText v-else keypath="queueDetail.pull.leased" />
          </p>
          <p
            v-if="pullStatus"
            role="status"
            class="muted"
            style="margin: 12px 0 0; font-size: 13px"
            >{{ pullStatus }}</p
          >
          <p v-if="expiredNote" class="muted" style="margin: 12px 0 0; font-size: 13px">{{
            expiredNote
          }}</p>
          <div
            v-if="pulled.length"
            style="display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin-top: 12px"
          >
            <span class="muted" style="font-size: 12.5px">{{
              t('queueDetail.pull.pulledCount', { count: pulled.length })
            }}</span>
            <div style="flex: 1"></div>
            <UiButton size="sm" variant="secondary" @click="clearPulled">{{
              t('queueDetail.pull.hidePulled')
            }}</UiButton>
          </div>
          <div
            v-if="pulled.length"
            class="control-row"
            style="margin-top: 12px; align-items: flex-end"
          >
            <label class="control-field"
              >{{ t('queueDetail.pull.retryDelayLabel') }}
              <input
                v-model.number="retryDelay"
                class="inp"
                type="number"
                min="0"
                max="86400"
                step="1"
                style="width: 140px"
                :aria-invalid="!!retryDelayError"
                :aria-describedby="retryDelayError ? 'queue-retry-delay-error' : undefined"
            />
              <span
                v-if="retryDelayError"
                id="queue-retry-delay-error"
                class="q-err"
                role="alert"
                >{{ retryDelayError }}</span
              >
            </label>
            <UiButton size="sm" :disabled="action.pending.value" @click="settle(pulled, false)"
              >{{ t('queueDetail.pull.ackAll', { count: pulled.length }) }}</UiButton
            >
            <UiButton
              size="sm"
              :disabled="action.pending.value || !retryValid"
              @click="settle(pulled, true)"
              >{{ t('queueDetail.pull.retryAll', { count: pulled.length }) }}</UiButton
            >
          </div>
          <div
            v-for="message in pulled"
            :key="message.lease_id"
            class="card"
            style="margin-top: 12px; padding: 12px; background: var(--bg)"
          >
            <div class="q-row" style="font-size: 12.5px">
              <span class="mono" style="overflow-wrap: anywhere">{{ message.id }}</span>
              <span class="muted">{{ t('queueDetail.pull.attempts', { count: message.attempts }) }}</span>
              <span class="muted">{{ bodyView(message).label }}</span>
              <span
                class="muted"
                :class="{ 'q-warn': leaseLeft(message) <= 10 }"
                style="margin-left: auto"
                >{{ t('queueDetail.pull.leaseLeft', { seconds: leaseLeft(message) }) }}</span
              >
            </div>
            <pre class="mono q-body">{{ bodyView(message).text }}</pre>
            <div class="control-row">
              <UiButton size="sm" :disabled="action.pending.value" @click="settle([message], false)"
                >{{ t('queueDetail.pull.acknowledge') }}</UiButton
              >
              <UiButton
                size="sm"
                :disabled="action.pending.value || !retryValid"
                @click="settle([message], true)"
                >{{ t('queueDetail.pull.retry') }}</UiButton
              >
              <UiButton size="sm" variant="secondary" @click="copyBody(message)"
                ><UiIcon name="copy" :size="12" />{{ t('queueDetail.pull.copyBody') }}</UiButton
              >
            </div>
          </div>
        </template>
      </section>

      <Teleport to="body">
        <UiDialog :open="showSend" width="520px" @close="showSend = false">
          <template #title>{{ t('queueDetail.send.title', { name: queue.name }) }}</template>
          <form class="dlg-body" @submit.prevent="submitSend">
            <label>
              <span class="muted">{{ t('queueDetail.send.body') }}</span>
              <textarea
                v-model="sendBody"
                rows="6"
                :placeholder="t('queueDetail.send.bodyPlaceholder')"
                class="mono"
                :aria-invalid="!!sendError"
              ></textarea>
            </label>
            <p class="q-hint"
              ><span :class="{ 'q-err': sendWireBytes > QUEUE_MESSAGE_MAX_BYTES }"
                >{{ formatBytes(sendBytes) }}</span
              >
              {{ t('queueDetail.send.limit') }}<template v-if="sendContentType === 'bytes'">
                ·
                <template v-if="sendEncoding === 'base64'"
                  >{{ t('queueDetail.send.base64Hint') }}</template
                ><template v-else
                  ><b>bytes</b> {{ t('queueDetail.send.utf8Hint') }}</template
                ></template
              ></p
            >
            <p v-if="sendError" class="q-err" role="alert">{{ sendError }}</p>
            <template v-if="sendUnknownOpId">
              <p class="q-err" role="status"
                >{{ t('queueDetail.send.unknownOutcome', { op: sendUnknownOpId }) }}</p
              >
              <p v-if="sendCheckError" class="q-err" role="alert">{{ sendCheckError }}</p>
              <div class="dlg-row">
                <UiButton
                  variant="secondary"
                  size="sm"
                  :disabled="sendChecking"
                  @click="checkSendStatus"
                  >{{ sendChecking ? t('queueDetail.send.checking') : t('queueDetail.send.checkStatus') }}</UiButton
                >
              </div>
            </template>
            <p v-else-if="sendCheckError" class="q-err" role="alert">{{ sendCheckError }}</p>
            <div class="dlg-row">
              <label class="dlg-field">
                <span class="muted">{{ t('common.contentType') }}</span>
                <UiSelect v-model="sendContentType">
                  <option value="text">text</option>
                  <option value="json">json</option>
                  <option value="bytes">bytes</option>
                </UiSelect>
              </label>
              <label v-if="sendContentType === 'bytes'" class="dlg-field">
                <span class="muted">{{ t('queueDetail.send.bodyInput') }}</span>
                <UiSelect v-model="sendEncoding" data-testid="send-encoding">
                  <option value="utf8">{{ t('queueDetail.send.utf8Text') }}</option>
                  <option value="base64">Base64</option>
                </UiSelect>
              </label>
              <label class="dlg-field">
                <span class="muted">{{ t('queueDetail.send.delaySeconds') }}</span>
                <input v-model.number="sendDelay" type="number" min="0" max="86400" step="1" />
              </label>
            </div>
            <div class="dlg-acts">
              <UiButton variant="secondary" @click="showSend = false">{{ t('common.cancel') }}</UiButton>
              <UiButton
                type="submit"
                variant="primary"
                :disabled="action.pending.value || !canSend || !!sendUnknownOpId"
                >{{ action.pending.value ? t('queueDetail.send.publishing') : t('queueDetail.send.publish') }}</UiButton
              >
            </div>
          </form>
        </UiDialog>
        <UiDialog :open="confirmDelete" width="440px" alert @close="confirmDelete = false">
          <template #title>{{ t('queues.deleteTitle', { name: queue.name }) }}</template>
          <form class="dlg-body" @submit.prevent="submitDelete">
            <p class="muted" style="font-size: 13px; margin: 0"
              >{{ t('queueDetail.deleteBody') }}</p
            >
            <p
              v-if="producerWorkers.length || consumerWorkers.length"
              class="q-err"
              style="margin: 0"
              >{{ t('queueDetail.deleteInUse') }}
              {{
                [...producerWorkers, ...consumerWorkers]
                  .map((w) => w.name)
                  .filter((n, i, a) => a.indexOf(n) === i)
                  .join(', ')
              }}.</p
            >
            <label>
              <span class="muted"
                >{{ t('queueDetail.typeQueueBefore') }} <span class="mono">{{ queue.name }}</span> {{ t('queueDetail.typeQueueAfter') }}</span
              >
              <input
                v-model="deleteConfirmText"
                class="inp mono"
                :aria-label="t('queueDetail.confirmQueueName')"
                autocomplete="off"
              />
            </label>
            <div class="dlg-acts">
              <UiButton variant="secondary" @click="confirmDelete = false">{{ t('common.cancel') }}</UiButton>
              <UiButton
                type="submit"
                variant="primary"
                style="background: var(--err)"
                :disabled="action.pending.value || deleteConfirmText !== queue.name"
                >{{ t('queueDetail.deleteQueue') }}</UiButton
              >
            </div>
          </form>
        </UiDialog>
      </Teleport>
    </template>
    <UiSkeletonPage v-else-if="!loadError" :tiles="3" />
  </div>
</template>

<style scoped>
.q-head {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  justify-content: space-between;
  gap: 12px 16px;
}
.q-acts {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.q-metrics {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
  gap: 12px;
}
.q-nr {
  font-size: 14px;
  font-weight: 500;
  color: var(--t3, var(--t2));
}
.q-row {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 12px;
  align-items: center;
}
.q-cols {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
  gap: 16px;
  margin-top: 12px;
}
.q-h3 {
  margin: 0 0 8px;
  font-size: 13px;
  font-weight: 600;
}
.q-empty {
  margin: 0;
  font-size: 12.5px;
}
.q-list {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 13px;
}
.q-consumer {
  border: 1px solid var(--b1);
  border-radius: 8px;
  padding: 10px 12px;
  margin-bottom: 8px;
  font-size: 13px;
}
.q-dl {
  display: grid;
  grid-template-columns: max-content 1fr;
  gap: 4px 14px;
  margin: 8px 0 0;
  font-size: 12.5px;
}
.q-dl dt {
  color: var(--t2);
}
.q-dl dd {
  margin: 0;
}
.q-link {
  color: var(--t1);
  text-decoration: underline;
  text-decoration-color: var(--b2);
  text-underline-offset: 3px;
}
.q-sep {
  border-top: 1px solid var(--b1);
  margin: 16px 0 12px;
}
.q-body {
  margin: 8px 0;
  padding: 10px;
  background: var(--s1);
  border: 1px solid var(--b1);
  border-radius: 8px;
  font-size: 12px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  max-height: 240px;
  overflow: auto;
}
.q-hint {
  margin: -4px 0 0;
  font-size: 12px;
  color: var(--t2);
}
.q-err {
  color: var(--err);
  font-size: 12.5px;
}
.q-warn {
  color: var(--warn, var(--err));
}
</style>
