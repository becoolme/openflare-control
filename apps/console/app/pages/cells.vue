<script setup lang="ts">
definePageMeta({
  nav: 'Cells',
  crumbs: () => [{ label: 'cells' }],
})

const action = useAction()
const { refresh: refreshCellSelection } = useCellSelection()

const { data, pending, error, refresh } = await useAsyncData('cells', () =>
  consoleApi<{ cells: CellInfo[] }>('/api/v1/cells')
)
const cells = computed(() => data.value?.cells ?? [])

const fmtDate = (iso: string | null | undefined) =>
  iso ? new Date(iso).toLocaleString() : '—'

/* ---------- endpoint editing ---------- */
const endpointDialog = ref(false)
const endpointCell = ref<CellInfo | null>(null)
const endpointText = ref('')
const endpointError = ref<string | null>(null)

function openEndpoints(cell: CellInfo) {
  endpointCell.value = cell
  endpointText.value = (cell.endpoints ?? []).join('\n')
  endpointError.value = null
  endpointDialog.value = true
}

async function submitEndpoints() {
  const cell = endpointCell.value
  if (!cell) return
  endpointError.value = null
  const endpoints = endpointText.value
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  if (endpoints.length === 0) {
    // Clearing is a deliberate act: DELETE removes the registry row, which
    // takes the cell out of the edge (the router answers 503-unwired for
    // its workers) without touching placement or state.
    const done = await action.run(
      () =>
        consoleApi(`/api/v1/cells/${encodeURIComponent(cell.cellId)}/endpoint`, {
          method: 'DELETE',
        }),
      { success: `endpoints cleared for ${cell.cellId}` }
    )
    if (done !== undefined) {
      endpointDialog.value = false
      await refresh()
      await refreshCellSelection()
    } else {
      endpointError.value = action.error.value
    }
    return
  }
  const done = await action.run(
    () =>
      consoleApi(`/api/v1/cells/${encodeURIComponent(cell.cellId)}/endpoint`, {
        method: 'PUT',
        body: JSON.stringify({ endpoints }),
      }),
    { success: `endpoints updated for ${cell.cellId}` }
  )
  if (done !== undefined) {
    endpointDialog.value = false
    await refresh()
    await refreshCellSelection()
  } else {
    endpointError.value = action.error.value
  }
}

/* ---------- drain / activate ---------- */
const drainTarget = ref<CellInfo | null>(null)
const drainDialog = ref(false)

function askToggleDrain(cell: CellInfo) {
  drainTarget.value = cell
  drainDialog.value = true
}

async function submitToggleDrain() {
  const cell = drainTarget.value
  if (!cell) return
  const next = cell.status === 'DRAINING' ? 'ACTIVE' : 'DRAINING'
  const done = await action.run(
    () =>
      consoleApi(`/api/v1/cells/${encodeURIComponent(cell.cellId)}/status`, {
        method: 'PUT',
        body: JSON.stringify({ status: next }),
      }),
    {
      success:
        next === 'DRAINING'
          ? `${cell.cellId} is draining — new worker placement refused`
          : `${cell.cellId} is active again`,
    }
  )
  if (done !== undefined) {
    drainDialog.value = false
    await refresh()
    await refreshCellSelection()
  }
}
</script>

<template>
  <div class="wrap pg-cells" style="display: flex; flex-direction: column; gap: 20px">
    <div>
      <div class="gl" style="margin-bottom: 6px">Infrastructure</div>
      <h1 style="margin: 0; font-size: 26px; font-weight: 600; letter-spacing: -0.03em">Cells</h1>
      <p class="muted" style="margin: 6px 0 0; font-size: 13.5px; max-width: 720px">
        A cell is one server's runtime: workers are placed into a cell at creation and never move
        (their KV/D1/R2 state is cell-local). The edge router reaches a cell through its registered
        endpoints — a cell without endpoints keeps its workers but receives no tenant traffic.
        Provision a new server with <span class="mono" style="color: var(--t2)">scripts/enroll-node.sh</span>
        on the management node, then <span class="mono" style="color: var(--t2)">scripts/install-node.sh</span>
        on the node itself.
      </p>
    </div>

    <section class="card" style="padding: 0">
      <table class="tbl">
        <thead>
          <tr>
            <th>Cell</th>
            <th>Status</th>
            <th>Edge endpoints</th>
            <th>Workers</th>
            <th>Revision</th>
            <th style="text-align: right"></th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="pending && !data">
            <td colspan="6" class="muted" style="padding: 18px">Loading…</td>
          </tr>
          <tr v-else-if="error">
            <td colspan="6" style="padding: 18px; color: var(--err)">{{ error.message }}</td>
          </tr>
          <tr v-else-if="cells.length === 0">
            <td colspan="6" class="muted" style="padding: 18px">No cells yet.</td>
          </tr>
          <tr v-for="cell in cells" v-else :key="cell.cellId">
            <td>
              <div class="nm">{{ cell.cellId }}</div>
              <div v-if="cell.endpointsUpdatedAt" class="sm">endpoints set {{ fmtDate(cell.endpointsUpdatedAt) }}</div>
            </td>
            <td>
              <span
                class="st"
                :class="cell.status === 'DRAINING' ? 'err' : 'ok'"
                style="font-size: 12.5px"
                :title="
                  cell.status === 'DRAINING'
                    ? 'New worker placement is refused; existing workers keep publishing'
                    : 'Accepting new worker placement'
                "
                ><i></i>{{ cell.status === 'DRAINING' ? 'draining' : 'active' }}</span
              >
            </td>
            <td>
              <div v-if="cell.endpoints && cell.endpoints.length > 0" class="mono" style="font-size: 12.5px">
                <div v-for="ep in cell.endpoints" :key="ep">{{ ep }}</div>
              </div>
              <span v-else class="muted" style="font-size: 12.5px" title="Not wired into the edge — the router answers 503 for this cell's workers">not registered</span>
            </td>
            <td class="sm">{{ cell.workerCount ?? 0 }}</td>
            <td class="sm mono">{{ cell.revision }}</td>
            <td style="text-align: right; white-space: nowrap">
              <UiButton variant="secondary" style="margin-right: 6px" @click="openEndpoints(cell)">Endpoints</UiButton>
              <UiButton variant="secondary" @click="askToggleDrain(cell)">{{
                cell.status === 'DRAINING' ? 'Activate' : 'Drain'
              }}</UiButton>
            </td>
          </tr>
        </tbody>
      </table>
    </section>

    <Teleport to="body">
      <div v-if="endpointDialog" class="dlg-backdrop" @click.self="endpointDialog = false">
        <div class="dlg" role="dialog" style="width: 460px">
          <div style="padding: 16px 18px; border-bottom: 1px solid var(--b1); font-weight: 600">
            Edge endpoints — {{ endpointCell?.cellId }}
          </div>
          <form
            style="padding: 16px 18px; display: flex; flex-direction: column; gap: 12px"
            @submit.prevent="submitEndpoints"
          >
            <p class="muted" style="font-size: 12.5px; margin: 0">
              One <span class="mono">host:port</span> per line — the addresses the edge router dials
              for tenant traffic (this node's vrt-host ingress). Bracketed IPv6 is allowed.
              Clear all lines to take the cell out of the edge.
            </p>
            <textarea
              v-model="endpointText"
              rows="4"
              placeholder="10.8.0.12:8080"
              autofocus
              style="padding: 8px 10px; background: var(--s2); border: 1px solid var(--b1); border-radius: 6px; color: inherit; font: inherit; font-family: ui-monospace, monospace; font-size: 12.5px; outline: none; resize: vertical"
            />
            <p v-if="endpointError" style="color: var(--err); font-size: 12.5px; margin: 0">{{ endpointError }}</p>
            <div style="display: flex; justify-content: flex-end; gap: 8px">
              <UiButton variant="secondary" type="button" @click="endpointDialog = false">Cancel</UiButton>
              <UiButton variant="primary" type="submit" :disabled="action.pending.value">Save</UiButton>
            </div>
          </form>
        </div>
      </div>
    </Teleport>

    <Teleport to="body">
      <div v-if="drainDialog" class="dlg-backdrop" @click.self="drainDialog = false">
        <div class="dlg" role="alertdialog" style="width: 420px">
          <div style="padding: 16px 18px; border-bottom: 1px solid var(--b1); font-weight: 600">
            {{ drainTarget?.status === 'DRAINING' ? 'Activate' : 'Drain' }} {{ drainTarget?.cellId }}?
          </div>
          <div style="padding: 16px 18px; display: flex; flex-direction: column; gap: 12px">
            <p class="muted" style="font-size: 13px; margin: 0">
              <template v-if="drainTarget?.status === 'DRAINING'">
                The cell accepts new worker placement again.
              </template>
              <template v-else>
                Draining refuses <em>new</em> worker placement in this cell. Existing workers keep
                publishing and serving — evacuation is a deliberate operator workflow, because
                cell-local state (KV/D1/R2/queues) does not move automatically.
              </template>
            </p>
            <div style="display: flex; justify-content: flex-end; gap: 8px">
              <UiButton variant="secondary" @click="drainDialog = false">Cancel</UiButton>
              <UiButton variant="primary" :disabled="action.pending.value" @click="submitToggleDrain">
                {{ drainTarget?.status === 'DRAINING' ? 'Activate' : 'Drain' }}
              </UiButton>
            </div>
          </div>
        </div>
      </div>
    </Teleport>
  </div>
</template>
