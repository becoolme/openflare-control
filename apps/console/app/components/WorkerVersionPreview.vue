<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { VersionPreviewInfo } from '~/composables/useConsoleApi'
import { useI18n } from '~/composables/useI18n'
/** Saved-version preview dialog: creates (or returns) one preview Worker for
 *  the selected version, then copies its share link or revokes it. */
const props = defineProps<{
  cell: string
  team: string
  worker: string
  versionId: string | null
}>()
const emit = defineEmits<{ close: [] }>()
const { t } = useI18n()
const { copy } = useCopy()
const base = computed(
  () =>
    '/api/v1/cells/' +
    encodeURIComponent(props.cell) +
    '/teams/' +
    encodeURIComponent(props.team) +
    '/workers/' +
    encodeURIComponent(props.worker)
)
const preview = ref<VersionPreviewInfo | null>(null)
const pending = ref(false)
const error = ref('')
const confirmDelete = ref(false)
const copied = ref(false)
let createSeq = 0

async function create() {
  const version = props.versionId
  if (!version) return
  const seq = ++createSeq
  preview.value = null
  error.value = ''
  copied.value = false
  confirmDelete.value = false
  pending.value = true
  try {
    const res = await consoleApi<{ preview: VersionPreviewInfo }>(
      base.value + '/versions/' + encodeURIComponent(version) + '/preview',
      { method: 'POST', body: {} }
    )
    if (seq !== createSeq || props.versionId !== version) return
    preview.value = res.preview
  } catch (e) {
    if (seq !== createSeq || props.versionId !== version) return
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    if (seq === createSeq) pending.value = false
  }
}

async function share() {
  const current = preview.value
  if (!current || pending.value) return
  pending.value = true
  error.value = ''
  try {
    const res = await consoleApi<{ preview: VersionPreviewInfo; accessUrl: string | null }>(
      base.value + '/version-previews/' + encodeURIComponent(current.previewId) + '/link',
      { method: 'POST', body: {} }
    )
    preview.value = res.preview
    if (res.accessUrl) {
      await copy(res.accessUrl)
      copied.value = true
    }
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    pending.value = false
  }
}

async function remove() {
  const current = preview.value
  if (!current || pending.value) return
  if (!confirmDelete.value) {
    confirmDelete.value = true
    return
  }
  pending.value = true
  error.value = ''
  try {
    await consoleApi(base.value + '/version-previews/' + encodeURIComponent(current.previewId), {
      method: 'DELETE',
      body: {},
    })
    preview.value = null
    emit('close')
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    pending.value = false
  }
}

watch(
  () => props.versionId,
  (version) => {
    if (version) void create()
    else {
      createSeq++
      preview.value = null
      error.value = ''
      pending.value = false
    }
  },
  { immediate: true }
)
</script>

<template>
  <UiDialog
    :open="Boolean(versionId)"
    :title="t('versionPreview.title', { version: versionId ?? '' })"
    width="min(560px, 100%)"
    @close="emit('close')"
  >
    <div class="dlg-body">
      <p class="sm muted" style="margin: 0">{{ t('versionPreview.note') }}</p>
      <p v-if="pending && !preview" class="sm" data-version-preview-loading>
        {{ t('versionPreview.creating') }}
      </p>
      <p v-if="error" role="alert" style="margin: 0; color: var(--err)" data-version-preview-error>
        {{ error }}
      </p>
      <template v-if="preview">
        <div class="kv-line">
          <span class="muted">{{ t('versionPreview.url') }}</span>
          <span class="mono" data-version-preview-url>{{ preview.url }}</span>
        </div>
        <div class="kv-line">
          <span class="muted">{{ t('versionPreview.status') }}</span>
          <span data-version-preview-status>{{ preview.status }}</span>
        </div>
        <p v-if="copied" class="sm" role="status" data-version-preview-copied>
          {{ t('versionPreview.linkCopied') }}
        </p>
        <div class="dlg-acts">
          <UiButton variant="secondary" :disabled="pending" @click="emit('close')">
            {{ t('common.close') }}
          </UiButton>
          <UiButton
            v-if="preview.status === 'ACTIVE'"
            variant="secondary"
            :disabled="pending"
            data-version-preview-delete
            @click="remove"
          >
            {{ confirmDelete ? t('versionPreview.confirmDelete') : t('versionPreview.delete') }}
          </UiButton>
          <UiButton
            v-if="preview.status === 'ACTIVE'"
            variant="primary"
            :disabled="pending"
            data-version-preview-copy
            @click="share"
          >
            {{ t('versionPreview.copyLink') }}
          </UiButton>
        </div>
      </template>
      <div v-else-if="!pending" class="dlg-acts">
        <UiButton variant="secondary" @click="emit('close')">{{ t('common.close') }}</UiButton>
      </div>
    </div>
  </UiDialog>
</template>
