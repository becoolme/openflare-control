<script setup lang="ts">
/**
 * The request conditions of one rule: groups joined by OR, each a list of
 * conditions joined by AND. Every condition row lines up on one grid:
 * joiner | field | operator | value | remove.
 */
import { computed } from 'vue'
import {
  EDGE_FIELDS,
  edgeCondition,
  edgeOperators,
  injectEdgeSecurity,
  type EdgeRule,
} from '~/composables/useEdgeSecurity'
import { createRowKeyer } from '~/utils/rowKeys'
import UiIconButton from '~/components/ui/IconButton.vue'

const props = defineProps<{ rule: EdgeRule }>()
const s = injectEdgeSecurity()
const { tr, data, editsPathOrQuery } = s
const pending = computed(() => s.action.pending.value)
const rowKey = createRowKeyer()
</script>

<template>
  <div class="conds">
    <p v-if="!rule.groups.length" class="every">{{ tr('every') }}</p>
    <template v-for="(group, i) in rule.groups" :key="rowKey(group)">
      <div v-if="i" class="or">
        <span>{{ tr('or') }}</span>
      </div>
      <div class="cgroup">
        <div v-for="(m, j) in group" :key="rowKey(m)" class="cond">
          <span class="conj">{{ j ? tr('and') : tr('if') }}</span>
          <UiSelect
            v-model="m.field"
            :aria-label="tr('field')"
            :disabled="pending"
            @change="s.resetMatch(m)"
            ><option v-for="f in EDGE_FIELDS" :key="f" :value="f">{{ tr(f) }}</option></UiSelect
          >
          <UiSelect
            v-model="m.op"
            :aria-label="tr('operator')"
            :disabled="pending"
            @change="m.value = ''"
            ><option v-for="op in edgeOperators(m.field)" :key="op" :value="op">{{
              tr(op)
            }}</option></UiSelect
          >
          <div class="val">
            <input
              v-if="m.field === 'header'"
              v-model="m.name"
              class="hname"
              required
              :placeholder="tr('headerName')"
              :aria-label="tr('header')"
              :disabled="pending"
            />
            <UiSelect
              v-if="m.field === 'list'"
              v-model="m.value"
              required
              :aria-label="tr('list')"
              :disabled="pending"
              ><option disabled value="">{{ tr('list') }}</option
              ><option v-for="l in data?.lists" :key="l.id" :value="l.id">{{
                l.name
              }}</option></UiSelect
            >
            <input
              v-else-if="m.op !== 'missing'"
              v-model="m.value"
              required
              maxlength="256"
              :aria-label="tr('value')"
              :disabled="pending"
              :placeholder="
                m.field === 'country' ? 'US' : m.field === 'asn' ? '13335' : tr('value')
              "
            />
          </div>
          <UiIconButton
            icon="x"
            :label="tr('remove')"
            :disabled="pending"
            @click="s.removeMatch(props.rule, i, j)"
          />
        </div>
        <div v-if="group.length < 8" class="cadd">
          <UiButton size="sm" type="button" :disabled="pending" @click="group.push(edgeCondition())"
            >+ {{ tr('and') }}</UiButton
          >
        </div>
      </div>
    </template>
    <div v-if="rule.groups.length < 8" class="gadd">
      <UiButton
        size="sm"
        type="button"
        :disabled="pending"
        @click="rule.groups.push([edgeCondition()])"
        >+ {{ tr(rule.groups.length ? 'or' : 'field') }}</UiButton
      >
    </div>
    <details v-if="editsPathOrQuery" class="path-help">
      <summary>{{ tr('pathHelp') }}</summary>
      <p class="dlg-hint" role="note">{{ tr('pathWarning') }}</p>
    </details>
  </div>
</template>

<style scoped>
.conds {
  display: grid;
  gap: 10px;
  min-width: 0;
}
.every {
  margin: 0;
  color: var(--t2);
  font-size: 13px;
}
.cgroup {
  display: grid;
  gap: 8px;
  min-width: 0;
  padding: 10px 12px;
  border: 1px solid var(--b1);
  border-radius: 8px;
  background: var(--s2);
}
.cond {
  display: grid;
  grid-template-columns: 44px minmax(120px, 180px) minmax(120px, 180px) minmax(0, 1fr) 28px;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.cond > :deep(.ui-select),
.cond > select {
  width: 100%;
  min-width: 0;
}
.conj {
  color: var(--t3);
  font-size: 11.5px;
  font-weight: 600;
  letter-spacing: 0.04em;
  text-transform: uppercase;
}
.val {
  display: flex;
  gap: 8px;
  min-width: 0;
}
.val > input,
.val > :deep(.ui-select) {
  flex: 1 1 0;
  min-width: 0;
}
.val > .hname {
  flex: 0 1 160px;
}
.cadd {
  padding-left: 52px;
}
.or {
  display: flex;
  align-items: center;
  gap: 10px;
  color: var(--t3);
  font-size: 11.5px;
  font-weight: 600;
  letter-spacing: 0.04em;
}
.or::before,
.or::after {
  content: '';
  flex: 1;
  border-top: 1px dashed var(--b2);
}
.path-help summary {
  width: fit-content;
  color: var(--t2);
  font-size: 12.5px;
  cursor: pointer;
}
.path-help .dlg-hint {
  margin-top: 6px;
}
@media (max-width: 640px) {
  .cond {
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) 28px;
  }
  .conj {
    grid-column: 1 / -1;
  }
  .val {
    grid-column: 1 / 3;
  }
  .cadd {
    padding-left: 0;
  }
}
</style>
