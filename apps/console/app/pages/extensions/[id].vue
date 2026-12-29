<script setup lang="ts">
/** Extension detail. The registry/detail surface arrives with its own issue;
 * this page carries the operator configuration control: an opaque file upload
 * that uses the config row's optimistic revision and never renders the value. */
import { computed, ref } from 'vue'
import { ConsoleApiError, consoleApi, stepUpFetch } from '~/composables/useConsoleApi'
import { useI18n } from '~/composables/useI18n'
import { paramText } from '~/utils/routeParam'

definePageMeta({
  crumbs: (r) => [{ label: 'extensions' }, { label: paramText(r.params.id), dynamic: true }],
})

interface ExtensionConfigMetadata {
  extensionId: string
  key: string
  contentType: string
  sizeBytes: number
  sha256: string
  revision: number
  updatedBy: string
  updatedAt: string
}

const MAX_BYTES = 64 * 1024
const KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/

const { t } = useI18n()
const route = useRoute()
const extensionId = computed(() => paramText(route.params.id))

const configKey = ref('')
const file = ref<File | null>(null)
const inputKey = ref(0)
const busy = ref(false)
const error = ref('')
const note = ref('')

const keyValid = computed(() => KEY_PATTERN.test(configKey.value))
const canUpload = computed(
  () => !busy.value && keyValid.value && file.value !== null && file.value.size <= MAX_BYTES
)

function chooseFile(event: Event) {
  const input = event.target as HTMLInputElement
  file.value = input.files?.[0] ?? null
  error.value = ''
  note.value = ''
  if (file.value && file.value.size > MAX_BYTES) {
    error.value = t('extensionConfig.tooLarge')
  }
}

function configPath(key: string, revision?: number): string {
  const base = `/api/v1/system/extensions/${encodeURIComponent(extensionId.value)}/config/${encodeURIComponent(key)}`
  return revision === undefined ? base : `${base}?revision=${revision}`
}

async function currentRevision(key: string): Promise<number> {
  try {
    const data = await consoleApi<{ config: ExtensionConfigMetadata }>(configPath(key))
    return data.config.revision
  } catch (cause) {
    if (cause instanceof ConsoleApiError && cause.status === 404) return 0
    throw cause
  }
}

async function responseError(res: Response): Promise<Error> {
  try {
    const body = (await res.json()) as { error?: { message?: string; code?: string } }
    if (body.error?.message) {
      return new ConsoleApiError(res.status, body.error.message, body.error.code)
    }
  } catch {
    /* not a JSON error envelope */
  }
  return new Error(t('extensionConfig.failed', { status: res.status }))
}

async function upload() {
  if (!file.value || !canUpload.value) return
  busy.value = true
  error.value = ''
  note.value = ''
  const key = configKey.value
  const selected = file.value
  try {
    const revision = await currentRevision(key)
    const bytes = new Uint8Array(await selected.arrayBuffer())
    const res = await stepUpFetch(configPath(key, revision), {
      method: 'PUT',
      credentials: 'same-origin',
      headers: {
        'content-type': selected.type || 'application/octet-stream',
        'x-openflare-console-request': '1',
      },
      body: bytes,
    })
    if (!res.ok) throw await responseError(res)
    const body = (await res.json()) as { data?: { config?: ExtensionConfigMetadata } }
    const nextRevision = body.data?.config?.revision
    note.value =
      nextRevision === undefined
        ? t('extensionConfig.uploaded')
        : t('extensionConfig.uploadedRevision', { revision: nextRevision })
    file.value = null
    inputKey.value += 1
  } catch (cause) {
    if (cause instanceof ConsoleApiError && cause.status === 409) {
      error.value = t('extensionConfig.conflict')
    } else {
      error.value = cause instanceof Error ? cause.message : String(cause)
    }
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div class="wrap page narrow">
    <header class="page-head">
      <div>
        <h1>{{ extensionId }}</h1>
        <p class="page-sub">{{ t('extensionConfig.subtitle') }}</p>
      </div>
    </header>

    <section class="card panel" aria-labelledby="extension-config-title">
      <h2 id="extension-config-title">{{ t('extensionConfig.title') }}</h2>
      <p class="hint">{{ t('extensionConfig.hint') }}</p>
      <form class="form" @submit.prevent="upload">
        <label class="field">
          <span>{{ t('extensionConfig.key') }}</span>
          <input
            v-model="configKey"
            type="text"
            name="extension-config-key"
            required
            maxlength="128"
            autocomplete="off"
            :aria-invalid="configKey !== '' && !keyValid"
            :aria-label="t('extensionConfig.keyAria')"
          />
        </label>
        <label class="field">
          <span>{{ t('extensionConfig.file') }}</span>
          <input
            :key="inputKey"
            type="file"
            name="extension-config-file"
            required
            :aria-label="t('extensionConfig.fileAria')"
            @change="chooseFile"
          />
        </label>
        <p v-if="file" class="hint" data-test="extension-config-file-summary">
          {{ t('extensionConfig.fileSummary', { name: file.name, size: file.size }) }}
        </p>
        <p v-if="error" role="alert" class="error-text" data-test="extension-config-error">
          {{ error }}
        </p>
        <p v-else-if="note" role="status" class="ok-text" data-test="extension-config-note">
          {{ note }}
        </p>
        <div class="actions">
          <UiButton
            type="submit"
            variant="primary"
            :loading="busy"
            :disabled="!canUpload"
            data-test="extension-config-upload"
          >
            {{ t('extensionConfig.upload') }}
          </UiButton>
        </div>
      </form>
    </section>
  </div>
</template>

<style scoped>
/* Same page title as the other console pages (e.g. Workers). */
.page-head h1 {
  margin: 0;
  font-size: 26px;
  font-weight: 600;
  letter-spacing: -0.03em;
}
.page-sub {
  margin: 6px 0 0;
  color: var(--t3);
  font-size: 13.5px;
}
.narrow {
  max-width: 760px;
}

.panel {
  padding: 18px;
}

.form {
  display: grid;
  gap: 14px;
}

.field {
  display: grid;
  gap: 6px;
}

.field span {
  font-size: 13px;
  font-weight: 600;
}

.field input[type='text'] {
  border: 1px solid var(--b1);
  border-radius: 8px;
  background: var(--bg);
  color: var(--t1);
  padding: 8px 10px;
}

.field input[aria-invalid='true'] {
  border-color: var(--err);
}

.hint {
  color: var(--t3);
  font-size: 13px;
}

.error-text {
  color: var(--err);
  font-size: 13px;
}

.ok-text {
  color: var(--ok);
  font-size: 13px;
}

.actions {
  display: flex;
  justify-content: flex-end;
}
</style>
