<script setup lang="ts">
import type { DeploySourceInput } from '~/composables/useConsoleApi'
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
    error.value = 'Enter a relative module path'
    return
  }
  if (replace !== exists) {
    error.value = exists ? 'Module already exists' : 'Module not found'
    return
  }
  if (!replace && modules.value.length >= 64) {
    error.value = 'Maximum 64 modules'
    return
  }
  if (name === main.value && !['esModule', 'commonJs'].includes(kind.value)) {
    error.value = 'The entrypoint must be JavaScript'
    return
  }
  busy.value = true
  try {
    const source = file.value
    if (source && source.size > 10 * 1024 * 1024)
      throw new Error('Maximum editor bundle size is 10 MiB')
    let module: Module
    if (kind.value === 'wasm' || kind.value === 'data') {
      if (!source || !source.size) throw new Error('Choose a non-empty binary file')
      const dataBase64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(String(reader.result).split(',')[1]!)
        reader.onerror = () => reject(new Error('Could not read file'))
        reader.readAsDataURL(source)
      })
      module = { name, type: kind.value, dataBase64 }
    } else {
      if (replace && !source) throw new Error('Choose a replacement file')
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
  <details
    ><summary>Manage modules</summary
    ><fieldset :disabled="busy" class="module-fields">
      <div class="control-row">
        <label class="control-field"
          >Entrypoint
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
          >Remove {{ selected }}</UiButton
        >
      </div>
      <div class="control-row">
        <label class="control-field"
          >File <input :key="inputKey" type="file" @change="selectFile"
        /></label>
        <label class="control-field"
          >Module path <input v-model="draft" placeholder="lib/helper.js"
        /></label>
        <label class="control-field"
          >Type
          <UiSelect v-model="kind"
            ><option v-for="k in kinds" :key="k">{{ k }}</option></UiSelect
          ></label
        >
        <UiButton v-if="modules.some((m) => m.name === draft.trim())" size="sm" @click="edit(true)"
          >Replace module</UiButton
        >
        <UiButton v-else size="sm" @click="edit(false)">Add module</UiButton>
      </div>
      <span v-if="error" role="alert">{{ error }}</span>
    </fieldset></details
  >
</template>
<style scoped>
.module-fields {
  display: grid;
  gap: 12px;
  margin: 8px 0 0;
  padding: 0;
  border: 0;
  min-width: 0;
}
.module-fields [role='alert'] {
  color: var(--err);
  font-size: 13px;
}
</style>
