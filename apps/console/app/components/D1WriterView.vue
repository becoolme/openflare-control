<script setup lang="ts">
interface WriterState {
  epoch: number
  addr: string | null
  lsn: number | null
  updatedAt: string | null
}
interface PromotionRow {
  id: string
  seq: number
  status: string
  result: unknown
  error: string | null
  created_at?: string
}
interface WriterDetail {
  writer: WriterState
  promotions: PromotionRow[]
}
interface Database {
  database_id: string
  name: string
}

const props = withDefaults(
  defineProps<{
    activeCell: string
    databases: Database[] | undefined
    databasesPending?: boolean
    databasesError?: string | null
    detail: WriterDetail | null
    pending: boolean
    error: string | null
  }>(),
  { databasesPending: false, databasesError: null }
)
const selected = defineModel<string>('selected', { required: true })
const emit = defineEmits<{ refresh: []; refreshDatabases: [] }>()

const fmt = (v: string | null) => (v ? new Date(v).toLocaleString() : '—')
</script>

<template>
  <div class="wrap pg-d1" style="display: flex; flex-direction: column; gap: 18px">
    <div style="display: flex; align-items: flex-end; justify-content: space-between; gap: 16px">
      <div>
        <div class="gl" style="margin-bottom: 6px">D1 writer</div>
        <h1 style="margin: 0; font-size: 26px; font-weight: 600; letter-spacing: -0.03em">
          Writer &amp; promotions
        </h1>
        <p class="muted" style="margin: 6px 0 0; font-size: 13.5px">
          Live writer epoch/address and the latest manual/automatic promotion attempts.
        </p>
      </div>
      <div style="display: flex; gap: 8px; align-items: center">
        <UiSelect
          v-model="selected"
          aria-label="D1 database"
          class="mono"
          style="
            padding: 7px 10px;
            border-radius: 8px;
            border: 1px solid var(--b1);
            background: var(--s1);
            color: var(--t1);
          "
        >
          <option v-for="db in props.databases ?? []" :key="db.database_id" :value="db.database_id">
            {{ db.name || db.database_id }}
          </option>
        </UiSelect>
        <UiButton variant="secondary" size="sm" :disabled="props.pending" @click="emit('refresh')"
          >Refresh</UiButton
        >
      </div>
    </div>

    <div
      v-if="props.databasesError"
      class="card"
      role="alert"
      style="
        padding: 14px 18px;
        display: flex;
        align-items: center;
        gap: 10px;
        flex-wrap: wrap;
        color: var(--err);
      "
    >
      <span>D1 databases could not be loaded: {{ props.databasesError }}</span>
      <UiButton
        size="sm"
        variant="secondary"
        :disabled="props.databasesPending"
        @click="emit('refreshDatabases')"
        >Retry</UiButton
      >
    </div>
    <UiError v-if="props.error" :message="props.error" />
    <div v-else-if="!props.activeCell" class="card" style="padding: 18px">Select a cell.</div>
    <div v-else-if="!selected && props.databasesPending" class="card" style="padding: 18px">
      Loading D1 databases…
    </div>
    <div v-else-if="!selected && !props.databasesError" class="card" style="padding: 18px">
      No D1 databases on this cell.
    </div>
    <UiSkeletonPage
      v-else-if="props.pending && !props.detail"
      label="Loading writer and promotions…"
    />
    <template v-else-if="props.detail">
      <div style="display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px">
        <UiMetricCard label="Writer epoch">
          <template #value>{{ props.detail.writer.epoch }}</template>
          <UiMetricFoot>{{ selected }}</UiMetricFoot>
        </UiMetricCard>
        <UiMetricCard label="Writer address">
          <template #value>
            <span class="mono" style="font-size: 13px">
              {{ props.detail.writer.addr || 'static [ofSql].addr' }}
            </span>
          </template>
        </UiMetricCard>
        <UiMetricCard label="Writer lsn">
          <template #value>{{ props.detail.writer.lsn ?? '—' }}</template>
        </UiMetricCard>
        <UiMetricCard label="Updated">
          <template #value>
            <span style="font-size: 13px">{{ fmt(props.detail.writer.updatedAt) }}</span>
          </template>
        </UiMetricCard>
      </div>

      <section class="card" style="padding: 16px 18px">
        <div class="ch-h">
          <span class="t">Promotions</span>
          <span class="v">{{ props.detail.promotions.length }} recent</span>
        </div>
        <table class="tbl rg">
          <thead>
            <tr>
              <th>Seq</th>
              <th>Status</th>
              <th>Epoch</th>
              <th>LSN</th>
              <th>Created</th>
              <th>Error</th>
            </tr>
          </thead>
          <tbody>
            <UiSkeletonRows v-if="props.pending" :cols="6" />
            <tr v-else-if="props.detail.promotions.length === 0">
              <td
                colspan="6"
                class="muted"
                style="padding: 18px 0 6px; text-align: center; font-family: inherit"
                >No promotions yet.</td
              >
            </tr>
            <tr v-for="p in props.detail.promotions" :key="p.id">
              <td class="dim">{{ p.seq }}</td>
              <td>
                <UiBadge
                  :tone="p.status === 'DONE' ? 'ok' : p.status === 'PENDING' ? 'warn' : 'err'"
                >
                  {{ p.status }}
                </UiBadge>
              </td>
              <td>{{ (p.result as any)?.epoch ?? '—' }}</td>
              <td>{{ (p.result as any)?.lsn ?? '—' }}</td>
              <td class="mono dim">{{ fmt(p.created_at ?? null) }}</td>
              <td class="err">{{ p.error || '' }}</td>
            </tr>
          </tbody>
        </table>
      </section>
    </template>
  </div>
</template>
