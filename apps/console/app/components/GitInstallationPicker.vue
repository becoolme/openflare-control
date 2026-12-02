<script setup lang="ts">
import { ref, computed } from 'vue'
import type { GitInstallationInfo } from '~/composables/useConsoleApi'

type Choice = Pick<
  GitInstallationInfo,
  'installationId' | 'appId' | 'accountLogin' | 'accountType' | 'status'
>
const props = defineProps<{ registered: GitInstallationInfo[] }>()
const emit = defineEmits<{ select: [installation: Choice] }>()
const entries = ref<Choice[]>([])
const available = computed(() =>
  entries.value.filter((i) => !props.registered.some((r) => r.installationId === i.installationId))
)
const selected = ref('')
const next = ref<number | null>(1)
const loaded = ref(false)
const loading = ref(false)
const error = ref('')
async function discover() {
  if (next.value === null || loading.value) return
  loading.value = true
  error.value = ''
  try {
    const result = await consoleApi<{ installations: Choice[]; nextPage: number | null }>(
      '/api/v1/git-deploy/available-installations?page=' + next.value
    )
    entries.value = [
      ...new Map(
        [...entries.value, ...result.installations].map((i) => [i.installationId, i])
      ).values(),
    ]
    next.value = result.nextPage
    loaded.value = true
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    loading.value = false
  }
}
function pick() {
  const row = available.value.find((i) => i.installationId === selected.value)
  if (row) emit('select', row)
}
</script>
<template>
  <div>
    <UiButton v-if="next" size="sm" :disabled="loading" @click="discover">{{
      loading ? 'Loading…' : loaded ? 'More installations' : 'Find installations'
    }}</UiButton>
    <label v-if="available.length"
      >GitHub account
      <select v-model="selected" aria-label="GitHub account" @change="pick"
        ><option value="" disabled>Select account</option
        ><option v-for="i in available" :key="i.installationId" :value="i.installationId"
          >{{ i.accountLogin }} · {{ i.installationId }}</option
        ></select
      >
    </label>
    <span v-else-if="loaded && !next">No new installations</span>
    <span v-if="error" role="alert">{{ error }}</span>
  </div>
</template>
