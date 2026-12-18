<script setup lang="ts">
import { answerDirtyDiscard, dirtyGuardConfirmOpen } from '~/composables/useDirtyGuard'
import { useI18n } from '~/composables/useI18n'

const { t } = useI18n()
</script>

<template>
  <UiDialog
    :open="dirtyGuardConfirmOpen"
    :title="t('common.discardUnsavedTitle')"
    width="420px"
    alert
    top
    @close="answerDirtyDiscard(false)"
  >
    <div class="dlg-body">
      <p class="muted" style="font-size: 13px; margin: 0">{{ t('dirtyGuard.discardChanges') }}</p>
      <div class="dlg-acts">
        <UiButton variant="secondary" @click="answerDirtyDiscard(false)">{{
          t('common.cancel')
        }}</UiButton>
        <UiButton
          variant="primary"
          style="background: var(--err)"
          @click="answerDirtyDiscard(true)"
          >{{ t('common.discard') }}</UiButton
        >
      </div>
    </div>
  </UiDialog>
</template>
