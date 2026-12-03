<script setup lang="ts">
import type { ServiceCatalog, WorkerInfo } from '~/composables/useConsoleApi'
const props = defineProps<{ cell: string; workflow: ServiceCatalog['workflows'][number] | null }>()
const emit = defineEmits<{ close: []; saved: [number | null] }>()
const existing = props.workflow
const title = existing ? 'Edit workflow' : 'Create workflow'
const name = ref(existing?.name ?? '')
const className = ref(existing?.className ?? '')
const owner = ref(existing?.workerId ?? '')
const target = ref(existing?.serviceWorkerId ?? '')
const bindingEdit = ref<string | null>(existing?.bindingName ?? null)
const binding = computed({
  get: () =>
    bindingEdit.value ??
    name.value
      .replace(/-/g, '_')
      .replace(/^(?=[0-9])/, '_')
      .slice(0, 64),
  set: (v) => {
    bindingEdit.value = v
  },
})
const steps = ref(existing?.limitsSteps?.toString() ?? '')
const concurrency = ref(existing?.concurrencyLimit?.toString() ?? '')
const duration = (value: number | null | undefined) => (value == null ? '' : value + 'ms')
const success = ref(duration(existing?.successRetentionMs))
const failure = ref(duration(existing?.errorRetentionMs))
const loading = ref(true)
const busy = ref(false)
const error = ref('')
const workers = ref<WorkerInfo[]>([])
const selected = computed(() => workers.value.find((w) => w.workerId === owner.value))
const targets = computed(() =>
  workers.value.filter(
    (w) =>
      w.workerId !== owner.value &&
      w.teamId === selected.value?.teamId &&
      w.activeVersionId &&
      w.status === 'ACTIVE'
  )
)
watch(owner, () => {
  target.value = ''
})
onMounted(async () => {
  try {
    const data = await consoleApi<{ workers: WorkerInfo[] }>(
      '/api/v1/cells/' + encodeURIComponent(props.cell) + '/workers'
    )
    workers.value = data.workers
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    loading.value = false
  }
})
async function save() {
  const worker = selected.value
  if (!worker || busy.value) return
  if (!binding.value || !/^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/.test(binding.value)) {
    error.value = 'Enter a valid binding name'
    return
  }
  error.value = ''
  busy.value = true
  try {
    const retention =
      !target.value && (success.value || failure.value)
        ? {
            ...(success.value ? { successRetention: success.value } : {}),
            ...(failure.value ? { errorRetention: failure.value } : {}),
          }
        : undefined
    const saved = await consoleApi<{ revision: number | null }>(
      '/api/v1/cells/' +
        encodeURIComponent(props.cell) +
        '/teams/' +
        encodeURIComponent(worker.teamId) +
        '/workers/' +
        encodeURIComponent(worker.name) +
        '/workflows',
      {
        method: 'POST',
        headers: existing
          ? { 'if-match': '"' + existing.configEtag + '"' }
          : { 'if-none-match': '*' },
        body: {
          name: name.value,
          className: className.value,
          binding: binding.value,
          ...(steps.value !== '' ? { limitsSteps: Number(steps.value) } : {}),
          ...(concurrency.value !== '' ? { concurrencyLimit: Number(concurrency.value) } : {}),
          ...(target.value ? { scriptName: target.value.split(':')[1] } : {}),
          ...(retention ? { defaultRetention: retention } : {}),
        },
      }
    )
    emit('saved', saved.revision)
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    busy.value = false
  }
}
</script>
<template>
  <Teleport to="body"
    ><div class="dlg-backdrop" @click.self="!busy && emit('close')">
      <section class="dlg workflow-form" role="dialog" aria-modal="true" :aria-label="title">
        <h2 class="dlg-t">{{ title }}</h2>
        <form class="wf-form" @submit.prevent="save">
          <fieldset class="wf-fields" :disabled="loading || busy">
            <label class="control-field wf-wide"
              >Worker
              <input v-if="existing" aria-label="Worker" :value="owner" readonly />
              <UiSelect v-else aria-label="Worker" v-model="owner" required
                ><option disabled value="">Select a worker</option
                ><option v-for="w in workers" :key="w.workerId" :value="w.workerId"
                  >{{ w.teamId }} / {{ w.name }}</option
                ></UiSelect
              ></label
            >
            <label class="control-field"
              >Workflow name
              <input
                v-model.trim="name"
                required
                :disabled="!!existing"
                maxlength="64"
                pattern="[A-Za-z0-9_\-]{1,64}"
                placeholder="order-pipeline"
            /></label>
            <label class="control-field"
              >Binding name <input v-model="binding" class="mono" required maxlength="64"
            /></label>
            <label class="control-field"
              >Class name
              <input
                v-model.trim="className"
                class="mono"
                required
                maxlength="64"
                pattern="[A-Za-z_$][A-Za-z0-9_$]{0,63}"
                placeholder="OrderPipeline"
            /></label>
            <label class="control-field"
              >Class exported by
              <UiSelect aria-label="Class exported by" v-model="target"
                ><option value="">This Worker</option
                ><option v-for="w in targets" :key="w.workerId" :value="w.workerId">{{
                  w.name
                }}</option></UiSelect
              ></label
            >
            <details class="wf-more wf-wide"
              ><summary>Limits and retention</summary>
              <div class="wf-fields wf-more-body">
                <label class="control-field"
                  >Step limit <input v-model="steps" type="number" min="1" max="100000"
                /></label>
                <label class="control-field"
                  >Concurrency limit <input v-model="concurrency" type="number" min="1" max="4500"
                /></label>
                <template v-if="!target">
                  <label class="control-field"
                    >Successful run retention <input v-model.trim="success" placeholder="7 days"
                  /></label>
                  <label class="control-field"
                    >Failed run retention <input v-model.trim="failure" placeholder="30 days"
                  /></label>
                </template>
              </div>
            </details>
          </fieldset>
          <p v-if="error" role="alert">{{ error }}</p>
          <footer class="wf-foot"
            ><UiButton type="button" :disabled="busy" @click="emit('close')">Cancel</UiButton>
            <UiButton type="submit" variant="primary" :disabled="loading || busy || !selected">{{
              existing ? 'Save' : 'Create'
            }}</UiButton></footer
          >
        </form>
      </section>
    </div></Teleport
  >
</template>
<style scoped>
.workflow-form {
  padding: 20px;
  width: min(520px, 95vw);
  max-height: 85vh;
  overflow: auto;
}
.workflow-form .dlg-t {
  margin: 0 0 14px;
}
.wf-form {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.wf-fields {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
  min-width: 0;
  margin: 0;
  padding: 0;
  border: 0;
}
.wf-fields input,
.wf-fields select {
  width: 100%;
  box-sizing: border-box;
}
.wf-wide {
  grid-column: 1 / -1;
}
.wf-more > summary {
  margin-bottom: 12px;
  font-size: 12.5px;
}
.wf-more-body {
  padding: 12px 14px;
  border: 1px solid var(--b1);
  border-radius: 10px;
  background: var(--s2);
}
.wf-foot {
  display: flex;
  gap: 8px;
  justify-content: flex-end;
  padding-top: 14px;
  border-top: 1px solid var(--b1);
}
@media (max-width: 520px) {
  .wf-fields {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
