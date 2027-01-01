<script setup lang="ts">
/** The firewall or rate-limit rules in the current scope, in evaluation order. */
import { computed } from 'vue'
import { formatDuration } from '~/utils/format'
import { injectEdgeSecurity, type EdgeRule } from '~/composables/useEdgeSecurity'
import EdgeRowActions from './RowActions.vue'

const s = injectEdgeSecurity()
const { tr, rules } = s
const limits = computed(() => s.section.value === 'limits')
function status(r: EdgeRule) {
  return !r.enabled ? 'disabled' : r.simulate && r.action !== 'log' ? 'simulate' : 'enabled'
}
</script>

<template>
  <p v-if="!rules.length" class="pnl-empty">{{ tr('empty') }}</p>
  <div v-else class="tbl-wrap">
    <table class="tbl">
      <thead>
        <tr>
          <th>{{ tr('name') }}</th>
          <th>{{ tr('scope') }}</th>
          <th class="n">{{ tr('order') }}</th>
          <th v-if="limits">{{ tr('limit') }}</th>
          <th v-else>{{ tr('action') }}</th>
          <th>{{ tr('status') }}</th>
          <th
            ><span class="sr-only">{{ tr('actions') }}</span></th
          >
        </tr>
      </thead>
      <tbody>
        <tr v-for="item in rules" :key="item.id" class="line" :class="{ dim: !item.enabled }">
          <td class="name"
            ><strong>{{ item.name }}</strong></td
          >
          <td class="muted wrap">{{ s.scope(item) }}</td>
          <td class="n">{{ item.priority ?? 1000 }}</td>
          <td v-if="limits">
            {{ item.rate + ' / ' + formatDuration(item.period * 1000) }}
            <span class="muted"
              >· {{ item.countBy && item.countBy !== 'ip' ? tr(item.countBy) : 'IP'
              }}<template v-if="item.mitigationSeconds">
                · {{ tr('penalty') }} {{ formatDuration(item.mitigationSeconds * 1000) }}</template
              ></span
            >
          </td>
          <td v-else>{{ tr(item.action) }}</td>
          <td>
            <UiBadge :tone="item.enabled && !item.simulate ? 'ok' : 'neu'">{{
              tr(status(item))
            }}</UiBadge>
          </td>
          <td
            ><EdgeRowActions
              :item="item"
              :editable="!s.props.resource || item.resource === s.props.resource"
          /></td>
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
.n {
  text-align: right;
  font-variant-numeric: tabular-nums;
}
.name,
.wrap {
  overflow-wrap: anywhere;
}
</style>
