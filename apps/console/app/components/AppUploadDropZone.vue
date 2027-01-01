<script setup lang="ts">
/**
 * Drop zone and file pickers for a local build context. It only collects
 * input: the parent owns packing, upload and the decision shown to the user.
 * A folder drop is traversed through the file-system entry API; the folder
 * picker is the portable fallback, and an archive always works.
 */
import type { BuildContextFileInput, DataTransferItemLike } from '~/utils/buildContext'
import { pickerBuildContextInputs } from '~/utils/appUpload'
import { useI18n } from '~/composables/useI18n'

const { t } = useI18n()

const props = withDefaults(
  defineProps<{
    disabled?: boolean
    /** Short form for the New app source card. */
    compact?: boolean
  }>(),
  { disabled: false, compact: false }
)
const emit = defineEmits<{
  items: [items: DataTransferItemLike[]]
  files: [files: BuildContextFileInput[]]
}>()

const folderPicker = ref<HTMLInputElement | null>(null)
const archivePicker = ref<HTMLInputElement | null>(null)

function chooseFolder() {
  if (props.disabled) return
  folderPicker.value?.click()
}

function chooseArchive() {
  if (props.disabled) return
  archivePicker.value?.click()
}

function onFolderPicked(event: Event) {
  const input = event.target as HTMLInputElement
  const files = input.files
  if (files?.length) emit('files', pickerBuildContextInputs(files))
  input.value = ''
}

function onArchivePicked(event: Event) {
  const input = event.target as HTMLInputElement
  const files = input.files
  if (files?.length) emit('files', pickerBuildContextInputs(files))
  input.value = ''
}

function onDrop(event: DragEvent) {
  if (props.disabled) return
  const transfer = event.dataTransfer
  if (!transfer) return
  const items = transfer.items ? Array.from(transfer.items) : []
  if (items.length) {
    emit('items', items as unknown as DataTransferItemLike[])
    return
  }
  if (transfer.files?.length) emit('files', pickerBuildContextInputs(transfer.files))
}
</script>

<template>
  <div
    class="audz"
    :class="{ 'audz-off': disabled, 'audz-compact': compact }"
    data-upload-drop
    role="group"
    :aria-label="compact ? t('appUploadDropZone.ariaCompact') : t('appUploadDropZone.aria')"
    @dragover.prevent
    @dragenter.prevent
    @drop.prevent="onDrop"
  >
    <UiIcon name="upload" :size="compact ? 15 : 20" />
    <div class="audz-copy">
      <span style="font-weight: 600">{{
        compact ? t('appUploadDropZone.titleCompact') : t('appUploadDropZone.title')
      }}</span>
      <span class="muted" style="font-size: 12.5px">
        {{ t('appUploadDropZone.body') }}
      </span>
    </div>
    <div class="audz-acts">
      <UiButton
        variant="secondary"
        size="sm"
        type="button"
        :disabled="disabled"
        data-upload-pick-folder
        @click.stop="chooseFolder"
      >
        <UiIcon name="folder" :size="12" />{{ t('appUploadDropZone.chooseFolder') }}
      </UiButton>
      <UiButton
        variant="secondary"
        size="sm"
        type="button"
        :disabled="disabled"
        data-upload-pick-archive
        @click.stop="chooseArchive"
      >
        <UiIcon name="file" :size="12" />{{ t('appUploadDropZone.chooseArchive') }}
      </UiButton>
    </div>
    <input
      ref="folderPicker"
      class="audz-input"
      type="file"
      webkitdirectory
      multiple
      tabindex="-1"
      aria-hidden="true"
      data-upload-folder-input
      @change="onFolderPicked"
    />
    <input
      ref="archivePicker"
      class="audz-input"
      type="file"
      multiple
      accept=".zip,.tar.gz,.tgz"
      tabindex="-1"
      aria-hidden="true"
      data-upload-archive-input
      @change="onArchivePicked"
    />
    <p v-if="disabled" class="csf-hint" data-upload-off>
      {{ t('appUploadDropZone.disabled') }}
    </p>
  </div>
</template>

<style scoped>
.audz {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  padding: 22px 18px;
  text-align: center;
  border: 1px dashed var(--b1);
  border-radius: 8px;
  background: var(--s2);
}
.audz-copy {
  display: flex;
  flex-direction: column;
  gap: 3px;
  max-width: 520px;
}
.audz-acts {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 8px;
}
.audz-compact {
  padding: 14px;
}
/* Dim only the icon and title when uploads are off: the explanatory copy and
   the disabled hint stay at full contrast so they remain readable. */
.audz-off > :deep(svg),
.audz-off .audz-copy > span:first-child {
  opacity: 0.6;
}
.audz-input {
  display: none;
}
</style>
