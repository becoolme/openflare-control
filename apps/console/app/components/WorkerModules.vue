<script setup lang="ts">
import type { DeploySourceInput } from '~/composables/useConsoleApi'
import { useI18n } from '~/composables/useI18n'
type Module = DeploySourceInput['modules'][number]
const modules = defineModel<Module[]>({ required: true })
const main = defineModel<string>('main', { required: true })
const selected = defineModel<string>('selected', { required: true })
const draft = ref('')
const kind = ref<NonNullable<Module['type']>>('esModule')
const file = ref<File | null>(null)
const error = ref('')
const busy = defineModel<boolean>('loading', { required: true })
const inputKey = ref(0)
const { t } = useI18n()
const kinds = ['esModule', 'commonJs', 'text', 'json', 'wasm', 'data']
function selectFile(event: Event) {
  file.value = (event.target as HTMLInputElement).files?.[0] ?? null
  if (!draft.value && file.value) draft.value = file.value.name
}
async function edit(replace: boolean) {
  const name = draft.value.trim()
  error.value = ''
  const exists = modules.value.some((m) => m.name === name)
  if (!name || name.length > 255 || name.split('/').some((p) => !p || p === '.' || p === '..')) {
    error.value = t('workerModules.errorPath')
    return
  }
  if (replace !== exists) {
    error.value = exists ? t('workerModules.errorExists') : t('workerModules.errorNotFound')
    return
  }
  if (!replace && modules.value.length >= 64) {
    error.value = t('workerModules.errorMaxModules', { max: 64 })
    return
  }
  if (name === main.value && !['esModule', 'commonJs'].includes(kind.value)) {
    error.value = t('workerModules.errorEntrypointJs')
    return
  }
  busy.value = true
  try {
    const source = file.value
    if (source && source.size > 10 * 1024 * 1024)
      throw new Error(t('workerModules.errorBundleSize', { size: '10 MiB' }))
    let module: Module
    if (kind.value === 'wasm' || kind.value === 'data') {
      if (!source || !source.size) throw new Error(t('workerModules.errorEmptyBinary'))
      const dataBase64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(String(reader.result).split(',')[1]!)
        reader.onerror = () => reject(new Error(t('workerModules.errorReadFile')))
        reader.readAsDataURL(source)
      })
      module = { name, type: kind.value, dataBase64 }
    } else {
      if (replace && !source) throw new Error(t('workerModules.errorReplacementFile'))
      module = {
        name,
        type: kind.value,
        text: source ? await source.text() : kind.value === 'json' ? '{}' : '',
      }
    }
    modules.value = replace
      ? modules.value.map((m) => (m.name === name ? module : m))
      : [...modules.value, module]
    selected.value = name
    draft.value = ''
    file.value = null
    inputKey.value++
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    busy.value = false
  }
}
function remove() {
  if (selected.value === main.value) return
  modules.value = modules.value.filter((m) => m.name !== selected.value)
  selected.value = main.value
}
</script>
<template>
  <details class="fsec"
    ><summary
      >{{ t('workerModules.title') }}<span class="fsec-n"> · {{ modules.length }}</span></summary
    ><fieldset :disabled="busy" class="fsec-b">
      <div class="mm-top">
        <label class="control-field mm-entry"
          >{{ t('workerModules.entrypoint') }}
          <UiSelect v-model="main"
            ><option
              v-for="m in modules.filter(
                (m) => !m.type || m.type === 'esModule' || m.type === 'commonJs'
              )"
              :key="m.name"
              >{{ m.name }}</option
            ></UiSelect
          ></label
        >
        <UiButton size="sm" class="danger" :disabled="selected === main" @click="remove"
          ><UiIcon name="trash" :size="12" />{{
            t('workerModules.remove', { name: selected })
          }}</UiButton
        >
      </div>
      <div class="pnl-form mm-add">
        <label class="control-field"
          >{{ t('workerModules.path') }} <input v-model="draft" placeholder="lib/helper.js"
        /></label>
        <label class="control-field"
          >{{ t('workerModules.type') }}
          <UiSelect v-model="kind"
            ><option v-for="k in kinds" :key="k">{{ k }}</option></UiSelect
          ></label
        >
        <label class="control-field mm-file"
          >{{ t('workerModules.file') }} <input :key="inputKey" type="file" @change="selectFile"
        /></label>
        <UiButton
          v-if="modules.some((m) => m.name === draft.trim())"
          size="sm"
          class="mm-go"
          @click="edit(true)"
          >{{ t('workerModules.replace') }}</UiButton
        >
        <UiButton v-else size="sm" class="mm-go" @click="edit(false)"
          ><UiIcon name="plus" :size="12" />{{ t('workerModules.add') }}</UiButton
        >
      </div>
      <span v-if="error" role="alert">{{ error }}</span>
    </fieldset></details
  >
</template>
<style scoped>
.mm-top {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 10px;
}
.mm-entry {
  flex: 0 1 260px;
}
.mm-add {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 150px;
  align-items: end;
  gap: 12px;
}
.mm-add input:not([type='file']) {
  width: 100%;
  box-sizing: border-box;
}
.mm-file input {
  max-width: 100%;
  font-size: 12.5px;
}
.mm-go {
  justify-self: end;
}
@media (max-width: 560px) {
  .mm-add {
    grid-template-columns: 1fr;
  }
}
</style>
