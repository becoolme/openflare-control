<script setup lang="ts">
/** Resource permission picker shared by API keys and extension credentials.
 *  `picks` is a reactive map owned by the form, edited in place. */
import I18nText from '~/components/I18nText.vue'
import { useI18n } from '~/composables/useI18n'
import { API_KEY_RESOURCES, type ApiKeyScopePicks } from '~/utils/apiKeyScopes'

withDefaults(defineProps<{ picks: ApiKeyScopePicks; error?: string; idPrefix?: string }>(), {
  error: '',
  idPrefix: 'api-key',
})
const fullAccess = defineModel<boolean>('fullAccess', { required: true })
const emit = defineEmits<{ change: [] }>()
const { t } = useI18n()
const first = API_KEY_RESOURCES[0]
</script>

<template>
  <div class="scope-picker">
    <label class="chk-inline">
      <input v-model="fullAccess" type="checkbox" @change="emit('change')" />
      <span>
        <I18nText keypath="adminApiKeys.fullAccess">
          <template #star><span class="mono">*</span></template>
        </I18nText>
      </span>
    </label>
    <table v-if="!fullAccess" class="tbl key-scopes">
      <thead>
        <tr
          ><th>{{ t('adminApiKeys.resource') }}</th
          ><th>{{ t('adminApiKeys.permission') }}</th></tr
        >
      </thead>
      <tbody>
        <tr v-for="r in API_KEY_RESOURCES" :key="r">
          <td class="sm mono">{{ r }}</td>
          <td>
            <UiSelect
              :id="r === first ? `${idPrefix}-permission-first` : undefined"
              v-model="picks[r]"
              :aria-label="t('adminApiKeys.permissionAria', { resource: r })"
              :aria-invalid="r === first && error ? 'true' : undefined"
              :aria-describedby="r === first && error ? `${idPrefix}-scopes-error` : undefined"
              style="width: min(180px, 36vw)"
              @change="emit('change')"
            >
              <option :value="undefined">{{ t('adminApiKeys.permission.none') }}</option>
              <option value="read">{{ t('adminApiKeys.permission.read') }}</option>
              <option value="write">{{ t('adminApiKeys.permission.write') }}</option>
              <option value="both">{{ t('adminApiKeys.permission.both') }}</option>
            </UiSelect>
          </td>
        </tr>
      </tbody>
    </table>
    <p v-if="error" :id="`${idPrefix}-scopes-error`" role="alert" class="key-field-error">
      {{ error }}
    </p>
  </div>
</template>

<style scoped>
.scope-picker {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 10px;
}
.key-scopes {
  min-width: 0;
}
.key-scopes td {
  overflow-wrap: anywhere;
}
.key-field-error {
  margin: 0;
  color: var(--err);
  font-size: 12.5px;
}
</style>
