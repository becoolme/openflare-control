<script setup lang="ts">
/** "About" for the installation: the stable installation id, when it was
 *  minted and the running release, with a copy button for support bundles
 *  and extension configuration. Owner/admin only — the plane refuses lesser
 *  principals, so the section stays hidden for them. */
import { useCopy } from '~/composables/useCopy'
import { useI18n } from '~/composables/useI18n'

/** Stable installation identity; owner/admin only. `version` is null in
 *  source-tree development where no release is injected. */
interface InstallationInfo {
  id: string
  createdAt: string | null
  version: string | null
}

const { t, locale } = useI18n()
const auth = useConsoleAuth()
const admin = computed(
  () => auth.legacyBasicAuth.value === true || auth.principal.value?.kind === 'admin'
)
const { copy } = useCopy()
const fmt = (iso: string | null) => (iso ? new Date(iso).toLocaleString(locale.value) : '—')
const info = ref<InstallationInfo | null>(null)
const loaded = ref(false)
const error = ref('')

async function load() {
  error.value = ''
  try {
    info.value = await consoleApi<InstallationInfo>('/api/v1/system/installation')
    loaded.value = true
  } catch (e) {
    loaded.value = false
    error.value = e instanceof Error ? e.message : String(e)
  }
}
watch(
  admin,
  (enabled) => {
    if (enabled) void load()
  },
  { immediate: true }
)
</script>

<template>
  <section v-if="admin" class="card pnl" data-test="installation-about">
    <header class="pnl-h"
      ><h3 class="pnl-t">{{ t('installation.title') }}</h3
      ><span class="pnl-sub">{{ t('installation.subtitle') }}</span></header
    >
    <p v-if="error" class="pnl-note" role="alert" style="color: var(--err)"
      >{{ error }}
      <UiButton size="sm" style="margin-left: 10px" @click="load">{{
        t('common.retry')
      }}</UiButton></p
    >
    <UiSkeleton v-if="!loaded && !error" :lines="2" />
    <dl v-else-if="loaded && info" class="installation-about-grid">
      <div>
        <dt class="muted">{{ t('installation.id') }}</dt>
        <dd>
          <span class="mono" data-test="installation-id">{{ info.id }}</span>
          <UiButton
            size="sm"
            variant="secondary"
            data-test="installation-id-copy"
            :aria-label="t('installation.copyId')"
            :title="t('installation.copyId')"
            @click="copy(info.id)"
          >
            <UiIcon name="copy" />{{ t('installation.copyId') }}
          </UiButton>
        </dd>
      </div>
      <div>
        <dt class="muted">{{ t('installation.createdAt') }}</dt>
        <dd>{{ fmt(info.createdAt) }}</dd>
      </div>
      <div>
        <dt class="muted">{{ t('installation.version') }}</dt>
        <dd class="mono">{{ info.version ?? '—' }}</dd>
      </div>
    </dl>
  </section>
</template>

<style scoped>
.installation-about-grid {
  display: flex;
  flex-wrap: wrap;
  gap: 14px 32px;
  margin: 0;
}
.installation-about-grid dt {
  font-size: 12px;
  margin-bottom: 4px;
}
.installation-about-grid dd {
  margin: 0;
  display: flex;
  align-items: center;
  gap: 10px;
}
</style>
