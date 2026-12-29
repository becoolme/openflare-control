<script setup lang="ts">
/** The team's IP lists, which firewall conditions reference by id. */
import { injectEdgeSecurity } from '~/composables/useEdgeSecurity'
import EdgeRowActions from './RowActions.vue'

const s = injectEdgeSecurity()
const { tr, data } = s
</script>

<template>
  <p v-if="!data?.lists.length" class="pnl-empty">{{ tr('empty') }}</p>
  <div v-else class="tbl-wrap">
    <table class="tbl">
      <thead>
        <tr>
          <th>{{ tr('name') }}</th>
          <th>{{ tr('entries') }}</th>
          <th
            ><span class="sr-only">{{ tr('actions') }}</span></th
          >
        </tr>
      </thead>
      <tbody>
        <tr v-for="item in data.lists" :key="item.id" class="line">
          <td class="name"
            ><strong>{{ item.name }}</strong></td
          >
          <td>{{ item.entries.length }} {{ tr('ip') }}</td>
          <td><EdgeRowActions :item="item" :editable="!s.props.resource" /></td>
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
.name {
  overflow-wrap: anywhere;
}
</style>
