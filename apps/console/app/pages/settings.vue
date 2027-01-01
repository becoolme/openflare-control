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
    <UiPageHeader
      :eyebrow="t('settings.eyebrow')"
      :title="t('settings.title')"
      :subtitle="t(`settings.tabDescription.${activeTab}`)"
    />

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
