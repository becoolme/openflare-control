<script setup lang="ts">
import { useI18n } from '~/composables/useI18n'
import { reactive } from 'vue'
import { containerInstanceLabel, type ContainerInstanceType } from '~/utils/containers'
import { INSTANCE_PRESETS, type ContainerSpecDraft } from '~/utils/standaloneContainers'
import { specFieldErrors } from '~/utils/containerSpecFieldErrors'
import { createRowKeyer } from '~/utils/rowKeys'
import {
  REGISTRY_CREDENTIALS_PAGE,
  registryCredentialsPath,
  type RegistryCredential,
} from '~/utils/registryCredentials'
/**
 * Image + runtime spec of a standalone container: the part shared by the
 * create wizard and the Settings tab (which PATCHes it as a new deployment).
 */
const props = withDefaults(
  defineProps<{
    /** Volumes force a single replica. */
    volumeCount?: number
    /** Instance of an existing container whose size matches no preset. */
    currentInstance?: ContainerInstanceType | null
    /** Owning team: its registry credentials fill the credential picker. */
    teamId?: string | null
    /** Render client-side validation errors beside their controls. */
    showErrors?: boolean
  }>(),
  { volumeCount: 0, currentInstance: null, teamId: null, showErrors: false }
)
const spec = defineModel<ContainerSpecDraft>({ required: true })
const { t } = useI18n()
const fieldErrors = computed(() => specFieldErrors(spec.value, props.volumeCount, t))
const validationTouched = reactive<Record<string, boolean>>({})
function fieldError(error: string, validationKey: string): string {
  return props.showErrors || validationTouched[validationKey] ? error : ''
}
function markValidationTouched(event: FocusEvent) {
  const control = event.target instanceof HTMLElement ? event.target : null
  const validationKey = control?.dataset.validate
  if (validationKey) validationTouched[validationKey] = true
}
const rowKey = createRowKeyer()

watch(
  () => props.volumeCount,
  (n) => {
    if (n > 0) spec.value.replicas = 1
  },
  { immediate: true }
)

function addPort() {
  const used = new Set(spec.value.ports.map((p) => p.name))
  let name = 'http'
  for (let i = 2; used.has(name); i++) name = `http${i}`
  spec.value.ports.push({ name, containerPort: null })
}
function removePort(i: number) {
  spec.value.ports.splice(i, 1)
}
function setPort(i: number, raw: string) {
  const n = Number(raw)
  spec.value.ports[i]!.containerPort = raw.trim() === '' || !Number.isFinite(n) ? null : n
}
function setStopTimeout(raw: string) {
  const n = Number(raw)
  spec.value.stopTimeoutSecs = raw.trim() === '' || !Number.isFinite(n) ? null : n
}
// Registry credentials of the owning team. A failed load (older plane, no
// read grant) falls back to typing the ref.
const credentials = ref<RegistryCredential[] | null>(null)
const credentialsPending = ref(false)
watch(
  () => props.teamId,
  async (team) => {
    credentials.value = null
    credentialsPending.value = !!team
    if (!team) return
    try {
      const res = await consoleApi<{ credentials: RegistryCredential[] }>(
        registryCredentialsPath(team)
      )
      if (props.teamId === team) credentials.value = res.credentials ?? []
    } catch {
      if (props.teamId === team) credentials.value = null
    } finally {
      if (props.teamId === team) credentialsPending.value = false
    }
  },
  { immediate: true }
)
const unknownRef = computed(() => {
  const ref = spec.value.imageCredentialRef.trim()
  return ref && credentials.value && !credentials.value.some((c) => c.credentialRef === ref)
    ? ref
    : null
})

const portNames = computed(() => spec.value.ports.map((p) => p.name).filter(Boolean))
</script>

<template>
  <div class="csf" @focusout="markValidationTouched">
    <section class="card csf-sec">
      <UiCardHeader :title="t('containerSpec.image')" />
      <UiField
        :label="t('containerSpec.imageReference')"
        :error="fieldError(fieldErrors.image, 'image')"
        :hint="t('containerSpec.imageHint')"
      >
        <input
          v-model="spec.image"
          class="inp mono"
          :placeholder="t('containerSpec.imagePlaceholder')"
          :aria-label="t('containerSpec.imageReference')"
          spellcheck="false"
          data-validate="image"
        />
      </UiField>
      <UiField>
        <template #label
          >{{ t('containerSpec.registryCredential') }}
          <span class="dim">{{ t('containerSpec.optional') }}</span></template
        >
        <template #hint
          >{{ t('containerSpec.credentialHint') }}
          <NuxtLink class="csf-link" :to="REGISTRY_CREDENTIALS_PAGE">{{
            t('containerSpec.manageCredentials')
          }}</NuxtLink></template
        >
        <UiSelect
          v-if="credentials"
          v-model="spec.imageCredentialRef"
          :aria-label="t('containerSpec.registryCredential')"
        >
          <option value="">{{ t('containerSpec.credentialNone') }}</option>
          <option v-for="c in credentials" :key="c.credentialRef" :value="c.credentialRef">
            {{ c.name }} · {{ c.registry }}/{{ c.repositoryPrefix }}
          </option>
          <option v-if="unknownRef" :value="unknownRef">{{
            t('containerSpec.credentialNotFound', { ref: unknownRef })
          }}</option>
        </UiSelect>
        <UiSkeleton v-else-if="credentialsPending" height="32px" />
        <input
          v-else
          v-model="spec.imageCredentialRef"
          class="inp mono"
          :placeholder="t('containerSpec.credentialPlaceholder')"
          :aria-label="t('containerSpec.registryCredential')"
        />
      </UiField>
      <div class="csf-row">
        <UiField>
          <template #label
            >{{ t('containerSpec.command') }}
            <span class="dim">{{ t('containerSpec.optional') }}</span></template
          >
          <input
            v-model="spec.command"
            class="inp mono"
            :placeholder="t('containerSpec.imageDefault')"
            :aria-label="t('containerSpec.command')"
          />
        </UiField>
        <UiField>
          <template #label
            >{{ t('containerSpec.args') }}
            <span class="dim">{{ t('containerSpec.optional') }}</span></template
          >
          <input
            v-model="spec.args"
            class="inp mono"
            :placeholder="t('containerSpec.imageDefault')"
            :aria-label="t('containerSpec.args')"
          />
        </UiField>
      </div>
    </section>

    <section class="card csf-sec">
      <UiCardHeader :title="t('containerSpec.ports')" :hint="t('containerSpec.portsHint')" />
      <div v-for="(p, i) in spec.ports" :key="rowKey(p)" class="csf-row csf-port" data-port-row>
        <UiField
          :label="t('containerSpec.portName')"
          :error="fieldError(fieldErrors.portNames[i] ?? '', `port-${rowKey(p)}-name`)"
        >
          <input
            v-model="p.name"
            class="inp mono"
            :aria-label="t('containerSpec.portNameAria', { n: i + 1 })"
            :data-validate="`port-${rowKey(p)}-name`"
          />
        </UiField>
        <UiField
          :label="t('containerSpec.containerPort')"
          :error="fieldError(fieldErrors.portNumbers[i] ?? '', `port-${rowKey(p)}-number`)"
        >
          <input
            :value="p.containerPort ?? ''"
            class="inp mono"
            inputmode="numeric"
            :aria-label="t('containerSpec.portNumberAria', { n: i + 1 })"
            :data-validate="`port-${rowKey(p)}-number`"
            @input="setPort(i, ($event.target as HTMLInputElement).value)"
          />
        </UiField>
        <UiField style="max-width: 120px" :label="t('containerSpec.protocol')">
          <UiSelect
            :model-value="p.protocol ?? 'http'"
            :aria-label="t('containerSpec.portProtocolAria', { n: i + 1 })"
            @update:model-value="p.protocol = $event as 'http' | 'tcp'"
          >
            <option value="http">http</option>
            <option value="tcp">tcp</option>
          </UiSelect>
        </UiField>
        <UiButton
          variant="secondary"
          size="sm"
          type="button"
          :disabled="spec.ports.length <= 1"
          @click="removePort(i)"
          >{{ t('containerSpec.remove') }}</UiButton
        >
      </div>
      <p v-if="fieldError(fieldErrors.ports, 'ports')" class="csf-error" role="alert">
        {{ fieldError(fieldErrors.ports, 'ports') }}
      </p>
      <div
        ><UiButton
          variant="secondary"
          size="sm"
          type="button"
          :disabled="spec.ports.length >= 16"
          @click="addPort"
          ><UiIcon name="plus" :size="12" />{{ t('containerSpec.addPort') }}</UiButton
        ></div
      >
    </section>

    <section class="card csf-sec">
      <UiCardHeader :title="t('containerSpec.resources')" />
      <div class="csf-presets" role="radiogroup" :aria-label="t('containerSpec.instanceSize')">
        <button
          v-for="p in INSTANCE_PRESETS"
          :key="p.id"
          type="button"
          role="radio"
          :aria-checked="spec.instancePreset === p.id"
          class="csf-preset"
          :class="{ on: spec.instancePreset === p.id }"
          @click="spec.instancePreset = p.id"
        >
          <span class="csf-preset-n">{{ p.label }}</span>
          <span class="csf-preset-spec mono"
            ><span v-for="part in containerInstanceLabel(p.instance).split(' · ')" :key="part">{{
              part
            }}</span></span
          >
        </button>
        <button
          v-if="currentInstance"
          type="button"
          role="radio"
          :aria-checked="spec.instancePreset === 'custom'"
          class="csf-preset"
          :class="{ on: spec.instancePreset === 'custom' }"
          @click="spec.instancePreset = 'custom'"
        >
          <span class="csf-preset-n">{{ t('containerSpec.current') }}</span>
          <span class="csf-preset-spec mono"
            ><span
              v-for="part in containerInstanceLabel(currentInstance).split(' · ')"
              :key="part"
              >{{ part }}</span
            ></span
          >
        </button>
      </div>
      <p class="csf-hint">{{ t('containerSpec.diskHint') }}</p>
      <div class="csf-row csf-row-top">
        <UiField
          :label="t('containerSpec.replicas')"
          :error="fieldError(fieldErrors.replicas, 'replicas')"
          :hint="volumeCount > 0 ? t('containerSpec.replicasFixed') : ''"
        >
          <input
            v-model.number="spec.replicas"
            class="inp mono"
            type="number"
            min="1"
            max="8"
            :disabled="volumeCount > 0"
            :aria-label="t('containerSpec.replicas')"
            data-validate="replicas"
          />
        </UiField>
        <UiField :label="t('containerSpec.restartPolicy')">
          <UiSelect v-model="spec.restartPolicy" :aria-label="t('containerSpec.restartPolicy')">
            <option value="always">{{ t('containerSpec.restart.always') }}</option>
            <option value="onFailure">{{ t('containerSpec.restart.onFailure') }}</option>
          </UiSelect>
        </UiField>
        <UiField
          :label="t('containerSpec.stopTimeout')"
          :error="fieldError(fieldErrors.stopTimeout, 'stop-timeout')"
          :hint="t('containerSpec.stopTimeoutHint')"
        >
          <input
            :value="spec.stopTimeoutSecs ?? ''"
            class="inp mono"
            type="number"
            min="1"
            max="3600"
            :placeholder="t('containerSpec.cellDefault')"
            :aria-label="t('containerSpec.stopTimeoutAria')"
            data-validate="stop-timeout"
            @input="setStopTimeout(($event.target as HTMLInputElement).value)"
          />
        </UiField>
      </div>
      <label class="csf-check">
        <input
          v-model="spec.readonlyRootfs"
          type="checkbox"
          :aria-label="t('containerSpec.readonlyRootfs')"
        />
        <span class="csf-check-body">
          <span class="csf-check-t"
            >{{ t('containerSpec.readonlyRootfs') }}
            <UiBadge tone="ok">{{ t('containerSpec.recommended') }}</UiBadge></span
          >
          <span class="csf-hint"
            ><I18nText keypath="containerSpec.readonlyHint"
              ><template #tmp><code>/tmp</code></template></I18nText
            ></span
          >
        </span>
      </label>
    </section>

    <section class="card csf-sec">
      <UiCardHeader :title="t('containerSpec.healthCheck')" />
      <label class="csf-check">
        <input
          v-model="spec.healthCheck.enabled"
          type="checkbox"
          :aria-label="t('containerSpec.enableHealthCheck')"
        />
        <span>{{ t('containerSpec.healthCheckProbe') }}</span>
      </label>
      <template v-if="spec.healthCheck.enabled">
        <div class="csf-row">
          <UiField :label="t('containerSpec.kind')">
            <UiSelect v-model="spec.healthCheck.kind" :aria-label="t('containerSpec.kindAria')">
              <option value="http">HTTP</option>
              <option value="tcp">TCP</option>
            </UiSelect>
          </UiField>
          <UiField
            :label="t('containerSpec.port')"
            :error="fieldError(fieldErrors.healthCheckPort, 'health-port')"
          >
            <UiSelect
              v-model="spec.healthCheck.portName"
              :aria-label="t('containerSpec.portAria')"
              data-validate="health-port"
            >
              <option v-for="n in portNames" :key="n" :value="n">{{ n }}</option>
            </UiSelect>
          </UiField>
          <UiField
            v-if="spec.healthCheck.kind === 'http'"
            :label="t('containerSpec.path')"
            :error="fieldError(fieldErrors.healthCheckPath, 'health-path')"
          >
            <input
              v-model="spec.healthCheck.path"
              class="inp mono"
              :aria-label="t('containerSpec.pathAria')"
              data-validate="health-path"
            />
          </UiField>
        </div>
        <div class="csf-row">
          <UiField
            :label="t('containerSpec.interval')"
            :error="fieldError(fieldErrors.healthCheckInterval, 'health-interval')"
          >
            <input
              v-model.number="spec.healthCheck.intervalSecs"
              class="inp mono"
              type="number"
              min="1"
              :aria-label="t('containerSpec.intervalAria')"
              data-validate="health-interval"
            />
          </UiField>
          <UiField
            :label="t('containerSpec.timeout')"
            :error="fieldError(fieldErrors.healthCheckTimeout, 'health-timeout')"
          >
            <input
              v-model.number="spec.healthCheck.timeoutSecs"
              class="inp mono"
              type="number"
              min="1"
              :aria-label="t('containerSpec.timeoutAria')"
              data-validate="health-timeout"
            />
          </UiField>
          <UiField
            :label="t('containerSpec.retries')"
            :error="fieldError(fieldErrors.healthCheckRetries, 'health-retries')"
          >
            <input
              v-model.number="spec.healthCheck.retries"
              class="inp mono"
              type="number"
              min="1"
              :aria-label="t('containerSpec.retriesAria')"
              data-validate="health-retries"
            />
          </UiField>
          <UiField
            :label="t('containerSpec.startPeriod')"
            :error="fieldError(fieldErrors.healthCheckStartPeriod, 'health-start')"
          >
            <input
              v-model.number="spec.healthCheck.startPeriodSecs"
              class="inp mono"
              type="number"
              min="0"
              :aria-label="t('containerSpec.startPeriodAria')"
              data-validate="health-start"
            />
          </UiField>
        </div>
      </template>
    </section>
  </div>
</template>

<style>
.csf-error {
  display: block;
  margin: 4px 0 0;
  color: var(--err);
  font-size: 12px;
}
.csf .csf-row > .ui-field {
  flex: 1;
}
.csf-presets {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
  gap: 8px;
}
.csf-preset {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 10px 12px;
  border: 1px solid var(--b1);
  border-radius: 8px;
  background: var(--s1);
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.csf-preset.on {
  border-color: var(--accent);
  box-shadow: 0 0 0 1px var(--accent);
}
.csf-preset-n {
  font-weight: 600;
}
.csf-preset-spec {
  display: flex;
  flex-direction: column;
  white-space: nowrap;
  color: var(--t3);
  font-size: 11.5px;
  line-height: 1.45;
}
</style>
