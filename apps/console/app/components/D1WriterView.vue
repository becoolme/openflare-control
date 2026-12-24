<script setup lang="ts">
import { formatDate } from '~/utils/format'
import { useI18n } from '~/composables/useI18n'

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

const { t, locale } = useI18n()
const fmt = (v: string | null) => (v ? formatDate(v) : '—')
</script>

<template>
  <div class="wrap pg-d1" style="display: flex; flex-direction: column; gap: 18px">
    <div style="display: flex; align-items: flex-end; justify-content: space-between; gap: 16px">
      <div>
        <div class="gl" style="margin-bottom: 6px">{{ t('d1Writer.eyebrow') }}</div>
        <h1 style="margin: 0; font-size: 26px; font-weight: 600; letter-spacing: -0.03em">
          {{ t('d1Writer.title') }}
        </h1>
        <p class="muted" style="margin: 6px 0 0; font-size: 13.5px">
          {{ t('d1Writer.subtitle') }}
        </p>
      </div>
      <div style="display: flex; gap: 8px; align-items: center">
        <UiSelect v-model="selected" :aria-label="t('d1Writer.databaseAria')" class="mono">
          <option v-for="db in props.databases ?? []" :key="db.database_id" :value="db.database_id">
            {{ db.name || db.database_id }}
          </option>
        </UiSelect>
        <UiButton variant="secondary" :disabled="props.pending" @click="emit('refresh')">{{
          t('d1Writer.refresh')
        }}</UiButton>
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
      <span>{{ t('d1Writer.databasesLoadFailed', { error: props.databasesError }) }}</span>
      <UiButton
        size="sm"
        variant="secondary"
        :disabled="props.databasesPending"
        @click="emit('refreshDatabases')"
        >{{ t('d1Writer.retry') }}</UiButton
      >
    </div>
    <UiError v-if="props.error" :message="props.error" />
    <div v-else-if="!props.activeCell" class="card" style="padding: 18px">
      {{ t('d1Writer.selectCell') }}
    </div>
    <div v-else-if="!selected && props.databasesPending" class="card" style="padding: 18px">
      {{ t('d1Writer.loadingDatabases') }}
    </div>
    <div v-else-if="!selected && !props.databasesError" class="card" style="padding: 18px">
      {{ t('d1Writer.noDatabases') }}
    </div>
    <UiSkeletonPage
      v-else-if="props.pending && !props.detail"
      :label="t('d1Writer.loadingDetail')"
    />
    <template v-else-if="props.detail">
      <div style="display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px">
        <UiMetricCard :label="t('d1Writer.epoch')">
          <template #value>{{ props.detail.writer.epoch }}</template>
          <UiMetricFoot>{{ selected }}</UiMetricFoot>
        </UiMetricCard>
        <UiMetricCard :label="t('d1Writer.address')">
          <template #value>
            <span class="mono" style="font-size: 13px">
              {{ props.detail.writer.addr || 'static [ofSql].addr' }}
            </span>
          </template>
        </UiMetricCard>
        <UiMetricCard :label="t('d1Writer.lsn')">
          <template #value>{{ props.detail.writer.lsn ?? '—' }}</template>
        </UiMetricCard>
        <UiMetricCard :label="t('d1Writer.updated')">
          <template #value>
            <span style="font-size: 13px">{{ fmt(props.detail.writer.updatedAt) }}</span>
          </template>
        </UiMetricCard>
      </div>

      <section class="card" style="padding: 16px 18px">
        <div class="ch-h">
          <span class="t">{{ t('d1Writer.promotions') }}</span>
          <span class="v">{{
            t('d1Writer.recentCount', { count: props.detail.promotions.length })
          }}</span>
        </div>
        <table class="tbl rg">
          <thead>
            <tr>
              <th>{{ t('d1Writer.colSeq') }}</th>
              <th>{{ t('d1Writer.colStatus') }}</th>
              <th>{{ t('d1Writer.colEpoch') }}</th>
              <th>LSN</th>
              <th>{{ t('d1Writer.colCreated') }}</th>
              <th>{{ t('d1Writer.colError') }}</th>
            </tr>
          </thead>
          <tbody>
            <UiSkeletonRows v-if="props.pending" :cols="6" />
            <tr v-else-if="props.detail.promotions.length === 0">
              <td
                colspan="6"
                class="muted"
                style="padding: 18px 0 6px; text-align: center; font-family: inherit"
                >{{ t('d1Writer.noPromotions') }}</td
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
