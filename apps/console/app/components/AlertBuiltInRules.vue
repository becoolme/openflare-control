<script setup lang="ts">
/** The plane's always-on alert rules: what each checks, its effective
 *  threshold (platform admins only: the thresholds are runtime settings) and
 *  which platform-wide channels receive its notification event. */
import { useI18n } from '~/composables/useI18n'
import {
  alertRecipients,
  BUILT_IN_ALERT_RULES,
  type AlertSettingKey,
  type BuiltInAlertRule,
  type ChannelLists,
} from '~/utils/alertRules'

defineProps<{ lists: ChannelLists }>()
const { t } = useI18n()
const auth = useConsoleAuth()
const admin = computed(
  () => auth.legacyBasicAuth.value === true || auth.principal.value?.kind === 'admin'
)

interface SettingsGroup {
  id: string
  fields: Array<{ key: string; value?: string | number | boolean }>
}
const settings = ref<Partial<Record<AlertSettingKey, number>> | null>(null)
const settingsLoading = ref(false)
async function loadSettings() {
  settingsLoading.value = true
  try {
    const result = await consoleApi<{ groups: SettingsGroup[] }>('/api/v1/system/settings')
    const group = result.groups.find((g) => g.id === 'alerts')
    settings.value = Object.fromEntries(
      (group?.fields ?? [])
        .filter((f) => typeof f.value === 'number' && Number.isFinite(f.value))
        .map((f) => [f.key, f.value as number])
    )
  } catch {
    // Thresholds are a hint: the table still explains every rule without them.
    settings.value = null
  } finally {
    settingsLoading.value = false
  }
}
watch(
  admin,
  (isAdmin) => {
    if (isAdmin) void loadSettings()
    else settings.value = null
  },
  { immediate: true }
)

const pct = (ratio: number) => `${Number((ratio * 100).toFixed(1))}%`
function threshold(rule: BuiltInAlertRule): string {
  const s = settings.value
  if (!s) return '—'
  if (rule.id === 'cell_silent') {
    const count = s.cellSilentPeriods
    return count === undefined ? '—' : t('alerts.builtIn.missedReports', { count })
  }
  const ratio = rule.ratioKey ? s[rule.ratioKey] : undefined
  if (ratio === undefined || !rule.comparison) return '—'
  const cmp = rule.comparison === 'gt' ? '>' : '<'
  const forMs = rule.forKey ? s[rule.forKey] : undefined
  return forMs === undefined
    ? `${cmp} ${pct(ratio)}`
    : t('alerts.builtIn.ratioFor', {
        cmp,
        ratio: pct(ratio),
        minutes: Number((forMs / 60_000).toFixed(1)),
      })
}
</script>

<template>
  <section class="card" style="padding: 0" data-test="alert-built-in-rules">
    <header class="sec-h">
      <div>
        <h2 class="pnl-t">{{ t('alerts.builtIn.title') }}</h2>
        <p class="muted sm" style="margin: 4px 0 0">
          {{ t('alerts.builtIn.subtitle') }}
          <template v-if="admin">
            <NuxtLink to="/settings?tab=platform" class="csf-link">{{
              t('alerts.builtIn.changeThresholds')
            }}</NuxtLink>
          </template>
          <template v-else>{{ t('alerts.builtIn.thresholdsAdminOnly') }}</template>
        </p>
      </div>
    </header>
    <table class="tbl">
      <thead>
        <tr>
          <th>{{ t('alerts.col.rule') }}</th>
          <th>{{ t('alerts.builtIn.checks') }}</th>
          <th v-if="admin">{{ t('alerts.threshold') }}</th>
          <th>{{ t('alerts.col.notifies') }}</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="rule in BUILT_IN_ALERT_RULES" :key="rule.id" :data-built-in-rule="rule.id">
          <td style="font-weight: 500; min-width: 160px">{{ t(rule.labelKey) }}</td>
          <td class="sm">{{ t(rule.checksKey) }}</td>
          <td v-if="admin" class="sm mono" :aria-busy="settingsLoading" style="white-space: nowrap">
            {{ settingsLoading ? '…' : threshold(rule) }}
          </td>
          <td>
            <AlertRecipients
              v-if="rule.event"
              :recipients="alertRecipients(rule.event, null, lists)"
            />
            <span v-else class="muted sm">{{ t('alerts.builtIn.pageOnly') }}</span>
          </td>
        </tr>
      </tbody>
    </table>
  </section>
</template>

<style scoped>
.sec-h {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 14px 16px;
  border-bottom: 1px solid var(--b1);
}
</style>
