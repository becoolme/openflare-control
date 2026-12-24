<script setup lang="ts">
import OperatorSetup from '~/components/OperatorSetup.vue'
import I18nText from '~/components/I18nText.vue'
import { paramText } from '~/utils/routeParam'
import { declaredContainerClasses, workerContainersPath } from '~/utils/containers'
import { useI18n } from '~/composables/useI18n'
import { OPERATOR_DOCS } from '~/utils/operatorDocs'

/** Containers tab: the container classes this worker's active version
 *  declares with `[[containers]]`. `?class=` picks one when there are several. */
definePageMeta({
  nav: 'Workers',
  crumbs: (r) => [{ label: 'workers', to: '/workers' }, { label: paramText(r.params.name), dynamic: true, to: `/workers/${encodeURIComponent(String(r.params.name))}?team=${encodeURIComponent(String(r.query.team ?? ''))}` }, { label: 'containers' }],
})
const { t } = useI18n()
const route = useRoute()
const name = computed(() => String((route.params as { name?: string }).name))
const { detail, pending } = useWorkerDetail(name)
const { activeCell } = useCellSelection()
const { has, resolving: capsResolving } = useCellCapabilities()

const worker = computed(() => detail.value?.worker ?? null)
const classes = computed(() => declaredContainerClasses(detail.value))
const selected = computed(() => {
  const wanted = typeof route.query.class === 'string' ? route.query.class : ''
  return classes.value.includes(wanted) ? wanted : (classes.value[0] ?? '')
})
</script>

<template>
  <div style="display: flex; flex-direction: column; gap: 16px" data-worker-containers>
    <UiSkeletonPage v-if="(pending && !detail) || (capsResolving && !has('containers'))" :label="t('worker.containers.loading')" />
    <section v-else-if="!has('containers')" class="card" style="padding: 16px 18px; display: flex; flex-direction: column; gap: 8px" role="status" data-containers-not-enabled>
      <div style="font-weight: 600">{{ t('worker.containers.notEnabledTitle') }}</div>
      <OperatorSetup :docs="OPERATOR_DOCS.containers">
        <p class="muted" style="margin: 0; font-size: 13px">
          {{ t('worker.containers.notEnabledAdmin', { cell: activeCell || '—' }) }}
        </p>
        <p class="muted" style="margin: 0; font-size: 13px" data-enable-containers-command>
          {{ t('common.operatorEnableCommand') }}
          <span class="mono">install.sh --reconfigure --enable-containers</span>
        </p>
      </OperatorSetup>
    </section>
    <section v-else-if="!classes.length" class="card" style="padding: 16px 18px" role="status" data-no-containers>
      <div style="font-weight: 600">{{ t('worker.containers.noContainersTitle') }}</div>
      <p class="muted" style="margin: 6px 0 0; font-size: 13px">
        <I18nText keypath="worker.containers.noContainers">
          <template #manifest><code>[[containers]]</code></template>
        </I18nText>
      </p>
    </section>
    <template v-else-if="worker">
      <div v-if="classes.length > 1" style="display: flex; gap: 6px; flex-wrap: wrap" role="group" :aria-label="t('worker.containers.classAria')">
        <UiButton
          v-for="cls in classes"
          :key="cls"
          size="sm"
          :variant="cls === selected ? 'primary' : 'secondary'"
          :to="workerContainersPath(worker, cls)"
          :aria-current="cls === selected ? 'true' : undefined"
          :data-class-link="cls"
        ><span class="mono">{{ cls }}</span></UiButton>
      </div>
      <WorkerContainerClass :key="selected" :cell="activeCell" :class-name="selected" :worker-id="worker.workerId" />
    </template>
  </div>
</template>
