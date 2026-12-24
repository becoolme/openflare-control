<script setup lang="ts">
import { useI18n } from '~/composables/useI18n'
import type { ContainerDeclaration } from '~/utils/containers'
import { randomUuid } from '~/utils/randomUuid'
const props = defineProps<{
  cell: string
  team: string
  worker: string
  workerId: string
  current: Record<string, unknown>
  /** open the section expanded on this configuration field (deep link from elsewhere) */
  initialField?: string
}>()
const edits = defineModel<Record<string, unknown>>({ required: true })
const invalid = defineModel<boolean>('invalid', { required: true })
const emit = defineEmits<{ dirty: [value: boolean] }>()
const { t } = useI18n()
const fieldInvalid = ref(false)
const containerInvalid = ref(false)
const fields = [
  ['crons', 'workerVersionSettings.field.crons'],
  ['compatibilityFlags', 'workerVersionSettings.field.compatibilityFlags'],
  ['jsonVars', 'workerVersionSettings.field.jsonVars'],
  ['quotas', 'workerVersionSettings.field.quotas'],
  ['queueConsumers', 'workerVersionSettings.field.queueConsumers'],
  ['containers', 'workerVersionSettings.field.containers'],
  ['observability', 'workerVersionSettings.field.observability'],
  ['cache', 'workerVersionSettings.field.cache'],
  ['tailConsumers', 'workerVersionSettings.field.tailConsumers'],
  ['streamingTailConsumers', 'workerVersionSettings.field.streamingTailConsumers'],
  ['bindings', 'workerVersionSettings.field.bindings'],
] as const
const field = ref<string>(
  fields.some(([key]) => key === props.initialField) ? props.initialField! : 'crons'
)
const fieldLabel = computed(() => {
  const key = fields.find(([name]) => name === field.value)?.[1]
  return key ? t(key) : field.value
})
const openedFor = fields.some(([key]) => key === props.initialField)
const root = useTemplateRef<HTMLDetailsElement>('root')
onMounted(() => {
  if (openedFor)
    nextTick(() => root.value?.querySelector('.vs-field')?.scrollIntoView({ block: 'center' }))
})
const input = ref('')
const error = ref('')
const jsonEditorDirty = ref(false)
const defaults: Record<string, unknown> = {
  quotas: null,
  jsonVars: {},
  cache: null,
  observability: null,
}
function currentValue(key: string): unknown {
  return Object.hasOwn(edits.value, key) ? edits.value[key] : props.current[key]
}
const jsonValues = computed(() => (currentValue('jsonVars') ?? {}) as Record<string, unknown>)
interface CompatibilityPolicy {
  workerdVersion: string
  maxDate: string
  maxFlags: number
  flags: string[]
  conflicts: [string, string][]
}
const {
  data: policy,
  pending: policyPending,
  error: policyError,
  refresh: reloadPolicy,
} = useAsyncData('worker-compatibility-policy', () =>
  consoleApi<CompatibilityPolicy>('/api/v1/worker-compatibility')
)
const date = computed(() => String(currentValue('compatibilityDate') ?? ''))
const flags = computed(() => (currentValue('compatibilityFlags') ?? []) as string[])
/** Stable keys by value and occurrence, so even duplicate flags (shown as a
 *  validation error) keep their own row element when an earlier one is removed. */
const flagKeys = new Map<string, string[]>()
function flagOccurrence(flag: string, index: number): number {
  let occurrence = 0
  for (let i = 0; i < index; i++) if (flags.value[i] === flag) occurrence++
  return occurrence
}
function flagKey(flag: string, index: number): string {
  const occurrence = flagOccurrence(flag, index)
  const keys = flagKeys.get(flag) ?? []
  if (!keys[occurrence]) keys[occurrence] = randomUuid()
  flagKeys.set(flag, keys)
  return keys[occurrence]!
}
const selectedFlag = ref('')
const filterFlags = ref('')
const visibleFlags = computed(() =>
  (policy.value?.flags ?? []).filter(
    (flag) => !flags.value.includes(flag) && flag.includes(filterFlags.value.trim().toLowerCase())
  )
)
watch(visibleFlags, (options) => {
  if (!options.includes(selectedFlag.value)) selectedFlag.value = ''
})
const conflicts = computed(() => {
  const selected = new Set(flags.value)
  const result = new Map<string, string>()
  for (const [a, b] of policy.value?.conflicts ?? []) {
    if (selected.has(a)) result.set(b, a)
    if (selected.has(b)) result.set(a, b)
  }
  return result
})
const localDirty = computed(() => jsonEditorDirty.value || !!error.value)
watchEffect(() => emit('dirty', localDirty.value))
const compatibilityError = computed(() => {
  if (!date.value) return t('workerVersionSettings.errorDate')
  const p = policy.value
  if (!p) return ''
  if (date.value > p.maxDate) return t('workerVersionSettings.errorMaxDate', { date: p.maxDate })
  if (flags.value.length > p.maxFlags)
    return t('workerVersionSettings.errorMaxFlags', { max: p.maxFlags })
  const unknown = flags.value.find((f) => !p.flags.includes(f))
  if (unknown) return t('workerVersionSettings.errorUnsupportedFlag', { flag: unknown })
  if (new Set(flags.value).size !== flags.value.length)
    return t('workerVersionSettings.errorDuplicateFlags')
  const pair = p.conflicts.find(([a, b]) => flags.value.includes(a) && flags.value.includes(b))
  return pair ? t('workerVersionSettings.errorConflictingFlags', { flags: pair.join(', ') }) : ''
})
watchEffect(() => {
  invalid.value = fieldInvalid.value || containerInvalid.value || !!compatibilityError.value
})
function addFlag() {
  const flag = selectedFlag.value
  if (
    !policy.value ||
    !visibleFlags.value.includes(flag) ||
    conflicts.value.has(flag) ||
    flags.value.length >= policy.value.maxFlags
  )
    return
  edits.value = { ...edits.value, compatibilityFlags: [...flags.value, flag] }
  selectedFlag.value = ''
  filterFlags.value = ''
}
function removeFlag(index: number) {
  const removed = flags.value[index]
  if (removed !== undefined) {
    const keys = flagKeys.get(removed)
    const occurrence = flagOccurrence(removed, index)
    if (keys) {
      keys.splice(occurrence, 1)
      if (!keys.length) flagKeys.delete(removed)
    }
  }
  edits.value = { ...edits.value, compatibilityFlags: flags.value.filter((_, i) => i !== index) }
}
const configuredLimits = computed(() => currentValue('quotas') as Record<string, number> | null)
const configuredObservability = computed(
  () => currentValue('observability') as Record<string, unknown> | null
)
function readField() {
  const value =
    currentValue(field.value) ?? (Object.hasOwn(defaults, field.value) ? defaults[field.value] : [])
  input.value = JSON.stringify(value, null, 2)
  error.value = ''
  fieldInvalid.value = false
}
watch(field, readField, { immediate: true })
function editJson() {
  try {
    const value = JSON.parse(input.value)
    edits.value = { ...edits.value, [field.value]: value }
    error.value = ''
    fieldInvalid.value = false
  } catch (e) {
    fieldInvalid.value = true
    const detail = e instanceof Error ? e.message : ''
    error.value = detail
      ? t('workerVersionSettings.invalidJsonDetail', { detail })
      : t('workerVersionSettings.invalidJson')
  }
}
const triggers = computed(() => {
  const value = currentValue('crons')
  return Array.isArray(value) ? (value as { scheduleId: string; expression: string }[]) : []
})
function setTriggers(value: { scheduleId: string; expression: string }[]) {
  edits.value = { ...edits.value, crons: value }
  if (field.value === 'crons') readField()
}
const consumers = computed(() => {
  const value = currentValue('queueConsumers')
  return Array.isArray(value) ? value : []
})
function setConsumers(value: unknown[]) {
  edits.value = { ...edits.value, queueConsumers: value }
  if (field.value === 'queueConsumers') readField()
}
const containers = computed(() => {
  const value = currentValue('containers')
  if (
    !Array.isArray(value) ||
    value.some((row) => row === null || typeof row !== 'object' || Array.isArray(row))
  )
    return []
  return value as ContainerDeclaration[]
})
function setContainers(value: ContainerDeclaration[]) {
  edits.value = { ...edits.value, containers: value }
  if (field.value === 'containers') readField()
}
watch(
  () => containers.value.length,
  (length) => {
    if (length === 0) containerInvalid.value = false
  }
)
const catalogs = {
  KV: 'kv',
  R2: 'r2',
  D1: 'd1',
  QUEUE: 'queues',
  VECTORIZE: 'vectorize',
  PG: 'pg',
  HYPERDRIVE: 'hyperdrive',
  K2: 'k2',
} as const
type CatalogType =
  keyof typeof catalogs | 'DO' | 'SERVICE' | 'SECRETS_STORE' | 'FLAGSHIP' | 'MTLS_CERTIFICATE'
const runtimeTypes = [
  'RATELIMIT',
  'ANALYTICS_ENGINE',
  'SEND_EMAIL',
  'BROWSER',
  'IMAGES',
  'WORKER_LOADER',
  'UNSAFE_EVAL',
] as const
type RuntimeType = (typeof runtimeTypes)[number]
type BindingType = CatalogType | RuntimeType
function isCatalog(kind: BindingType): kind is CatalogType {
  return !runtimeTypes.some((t) => t === kind)
}
const runtimeFields = useTemplateRef('runtimeFields')
interface BindingOption {
  label: string
  binding: { type: BindingType; resourceId: string; [key: string]: unknown }
}
const types: BindingType[] = [
  ...(Object.keys(catalogs) as (keyof typeof catalogs)[]),
  'DO',
  'SERVICE',
  'SECRETS_STORE',
  'FLAGSHIP',
  'MTLS_CERTIFICATE',
  ...runtimeTypes,
]
const type = ref<BindingType>('KV')
const options = ref<BindingOption[]>([])
const resourcesLoading = ref(false)
const resource = ref('')
const bindingName = ref('')
const resourceError = ref('')
const resourceLoadError = ref('')
const showResources = ref(false)
async function getOptions(kind: CatalogType): Promise<BindingOption[]> {
  const base = '/api/v1/cells/' + encodeURIComponent(props.cell)
  const team = encodeURIComponent(props.team)
  if (kind === 'DO') {
    const { classes } = await consoleApi<{ classes: { workerId: string; className: string }[] }>(
      base + '/durable-object-classes?teamId=' + team
    )
    return classes.map((c) => ({
      label: c.workerId + ' / ' + c.className,
      binding: { type: kind, resourceId: c.workerId + ':' + c.className },
    }))
  }
  if (kind === 'SERVICE') {
    const { workers } = await consoleApi<{
      workers: {
        workerId: string
        name: string
        runtime: string
        status: string
        activeVersionId: string | null
      }[]
    }>(base + '/workers?teamId=' + team)
    return workers
      .filter(
        (w) =>
          w.workerId !== props.workerId &&
          w.runtime === 'OF' &&
          w.status === 'ACTIVE' &&
          w.activeVersionId
      )
      .map((w) => ({ label: w.name, binding: { type: kind, resourceId: w.workerId } }))
  }
  if (kind === 'SECRETS_STORE') {
    const { secrets } = await consoleApi<{ secrets: { store_id: string; secret_name: string }[] }>(
      base + '/teams/' + team + '/secrets-store'
    )
    return secrets.map(({ store_id: storeId, secret_name: secretName }) => ({
      label: storeId + '/' + secretName,
      binding: { type: kind, resourceId: storeId + ':' + secretName, storeId, secretName },
    }))
  }
  if (kind === 'FLAGSHIP') {
    const { apps } = await consoleApi<{ apps: { appId: string }[] }>(
      base + '/teams/' + team + '/flagship/apps'
    )
    return apps.map(({ appId }) => ({ label: appId, binding: { type: kind, resourceId: appId } }))
  }
  if (kind === 'MTLS_CERTIFICATE') {
    // Team-scoped certificates live outside the cell-scoped service catalog:
    // fetch them from their own lifecycle API, metadata only.
    const { certificates } = await consoleApi<{
      certificates: { certificateId: string; name: string; status: string }[]
    }>('/api/v1/teams/' + team + '/mtls-certificates')
    return certificates.map(({ certificateId, name, status }) => ({
      label: `${name} (${certificateId})${status === 'active' ? '' : ' · ' + status}`,
      binding: { type: kind, resourceId: certificateId },
    }))
  }
  const catalog = await consoleApi<
    Record<
      string,
      {
        name?: string
        title?: string
        bucketName?: string
        binding: BindingOption['binding']
      }[]
    >
  >(base + '/services?teamId=' + team)
  return (catalog[catalogs[kind]] ?? []).map((row) => ({
    label: row.name ?? row.title ?? row.bucketName ?? row.binding.resourceId,
    binding: row.binding,
  }))
}
let resourceSeq = 0
async function loadResources() {
  const mine = ++resourceSeq
  const kind = type.value
  const shown = showResources.value
  options.value = []
  resource.value = ''
  resourceError.value = ''
  resourceLoadError.value = ''
  resourcesLoading.value = shown && isCatalog(kind)
  if (!shown || !isCatalog(kind)) return
  try {
    const data = await getOptions(kind)
    if (mine === resourceSeq) options.value = data
  } catch (e) {
    if (mine === resourceSeq) resourceLoadError.value = e instanceof Error ? e.message : String(e)
  } finally {
    if (mine === resourceSeq) resourcesLoading.value = false
  }
}
watch(
  [type, showResources, () => props.cell, () => props.team, () => props.workerId],
  () => void loadResources()
)
const bindings = computed(() => {
  const value = currentValue('bindings')
  return Array.isArray(value)
    ? (value as {
        name: string
        type: string
        resourceId?: string
        storeId?: string
        secretName?: string
      }[])
    : []
})
function setBindings(value: unknown[]) {
  const removedAssets =
    bindings.value.some((b) => b.type === 'ASSETS') &&
    !value.some((b) => b && typeof b === 'object' && 'type' in b && b.type === 'ASSETS')
  edits.value = {
    ...edits.value,
    bindings: value,
    ...(removedAssets
      ? { assetsRouting: null, assetsRunWorkerFirst: [], assetsBasePath: null }
      : {}),
  }
  if (field.value === 'bindings') readField()
}
function addBinding() {
  const name = bindingName.value.trim()
  const selected = options.value.find((row) => row.binding.resourceId === resource.value)
  if (!/^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/.test(name)) {
    resourceError.value = t('workerVersionSettings.errorBindingName')
    return
  }
  if (isCatalog(type.value) && !selected) {
    // A failed catalog load already explains itself (with its Retry); do
    // not also claim the user simply picked nothing.
    if (!resourceLoadError.value)
      resourceError.value = t('workerVersionSettings.errorChooseResource')
    return
  }
  const binding = selected?.binding
  if (
    binding?.type === 'SECRETS_STORE' &&
    bindings.value.some(
      (b) =>
        b.type === binding.type &&
        b.secretName === binding.secretName &&
        b.storeId !== binding.storeId
    )
  ) {
    resourceError.value = t('workerVersionSettings.errorSecretConflict')
    return
  }
  if (bindings.value.some((b) => b.name === name)) {
    resourceError.value = t('workerVersionSettings.errorBindingExists')
    return
  }
  try {
    const fields = runtimeFields.value?.binding(name) ?? {}
    setBindings([...bindings.value, { ...selected?.binding, ...fields, type: type.value, name }])
  } catch (e) {
    resourceError.value = e instanceof Error ? e.message : String(e)
    return
  }
  bindingName.value = ''
  resourceError.value = ''
}
</script>

<template>
  <details ref="root" class="fsec version-settings" :open="openedFor || undefined">
    <summary>{{ t('workerVersionSettings.title') }}</summary>
    <div class="fsec-b">
      <div class="vs-grid">
        <label class="control-field"
          >{{ t('workerVersionSettings.compatibilityDate') }}
          <input
            type="date"
            :value="date"
            :max="policy?.maxDate"
            required
            @input="
              edits = { ...edits, compatibilityDate: ($event.target as HTMLInputElement).value }
            "
        /></label>
        <label class="control-field"
          >{{ t('workerVersionSettings.versionTag') }}
          <input
            maxlength="128"
            :placeholder="t('workerVersionSettings.optional')"
            :value="currentValue('tag')"
            @input="edits = { ...edits, tag: ($event.target as HTMLInputElement).value }"
        /></label>
        <label class="control-field"
          >{{ t('workerVersionSettings.versionMetadata') }}
          <input
            class="mono"
            maxlength="64"
            pattern="[A-Za-z_$][A-Za-z0-9_$]{0,63}"
            placeholder="CF_VERSION_METADATA"
            :value="currentValue('versionMetadata') ?? ''"
            @input="
              edits = {
                ...edits,
                versionMetadata: ($event.target as HTMLInputElement).value || null,
              }
            "
          />
        </label>
      </div>
      <span v-if="policy" class="pnl-note vs-hint">{{
        t('workerVersionSettings.compatibilityHint', {
          date: policy.maxDate,
          version: policy.workerdVersion,
        })
      }}</span>
      <p v-if="compatibilityError" role="alert">{{ compatibilityError }}</p>
      <label class="control-field"
        >{{ t('workerVersionSettings.changeNote') }}
        <textarea
          maxlength="512"
          rows="2"
          :placeholder="t('workerVersionSettings.changeNotePlaceholder')"
          :value="typeof edits.changeNote === 'string' ? edits.changeNote : ''"
          @input="edits = { ...edits, changeNote: ($event.target as HTMLTextAreaElement).value }"
        />
      </label>
      <WorkerQueueConsumers
        :cell="cell"
        :team="team"
        :consumers="consumers"
        :disabled="invalid"
        @change="setConsumers"
      />
      <CronTriggers :triggers="triggers" :disabled="invalid" @change="setTriggers" />
      <WorkerContainerSettings
        v-if="containers.length"
        :containers="containers"
        @change="setContainers"
        @validity="containerInvalid = !$event"
      />
      <section class="fsec fsec-sub">
        <div class="fsec-h"
          ><span
            >{{ t('workerVersionSettings.resourceBindings')
            }}<span class="fsec-n"> · {{ bindings.length }}</span></span
          ><UiButton size="sm" @click="showResources = !showResources"
            ><UiIcon name="plus" :size="12" />{{
              t('workerVersionSettings.chooseResource')
            }}</UiButton
          ></div
        >
        <div class="fsec-b">
          <div v-for="binding in bindings" :key="binding.name" class="binding-row vs-row">
            <code>{{ binding.name }}</code>
            <span class="vs-meta-text">{{ binding.type }} · {{ binding.resourceId }}</span>
            <UiButton
              size="sm"
              class="vs-end"
              :disabled="invalid"
              @click="setBindings(bindings.filter((b) => b.name !== binding.name))"
              >{{ t('workerVersionSettings.remove') }}</UiButton
            >
          </div>
          <p v-if="!bindings.length && !showResources" class="pnl-empty">
            {{ t('workerVersionSettings.noBindings') }}
          </p>
          <div v-if="showResources" class="binding-row pnl-form control-row vs-add">
            <UiSelect v-model="type" :aria-label="t('workerVersionSettings.bindingType')"
              ><option v-for="kind in types" :key="kind">{{ kind }}</option></UiSelect
            >
            <UiSelect
              v-if="isCatalog(type)"
              v-model="resource"
              :disabled="resourcesLoading"
              :aria-label="t('workerVersionSettings.resource')"
              ><option v-if="resourcesLoading" disabled value="">{{
                t('workerVersionSettings.loadingResources')
              }}</option
              ><option v-else-if="resourceLoadError" disabled value="">{{
                t('workerVersionSettings.resourcesLoadFailed')
              }}</option
              ><option v-else-if="!options.length" disabled value="">{{
                t('workerVersionSettings.noResources')
              }}</option
              ><option v-else disabled value="">{{ t('workerVersionSettings.resource') }}</option
              ><option
                v-for="r in options"
                :key="r.binding.resourceId"
                :value="r.binding.resourceId"
                >{{ r.label }}</option
              ></UiSelect
            >
            <RuntimeBindingFields :key="type" ref="runtimeFields" :kind="type" />
            <input
              v-model="bindingName"
              :placeholder="t('workerVersionSettings.bindingName')"
              :aria-label="t('workerVersionSettings.bindingName')"
            />
            <UiButton size="sm" variant="primary" :disabled="invalid" @click="addBinding">{{
              t('workerVersionSettings.addBinding')
            }}</UiButton>
            <span v-if="resourceLoadError" role="alert" class="vs-wide"
              >{{ t('workerVersionSettings.resourcesLoadError', { error: resourceLoadError }) }}
              <UiButton
                size="sm"
                type="button"
                style="margin-left: 10px"
                :disabled="resourcesLoading"
                @click="loadResources"
                >{{ t('common.retry') }}</UiButton
              ></span
            >
            <span v-if="resourceError" role="alert" class="vs-wide">{{ resourceError }}</span>
          </div>
        </div>
      </section>
      <section class="fsec fsec-sub">
        <label class="fsec-h"
          ><span>{{ t('workerVersionSettings.configuration') }}</span>
          <UiSelect
            v-model="field"
            :aria-label="t('workerVersionSettings.configuration')"
            class="vs-field"
            :disabled="fieldInvalid"
            ><option v-for="[key, label] in fields" :key="key" :value="key">{{
              t(label)
            }}</option></UiSelect
          >
        </label>
        <div class="fsec-b">
          <fieldset
            v-if="field === 'compatibilityFlags'"
            class="flag-editor"
            :aria-label="t('workerVersionSettings.field.compatibilityFlags')"
          >
            <div
              v-for="(flag, index) in flags"
              :key="flagKey(flag, index)"
              class="binding-row vs-row"
            >
              <code>{{ flag }}</code><UiButton
                size="sm"
                type="button"
                class="vs-end"
                :aria-label="t('workerVersionSettings.removeFlag', { flag })"
                @click="removeFlag(index)"
                >{{ t('workerVersionSettings.remove') }}</UiButton
              >
            </div>
            <div v-if="policyError" role="alert" class="vs-alert"
              >{{ t('workerVersionSettings.flagsLoadError') }}
              <UiButton size="sm" type="button" @click="reloadPolicy()">{{
                t('common.retry')
              }}</UiButton></div
            >
            <UiSkeleton v-if="policyPending && !policy" :lines="3" />
            <template v-if="policy">
              <input
                v-model="filterFlags"
                type="search"
                :aria-label="t('workerVersionSettings.filterFlagsAria')"
                :placeholder="t('workerVersionSettings.filterFlags')"
              />
              <div class="binding-row">
                <UiSelect
                  v-model="selectedFlag"
                  :aria-label="t('workerVersionSettings.availableFlags')"
                >
                  <option value="" disabled>{{
                    visibleFlags.length
                      ? t('workerVersionSettings.chooseFlag')
                      : t('workerVersionSettings.noMatchingFlags')
                  }}</option>
                  <option
                    v-for="flag in visibleFlags"
                    :key="flag"
                    :value="flag"
                    :disabled="conflicts.has(flag)"
                    >{{
                      conflicts.has(flag)
                        ? t('workerVersionSettings.flagConflict', {
                            flag,
                            conflict: conflicts.get(flag)!,
                          })
                        : flag
                    }}</option
                  >
                </UiSelect>
                <UiButton
                  size="sm"
                  type="button"
                  :disabled="!selectedFlag || flags.length >= policy.maxFlags"
                  @click="addFlag"
                  >{{ t('workerVersionSettings.addFlag') }}</UiButton
                >
              </div>
            </template>
          </fieldset>
          <JsonVariableEditor
            v-else-if="field === 'jsonVars'"
            :values="jsonValues"
            @change="edits = { ...edits, jsonVars: $event }"
            @editing="fieldInvalid = $event"
            @dirty="jsonEditorDirty = $event"
          />
          <WorkerExecutionLimits
            v-else-if="field === 'quotas'"
            editing
            :cell="cell"
            :team="team"
            :worker="worker"
            :configured="configuredLimits"
            @change="edits = { ...edits, quotas: $event }"
            @validity="fieldInvalid = !$event"
          />
          <WorkerObservabilitySettings
            v-else-if="field === 'observability'"
            :configured="configuredObservability"
            @change="edits = { ...edits, observability: $event }"
            @validity="fieldInvalid = !$event"
          />
          <textarea
            v-else
            v-model="input"
            :aria-label="fieldLabel"
            class="mono inp vs-json"
            rows="5"
            @input="editJson"
          />
          <div v-if="error" role="alert" class="vs-alert"
            >{{ error }}
            <UiButton size="sm" @click="readField">{{
              t('workerVersionSettings.discardInvalid')
            }}</UiButton></div
          >
        </div>
      </section>
    </div>
  </details>
</template>

<style scoped>
.vs-grid {
  display: grid;
  grid-template-columns: minmax(150px, 0.9fr) minmax(0, 1fr) minmax(0, 1.2fr);
  align-items: start;
  gap: 12px;
}
.vs-grid input {
  width: 100%;
  box-sizing: border-box;
}
.vs-hint {
  margin-top: -6px;
  font-size: 12px;
}
.vs-field {
  min-width: 180px;
  font-weight: 400;
}
@media (max-width: 600px) {
  .vs-grid {
    grid-template-columns: 1fr;
  }
}
.control-field textarea {
  width: 100%;
  box-sizing: border-box;
}
.flag-editor {
  min-width: 0;
  display: grid;
  gap: 8px;
}
.flag-editor select,
.control-field select {
  max-width: 100%;
}
.binding-row {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}
.vs-row {
  padding: 6px 10px;
  border: 1px solid var(--b1);
  border-radius: 8px;
  background: var(--s1);
  font-size: 13px;
}
.vs-row code {
  color: var(--t1);
  font-family: 'Geist Mono', monospace;
  font-size: 12.5px;
}
.vs-meta-text {
  color: var(--t3);
  font-size: 12.5px;
  overflow-wrap: anywhere;
}
.vs-end {
  margin-left: auto;
}
.vs-add {
  align-items: flex-end;
}
.vs-wide {
  flex-basis: 100%;
}
.vs-json {
  width: 100%;
  box-sizing: border-box;
  font-size: 12.5px;
}
.vs-alert {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.version-settings [role='alert'] {
  margin: 0;
  color: var(--err);
  font-size: 12.5px;
}
</style>
