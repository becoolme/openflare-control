<script setup lang="ts">
import { computed, reactive } from 'vue'
import { useI18n } from '~/composables/useI18n'
import {
  CONTAINER_INSTANCE_TYPES,
  containerInstanceLabel,
  sameContainerInstance,
  splitContainerImage,
  type ContainerDeclaration,
  type ContainerInstanceType,
} from '~/utils/containers'

const props = defineProps<{ containers: ContainerDeclaration[] }>()
const emit = defineEmits<{
  change: [containers: ContainerDeclaration[]]
  validity: [valid: boolean]
}>()
const { t } = useI18n()

interface CustomDraft {
  vcpu: string
  memoryMib: string
  diskMb: string
}
const customMode = reactive<Record<number, boolean>>({})
const customDrafts = reactive<Record<number, CustomDraft>>({})
const maxDrafts = reactive<Record<number, string>>({})

const defaultInstance = CONTAINER_INSTANCE_TYPES[0].instance
const presets = CONTAINER_INSTANCE_TYPES.map((preset) => ({
  ...preset,
  label: `${preset.id} · ${containerInstanceLabel(preset.instance)}`,
}))

function modeFor(container: ContainerDeclaration, index: number): string {
  if (customMode[index]) return 'custom'
  if (!container.instance) return 'default'
  return (
    presets.find((preset) => sameContainerInstance(preset.instance, container.instance))?.id ??
    'custom'
  )
}

function customDraftFor(container: ContainerDeclaration, index: number): CustomDraft {
  if (!customDrafts[index]) {
    const instance = container.instance ?? defaultInstance
    customDrafts[index] = {
      vcpu: String(+(instance.vcpuMicros / 1_000_000).toFixed(6)),
      memoryMib: String(instance.memoryMib),
      diskMb: String(instance.diskMb),
    }
  }
  return customDrafts[index]
}

function maxDraftFor(container: ContainerDeclaration, index: number): string {
  if (maxDrafts[index] === undefined) maxDrafts[index] = String(container.maxInstances ?? '')
  return maxDrafts[index]
}

function parseCustom(draft: CustomDraft): { valid: boolean; instance?: ContainerInstanceType } {
  const vcpu = Number(draft.vcpu)
  const scaled = vcpu * 1_000_000
  const vcpuMicros = Math.round(scaled)
  const memoryMib = Number(draft.memoryMib)
  const diskMb = Number(draft.diskMb)
  const valid =
    draft.vcpu.trim() !== '' &&
    Number.isFinite(vcpu) &&
    Math.abs(scaled - vcpuMicros) <= 0.000001 &&
    vcpuMicros >= 62_500 &&
    vcpuMicros <= 4_000_000 &&
    Number.isInteger(memoryMib) &&
    memoryMib >= 256 &&
    memoryMib <= 12_288 &&
    Number.isInteger(diskMb) &&
    diskMb >= 2_000 &&
    diskMb <= 20_000
  return { valid, ...(valid ? { instance: { vcpuMicros, memoryMib, diskMb } } : {}) }
}

function validMax(text: string): boolean {
  if (text.trim() === '') return true
  const value = Number(text)
  return Number.isInteger(value) && value >= 0 && value <= 1024
}

function customFieldError(draft: CustomDraft, key: keyof CustomDraft): string {
  if (key === 'vcpu') {
    const value = Number(draft.vcpu)
    const scaled = value * 1_000_000
    const micros = Math.round(scaled)
    if (
      draft.vcpu.trim() === '' ||
      !Number.isFinite(value) ||
      Math.abs(scaled - micros) > 0.000001 ||
      micros < 62_500 ||
      micros > 4_000_000
    )
      return 'vCPU must be a number from 0.0625 to 4.'
    return ''
  }
  if (key === 'memoryMib') {
    const value = Number(draft.memoryMib)
    if (!Number.isInteger(value) || value < 256 || value > 12_288)
      return 'Memory must be a whole number from 256 to 12288 MiB.'
    return ''
  }
  const value = Number(draft.diskMb)
  if (!Number.isInteger(value) || value < 2_000 || value > 20_000)
    return 'Disk must be a whole number from 2000 to 20000 MB.'
  return ''
}

function maxInstancesError(text: string): string {
  return validMax(text) ? '' : 'Max instances must be a whole number from 0 to 1024, or blank.'
}

function maxRowsValid(): boolean {
  return props.containers.every((container, index) => validMax(maxDraftFor(container, index)))
}

function rowsValid(): boolean {
  return props.containers.every((container, index) => {
    if (
      modeFor(container, index) === 'custom' &&
      !parseCustom(customDraftFor(container, index)).valid
    )
      return false
    return validMax(maxDraftFor(container, index))
  })
}

function reportValidity() {
  emit('validity', rowsValid())
}

function replaceAt(index: number, mutate: (row: ContainerDeclaration) => ContainerDeclaration) {
  emit(
    'change',
    props.containers.map((row, i) => (i === index ? mutate({ ...row }) : row))
  )
}

function setInstance(index: number, instance: ContainerInstanceType | undefined) {
  replaceAt(index, (row) => {
    delete row.instance
    if (instance) row.instance = { ...instance }
    return row
  })
}

function chooseInstanceType(index: number, value: string) {
  const container = props.containers[index]
  if (!container) return
  if (value === 'custom') {
    customMode[index] = true
    customDraftFor(container, index)
    reportValidity()
    return
  }
  customMode[index] = false
  if (value === 'default') setInstance(index, undefined)
  else {
    const preset = presets.find((row) => row.id === value)
    if (!preset) return
    setInstance(index, preset.instance)
  }
  // Props update asynchronously after the emitted change. A preset/default
  // selection is itself valid, so validity here depends only on max-instances
  // drafts rather than the previous custom instance still present in props.
  emit('validity', maxRowsValid())
}

function editCustom(index: number, key: keyof CustomDraft, event: Event) {
  const container = props.containers[index]
  if (!container) return
  const draft = customDraftFor(container, index)
  draft[key] = (event.target as HTMLInputElement).value
  const parsed = parseCustom(draft)
  if (parsed.valid && parsed.instance) setInstance(index, parsed.instance)
  reportValidity()
}

function editMaxInstances(index: number, event: Event) {
  const text = (event.target as HTMLInputElement).value
  maxDrafts[index] = text
  if (validMax(text)) {
    replaceAt(index, (row) => {
      delete row.maxInstances
      if (text.trim() !== '') row.maxInstances = Number(text)
      return row
    })
  }
  reportValidity()
}

const error = computed(() => {
  for (const [index, container] of props.containers.entries()) {
    if (!validMax(maxDraftFor(container, index)))
      return t('workerContainerSettings.error.maxInstances', { className: container.className })
    if (
      modeFor(container, index) === 'custom' &&
      !parseCustom(customDraftFor(container, index)).valid
    )
      return t('workerContainerSettings.error.customBounds', { className: container.className })
  }
  return ''
})
</script>

<template>
  <details class="fsec fsec-sub">
    <summary
      >{{ t('workerContainerSettings.title')
      }}<span class="fsec-n"> · {{ containers.length }}</span></summary
    >
    <div class="fsec-b ct-list">
      <section
        v-for="(container, index) in containers"
        :key="`${container.className}:${index}`"
        class="ct-row"
      >
        <div class="ct-head">
          <code>{{ container.className }}</code>
          <span class="ct-meta">{{
            container.schedulingPolicy === 'default'
              ? t('workerContainerSettings.defaultScheduling')
              : t('workerContainerSettings.durableObjectScheduling')
          }}</span>
        </div>
        <div v-if="container.imageName" class="ct-meta ct-image">
          {{ splitContainerImage(container.imageName).name
          }}<template v-if="splitContainerImage(container.imageName).digest"
            >@{{ splitContainerImage(container.imageName).digest }}</template
          >
        </div>
        <template v-if="container.schedulingPolicy === 'default'">
          <div class="control-row ct-grid">
            <label class="control-field">
              {{ t('workerContainerSettings.instanceType') }}
              <UiSelect
                :value="modeFor(container, index)"
                @change="chooseInstanceType(index, ($event.target as HTMLSelectElement).value)"
              >
                <option value="default"
                  >{{ t('workerContainerSettings.default') }} ·
                  {{ containerInstanceLabel(defaultInstance) }}</option
                >
                <option v-for="preset in presets" :key="preset.id" :value="preset.id">{{
                  preset.label
                }}</option>
                <option value="custom">{{ t('workerContainerSettings.custom') }}</option>
              </UiSelect>
            </label>
            <label class="control-field">
              {{ t('workerContainerSettings.maxInstances') }}
              <input
                type="number"
                min="0"
                max="1024"
                step="1"
                placeholder="20"
                :value="maxDraftFor(container, index)"
                :aria-invalid="!!maxInstancesError(maxDraftFor(container, index))"
                :aria-describedby="
                  maxInstancesError(maxDraftFor(container, index))
                    ? `ct-${index}-max-error`
                    : undefined
                "
                @input="editMaxInstances(index, $event)"
              />
              <span
                v-if="maxInstancesError(maxDraftFor(container, index))"
                :id="`ct-${index}-max-error`"
                class="ct-error"
                role="alert"
                >{{ maxInstancesError(maxDraftFor(container, index)) }}</span
              >
            </label>
          </div>
          <div v-if="modeFor(container, index) === 'custom'" class="control-row ct-grid">
            <label class="control-field">
              vCPU
              <input
                type="number"
                min="0.0625"
                max="4"
                step="0.0625"
                :value="customDraftFor(container, index).vcpu"
                :aria-invalid="!!customFieldError(customDraftFor(container, index), 'vcpu')"
                :aria-describedby="
                  customFieldError(customDraftFor(container, index), 'vcpu')
                    ? `ct-${index}-vcpu-error`
                    : undefined
                "
                @input="editCustom(index, 'vcpu', $event)"
              />
              <span
                v-if="customFieldError(customDraftFor(container, index), 'vcpu')"
                :id="`ct-${index}-vcpu-error`"
                class="ct-error"
                role="alert"
                >{{ customFieldError(customDraftFor(container, index), 'vcpu') }}</span
              >
            </label>
            <label class="control-field">
              {{ t('workerContainerSettings.memory') }}
              <input
                type="number"
                min="256"
                max="12288"
                step="1"
                :value="customDraftFor(container, index).memoryMib"
                :aria-invalid="!!customFieldError(customDraftFor(container, index), 'memoryMib')"
                :aria-describedby="
                  customFieldError(customDraftFor(container, index), 'memoryMib')
                    ? `ct-${index}-memory-error`
                    : undefined
                "
                @input="editCustom(index, 'memoryMib', $event)"
              />
              <span
                v-if="customFieldError(customDraftFor(container, index), 'memoryMib')"
                :id="`ct-${index}-memory-error`"
                class="ct-error"
                role="alert"
                >{{ customFieldError(customDraftFor(container, index), 'memoryMib') }}</span
              >
            </label>
            <label class="control-field">
              {{ t('workerContainerSettings.disk') }}
              <input
                type="number"
                min="2000"
                max="20000"
                step="1"
                :value="customDraftFor(container, index).diskMb"
                :aria-invalid="!!customFieldError(customDraftFor(container, index), 'diskMb')"
                :aria-describedby="
                  customFieldError(customDraftFor(container, index), 'diskMb')
                    ? `ct-${index}-disk-error`
                    : undefined
                "
                @input="editCustom(index, 'diskMb', $event)"
              />
              <span
                v-if="customFieldError(customDraftFor(container, index), 'diskMb')"
                :id="`ct-${index}-disk-error`"
                class="ct-error"
                role="alert"
                >{{ customFieldError(customDraftFor(container, index), 'diskMb') }}</span
              >
            </label>
          </div>
          <p class="ct-note">{{ t('workerContainerSettings.resourceNote') }}</p>
        </template>
        <p v-else class="ct-note">{{ t('workerContainerSettings.durableObjectNote') }}</p>
      </section>
      <p v-if="error" role="alert" class="ct-error">{{ error }}</p>
    </div>
  </details>
</template>

<style scoped>
.ct-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.ct-row {
  padding: 8px 10px;
  border: 1px solid var(--b1);
  border-radius: 8px;
  background: var(--s1);
}
.ct-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-bottom: 6px;
}
.ct-head code {
  color: var(--t1);
  font-family: 'Geist Mono', monospace;
  font-size: 12.5px;
}
.ct-meta {
  color: var(--t3);
  font-size: 12px;
}
.ct-image {
  margin-bottom: 8px;
  overflow-wrap: anywhere;
}
.ct-grid {
  align-items: flex-end;
}
.ct-grid .control-field {
  flex: 1 1 180px;
}
.ct-note {
  margin: 8px 0 0;
  color: var(--t3);
  font-size: 12px;
}
.ct-error {
  margin: 0;
  color: var(--err);
  font-size: 12.5px;
}
</style>
