<script setup lang="ts">
const props = defineProps<{ cell: string; team: string; worker: string }>()
const path =
  '/api/v1/cells/' +
  encodeURIComponent(props.cell) +
  '/teams/' +
  encodeURIComponent(props.team) +
  '/workers/' +
  encodeURIComponent(props.worker) +
  '/api-tokens'
const grants = [
  ['logs:read', 'Read logs'],
  ['metrics:read', 'Read metrics'],
  ['code:deploy', 'Deploy code'],
] as const
type RecordInfo = {
  id: string
  label: string
  scopes: string[]
  createdAt: string
  expiresAt: string
  revokedAt: string | null
}
const tokens = ref<RecordInfo[]>([])
const label = ref('')
const selected = ref<string[]>(['logs:read'])
const days = ref(30)
const secret = ref('')
const confirm = ref('')
const pending = ref(false)
const error = ref('')
const { copy } = useCopy()
async function load() {
  const result = await consoleApi<{ tokens: RecordInfo[] }>(path)
  tokens.value = result.tokens
}
async function run(fn: () => Promise<void>) {
  if (pending.value) return
  error.value = ''
  pending.value = true
  try {
    await fn()
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    pending.value = false
  }
}
async function toggle(event: Event) {
  if ((event.target as HTMLDetailsElement).open) await run(load)
  else {
    secret.value = ''
    confirm.value = ''
  }
}
async function issue() {
  if (!label.value.trim() || !selected.value.length) return
  await run(async () => {
    const { token, record } = await consoleApi<{ token: string; record: RecordInfo }>(path, {
      method: 'POST',
      body: {
        label: label.value,
        scopes: selected.value,
        expiresAt: new Date(Date.now() + days.value * 86_400_000).toISOString(),
      },
    })
    tokens.value = [record, ...tokens.value]
    secret.value = token
    label.value = ''
  })
}
async function revoke(id: string) {
  await run(async () => {
    const { record } = await consoleApi<{ record: RecordInfo }>(path + '/' + id, {
      method: 'DELETE',
    })
    tokens.value = tokens.value.map((r) => (r.id === id ? record : r))
    confirm.value = ''
    secret.value = ''
  })
}
</script>
<template>
  <details class="card tokens" @toggle="toggle"
    ><summary>Worker API tokens</summary>
    <form @submit.prevent="issue"
      ><fieldset :disabled="pending || !!secret">
        <label>Token label <input v-model.trim="label" required maxlength="80" /></label>
        <label
          >Expires in
          <select v-model.number="days"
            ><option v-for="n in [7, 30, 90]" :key="n" :value="n">{{ n }} days</option></select
          ></label
        >
        <label v-for="[scope, title] in grants" :key="scope"
          ><input v-model="selected" type="checkbox" :value="scope" /> {{ title }}</label
        >
        <UiButton size="sm" type="submit" :disabled="!label || !selected.length"
          >Create token</UiButton
        >
      </fieldset></form
    >
    <div v-if="secret" class="issued"
      ><label>New token · shown once <input readonly :value="secret" autocomplete="off" /></label>
      <UiButton size="sm" @click="copy(secret)">Copy token</UiButton
      ><UiButton size="sm" @click="secret = ''">Done</UiButton></div
    >
    <p v-if="error" role="alert">{{ error }}</p>
    <table v-if="tokens.length" class="tbl"
      ><thead
        ><tr><th>Label</th><th>Permissions</th><th>Expiry</th><th></th></tr
      ></thead>
      <tbody
        ><tr v-for="r in tokens" :key="r.id"
          ><td
            >{{ r.label }}<div class="sm mono">{{ r.id }}</div></td
          ><td>{{ r.scopes.join(', ') }}</td
          ><td>{{ new Date(r.expiresAt).toLocaleDateString() }}</td>
          <td v-if="r.revokedAt">Revoked</td
          ><td v-else-if="Date.parse(r.expiresAt) <= Date.now()">Expired</td>
          <td v-else-if="confirm === r.id"
            ><UiButton size="sm" :disabled="pending" @click="revoke(r.id)">Confirm revoke</UiButton
            ><UiButton size="sm" @click="confirm = ''">Cancel</UiButton></td
          >
          <td v-else
            ><UiButton size="sm" :disabled="pending" @click="confirm = r.id">Revoke</UiButton></td
          >
        </tr></tbody
      ></table
    >
  </details>
</template>
<style scoped>
.tokens {
  padding: 14px 16px;
  overflow-x: auto;
}
fieldset,
.issued {
  display: flex;
  gap: 10px;
  align-items: center;
  flex-wrap: wrap;
  padding: 10px 0;
  border: 0;
}
.issued input {
  width: 26ch;
}
</style>
