<script setup lang="ts">
/**
 * UiToggle — an on/off switch backed by a real checkbox (`role="switch"`), so
 * it is labelled, focusable and form-friendly. Attributes (id, aria-*, name)
 * land on the checkbox; inside a UiField the field wires them up.
 *
 *   <UiField :label="t('x.enabled')" layout="row"><UiToggle v-model="on" /></UiField>
 *   <UiToggle v-model="on">{{ t('x.inline') }}</UiToggle>
 */
import UiSwitch from './Switch.vue'

defineOptions({ inheritAttrs: false })
const model = defineModel<boolean>({ default: false })
defineProps<{ disabled?: boolean }>()
</script>

<template>
  <label class="ui-toggle" :class="{ 'is-disabled': disabled }"
    ><input
      v-bind="$attrs"
      v-model="model"
      class="sr-only"
      type="checkbox"
      role="switch"
      :disabled="disabled" /><UiSwitch :checked="model" aria-hidden="true" /><span
      v-if="$slots.default"
      class="ui-toggle-text"
      ><slot /></span
  ></label>
</template>
