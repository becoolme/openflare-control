<script setup lang="ts">
/* Confirm and run removal of a forge connection or a GitHub App installation.
 * The plane soft-deletes the row and refuses (409) while a repository binding
 * still uses it, so the dialog blocks a known-bound provider up front and
 * shows the server's in-use message if the count was stale. */
import {
  consoleApi,
  type GitRepositoryBindingInfo,
  apiDeleteGitConnection,
  apiDeleteGitInstallation,
} from '~/composables/useConsoleApi'
import { useI18n } from '~/composables/useI18n'
import { useAction } from '~/composables/useAction'

export interface GitProviderRemoveTarget {
  kind: 'connection' | 'installation'
  id: string
  name: string
  bindings?: number | null
}

const props = defineProps<{ target: GitProviderRemoveTarget | null }>()
const emit = defineEmits<{ close: []; removed: [target: GitProviderRemoveTarget] }>()

const { t } = useI18n()
const action = useAction()
const error = ref<string | null>(null)

watch(
  () => props.target,
  () => {
    error.value = null
  }
)

const bound = computed(() => {
  const count = props.target?.bindings
  return typeof count === 'number' && count > 0 ? count : 0
})

function close() {
  if (!action.pending.value) emit('close')
}

// Counts remain authoritative when the operator cannot list every Worker.
const workers = ref<string[]>([])
const loadingWorkers = ref(false)
const workersError = ref<'failed' | 'partial' | null>(null)
watch(
  () => props.target,
  async (target, _, onCleanup) => {
    let active = true
    onCleanup(() => {
      active = false
    })
    workers.value = []
    workersError.value = null
    loadingWorkers.value = Boolean(target?.bindings)
    if (!target || !target.bindings) return
    let failed = false
    const result = await consoleApi<{ cells: { cellId: string }[] }>('/api/v1/cells').catch(
      () => null
    )
    if (!active) return
    if (!result) {
      workersError.value = 'failed'
      loadingWorkers.value = false
      return
    }
    for (const cell of result.cells ?? []) {
      if (!active) return
      if (workers.value.length >= target.bindings) break
      let before: string | null = null
      const seenCursors = new Set<string>()
      for (;;) {
        const params = new URLSearchParams()
        if (target.kind === 'installation') params.set('installationId', target.id)
        else params.set('connectionId', target.id)
        if (before) params.set('before', before)
        const list = await consoleApi<{
          bindings: GitRepositoryBindingInfo[]
          nextCursor?: string | null
        }>(
          `/api/v1/cells/${encodeURIComponent(cell.cellId)}/git-deploy/bindings?${params.toString()}`
        ).catch(() => null)
        if (!active) return
        if (!list) {
          failed = true
          break
        }
        for (const binding of list.bindings ?? []) {
          const id = target.kind === 'installation' ? binding.installationId : binding.connectionId
          if (id === target.id && binding.workerName)
            workers.value.push(`${binding.cellId} / ${binding.teamId} / ${binding.workerName}`)
        }
        const next = list.nextCursor ?? null
        if (!next) break
        if (seenCursors.has(next)) {
          failed = true
          break
        }
        seenCursors.add(next)
        before = next
      }
    }
    if (!active) return
    loadingWorkers.value = false
    if (failed && workers.value.length < target.bindings)
      workersError.value = workers.value.length ? 'partial' : 'failed'
  },
  { immediate: true }
)

async function confirmRemove() {
  const target = props.target
  if (!target || bound.value > 0 || action.pending.value) return
  error.value = null
  const done = await action.run(
    async (): Promise<true> => {
      if (target.kind === 'connection') await apiDeleteGitConnection(target.id)
      else await apiDeleteGitInstallation(target.id)
      return true
    },
    { success: t('gitProviders.removed', { name: target.name }) }
  )
  if (done !== undefined) emit('removed', target)
  else error.value = action.errorDetail.value?.message ?? action.error.value
}
</script>

<template>
  <UiDialog
    :open="target !== null"
    :label="t('gitProviders.removeDialogLabel')"
    width="460px"
    alert
    :static="action.pending.value"
    @close="close"
  >
    <template #title>
      {{
        target?.kind === 'installation'
          ? t('gitProviders.removeInstallationTitle', { name: target?.name ?? '' })
          : t('gitProviders.removeConnectionTitle', { name: target?.name ?? '' })
      }}
    </template>
    <div class="dlg-body">
      <p v-if="bound > 0" class="muted" style="font-size: 13px; margin: 0" role="alert">
        {{
          t(bound === 1 ? 'gitProviders.removeBlockedOne' : 'gitProviders.removeBlockedMany', {
            count: bound,
          })
        }}
      </p>
      <p v-else class="muted" style="font-size: 13px; margin: 0">
        {{ t('gitProviders.removeBody') }}
      </p>
      <ul v-if="workers.length"
        ><li v-for="worker in workers" :key="worker">{{ worker }}</li></ul
      >
      <UiSkeleton v-if="loadingWorkers" :lines="1" />
      <p
        v-if="workersError"
        role="alert"
        data-test="git-provider-bindings-error"
        style="color: var(--err); font-size: 12.5px; margin: 0"
      >
        {{
          t(
            workersError === 'partial'
              ? 'gitProviders.removeBindingsPartial'
              : 'gitProviders.removeBindingsFailed'
          )
        }}
      </p>
      <span
        v-if="error"
        role="alert"
        data-test="git-provider-remove-error"
        style="color: var(--err); font-size: 12.5px"
        >{{ error }}</span
      >
      <UiDialogActions>
        <UiButton variant="secondary" :disabled="action.pending.value" @click="close">{{
          t('common.cancel')
        }}</UiButton>
        <UiButton
          variant="danger"
          data-test="git-provider-remove-confirm"
          :disabled="action.pending.value || bound > 0"
          @click="confirmRemove"
          >{{ action.pending.value ? t('common.deleting') : t('common.delete') }}</UiButton
        >
      </UiDialogActions>
    </div>
  </UiDialog>
</template>
