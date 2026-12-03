<script setup lang="ts">
/** Edit a Hyperdrive config's connection: paste a full connection URL and
 *  the origin plus embedded credentials are replaced together. */
const props = defineProps<{ cell: string; hyperdrive: { hyperdrive_id: string; name: string } }>()
const emit = defineEmits<{ close: []; saved: [] }>()
const action = useAction()

const url = ref('')
const error = ref<string | null>(null)
const parsed = computed(() => parseHyperdriveOrigin(url.value.trim()))
const strippedQuery = computed(() => parsed.value?.strippedQuery ?? '')

async function submit() {
  error.value = null
  const p = parsed.value
  if (!p) {
    error.value = 'Enter a postgres URL, like postgres://user:pass@host:5432/dbname.'
    return
  }
  if (!p.user || !p.password) {
    error.value = 'The connection URL must include user:password.'
    return
  }
  const done = await action.run(
    () => apiUpdateHyperdriveConnection(props.cell, props.hyperdrive.hyperdrive_id, {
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
        <div style="padding: 16px 18px; border-bottom: 1px solid var(--b1); font-weight: 600">Edit connection · {{ hyperdrive.name }}</div>
        <form style="padding: 16px 18px; display: flex; flex-direction: column; gap: 12px" @submit.prevent="submit">
          <input
            v-model="url"
            placeholder="postgres://user:pass@host:5432/dbname"
            autocomplete="off"
            spellcheck="false"
            required
            maxlength="2048"
            autofocus
            aria-label="Connection URL"
          />
          <p v-if="strippedQuery" style="color: var(--warn); font-size: 12.5px; margin: 0">
            Connection parameters (?{{ strippedQuery }}) will be removed — the runtime does not apply them yet, so TLS verification follows the platform default rather than sslmode.
          </p>
          <p class="muted" style="font-size: 12.5px; margin: 0">Replaces the host, port, database and credentials. The password is stored encrypted and never shown again; bound Workers switch over on the next render.</p>
          <p v-if="error" style="color: var(--err); font-size: 12.5px; margin: 0">{{ error }}</p>
          <div style="display: flex; justify-content: flex-end; gap: 8px">
            <UiButton variant="secondary" type="button" @click="emit('close')">Cancel</UiButton>
            <UiButton variant="primary" type="submit" :disabled="action.pending.value">Save connection</UiButton>
          </div>
        </form>
      </div>
    </div>
  </Teleport>
</template>
