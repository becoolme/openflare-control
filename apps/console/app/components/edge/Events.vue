<script setup lang="ts">
/** Recent requests that matched a rule, newest first as the API returns them. */
import { formatDate } from '~/utils/format'
import { injectEdgeSecurity } from '~/composables/useEdgeSecurity'

const s = injectEdgeSecurity()
const { tr, data, events } = s
function ruleName(id: string) {
  return data.value?.rules.find((r) => r.id === id)?.name || id
}
</script>

<template>
  <p v-if="!events.length" class="pnl-empty">{{ tr('empty') }}</p>
  <div v-else class="tbl-wrap">
    <table class="tbl">
      <thead>
        <tr>
          <th>{{ tr('time') }}</th>
          <th>{{ tr('rule') }}</th>
          <th>{{ tr('host') }}</th>
          <th>{{ tr('origin') }}</th>
          <th>{{ tr('action') }}</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="(e, i) in events" :key="i" class="line">
          <td class="muted nowrap">{{ formatDate(e.time) }}</td>
          <td class="wrap"
            ><strong>{{ ruleName(e.rule) }}</strong></td
          >
          <td class="wrap">{{ e.host }}</td>
          <td class="nowrap">{{ e.country }} {{ e.asn ? 'AS' + e.asn : '' }}</td>
          <td>
            <UiBadge tone="neu"
              >{{ e.simulate ? tr('simulate') + ' / ' : '' }}{{ tr(e.action) }}</UiBadge
            >
          </td>
        </tr>
      </tbody>
    </table>
  </div>
</template>

<style scoped>
.tbl-wrap {
  min-width: 0;
  overflow-x: auto;
}
.nowrap {
  white-space: nowrap;
}
.wrap {
  overflow-wrap: anywhere;
}
</style>
