<script setup lang="ts">
import { ref, computed } from 'vue'
import type { GitInstallationInfo } from '~/composables/useConsoleApi'
import { useI18n } from '~/composables/useI18n'

type Choice = Pick<
  GitInstallationInfo,
  'installationId' | 'appId' | 'accountLogin' | 'accountType' | 'status'
>
const props = defineProps<{ registered: GitInstallationInfo[] }>()
const { t } = useI18n()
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
  <div class="gip control-row">
    <label v-if="available.length" class="control-field"
      >{{ t('gitPicker.githubAccount') }}
      <UiSelect v-model="selected" :aria-label="t('gitPicker.githubAccount')" @change="pick"
        ><option value="" disabled>{{ t('gitPicker.selectAccount') }}</option
        ><option v-for="i in available" :key="i.installationId" :value="i.installationId"
          >{{ i.accountLogin }} · {{ i.installationId }}</option
        ></UiSelect
      >
    </label>
    <span v-else-if="loaded && !next" class="gip-note">{{
      t('gitPicker.noNewInstallations')
    }}</span>
    <UiButton
      v-if="next"
      size="sm"
      style="margin-bottom: 2px"
      :disabled="loading"
      @click="discover"
      >{{
        loading
          ? t('common.loading')
          : loaded
            ? t('gitPicker.moreInstallations')
            : t('gitPicker.findInstallations')
      }}</UiButton
    >
    <span v-if="error" class="gip-err" role="alert">{{ error }}</span>
  </div>
</template>
<style scoped>
.gip-note {
  color: var(--t3);
  font-size: 12.5px;
}
.gip-err {
  color: var(--err);
  font-size: 13px;
}
</style>
