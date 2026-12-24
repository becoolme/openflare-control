<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import I18nText from '~/components/I18nText.vue'
import { useI18n } from '~/composables/useI18n'

const props = withDefaults(
  defineProps<{
    open: boolean
    title: string
    name: string
    confirmLabel: string
    pending?: boolean
    disabled?: boolean
    error?: string | null
  }>(),
  { pending: false, disabled: false, error: null }
)
const emit = defineEmits<{ close: []; confirm: [] }>()
const { t } = useI18n()
const typed = ref('')
const ready = computed(() => !props.disabled && !props.pending && typed.value === props.name)

watch(
  () => props.open,
  (open) => {
    if (!open) typed.value = ''
  }
)
watch(
  () => props.name,
  () => {
    typed.value = ''
  }
)

function close() {
  if (!props.pending) emit('close')
}
function submit() {
  if (ready.value) emit('confirm')
}
</script>

<template>
  <UiDialog :open="open" :title="title" width="440px" alert :static="pending" @close="close">
    <form class="dlg-body" @submit.prevent="submit">
      <slot />
      <p v-if="error" role="alert" style="color: var(--err); font-size: 12.5px; margin: 0">
        {{ error }}
      </p>
      <label class="dlg-field">
        <I18nText keypath="common.typeToConfirm">
          <template #name
            ><span class="mono">{{ name }}</span></template
          >
        </I18nText>
        <input
          v-model="typed"
          class="inp mono"
          :aria-label="t('common.confirmNameAria', { name })"
          autocomplete="off"
          spellcheck="false"
          autofocus
          :disabled="disabled || pending"
          data-confirm-name
        />
      </label>
      <div class="dlg-acts">
        <UiButton variant="secondary" type="button" :disabled="pending" @click="close">{{
          t('common.cancel')
        }}</UiButton>
        <UiButton
          variant="primary"
          type="submit"
          style="background: var(--err)"
          :disabled="!ready"
          >{{ pending ? t('common.deleting') : confirmLabel }}</UiButton
        >
      </div>
    </form>
  </UiDialog>
</template>
