<script setup lang="ts">
import { useI18n } from '~/composables/useI18n'
import { useDirtyGuard } from '~/composables/useDirtyGuard'
const props = defineProps<{ team: string; manage?: boolean }>()
const { t } = useI18n()
const { principal, legacyBasicAuth } = useConsoleAuth()
const allowed = computed(() => principal.value?.kind === 'admin' || legacyBasicAuth.value)
const endpoint = computed(
  () => '/api/v1/teams/' + encodeURIComponent(props.team) + '/cloudflare-tokens'
)
const items = ref<{ id: string; name: string }[]>([])
const label = ref('')
const token = ref('')
const open = ref(false)
const tokenDirty = computed(
  () => (props.manage === true || open.value) && (label.value !== '' || token.value !== '')
)
// Team-scoped tokens: the input is keyed to the team endpoint and is
// remounted or reset when the team context changes, so a context switch
// really does discard it.
useDirtyGuard(tokenDirty)
const confirmId = ref('')
const failed = ref(false)
const loading = ref(false)
const action = useAction()
let generation = 0
async function load() {
  const seq = ++generation
  failed.value = false
  loading.value = allowed.value && Boolean(props.team)
  if (!loading.value) return
  try {
    const data = await consoleApi<{ tokens: { id: string; name: string }[] }>(endpoint.value)
    if (seq === generation) items.value = data.tokens
  } catch {
    if (seq === generation) failed.value = true
  } finally {
    if (seq === generation) loading.value = false
  }
}
watch(
  [allowed, endpoint],
  () => {
    items.value = []
    label.value = token.value = confirmId.value = ''
    open.value = false
    void load()
  },
  { immediate: true }
)
function toggle() {
  open.value = !open.value
  token.value = ''
}
async function save() {
  if (action.pending.value || !label.value.trim() || !token.value.trim()) return
  const body = { name: label.value.trim(), token: token.value.trim() }
  token.value = ''
  const result = await action.run(() => consoleApi(endpoint.value, { method: 'POST', body }), {
    success: t('cf.connected'),
  })
  if (result !== undefined) {
    label.value = ''
    await load()
  }
}
async function remove(id: string) {
  const result = await action.run(() =>
    consoleApi(endpoint.value + '/' + encodeURIComponent(id), { method: 'DELETE' })
  )
  if (result !== undefined) {
    confirmId.value = ''
    await load()
  }
}
</script>

<template>
  <div v-if="allowed && team" class="cf-dns sm">
    <div v-if="failed" role="alert"
      >{{ t('cf.failed') }}
      <button type="button" class="lnk" @click="load">{{ t('cf.retry') }}</button></div
    >
    <UiSkeleton v-else-if="loading && !items.length" :lines="manage ? 2 : 1" />
    <template v-else>
      <button v-if="!manage" type="button" class="lnk" :aria-expanded="open" @click="toggle">{{
        items.length ? t('cf.manage') : t('cf.prompt')
      }}</button>
      <div v-if="manage || open" class="cf-body">
        <div v-for="item in items" :key="item.id" class="cf-row">
          <strong>{{ item.name }}</strong>
          <NuxtLink
            class="lnk"
            :to="{
              path: '/audit',
              query: { team, resource: 'cloudflare_token:' + item.id, action: 'cloudflare.*' },
            }"
            >{{ t('cf.audit') }}</NuxtLink
          >
          <template v-if="confirmId === item.id">
            <p class="cf-warn cf-disconnect-warn" role="alert">
              {{ t('cf.disconnectWarning', { name: item.name }) }}
            </p>
            <UiButton
              type="button"
              size="sm"
              :disabled="action.pending.value"
              @click="remove(item.id)"
              >{{ t('cf.confirm') }}</UiButton
            >
            <UiButton size="sm" type="button" @click="confirmId = ''">{{
              t('common.cancel')
            }}</UiButton>
          </template>
          <UiButton v-else size="sm" type="button" @click="confirmId = item.id">{{
            t('cf.disconnect')
          }}</UiButton>
        </div>
        <form v-if="items.length < 10" class="cf-row" @submit.prevent="save">
          <UiField :label="t('cf.name')" hide-label>
            <input
              class="inp"
              v-model="label"
              :placeholder="t('cf.name')"
              maxlength="64"
              required
            />
          </UiField>
          <UiField :label="t('cf.token')" hide-label>
            <input
              class="inp"
              v-model="token"
              type="password"
              :placeholder="t('cf.token')"
              autocomplete="new-password"
              maxlength="512"
              required
            />
          </UiField>
          <UiButton
            type="submit"
            :disabled="action.pending.value || !token.trim() || !label.trim()"
            >{{ t('cf.add') }}</UiButton
          >
        </form>
        <div class="muted"
          ><a
            class="lnk"
            href="https://dash.cloudflare.com/profile/api-tokens"
            target="_blank"
            rel="noopener noreferrer"
            >{{ t('cf.create') }}</a
          >
          · {{ t('cf.permissions') }}</div
        >
        <p v-if="action.error.value" role="alert" class="cf-warn">{{ action.error.value }}</p>
      </div>
    </template>
  </div>
</template>
<style scoped>
.cf-dns {
  padding: 10px 16px;
  overflow-wrap: anywhere;
}
.cf-body {
  display: grid;
  gap: 10px;
  margin-top: 8px;
}
.cf-row {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.cf-row > .ui-field {
  flex: 1 1 145px;
  min-width: 0;
}
.cf-warn {
  color: var(--warn);
}
.cf-disconnect-warn {
  flex-basis: 100%;
  margin: 0;
}
p {
  margin: 0 0 6px;
}
button.lnk {
  background: none;
  border: 0;
  cursor: pointer;
  padding: 0;
  font: inherit;
}
</style>
