<script setup lang="ts">
/** Rename and delete teams. The plane refuses to delete a team that still has
 *  Workers or containers, so the dialog lists those before asking for the ID. */
import { computed, onMounted, ref } from 'vue'
import ConfirmDeleteDialog from '~/components/ConfirmDeleteDialog.vue'
import UiErrorInline from '~/components/ui/ErrorInline.vue'
import { apiDeleteTeam, apiRenameTeam } from '~/composables/teamsApi'
import { useAction } from '~/composables/useAction'
import {
  consoleApi,
  useCellSelection,
  useTeamSelection,
  type TeamInfo,
} from '~/composables/useConsoleApi'
import { useDirtyGuard } from '~/composables/useDirtyGuard'
import { useI18n } from '~/composables/useI18n'
import type { ConfirmDeleteReference } from '~/utils/confirmDelete'
import {
  CONSOLE_ERROR_CODE_KEYS,
  consoleErrorSummaryKey,
  normalizeConsoleError,
} from '~/utils/consoleError'
import { standalonePath } from '~/utils/standaloneContainers'
import { workerPath } from '~/utils/workerPath'

const emit = defineEmits<{ deleted: [teamId: string] }>()
const { t, plural } = useI18n()
const { teams, error: teamsError, loaded, refresh } = useTeamSelection()
const {
  activeCell,
  cells,
  error: cellsError,
  loaded: cellsLoaded,
  refresh: refreshCells,
} = useCellSelection()
const renameAction = useAction()
const deleteAction = useAction()
onMounted(() => void refresh())

const renameTarget = ref<TeamInfo | null>(null)
const newName = ref('')
const nameError = ref('')
const renameDirty = computed(
  () => renameTarget.value !== null && newName.value !== renameTarget.value.name
)
useDirtyGuard(renameDirty, { contextSensitive: false })
function openRename(team: TeamInfo) {
  renameTarget.value = team
  newName.value = team.name
  nameError.value = ''
  renameAction.error.value = null
}
function closeRename() {
  if (!renameAction.pending.value) renameTarget.value = null
}
async function submitRename() {
  const target = renameTarget.value
  if (!target) return
  const name = newName.value.trim()
  nameError.value = name ? '' : t('teamsSettings.nameRequired')
  if (nameError.value) return
  if (name === target.name) {
    renameTarget.value = null
    return
  }
  const done = await renameAction.run(() => apiRenameTeam(target.teamId, name), {
    success: t('teamsSettings.renamed', { name }),
  })
  if (done === undefined) return
  renameTarget.value = null
  await refresh()
}

const deleteTarget = ref<TeamInfo | null>(null)
/** null while the blockers are being looked up. */
const blockers = ref<ConfirmDeleteReference[] | null>(null)
const blockersError = ref('')
let blockersSeq = 0

async function loadBlockers(teamId: string) {
  const seq = ++blockersSeq
  blockers.value = null
  blockersError.value = ''
  try {
    const teamsNow = await consoleApi<{ teams: TeamInfo[] }>('/api/v1/teams')
    if (!cellsLoaded.value) await refreshCells()
    if (cellsError.value) throw new Error(cellsError.value)
    type Owned = { name: string; teamId: string }
    const query = `teamId=${encodeURIComponent(teamId)}`
    const found = await Promise.all(
      cells.value.map(async ({ cellId }) => {
        const base = `/api/v1/cells/${encodeURIComponent(cellId)}`
        const [{ workers }, { containers }] = await Promise.all([
          consoleApi<{ workers: Owned[] }>(`${base}/workers?${query}`),
          consoleApi<{ containers: Owned[] }>(`${base}/containers?kind=standalone&${query}`),
        ])
        const reference = (kind: string, item: Owned, to: string) => ({
          key: `${cellId}/${kind}/${item.name}`,
          label: item.name,
          detail: cellId,
          // Detail pages open on the selected cell only.
          ...(cellId === activeCell.value ? { to } : {}),
        })
        const owned = (item: Owned) => item.teamId === teamId
        return {
          workers: workers.filter(owned).map((w) => reference('worker', w, workerPath(w))),
          containers: containers
            .filter(owned)
            .map((c) => reference('container', c, standalonePath(c))),
        }
      })
    )
    if (seq !== blockersSeq) return
    const workers = found.flatMap((cell) => cell.workers)
    const total = teamsNow.teams.find((team) => team.teamId === teamId)?.workers ?? 0
    blockers.value = [
      ...(total > workers.length
        ? [{ key: 'workers', label: plural('teamsSettings.workers', total) }]
        : []),
      ...workers,
      ...found.flatMap((cell) => cell.containers),
    ]
  } catch (e) {
    if (seq !== blockersSeq) return
    const info = normalizeConsoleError(e)
    blockersError.value = info ? t(consoleErrorSummaryKey(info)) : t('errorState.generic')
  }
}
function openDelete(team: TeamInfo) {
  deleteAction.error.value = null
  deleteTarget.value = team
  void loadBlockers(team.teamId)
}
function closeDelete() {
  if (deleteAction.pending.value) return
  deleteTarget.value = null
  blockersSeq += 1
}
const deleteError = computed(() => {
  const code = deleteAction.errorDetail.value?.code
  const key = code ? CONSOLE_ERROR_CODE_KEYS[code] : undefined
  return key && deleteAction.error.value ? t(key) : deleteAction.error.value
})
async function submitDelete() {
  const target = deleteTarget.value
  if (!target) return
  const done = await deleteAction.run(() => apiDeleteTeam(target.teamId), {
    success: t('teamsSettings.deleted', { name: target.name }),
  })
  if (done === undefined) {
    // Something was created after the check: show what blocks it now.
    if (deleteAction.errorDetail.value?.code === 'OF_TEAM_NOT_EMPTY')
      await loadBlockers(target.teamId)
    return
  }
  deleteTarget.value = null
  emit('deleted', target.teamId)
  await refresh()
}
</script>

<template>
  <section class="card pnl" data-teams-settings>
    <header class="pnl-h">
      <div>
        <h2 class="pnl-t">{{ t('teamsSettings.title') }}</h2>
        <p class="pnl-sub">{{ t('teamsSettings.subtitle') }}</p>
      </div>
    </header>
    <div class="table-scroll">
      <table class="tbl">
        <thead>
          <tr>
            <th>{{ t('common.name') }}</th>
            <th>{{ t('workers.workers') }}</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          <UiListState
            v-if="teamsError"
            state="error"
            :colspan="3"
            :error="teamsError"
            @retry="refresh"
          />
          <UiSkeletonRows v-else-if="!loaded && !teams.length" :cols="3" />
          <UiListState
            v-else-if="!teams.length"
            state="empty"
            :colspan="3"
            :message="t('teamsSettings.empty')"
          />
          <template v-else>
            <tr v-for="team in teams" :key="team.teamId" :data-team="team.teamId">
              <td>
                <div class="nm">{{ team.name || team.teamId }}</div>
                <div class="sm mono">{{ team.teamId }}</div>
              </td>
              <td class="sm">{{ team.workers ?? 0 }}</td>
              <td>
                <div class="acts">
                  <UiButton
                    size="sm"
                    :aria-label="t('teamsSettings.renameTitle', { name: team.name || team.teamId })"
                    data-team-rename
                    @click="openRename(team)"
                    >{{ t('teamsSettings.rename') }}</UiButton
                  >
                  <UiButton
                    size="sm"
                    class="danger"
                    :aria-label="t('teamsSettings.deleteTitle', { name: team.name || team.teamId })"
                    data-team-delete
                    @click="openDelete(team)"
                    >{{ t('common.delete') }}</UiButton
                  >
                </div>
              </td>
            </tr>
          </template>
        </tbody>
      </table>
    </div>

    <UiDialog
      :open="renameTarget"
      :title="t('teamsSettings.renameTitle', { name: renameTarget?.name ?? '' })"
      width="min(440px, 100%)"
      :static="renameAction.pending.value"
      @close="closeRename"
    >
      <form class="dlg-body" novalidate @submit.prevent="submitRename">
        <UiField
          :label="t('common.name')"
          :hint="t('teamsSettings.renameHint', { id: renameTarget?.teamId ?? '' })"
          :error="nameError"
        >
          <input
            v-model="newName"
            class="inp"
            name="team-name"
            maxlength="191"
            required
            autofocus
            autocomplete="off"
            @input="nameError = ''"
          />
        </UiField>
        <UiErrorInline
          v-if="renameAction.error.value"
          :error="renameAction.errorDetail.value ?? renameAction.error.value"
        />
        <div class="dlg-acts">
          <UiButton
            variant="secondary"
            type="button"
            :disabled="renameAction.pending.value"
            @click="closeRename"
            >{{ t('common.cancel') }}</UiButton
          >
          <UiButton variant="primary" type="submit" :loading="renameAction.pending.value">{{
            t('common.save')
          }}</UiButton>
        </div>
      </form>
    </UiDialog>

    <ConfirmDeleteDialog
      :open="deleteTarget"
      :name="deleteTarget?.teamId ?? ''"
      :title="
        t('teamsSettings.deleteTitle', { name: deleteTarget?.name || deleteTarget?.teamId || '' })
      "
      :body="t('teamsSettings.deleteBody')"
      :confirm-label="t('teamsSettings.delete')"
      :pending="deleteAction.pending.value"
      :error="deleteError"
      :references="blockers"
      :references-title="t('teamsSettings.blockers')"
      :references-error="blockersError"
      :empty-references-label="t('teamsSettings.noBlockers')"
      @close="closeDelete"
      @confirm="submitDelete"
    />
  </section>
</template>

<style scoped>
.table-scroll {
  overflow-x: auto;
}
.nm {
  font-weight: 500;
  overflow-wrap: anywhere;
}
.acts {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}
</style>
