<script setup lang="ts">
/** Real queue detail: live stats from the queue data plane, editable
 *  delivery delay (PATCH), delete. No fake message peeking — the ops
 *  channel does not expose one, and the page says so. */
definePageMeta({
  nav: 'Queues',
  crumbs: () => [{ label: 'storage', to: '/storage' }, { label: 'queues', to: '/queues' }, { label: 'queue' }],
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
          <input v-model.number="delayInput" type="number" min="0" max="86400" style="width: 90px; padding: 6px 8px; background: var(--s2); border: 1px solid var(--b1); border-radius: 6px; color: inherit; font: inherit; outline: none" />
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
      <p class="muted" style="font-size: 13px; margin: 6px 0 0">
        Publish a real message into the queue — the consumer worker receives it through the normal dispatch path with at-least-once semantics. Message peeking is not exposed: backlog depth and dead-letter counts above are the truthful operational surface.
      </p>
    </section>

    <Teleport to="body">
      <div v-if="showSend" class="dlg-backdrop" @click.self="showSend = false">
        <div class="dlg" role="dialog" style="width: 480px">
          <div style="padding: 16px 18px; border-bottom: 1px solid var(--b1); font-weight: 600">Send message to {{ queue.name }}</div>
          <div style="padding: 16px 18px; display: flex; flex-direction: column; gap: 12px">
            <label style="display: flex; flex-direction: column; gap: 6px; font-size: 12.5px">
              <span class="muted">Body</span>
              <textarea v-model="sendBody" rows="5" placeholder="message payload" style="width: 100%; padding: 8px 10px; background: var(--s2); border: 1px solid var(--b1); border-radius: 6px; color: inherit; font-family: 'Geist Mono', monospace; font-size: 12.5px; outline: none; resize: vertical"></textarea>
            </label>
            <div style="display: flex; gap: 12px">
              <label style="display: flex; flex-direction: column; gap: 6px; font-size: 12.5px; flex: 1">
                <span class="muted">Content type</span>
                <select v-model="sendContentType" style="padding: 7px 8px; background: var(--s2); border: 1px solid var(--b1); border-radius: 6px; color: inherit; font: inherit; outline: none">
                  <option value="text">text</option>
                  <option value="json">json</option>
                  <option value="bytes">bytes</option>
                </select>
              </label>
              <label style="display: flex; flex-direction: column; gap: 6px; font-size: 12.5px; width: 130px">
                <span class="muted">Delay (seconds)</span>
                <input v-model.number="sendDelay" type="number" min="0" max="86400" style="padding: 7px 8px; background: var(--s2); border: 1px solid var(--b1); border-radius: 6px; color: inherit; font: inherit; outline: none" />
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
