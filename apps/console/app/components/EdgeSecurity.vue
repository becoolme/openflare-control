<script setup lang="ts">
/**
 * One section of the edge security policy (firewall rules, rate limiting, IP
 * lists, events or analytics) for a team, or for one worker or container when
 * `resource` is set. The pages under /security pick the section from the
 * route; resource pages pick it from `?section=`.
 */
import { computed } from 'vue'
import EdgeAnalytics from './EdgeAnalytics.vue'
import EdgeRuleForm from './edge/RuleForm.vue'
import EdgeListForm from './edge/ListForm.vue'
import EdgeRuleTable from './edge/RuleTable.vue'
import EdgeListTable from './edge/ListTable.vue'
import EdgeEvents from './edge/Events.vue'
import UiSegmented from './ui/Segmented.vue'
import UiSegment from './ui/Segment.vue'
import {
  EDGE_RESOURCE_SECTIONS,
  provideEdgeSecurity,
  useEdgeSecurity,
  type EdgeSection,
} from '~/composables/useEdgeSecurity'

const props = defineProps<{
  team: string
  section: EdgeSection
  resource?: string
  hostname?: string
  domains?: { hostname: string; portName: string }[]
}>()
/** Resource-scoped views switch sections in place; the page owns the route. */
const emit = defineEmits<{ section: [section: EdgeSection] }>()
const state = useEdgeSecurity(props)
provideEdgeSecurity(state)
const {
  tr,
  allowed,
  data,
  action,
  section,
  edit,
  list,
  failed,
  loading,
  current,
  selectedHost,
  windowSize,
} = state
const editing = computed(() => !!edit.value || !!list.value)
const hasRules = computed(() => section.value === 'firewall' || section.value === 'limits')
const templates = computed(() =>
  section.value === 'limits' ? ['login'] : ['sensitive', 'adminPath']
)
const canCreate = computed(
  () =>
    !!data.value &&
    !loading.value &&
    !failed.value &&
    !action.pending.value &&
    (hasRules.value || section.value === 'lists')
)
</script>

<template>
  <section class="card pnl security">
    <p v-if="!allowed">{{ tr('admin') }}</p>
    <template v-else>
      <UiSegmented v-if="resource" class="sections">
        <UiSegment
          v-for="key in EDGE_RESOURCE_SECTIONS"
          :key="key"
          :pressed="key === section"
          :disabled="action.pending.value"
          @click="key !== section && emit('section', key)"
          >{{ tr(key) }}</UiSegment
        >
      </UiSegmented>
      <!-- ux-lint-ignore: hand-built-layout a toolbar with no title; UiPanelHeader always renders a heading -->
      <header v-if="!editing" class="pnl-h">
        <p class="pnl-sub about">{{ tr(section + 'About') }}</p>
        <div class="pnl-acts">
          <UiSegmented v-if="section === 'analytics'">
            <UiSegment
              v-for="period in ['24h', '7d']"
              :key="period"
              :pressed="period === windowSize"
              :disabled="loading"
              @click="windowSize = period"
              >{{ tr(period) }}</UiSegment
            >
          </UiSegmented>
          <UiSelect
            v-if="current?.hosts.length"
            v-model="selectedHost"
            :aria-label="tr('host')"
            :disabled="action.pending.value"
          >
            <option value="">{{ tr('host') }} / {{ tr('any') }}</option>
            <option v-for="h in current.hosts" :key="h">{{ h }}</option>
          </UiSelect>
          <UiButton
            size="sm"
            :loading="loading"
            :disabled="action.pending.value"
            @click="state.refresh()"
            >{{ tr('refresh') }}</UiButton
          >
          <UiButton
            v-if="canCreate"
            size="sm"
            variant="primary"
            @click="section === 'lists' ? state.editList() : state.start()"
            >+ {{ tr(section === 'lists' ? 'newList' : 'new') }}</UiButton
          >
        </div>
      </header>
      <p v-if="failed" role="alert">{{ tr('failed') }}</p>
      <UiSkeleton
        v-else-if="loading && (!data || (section === 'analytics' && !data.analytics))"
        :lines="4"
        :label="tr('loading')"
      />
      <template v-else-if="data">
        <EdgeRuleForm v-if="edit" />
        <EdgeListForm v-else-if="list" />
        <template v-else-if="hasRules">
          <div class="tpl">
            <span class="muted">{{ tr('templates') }}</span>
            <UiButton
              v-for="key in templates"
              :key="key"
              size="sm"
              :disabled="action.pending.value"
              @click="state.template(key)"
              >{{ tr(key) }}</UiButton
            >
            <details class="path-help">
              <summary>{{ tr('pathHelp') }}</summary>
              <p class="dlg-hint" role="note">{{ tr('pathWarning') }}</p>
            </details>
          </div>
          <EdgeRuleTable />
        </template>
        <EdgeListTable v-else-if="section === 'lists'" />
        <EdgeEvents v-else-if="section === 'events'" />
        <EdgeAnalytics
          v-else-if="section === 'analytics'"
          :rows="data.analytics ?? []"
          :rules="data.rules"
          :hours="windowSize === '24h' ? 24 : 168"
        />
      </template>
      <p v-if="action.error.value" role="alert">{{ action.error.value }}</p>
    </template>
  </section>
</template>

<style scoped>
.security {
  min-width: 0;
  font-size: 13px;
}
.sections {
  align-self: flex-start;
  max-width: 100%;
  overflow-x: auto;
}
.about {
  flex: 1 1 280px;
  min-width: 0;
  margin: 0;
}
.tpl {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 10px;
  min-width: 0;
}
.path-help {
  flex-basis: 100%;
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
[role='alert'] {
  margin: 0;
  color: var(--err);
}
</style>
