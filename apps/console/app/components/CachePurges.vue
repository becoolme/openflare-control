<script setup lang="ts">
import { formatDate } from '~/utils/format'
import type { OpInfo } from '~/composables/useConsoleApi'
import { useI18n } from '~/composables/useI18n'
const props = defineProps<{ cell: string; team: string; worker?: string }>()
const action = useAction()
const { t, locale } = useI18n()
// i18n-ignore: example cache tag values in the API's literal tag syntax
const tagsPlaceholder = 'static, images'
const mode = ref<'tags' | 'pathPrefix' | 'all'>('tags')
const input = ref('')
const confirming = ref(false)
const busy = ref(false)
const loaded = ref(false)
const history = ref<
  (OpInfo & { target: { workerId?: string; tags?: string[]; pathPrefix?: string } })[]
>([])
const error = ref('')
const base = computed(
  () =>
    '/api/v1/cells/' +
    encodeURIComponent(props.cell) +
    '/teams/' +
    encodeURIComponent(props.team) +
    '/cache'
)
async function refresh() {
  busy.value = true
  error.value = ''
  try {
    const query = props.worker ? '?workerName=' + encodeURIComponent(props.worker) : ''
    const result = await consoleApi<{ purges: typeof history.value }>(
      base.value + '/purges' + query
    )
    history.value = result.purges
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    busy.value = false
    loaded.value = true
  }
}
async function purge() {
  const body = props.worker
    ? { workerName: props.worker }
    : mode.value === 'all'
      ? { all: true }
      : mode.value === 'tags'
        ? {
            tags: input.value
              .split(',')
              .map((tag) => tag.trim())
              .filter(Boolean),
          }
        : { pathPrefix: input.value.trim() }
  await action.run(
    async () => {
      const { opId } = await consoleApi<{ opId: string }>(base.value + '/purge', {
        method: 'POST',
        body,
      })
      confirming.value = false
      await refresh()
      const op = await waitForOp(props.cell, opId, 5000)
      if (op.status !== 'DONE' && op.status !== 'PENDING') {
        throw new Error(
          op.error
            ? t('cachePurges.failed', { error: op.error })
            : t('cachePurges.ended', { status: op.status.toLowerCase(), id: op.id })
        )
      }
      return op
    },
    {
      success: (op) =>
        op.status === 'DONE'
          ? t('cachePurges.complete')
          : t('cachePurges.submitted', { id: op.id }),
    }
  )
  await refresh()
}
watch(mode, () => {
  input.value = ''
  confirming.value = false
})
onMounted(refresh)
</script>
<template>
  <section class="card pnl cache-purge">
    <header class="pnl-h"
      ><h3 class="pnl-t">{{ t('cachePurges.title') }}</h3
      ><span class="pnl-sub">{{ t('cachePurges.subtitle') }}</span>
      <div class="pnl-acts"
        ><UiButton size="sm" :loading="busy" @click="refresh"
          ><UiIcon name="redo" :size="12" />{{ t('common.refresh') }}</UiButton
        ></div
      ></header
    >
    <div class="pnl-form control-row">
      <template v-if="!worker">
        <label class="control-field"
          >{{ t('cachePurges.team', { team }) }}
          <UiSelect v-model="mode" :aria-label="t('cachePurges.mode')" :disabled="confirming"
            ><option value="tags">{{ t('cachePurges.modeTags') }}</option
            ><option value="pathPrefix">{{ t('cachePurges.modePathPrefix') }}</option
            ><option value="all">{{ t('cachePurges.modeAll') }}</option></UiSelect
          ></label
        >
        <input
          v-if="mode !== 'all'"
          v-model="input"
          :disabled="confirming"
          :aria-label="mode === 'tags' ? t('cachePurges.tagsAria') : t('cachePurges.pathAria')"
          :placeholder="mode === 'tags' ? tagsPlaceholder : '/assets/'"
        />
      </template>
      <template v-if="confirming"
        ><span class="cp-confirm">{{
          t('cachePurges.confirm', {
            target: worker
              ? team + '/' + worker
              : team + ' · ' + (mode === 'all' ? t('cachePurges.allEntries') : input),
          })
        }}</span>
        <UiButton
          variant="primary"
          class="danger"
          :disabled="action.pending.value"
          @click="purge"
          >{{ t('cachePurges.confirmPurge') }}</UiButton
        >
        <UiButton size="sm" @click="confirming = false">{{
          t('common.cancel')
        }}</UiButton></template
      >
      <UiButton
        v-else
        variant="primary"
        :disabled="action.pending.value || (!worker && mode !== 'all' && !input.trim())"
        @click="confirming = true"
        >{{ t('cachePurges.purge') }}</UiButton
      >
    </div>
    <p v-if="error || action.error.value" role="alert">{{ error || action.error.value }}</p>
    <table v-if="history.length" class="tbl"
      ><thead
        ><tr
          ><th>{{ t('cachePurges.requested') }}</th
          ><th>{{ t('cachePurges.target') }}</th
          ><th>{{ t('common.status') }}</th></tr
        ></thead
      >
      <tbody
        ><tr v-for="op in history" :key="op.id"
          ><td>{{ op.createdAt && formatDate(op.createdAt) }}</td
          ><td>{{
            op.target.workerId ??
            op.target.tags?.join(', ') ??
            op.target.pathPrefix ??
            t('cachePurges.allTeamEntries')
          }}</td
          ><td
            ><UiBadge
              :tone="op.status === 'DONE' ? 'ok' : op.status === 'FAILED' ? 'err' : 'warn'"
              dot
              >{{ op.status }}</UiBadge
            >
            {{ op.error }}</td
          ></tr
        ></tbody
      >
    </table>
    <UiSkeleton
      v-else-if="busy && !history.length"
      :lines="3"
      :label="t('cachePurges.loadingHistory')"
    />
    <p v-else-if="loaded && !error" class="pnl-empty">{{ t('cachePurges.empty') }}</p>
  </section>
</template>
<style scoped>
.cp-confirm {
  align-self: center;
  color: var(--t1);
  font-size: 13px;
}
</style>
