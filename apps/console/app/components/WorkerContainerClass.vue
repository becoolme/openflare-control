<script setup lang="ts">
import { formatDate } from '~/utils/format'
import { ConsoleApiError } from '~/composables/useConsoleApi'
import { useI18n } from '~/composables/useI18n'
import {
  containerInstanceLabel,
  splitContainerImage,
  type ContainerInstanceType,
} from '~/utils/containers'

/** One container class a worker declares: its declaration on the active
 *  version, the backing Durable Object class and the declaration history.
 *  Rendered by the worker's Containers tab. */
const props = defineProps<{ cell: string; className: string; workerId: string }>()
const { t, plural } = useI18n()

interface Declaration {
  className: string
  schedulingPolicy: 'default' | 'durable_object'
  image: string | null
  registryCredential: boolean
  namedImages: { name: string; image: string; registryCredential: boolean }[]
  instance: ContainerInstanceType | null
  maxInstances: number | null
}
interface ContainerDetail {
  container: Declaration & {
    workerId: string
    workerName: string
    teamId: string
    versionId: string
    activatedVersionCreatedAt: string | null
    instances: number | null
  }
  durableObjectClass: { className: string; enableSql: boolean | null }
  history: {
    versionId: string
    status: string
    active: boolean
    createdAt: string | null
    container: Declaration | null
  }[]
}

const { data, pending, error, refresh } = useLazyAsyncData(
  () => `worker-container:${props.cell}:${props.workerId}:${props.className}`,
  async () => {
    if (!props.cell) return { detail: null, missing: false }
    const cell = encodeURIComponent(props.cell)
    const name = encodeURIComponent(props.className)
    try {
      const detail = await consoleApi<ContainerDetail>(
        `/api/v1/cells/${cell}/containers/${name}?workerId=${encodeURIComponent(props.workerId)}`
      )
      return { detail, missing: false }
    } catch (e) {
      // 404: the active version no longer declares this class.
      if (e instanceof ConsoleApiError && e.status === 404) return { detail: null, missing: true }
      throw e
    }
  },
  { watch: [() => props.cell, () => props.className, () => props.workerId] }
)
const detail = computed(() => data.value?.detail ?? null)
const missing = computed(() => data.value?.missing === true)
const c = computed(() => detail.value?.container ?? null)

const when = (iso: string | null) => (iso ? formatDate(iso) : '—')
const imageSummary = (d: Declaration | null) => {
  if (!d) return t('workerContainerClass.notDeclared')
  if (d.image) {
    const { name, digest } = splitContainerImage(d.image)
    return digest ? `${name} · sha256:${digest}…` : name
  }
  return plural(
    {
      one: 'workerContainerClass.namedImageCountOne',
      other: 'workerContainerClass.namedImageCount',
    },
    d.namedImages.length
  )
}
const instanceLabel = (instance: ContainerInstanceType | null) =>
  instance ? containerInstanceLabel(instance) : t('workerContainerClass.default')
</script>

<template>
  <div
    class="pg-container"
    style="display: flex; flex-direction: column; gap: 16px"
    :data-container-class="className"
  >
    <div style="display: flex; align-items: center; justify-content: space-between; gap: 16px">
      <div style="min-width: 0">
        <h2
          style="margin: 0; font-size: 18px; font-weight: 600; letter-spacing: -0.02em"
          class="mono"
          >{{ className }}</h2
        >
        <p v-if="c" class="muted" style="margin: 4px 0 0; font-size: 13px">
          {{ t('workerContainerClass.declaredWith') }} <code>[[containers]]</code>
          {{ t('workerContainerClass.onActiveVersion') }}
          <span class="mono">{{ c.versionId }}</span>.
        </p>
      </div>
      <UiButton
        v-if="c"
        :to="`/durable-objects/${encodeURIComponent(c.className)}?workerId=${encodeURIComponent(c.workerId)}`"
        variant="secondary"
        >{{ t('workerContainerClass.durableObject') }}</UiButton
      >
    </div>

    <UiSkeletonPage v-if="pending && !data" :label="t('workerContainerClass.loading')" />
    <section
      v-else-if="error"
      class="card"
      style="
        padding: 16px 18px;
        color: var(--err);
        display: flex;
        flex-wrap: wrap;
        gap: 10px;
        align-items: center;
      "
      role="alert"
    >
      <span>{{ t('workerContainerClass.loadFailed') }}</span>
      <span class="dim">{{ error.message }}</span>
      <UiButton variant="secondary" size="sm" :disabled="pending" @click="refresh()">{{
        t('common.retry')
      }}</UiButton>
    </section>
    <section v-else-if="missing" class="card" style="padding: 16px 18px" role="status" data-problem>
      <div style="font-weight: 600">{{ t('workerContainerClass.notFound') }}</div>
      <p class="muted" style="margin: 6px 0 0; font-size: 13px"
        >{{ t('workerContainerClass.noLongerDeclares') }} <span class="mono">{{ className }}</span>
        {{ t('workerContainerClass.asContainer') }}</p
      >
    </section>

    <template v-else-if="c && detail">
      <div class="ctr-metrics">
        <UiMetricCard :label="t('workerContainerClass.instanceType')"
          ><template #value style="font-size: 15px">{{
            c.schedulingPolicy === 'durable_object'
              ? t('workerContainerClass.perObject')
              : instanceLabel(c.instance)
          }}</template
          ><UiMetricFoot>{{
            c.instance
              ? t('workerContainerClass.declaredSize')
              : t('workerContainerClass.runtimeDefault')
          }}</UiMetricFoot></UiMetricCard
        >
        <UiMetricCard :label="t('workerContainerClass.maxInstances')"
          ><template #value>{{ c.maxInstances ?? '—' }}</template
          ><UiMetricFoot>{{
            c.maxInstances == null
              ? t('workerContainerClass.noCeiling')
              : t('workerContainerClass.concurrencyCeiling')
          }}</UiMetricFoot></UiMetricCard
        >
        <UiMetricCard :label="t('workerContainerClass.runningInstances')"
          ><template #value>{{ c.instances ?? '—' }}</template
          ><UiMetricFoot>{{
            c.instances == null
              ? t('workerContainerClass.notReported')
              : t('workerContainerClass.reportedByRuntime')
          }}</UiMetricFoot></UiMetricCard
        >
        <UiMetricCard :label="t('workerContainerClass.activated')"
          ><template #value style="font-size: 15px">{{
            when(c.activatedVersionCreatedAt)
          }}</template
          ><UiMetricFoot>{{
            t('workerContainerClass.activeVersionCreated')
          }}</UiMetricFoot></UiMetricCard
        >
      </div>

      <section
        class="card"
        style="padding: 16px 18px"
        :aria-label="t('workerContainerClass.declaration')"
      >
        <h3 style="margin: 0 0 10px">{{ t('workerContainerClass.declaration') }}</h3>
        <dl class="ctr-dl">
          <dt>{{ t('workerContainerClass.scheduling') }}</dt>
          <dd
            ><UiBadge tone="neu">{{
              c.schedulingPolicy === 'durable_object'
                ? t('workerContainerClass.perObjectScheduling')
                : t('workerContainerClass.default')
            }}</UiBadge></dd
          >
          <dt>{{ t('workerContainerClass.durableObjectClass') }}</dt>
          <dd class="mono"
            >{{ detail.durableObjectClass.className }}
            <span class="dim"
              >·
              {{
                detail.durableObjectClass.enableSql === false
                  ? t('workerContainerClass.kvStorage')
                  : detail.durableObjectClass.enableSql
                    ? t('workerContainerClass.sqliteStorage')
                    : t('workerContainerClass.storageUnknown')
              }}</span
            ></dd
          >
          <template v-if="c.image">
            <dt>{{ t('workerContainerClass.image') }}</dt>
            <dd class="mono" style="overflow-wrap: anywhere" data-image>{{ c.image }}</dd>
            <dt>{{ t('workerContainerClass.registryCredential') }}</dt>
            <dd>{{
              c.registryCredential
                ? t('workerContainerClass.configured')
                : t('workerContainerClass.noCredential')
            }}</dd>
          </template>
        </dl>
      </section>

      <section
        v-if="c.namedImages.length"
        class="card"
        style="padding: 0"
        :aria-label="t('workerContainerClass.namedImages')"
      >
        <div style="padding: 12px 14px; border-bottom: 1px solid var(--b1)"
          ><span class="gl">{{ t('workerContainerClass.namedImages') }}</span></div
        >
        <div class="ctr-table-wrap">
          <table class="tbl">
            <thead
              ><tr
                ><th>{{ t('workerContainerClass.name') }}</th
                ><th>{{ t('workerContainerClass.image') }}</th
                ><th>{{ t('workerContainerClass.registryCredential') }}</th></tr
              ></thead
            >
            <tbody>
              <tr v-for="i in c.namedImages" :key="i.name" :data-named-image="i.name">
                <td class="mono">{{ i.name }}</td>
                <td class="mono" style="overflow-wrap: anywhere">{{ i.image }}</td>
                <td>{{
                  i.registryCredential
                    ? t('workerContainerClass.configured')
                    : t('workerContainerClass.none')
                }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <section
        class="card"
        style="padding: 0"
        :aria-label="t('workerContainerClass.versionHistory')"
      >
        <div
          style="
            display: flex;
            gap: 10px;
            align-items: center;
            padding: 12px 14px;
            border-bottom: 1px solid var(--b1);
          "
        >
          <span class="gl">{{ t('workerContainerClass.versionHistory') }}</span>
          <span class="hint">{{
            t('workerContainerClass.latestVersions', {
              count: detail.history.length,
              worker: c.workerName,
            })
          }}</span>
        </div>
        <div class="ctr-table-wrap">
          <table class="tbl">
            <thead
              ><tr
                ><th>{{ t('workerContainerClass.version') }}</th
                ><th>{{ t('common.status') }}</th
                ><th>{{ t('workerContainerClass.created') }}</th
                ><th>{{ t('workerContainerClass.image') }}</th
                ><th>{{ t('workerContainerClass.instanceType') }}</th
                ><th style="text-align: right">{{ t('workerContainerClass.max') }}</th></tr
              ></thead
            >
            <tbody>
              <tr v-for="v in detail.history" :key="v.versionId" :data-version="v.versionId">
                <td class="mono">{{ v.versionId }}</td>
                <td
                  ><UiBadge :tone="v.active ? 'ok' : 'neu'">{{
                    v.active ? t('workerContainerClass.active') : v.status.toLowerCase()
                  }}</UiBadge></td
                >
                <td class="dim">{{ when(v.createdAt) }}</td>
                <td class="mono" style="overflow-wrap: anywhere">{{
                  imageSummary(v.container)
                }}</td>
                <td>{{
                  v.container
                    ? v.container.schedulingPolicy === 'durable_object'
                      ? t('workerContainerClass.perObject')
                      : instanceLabel(v.container.instance)
                    : '—'
                }}</td>
                <td class="num" style="text-align: right">{{
                  v.container?.maxInstances ?? '—'
                }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
    </template>
  </div>
</template>

<style scoped>
.ctr-dl {
  display: grid;
  grid-template-columns: max-content 1fr;
  gap: 8px 18px;
  margin: 0;
  font-size: 13px;
}
.ctr-dl dt {
  color: var(--t3, inherit);
  opacity: 0.75;
}
.ctr-dl dd {
  margin: 0;
  min-width: 0;
}
.ctr-metrics {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 12px;
}
.ctr-table-wrap {
  overflow-x: auto;
}
@media (max-width: 720px) {
  .ctr-metrics {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
@media (max-width: 420px) {
  .ctr-metrics {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
