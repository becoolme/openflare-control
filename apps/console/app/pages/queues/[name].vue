<script setup lang="ts">
/** Real queue detail: live stats from the queue data plane, editable
 *  delivery delay, publish and HTTP pull consumer operations. */
definePageMeta({
  nav: 'Queues',
  crumbs: (r) => [{ label: 'storage', to: '/storage' }, { label: 'queues', to: '/queues' }, { label: decodeURIComponent(String(r.params.name ?? '')) }],
})
const route = useRoute()
const qname = computed(() => String((route.params as { name?: string }).name))
const { activeCell } = useCellSelection()
const action = useAction()

const queue = ref<QueueInfo | null>(null)
const stats = ref<QueueStatsInfo | null>(null)
const notFound = ref(false)

const loadError = ref('')
const sendStatus = ref('')
let loadSeq = 0
async function load() {
  const seq = ++loadSeq
  const cell = activeCell.value
  const name = qname.value
  const id = route.query.id
  queue.value = null
  stats.value = null
  loadError.value = ''
  notFound.value = false
  if (!cell) return
  try {
    const base = '/api/v1/cells/' + encodeURIComponent(cell) + '/queues'
    const data = await consoleApi<{ queues: QueueInfo[] }>(base)
    if (seq !== loadSeq) return
    const matches = data.queues.filter(q => q.name === name && (id === undefined || q.queue_id === id))
    if (matches.length > 1) { loadError.value = 'Choose the queue from the list to identify its team.'; return }
    queue.value = matches[0] ?? null
    notFound.value = !queue.value
    if (queue.value) {
      const snapshot = await consoleApi<QueueStatsInfo>(base + '/' + encodeURIComponent(queue.value.queue_id) + '/stats')
      if (seq === loadSeq) stats.value = snapshot
    }
  } catch (e) { if (seq === loadSeq) loadError.value = e instanceof Error ? e.message : String(e) }
}
/* delivery delay edit — real PATCH */
const editing = ref(false)
const delayInput = ref(0)
function startEdit() {
  delayInput.value = queue.value?.delivery_delay_seconds ?? 0
  editing.value = true
}
async function saveDelay() {
  if (!queue.value) return
  const done = await action.run(
    () =>
      consoleApi(`/api/v1/cells/${encodeURIComponent(activeCell.value)}/queues/${encodeURIComponent(queue.value!.queue_id)}`, {
        method: 'PATCH',
        body: { deliveryDelaySeconds: delayInput.value },
      }),
    { success: `delivery delay set to ${delayInput.value}s` }
  )
  if (done !== undefined) {
    editing.value = false
    await load()
  }
}

/* delete */
const confirmDelete = ref(false)
const router = useRouter()
async function submitDelete() {
  if (!queue.value) return
  const done = await action.run(() => apiDeleteQueue(activeCell.value, queue.value!.queue_id), {
    success: `queue ${queue.value!.name} deleted`,
  })
  if (done !== undefined) void router.push('/queues')
}

/* publish — real QUEUE_SEND cell-op through the plane */
const showSend = ref(false)
const sendBody = ref('')
const sendContentType = ref<'text' | 'json' | 'bytes'>('text')
const sendDelay = ref(0)
watch([activeCell, qname, () => route.query.id], () => {
  showSend.value = false; confirmDelete.value = false; editing.value = false; sendStatus.value = ''
  void load()
}, { immediate: true })
async function submitSend() {
  const target = queue.value
  if (!target || !sendBody.value.trim()) return
  const cell = activeCell.value
  const seq = loadSeq
  const done = await action.run(async () => {
    if (sendContentType.value === 'json') JSON.parse(sendBody.value)
    const result = await consoleApi<{opId: string}>('/api/v1/cells/' + encodeURIComponent(cell) + '/queues/' + encodeURIComponent(target.queue_id) + '/messages', {
      method: 'POST', body: { messages: [{ body: sendBody.value, contentType: sendContentType.value, delaySecs: sendDelay.value || 0 }] },
    })
    if (seq === loadSeq) {
      showSend.value = false
      sendStatus.value = 'PENDING · ' + result.opId
      sendBody.value = ''
      sendDelay.value = 0
    }
    return waitForOp(cell, result.opId, 5000)
  })
  if (seq === loadSeq && done) sendStatus.value = done.status + ' · ' + done.id + (done.error ? ' · ' + done.error : '')
}

interface PulledMessage { id: string; body: string; lease_id: string; attempts: number; metadata: Record<string, string> }
const pulled = ref<PulledMessage[]>([])
const batchSize = ref(5)
const visibilityTimeout = ref(30000)
const retryDelay = ref(0)
const maxRetries = ref(3)
const deadLetterQueue = ref('')
watch(queue, value => {maxRetries.value=value?.http_max_retries ?? 3;deadLetterQueue.value=value?.http_dead_letter_queue ?? ''})
const pullError = ref('')
async function queueOperation(endpoint: string, body: Record<string, unknown>) {
  const cell = activeCell.value
  const target = queue.value!
  const submitted = await consoleApi<{opId: string}>(`/api/v1/cells/${encodeURIComponent(cell)}/queues/${encodeURIComponent(target.queue_id)}/${endpoint}`, {method:'POST',body})
  const result = await waitForOp(cell,submitted.opId,12000)
  if (result.status !== 'DONE') throw new Error(result.error ?? `Operation ${submitted.opId} ${result.status}`)
  return result.result
}
async function setPull(enabled: boolean) {
  await action.run(async () => {
    await queueOperation('consumer/http',{enabled,max_retries:maxRetries.value,dead_letter_queue:deadLetterQueue.value || null})
    await load()
  })
}
async function pullMessages() {
  if (pulled.value.length) return
  const seq = loadSeq
  await action.run(async () => {
    const result = await queueOperation('messages/pull',{batch_size:batchSize.value,visibility_timeout_ms:visibilityTimeout.value}) as {messages:PulledMessage[]}
    if (seq !== loadSeq) return
    pulled.value = result.messages
    pullError.value = result.messages.length ? '' : 'No messages available'
  })
}
async function settleMessage(message: PulledMessage, retry = false) {
  await action.run(async () => {
    await queueOperation('messages/ack',retry ? {retries:[{lease_id:message.lease_id,delay_seconds:retryDelay.value}]} : {acks:[{lease_id:message.lease_id}]})
    pulled.value = pulled.value.filter(item => item.lease_id !== message.lease_id)
  })
}
watch([activeCell,qname,() => route.query.id],() => {pulled.value=[];pullError.value=''})
const fmtNum = (n: number | null | undefined) => (n === null || n === undefined ? '—' : String(n))
const fmtBytes = (n: number | null | undefined) =>
  n === null || n === undefined ? '—' : n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KiB` : `${(n / 1024 / 1024).toFixed(1)} MiB`
const fmtAge = (ms: number | null | undefined) =>
  ms === null || ms === undefined ? '—' : ms < 1000 ? `${ms} ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : `${(ms / 60_000).toFixed(1)} min`
</script>

<template><div class="wrap pg-queue" style="display: flex; flex-direction: column; gap: 18px">
    <p v-if="loadError" role="alert">{{ loadError }} <NuxtLink to="/queues">Queues</NuxtLink></p>
    <p v-if="sendStatus" role="status">{{ sendStatus }}</p>
    <div v-if="notFound" style="padding: 30px 0">
      <h1 style="font-size: 20px; margin: 0 0 8px">Queue not found</h1>
      <p class="muted" style="font-size: 13.5px">No queue named <span class="mono">{{ qname }}</span> on this cell.</p>
      <NuxtLink to="/queues" style="color: var(--accent); font-size: 13.5px">← Back to queues</NuxtLink>
    </div>
    <template v-else-if="queue">
    <div style="display: flex; align-items: flex-end; justify-content: space-between; gap: 16px">
      <div>
        <div class="gl" style="margin-bottom: 6px; display: flex; gap: 8px; align-items: center"><ResourceBindingChip kind="q" />Queue</div>
        <h1 style="margin: 0; font-size: 26px; font-weight: 600; letter-spacing: -0.03em; font-family: 'Geist Mono', monospace">{{ queue.name }}</h1>
        <p class="muted" style="margin: 6px 0 0; font-size: 13.5px"><span class="mono">{{ queue.queue_id }}</span> · team <span class="mono" style="color: var(--t2)">{{ queue.team_id }}</span></p>
      </div>
      <UiButton variant="secondary" style="color: var(--err)" @click="confirmDelete = true"><UiIcon name="trash" :size="13" />Delete queue</UiButton>
    </div>

    <div style="display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px">
      <UiMetricCard label="Backlog"><template #value>{{ fmtNum(stats?.backlog) }}</template><UiMetricFoot>{{ fmtBytes(stats?.backlogBytes) }}</UiMetricFoot></UiMetricCard>
      <UiMetricCard label="In flight"><template #value>{{ fmtNum(stats?.inFlight) }}</template><UiMetricFoot>{{ fmtNum(stats?.visible) }} visible · {{ fmtNum(stats?.delayed) }} delayed</UiMetricFoot></UiMetricCard>
      <UiMetricCard label="Oldest message"><template #value>{{ fmtAge(stats?.oldestMessageAgeMs) }}</template><UiMetricFoot>age of the backlog head</UiMetricFoot></UiMetricCard>
      <UiMetricCard label="Dead letter"><template #value>{{ fmtNum(stats?.deadLetterDepth) }}</template><UiMetricFoot>{{ stats?.note ?? 'live from the cell' }}</UiMetricFoot></UiMetricCard>
    </div>

    <ResourceMetricHistory kind="queue" :path="`/api/v1/cells/${encodeURIComponent(activeCell)}/queues/${encodeURIComponent(queue.queue_id)}/stats`" />
    <section class="card" style="padding: 16px">
      <div class="ch-h"><span class="t">Settings</span></div>
      <div style="display: flex; gap: 12px; align-items: center; font-size: 13px">
        <span class="muted">Delivery delay</span>
        <template v-if="editing">
          <input v-model.number="delayInput" type="number" min="0" max="86400" style="width: 90px" />
          <span class="muted">seconds</span>
          <UiButton variant="primary" size="sm" :disabled="action.pending.value" @click="saveDelay">Save</UiButton>
          <UiButton variant="secondary" size="sm" @click="editing = false">Cancel</UiButton>
        </template>
        <template v-else>
          <span class="num">{{ queue.delivery_delay_seconds ?? 0 }}s</span>
          <UiButton variant="secondary" size="sm" @click="startEdit">Edit</UiButton>
        </template>
      </div>
    </section>

    <section class="card" style="padding: 16px">
      <div class="ch-h" style="display: flex; align-items: center"><span class="t">Messages</span><UiButton variant="primary" size="sm" style="margin-left: auto" @click="showSend = true">Send message</UiButton></div>
      <div class="control-row" style="margin-top: 12px; align-items: center">
        <span style="font-weight: 500">HTTP pull consumer</span>
        <span class="muted" style="font-size: 12.5px">{{ queue.http_pull ? 'enabled' : 'disabled' }}</span>
        <UiButton size="sm" :disabled="action.pending.value" @click="setPull(!queue.http_pull)">{{ queue.http_pull ? 'Disable' : 'Enable' }}</UiButton>
      </div>
      <form class="control-row" style="margin-top: 12px" @submit.prevent="setPull(true)">
        <label class="control-field">Maximum retries <input v-model.number="maxRetries" class="inp" type="number" min="0" max="100" required style="width: 110px" /></label>
        <label class="control-field">Dead-letter queue <input v-model="deadLetterQueue" class="inp" type="text" pattern="[a-z0-9][a-z0-9-]{0,62}" placeholder="Queue name" style="width: 200px" /></label>
        <UiButton type="submit" size="sm" :disabled="action.pending.value">{{ queue.http_pull ? 'Save consumer' : 'Enable consumer' }}</UiButton>
      </form>
      <template v-if="queue.http_pull">
        <form class="control-row" style="margin-top: 12px" @submit.prevent="pullMessages">
          <label class="control-field">Batch size <input v-model.number="batchSize" class="inp" type="number" min="1" max="100" required style="width: 110px" /></label>
          <label class="control-field">Visibility timeout (ms) <input v-model.number="visibilityTimeout" class="inp" type="number" min="1" max="43200000" required style="width: 160px" /></label>
          <UiButton type="submit" size="sm" :disabled="action.pending.value || pulled.length > 0">Pull messages</UiButton>
        </form>
        <p v-if="pullError" role="status" style="margin: 12px 0 0; color: var(--err); font-size: 13px">{{ pullError }}</p>
        <label v-if="pulled.length" class="control-field" style="margin-top: 12px">Retry delay (seconds) <input v-model.number="retryDelay" class="inp" type="number" min="0" max="86400" style="width: 140px" /></label>
        <div v-for="message in pulled" :key="message.lease_id" class="card" style="margin-top: 12px; padding: 12px; background: var(--bg)">
          <div style="font-size: 12.5px"><span class="mono">{{ message.id }}</span> <span class="muted">· {{ message.attempts }} attempts · {{ message.metadata['CF-Content-Type'] }}</span></div>
          <pre class="mono" style="margin: 8px 0; padding: 10px; background: var(--s1); border: 1px solid var(--b1); border-radius: 8px; font-size: 12px; white-space: pre-wrap; overflow-wrap: anywhere; max-height: 240px; overflow: auto">{{ message.body }}</pre>
          <div class="control-row">
            <UiButton size="sm" :disabled="action.pending.value" @click="settleMessage(message)">Acknowledge</UiButton>
            <UiButton size="sm" :disabled="action.pending.value || !Number.isInteger(retryDelay) || retryDelay < 0 || retryDelay > 86400" @click="settleMessage(message,true)">Retry</UiButton>
          </div>
        </div>
      </template>
    </section>

    <Teleport to="body">
      <div v-if="showSend" class="dlg-backdrop" @click.self="showSend = false">
        <div class="dlg" role="dialog" style="width: 480px">
          <div style="padding: 16px 18px; border-bottom: 1px solid var(--b1); font-weight: 600">Send message to {{ queue.name }}</div>
          <div style="padding: 16px 18px; display: flex; flex-direction: column; gap: 12px">
            <label style="display: flex; flex-direction: column; gap: 6px; font-size: 12.5px">
              <span class="muted">Body</span>
              <textarea v-model="sendBody" rows="5" placeholder="message payload" style="width: 100%; font-family: 'Geist Mono', monospace"></textarea>
            </label>
            <div style="display: flex; gap: 12px">
              <label style="display: flex; flex-direction: column; gap: 6px; font-size: 12.5px; flex: 1">
                <span class="muted">Content type</span>
                <select v-model="sendContentType">
                  <option value="text">text</option>
                  <option value="json">json</option>
                  <option value="bytes">bytes</option>
                </select>
              </label>
              <label style="display: flex; flex-direction: column; gap: 6px; font-size: 12.5px; width: 130px">
                <span class="muted">Delay (seconds)</span>
                <input v-model.number="sendDelay" type="number" min="0" max="86400" />
              </label>
            </div>
            <div style="display: flex; justify-content: flex-end; gap: 8px">
              <UiButton variant="secondary" @click="showSend = false">Cancel</UiButton>
              <UiButton variant="primary" :disabled="action.pending.value || !sendBody.trim()" @click="submitSend">Publish</UiButton>
            </div>
          </div>
        </div>
      </div>
      <div v-if="confirmDelete" class="dlg-backdrop" @click.self="confirmDelete = false">
        <div class="dlg" role="alertdialog" style="width: 400px">
          <div style="padding: 16px 18px; border-bottom: 1px solid var(--b1); font-weight: 600">Delete {{ queue.name }}?</div>
          <div style="padding: 16px 18px; display: flex; flex-direction: column; gap: 12px">
            <p class="muted" style="font-size: 13px; margin: 0">Undelivered messages are lost. Producer and consumer bindings break. This cannot be undone.</p>
            <div style="display: flex; justify-content: flex-end; gap: 8px">
              <UiButton variant="secondary" @click="confirmDelete = false">Cancel</UiButton>
              <UiButton variant="primary" style="background: var(--err)" :disabled="action.pending.value" @click="submitDelete">Delete queue</UiButton>
            </div>
          </div>
        </div>
      </div>
    </Teleport>
    </template>
  </div></template>
