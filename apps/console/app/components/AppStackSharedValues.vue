<script setup lang="ts">
/** Generated values shared between the services of one app stack (for example
 *  a database password the web service also uses), with rotation. Hidden when
 *  the stack has none, which is always the case for imported Compose files. */
import { computed, ref, watch } from 'vue'
import I18nText from '~/components/I18nText.vue'
import OneTimeSecret from '~/components/OneTimeSecret.vue'
import UiErrorInline from '~/components/ui/ErrorInline.vue'
import { useAction } from '~/composables/useAction'
import { consoleApi, useCellSelection } from '~/composables/useConsoleApi'
import { useDirtyGuard } from '~/composables/useDirtyGuard'
import { useI18n } from '~/composables/useI18n'
import type {
  ContainerStackMembership,
  ContainerStackSharedValueRotation,
} from '~/types/generated/plane-openapi.v1'

interface SharedValueUse {
  service: string
  cell: string
  key: string
  kind: 'env' | 'secret'
}
interface SharedValue {
  valueId: string
  sensitive: boolean
  uses: SharedValueUse[]
}

const props = defineProps<{ cell: string; team: string; stackId: string }>()
const emit = defineEmits<{ rotated: [] }>()
const { t, plural } = useI18n()
const action = useAction()
const { cells, error: cellsError, loaded: cellsLoaded, refresh: refreshCells } = useCellSelection()

const values = ref<SharedValue[] | null>(null)
const loadError = ref<unknown>(null)
let loadSeq = 0

async function load() {
  const seq = ++loadSeq
  loadError.value = null
  if (!props.cell || !props.team || !props.stackId) return
  const { stackId } = props
  try {
    // A service can move to another cell and still be redeployed by a rotation,
    // so look for the stack's members on every cell.
    if (!cellsLoaded.value) await refreshCells()
    if (cellsError.value) throw new Error(cellsError.value)
    const team = encodeURIComponent(props.team)
    const members = await Promise.all(
      [...new Set([props.cell, ...cells.value.map(({ cellId }) => cellId)])].map(async (cell) => {
        const { containers } = await consoleApi<{
          containers: { stack?: ContainerStackMembership | null }[]
        }>(`/api/v1/cells/${encodeURIComponent(cell)}/teams/${team}/containers`)
        return containers.map(({ stack }) => ({ cell, stack }))
      })
    )
    if (seq !== loadSeq) return
    const merged = new Map<string, SharedValue>()
    for (const { cell, stack } of members.flat()) {
      if (stack?.id !== stackId) continue
      for (const shared of stack.sharedValues) {
        const entry = merged.get(shared.valueId) ?? {
          valueId: shared.valueId,
          sensitive: shared.sensitive,
          uses: [],
        }
        for (const reference of shared.references)
          entry.uses.push({ service: stack.serviceKey, cell, ...reference })
        merged.set(shared.valueId, entry)
      }
    }
    values.value = [...merged.values()].filter((entry) => entry.uses.length > 0)
  } catch (e) {
    if (seq === loadSeq) loadError.value = e
  }
}

const target = ref<SharedValue | null>(null)
const mode = ref<'generate' | 'custom'>('generate')
const custom = ref('')
const customError = ref('')
const generated = ref<string | null>(null)
useDirtyGuard(
  computed(() => generated.value !== null || (target.value !== null && custom.value !== ''))
)
const targetServices = computed(() => [
  ...new Set((target.value?.uses ?? []).map((use) => use.service)),
])

function valueName(value: SharedValue | null) {
  return value ? [...new Set(value.uses.map((use) => use.key))].join(', ') : ''
}
function openRotate(value: SharedValue) {
  mode.value = 'generate'
  custom.value = ''
  customError.value = ''
  action.error.value = null
  target.value = value
}
function closeRotate() {
  if (action.pending.value) return
  target.value = null
  custom.value = ''
}
async function rotate() {
  const value = target.value
  if (!value) return
  customError.value =
    mode.value === 'custom' && !custom.value ? t('stackValues.customRequired') : ''
  if (customError.value) return
  const done = await action.run(
    () =>
      consoleApi<ContainerStackSharedValueRotation>(
        `/api/v1/cells/${encodeURIComponent(props.cell)}/teams/${encodeURIComponent(props.team)}/container-stacks/${encodeURIComponent(props.stackId)}/shared-values/${encodeURIComponent(value.valueId)}/rotate`,
        {
          method: 'POST',
          body: { confirm: true, ...(mode.value === 'custom' ? { value: custom.value } : {}) },
        }
      ),
    { success: (result) => plural('stackValues.rotated', result.rotated.length) }
  )
  if (done === undefined) return
  target.value = null
  custom.value = ''
  generated.value = done.generated ? (done.value ?? null) : null
  emit('rotated')
  await load()
}

watch(
  () => [props.cell, props.team, props.stackId],
  () => {
    values.value = null
    target.value = null
    void load()
  },
  { immediate: true }
)
</script>

<template>
  <section v-if="loadError || values?.length || generated" class="card pnl" data-stack-values>
    <header class="pnl-h">
      <div>
        <h2 class="pnl-t">{{ t('stackValues.title') }}</h2>
        <p class="pnl-sub">{{ t('stackValues.subtitle') }}</p>
      </div>
    </header>
    <OneTimeSecret
      v-if="generated"
      :title="t('stackValues.copyNow')"
      :values="[{ label: t('stackValues.newValue'), value: generated }]"
      @done="generated = null"
    />
    <UiErrorInline v-if="loadError" :error="loadError" :retry="load" />
    <div v-else class="table-scroll">
      <table class="tbl">
        <thead>
          <tr>
            <th>{{ t('stackValues.value') }}</th>
            <th>{{ t('stackValues.usedBy') }}</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="value in values ?? []" :key="value.valueId" :data-stack-value="value.valueId">
            <td class="mono wrap-any">{{ valueName(value) }}</td>
            <td>
              <div
                v-for="use in value.uses"
                :key="`${use.service}/${use.kind}/${use.key}`"
                class="sm"
              >
                {{ use.service }} · <span class="mono wrap-any">{{ use.key }}</span>
                <span v-if="use.cell !== cell" class="muted"> ({{ use.cell }})</span>
              </div>
            </td>
            <td class="act">
              <UiButton
                size="sm"
                :aria-label="t('stackValues.rotateTitle', { name: valueName(value) })"
                data-stack-rotate
                @click="openRotate(value)"
                >{{ t('stackValues.rotate') }}</UiButton
              >
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <UiDialog
      :open="target"
      :title="t('stackValues.rotateTitle', { name: valueName(target) })"
      width="min(480px, 100%)"
      :static="action.pending.value"
      @close="closeRotate"
    >
      <form class="dlg-body" novalidate @submit.prevent="rotate">
        <p class="pnl-note">
          <I18nText keypath="stackValues.rotateBody">
            <template #services
              ><b>{{ targetServices.join(', ') }}</b></template
            >
          </I18nText>
        </p>
        <UiBanner tone="warn" icon="warn">{{ t('stackValues.databaseWarning') }}</UiBanner>
        <UiField :label="t('stackValues.newValue')">
          <UiSelect v-model="mode" name="stack-value-mode">
            <option value="generate">{{ t('stackValues.modeGenerate') }}</option>
            <option value="custom">{{ t('stackValues.modeCustom') }}</option>
          </UiSelect>
        </UiField>
        <UiField v-if="mode === 'custom'" :label="t('stackValues.custom')" :error="customError">
          <input
            v-model="custom"
            class="inp mono"
            name="stack-value-custom"
            :type="target?.sensitive ? 'password' : 'text'"
            autocomplete="new-password"
            spellcheck="false"
            required
            @input="customError = ''"
          />
        </UiField>
        <UiErrorInline
          v-if="action.error.value"
          :error="action.errorDetail.value ?? action.error.value"
        />
        <div class="dlg-acts">
          <UiButton
            variant="secondary"
            type="button"
            :disabled="action.pending.value"
            @click="closeRotate"
            >{{ t('common.cancel') }}</UiButton
          >
          <UiButton
            variant="primary"
            type="submit"
            :loading="action.pending.value"
            data-stack-rotate-confirm
            >{{ t('stackValues.rotateConfirm') }}</UiButton
          >
        </div>
      </form>
    </UiDialog>
  </section>
</template>

<style scoped>
.table-scroll {
  overflow-x: auto;
}
.wrap-any {
  overflow-wrap: anywhere;
}
.act {
  text-align: right;
}
</style>
