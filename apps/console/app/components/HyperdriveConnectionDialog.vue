<script setup lang="ts">
/** Edit a Hyperdrive config's connection: paste a full connection URL and
 *  the origin plus embedded credentials are replaced together. */
const props = defineProps<{ cell: string; hyperdrive: { hyperdrive_id: string; name: string } }>()
const emit = defineEmits<{ close: []; saved: [] }>()
const action = useAction()

const url = ref('')
const error = ref<string | null>(null)
const parsed = computed(() => parseHyperdriveOrigin(url.value.trim()))
const paramIssues = computed(() => parsed.value?.paramIssues ?? [])

async function submit() {
  error.value = null
  const p = parsed.value
  if (!p) {
    error.value = 'Enter a postgres URL, like postgres://user:pass@host:5432/dbname.'
    return
  }
  if (p.paramIssues.length > 0) {
    error.value = `Connection parameters: ${p.paramIssues.join('; ')}.`
    return
  }
  if (!p.user || !p.password) {
    error.value = 'The connection URL must include user:password.'
    return
  }
  const done = await action.run(
    () =>
      apiUpdateHyperdriveConnection(props.cell, props.hyperdrive.hyperdrive_id, {
        origin: p.origin,
        user: p.user,
        password: p.password,
      }),
    { success: 'Connection updated' }
  )
  if (done !== undefined) emit('saved')
  else error.value = action.error.value ?? 'Update failed'
}
</script>

<template>
  <Teleport to="body">
    <div class="dlg-backdrop" @click.self="emit('close')">
      <div class="dlg" role="dialog" style="width: 460px">
        <div class="dlg-h">Edit connection · {{ hyperdrive.name }}</div>
        <form class="dlg-body" @submit.prevent="submit">
          <label
            >Connection URL
            <input
              v-model="url"
              class="inp mono"
              placeholder="postgres://user:pass@host:5432/dbname"
              autocomplete="off"
              spellcheck="false"
              required
              maxlength="16384"
              autofocus
          /></label>
          <p
            v-for="issue in paramIssues"
            :key="issue"
            style="color: var(--warn); font-size: 12.5px; margin: 0"
          >
            Connection parameter problem: {{ issue }}.
          </p>
          <p class="dlg-hint"
            >Replaces the host, port, database and credentials. The password is stored encrypted and
            never shown again; bound Workers switch over on the next render.</p
          >
          <p v-if="error" style="color: var(--err); font-size: 12.5px; margin: 0">{{ error }}</p>
          <div class="dlg-acts">
            <UiButton variant="secondary" type="button" @click="emit('close')">Cancel</UiButton>
            <UiButton variant="primary" type="submit" :disabled="action.pending.value"
              >Save connection</UiButton
            >
          </div>
        </form>
      </div>
    </div>
  </Teleport>
</template>
