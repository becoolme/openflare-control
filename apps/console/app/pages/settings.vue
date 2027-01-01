<script setup lang="ts">
import { ref } from 'vue'
import { useI18n } from '~/composables/useI18n'
import { settingsTabFromLocation, type SettingsTab } from '~/utils/nav'


definePageMeta({
  nav: 'Settings',
  crumbs: () => [{ label: 'settings' }],
})

const { t } = useI18n()
const route = useRoute()
/** Bumped to reload the session list after a password change ends sessions. */
const sessionsKey = ref(0)

const deletedTeam = ref<string>()

const TAB_ORDER: readonly SettingsTab[] = ['account', 'team', 'platform', 'integrations']

const activeTab = computed<SettingsTab>(() =>
  settingsTabFromLocation(route.query, route.hash)
)

function tabTo(tab: SettingsTab) {
  return {
    path: '/settings',
    query: { tab },
    hash: '',
  }
}
</script>

<template>
  <div class="wrap pg-settings" style="display: flex; flex-direction: column; gap: 20px">
    <div style="display: flex; align-items: flex-end; justify-content: space-between; gap: 16px">
      <div>
        <div class="gl" style="margin-bottom: 6px">{{ t('settings.eyebrow') }}</div>
        <h1 style="margin: 0; font-size: 26px; font-weight: 600; letter-spacing: -0.03em">{{
          t('settings.title')
        }}</h1>
        <p class="muted" style="margin: 6px 0 0; font-size: 13.5px">
          {{ t(`settings.tabDescription.${activeTab}`) }}
        </p>
      </div>
    </div>

    <UiTabs role="navigation" :aria-label="t('settings.tabsAria')">
      <UiTab
        v-for="tab in TAB_ORDER"
        :key="tab"
        :to="tabTo(tab)"
        :active="activeTab === tab"
        :aria-current="activeTab === tab ? 'page' : undefined"
        :data-settings-tab="tab"
      >
        {{ t(`settings.tab.${tab}`) }}
      </UiTab>
    </UiTabs>

    <div
      v-if="activeTab === 'account'"
      data-settings-section="account"
      style="display: flex; flex-direction: column; gap: 20px"
    >
      <SecurityProfile @password-changed="sessionsKey++" />
      <SecurityTwoFactor />
      <SecuritySessions :key="sessionsKey" />
    </div>
    <div
      v-else-if="activeTab === 'team'"
      data-settings-section="team"
      style="display: flex; flex-direction: column; gap: 20px"
    >
      <TeamsSettings @deleted="deletedTeam = $event" />
      <TeamMembers open :deleted-team="deletedTeam" />
    </div>
    <div
      v-else-if="activeTab === 'platform'"
      data-settings-section="platform"
      style="display: flex; flex-direction: column; gap: 20px"
    >
      <SettingsPlatform />
      <SecurityStepUp />
      <SecurityMemberKeyPolicy />
      <RuntimeSettings />
    </div>
    <div
      v-else
      data-settings-section="integrations"
      style="display: flex; flex-direction: column; gap: 20px"
    >
      <SettingsIntegrations />
    </div>
  </div>
</template>
