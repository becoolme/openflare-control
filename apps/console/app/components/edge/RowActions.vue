<script setup lang="ts">
/** Edit / Remove (with a confirm step) for one rule or IP list row. */
import { computed } from 'vue'
import { injectEdgeSecurity, type EdgeList, type EdgeRule } from '~/composables/useEdgeSecurity'

const props = defineProps<{ item: EdgeRule | EdgeList; editable: boolean }>()
const s = injectEdgeSecurity()
const { tr, edgeMessage, referencedBy, removing } = s
const pending = computed(() => s.action.pending.value)
function edit() {
  if ('action' in props.item) s.start(props.item)
  else s.editList(props.item)
}
</script>

<template>
  <div v-if="editable" class="tbl-acts">
    <template v-if="removing === item.id">
      <UiButton size="sm" :disabled="pending" @click="s.cancelRemove()">{{
        tr('cancel')
      }}</UiButton>
      <UiButton
        size="sm"
        variant="danger"
        :disabled="pending"
        @click="s.publish(undefined, undefined, item.id)"
        >{{ tr('confirm') }}</UiButton
      >
    </template>
    <template v-else>
      <span v-if="referencedBy.has(item.id)" class="muted ref">{{
        edgeMessage('referencedBy', { name: referencedBy.get(item.id)!.join(', ') })
      }}</span>
      <UiButton size="sm" :disabled="pending" @click="edit">{{ tr('edit') }}</UiButton>
      <UiButton
        v-if="!referencedBy.has(item.id)"
        size="sm"
        :disabled="pending"
        @click="s.armRemove(item.id)"
        >{{ tr('remove') }}</UiButton
      >
    </template>
  </div>
</template>

<style scoped>
.ref {
  font-size: 12px;
  white-space: normal;
}
</style>
