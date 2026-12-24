<script setup lang="ts">
/** Shared irreversible-delete confirmation: consequence copy, optional
 *  reference check, and typing the resource name before the danger button
 *  activates. The plane remains the enforcement point; this dialog makes the
 *  operator stop and understand the same outcome everywhere. */
import { computed, ref, watch } from 'vue'
import I18nText from '~/components/I18nText.vue'
import UiButton from '~/components/ui/Button.vue'
import UiDialog from '~/components/ui/Dialog.vue'
import { useI18n } from '~/composables/useI18n'
import type { ConfirmDeleteReference } from '~/utils/confirmDelete'

const props = withDefaults(
  defineProps<{
    open: unknown
    /** Exact resource name the operator must type. */
    name: string
    title: string
    /** What is lost and whether the operation can be undone. */
    body: string
    confirmLabel?: string
    deletingLabel?: string
    pending?: boolean
    error?: string | null
    /** undefined: no reference check; null: check in flight; array: answer. */
    references?: ConfirmDeleteReference[] | null
    referencesTitle?: string
    referencesError?: string
    /** Most plane deletes refuse referenced resources, so references block. */
    blockReferences?: boolean
    emptyReferencesLabel?: string
    /** Escape hatch for deletes whose confirmation cannot be only the name. */
    requireName?: boolean
    /** More specific accessible name for the confirmation input. */
    inputAriaLabel?: string
    /** Additional caller-specific guard (for example a missing etag). */
    confirmDisabled?: boolean
    width?: string
  }>(),
  {
    confirmLabel: undefined,
    deletingLabel: undefined,
    pending: false,
    error: null,
    references: undefined,
    referencesTitle: undefined,
    referencesError: '',
    blockReferences: true,
    emptyReferencesLabel: undefined,
    requireName: true,
    inputAriaLabel: undefined,
    confirmDisabled: false,
    width: '440px',
  }
)
const emit = defineEmits<{ close: []; confirm: [] }>()
const { t } = useI18n()

const typed = ref('')
/** The mutation error a page passes in is shared with every other operation
 *  on that page, so a value already set when the dialog opens is stale and
 *  stays hidden. useAction clears the error at the start of each attempt, so
 *  a failure of this delete always arrives as a fresh transition while open. */
const errorCurrent = ref(false)
watch(
  () => [Boolean(props.open), props.name] as const,
  ([open]) => {
    if (open) {
      typed.value = ''
      errorCurrent.value = false
    }
  }
)
watch(
  () => props.error,
  (value) => {
    if (value && Boolean(props.open)) errorCurrent.value = true
  }
)

const referencesChecking = computed(() => props.references === null && !props.referencesError)
const referencesUnknown = computed(() => props.references === null && !!props.referencesError)
const referenceCount = computed(() => props.references?.length ?? 0)
/** An empty name must never satisfy the check: callers fall back to '' when
 *  their row state is missing, and typing nothing cannot confirm a delete. */
const nameMatches = computed(
  () => !props.requireName || (props.name.length > 0 && typed.value === props.name)
)
const canConfirm = computed(
  () =>
    nameMatches.value &&
    !props.pending &&
    !props.confirmDisabled &&
    !referencesChecking.value &&
    !(props.blockReferences && referenceCount.value > 0)
)
const buttonLabel = computed(() =>
  props.pending
    ? (props.deletingLabel ?? t('common.deleting'))
    : (props.confirmLabel ?? t('common.delete'))
)

function close() {
  if (!props.pending) emit('close')
}
function submit() {
  if (canConfirm.value) emit('confirm')
}
</script>

<template>
  <UiDialog :open="open" :label="title" :width="width" alert :static="pending" @close="close">
    <template #title>{{ title }}</template>
    <form class="dlg-body confirm-delete" @submit.prevent="submit">
      <p class="muted confirm-delete-body">{{ body }}</p>
      <slot />

      <section
        v-if="references !== undefined"
        class="confirm-delete-refs"
        :aria-label="referencesTitle ?? t('confirmDelete.references')"
      >
        <h3 class="confirm-delete-refs-title">{{
          referencesTitle ?? t('confirmDelete.references')
        }}</h3>
        <p v-if="referencesChecking" class="muted" role="status">
          {{ t('confirmDelete.checkingReferences') }}
        </p>
        <p v-else-if="referencesUnknown" class="confirm-delete-warning" role="alert">
          {{ t('confirmDelete.referencesUnknown', { error: referencesError }) }}
        </p>
        <template v-else-if="references && references.length">
          <p class="confirm-delete-warning" :role="blockReferences ? 'alert' : undefined">
            {{
              blockReferences
                ? t('confirmDelete.referencesBlocked')
                : t('confirmDelete.referencesWarn')
            }}
          </p>
          <ul class="confirm-delete-ref-list">
            <li v-for="reference in references" :key="reference.key">
              <NuxtLink v-if="reference.to" :to="reference.to" class="mono">{{
                reference.label
              }}</NuxtLink>
              <span v-else class="mono">{{ reference.label }}</span>
              <span v-if="reference.detail" class="muted"> · {{ reference.detail }}</span>
            </li>
          </ul>
        </template>
        <p v-else class="muted">
          {{ emptyReferencesLabel ?? t('confirmDelete.noReferences') }}
        </p>
      </section>

      <label v-if="requireName" class="confirm-delete-type">
        <span
          ><I18nText keypath="common.typeToConfirm"
            ><template #name
              ><span class="mono">{{ name }}</span></template
            ></I18nText
          ></span
        >
        <input
          v-model="typed"
          class="inp mono"
          autocomplete="off"
          spellcheck="false"
          autofocus
          data-confirm-name
          :disabled="pending || confirmDisabled"
          :aria-label="inputAriaLabel ?? t('common.confirmNameAria', { name })"
        />
      </label>
      <p v-if="error && errorCurrent" class="confirm-delete-error" role="alert">{{ error }}</p>
      <div class="dlg-acts">
        <UiButton variant="secondary" type="button" :disabled="pending" @click="close">{{
          t('common.cancel')
        }}</UiButton>
        <UiButton variant="danger" type="submit" :disabled="!canConfirm" :loading="pending">{{
          buttonLabel
        }}</UiButton>
      </div>
    </form>
  </UiDialog>
</template>

<style scoped>
.confirm-delete-body {
  font-size: 13px;
  margin: 0;
}
.confirm-delete-refs {
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 13px;
}
.confirm-delete-refs-title {
  margin: 0;
  font-size: 12px;
  font-weight: 600;
  color: var(--t2);
  text-transform: uppercase;
  letter-spacing: 0.04em;
}
.confirm-delete-refs p {
  margin: 0;
}
.confirm-delete-warning {
  color: var(--err);
}
.confirm-delete-ref-list {
  margin: 0;
  padding-left: 18px;
  max-height: 180px;
  overflow-y: auto;
}
.confirm-delete-type {
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 13px;
}
.confirm-delete-error {
  margin: 0;
  color: var(--err);
  font-size: 12.5px;
}
</style>
