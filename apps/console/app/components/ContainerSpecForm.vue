<script setup lang="ts">
import { useI18n } from '~/composables/useI18n'
import { useId } from 'vue'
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
function fieldError(error: string): string {
  return props.showErrors ? error : ''
}
const uid = useId()
const rowKey = createRowKeyer()
const fieldId = (name: string) => `${uid}-${name}`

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
  <div class="csf">
    <section class="card csf-sec">
      <div class="ch-h"
        ><span class="t">{{ t('containerSpec.image') }}</span></div
      >
      <label class="csf-f"
        ><span class="csf-l">{{ t('containerSpec.imageReference') }}</span>
        <input
          v-model="spec.image"
          class="inp mono"
          :placeholder="t('containerSpec.imagePlaceholder')"
          :aria-label="t('containerSpec.imageReference')"
          spellcheck="false"
          :aria-invalid="!!fieldError(fieldErrors.image)"
          :aria-describedby="fieldError(fieldErrors.image) ? fieldId('image-error') : undefined"
        />
        <span
          v-if="fieldError(fieldErrors.image)"
          :id="fieldId('image-error')"
          class="csf-error"
          role="alert"
          >{{ fieldError(fieldErrors.image) }}</span
        >
        <span class="csf-hint">{{ t('containerSpec.imageHint') }}</span>
      </label>
      <label class="csf-f"
        ><span class="csf-l"
          >{{ t('containerSpec.registryCredential') }}
          <span class="dim">{{ t('containerSpec.optional') }}</span></span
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
        <span class="csf-hint"
          >{{ t('containerSpec.credentialHint') }}
          <NuxtLink class="csf-link" :to="REGISTRY_CREDENTIALS_PAGE">{{
            t('containerSpec.manageCredentials')
          }}</NuxtLink></span
        >
      </label>
      <div class="csf-row">
        <label class="csf-f"
          ><span class="csf-l"
            >{{ t('containerSpec.command') }}
            <span class="dim">{{ t('containerSpec.optional') }}</span></span
          ><input
            v-model="spec.command"
            class="inp mono"
            :placeholder="t('containerSpec.imageDefault')"
            :aria-label="t('containerSpec.command')"
        /></label>
        <label class="csf-f"
          ><span class="csf-l"
            >{{ t('containerSpec.args') }}
            <span class="dim">{{ t('containerSpec.optional') }}</span></span
          ><input
            v-model="spec.args"
            class="inp mono"
            :placeholder="t('containerSpec.imageDefault')"
            :aria-label="t('containerSpec.args')"
        /></label>
      </div>
    </section>

    <section class="card csf-sec">
      <div class="ch-h"
        ><span class="t">{{ t('containerSpec.ports') }}</span
        ><span class="muted" style="font-size: 12px">{{ t('containerSpec.portsHint') }}</span></div
      >
      <div v-for="(p, i) in spec.ports" :key="rowKey(p)" class="csf-row csf-port" data-port-row>
        <label class="csf-f"
          >{{ t('containerSpec.portName')
          }}<input
            v-model="p.name"
            class="inp mono"
            :aria-label="t('containerSpec.portNameAria', { n: i + 1 })"
            :aria-invalid="!!fieldError(fieldErrors.portNames[i] ?? '')"
            :aria-describedby="
              fieldError(fieldErrors.portNames[i] ?? '')
                ? fieldId(`port-${i}-name-error`)
                : undefined
            "
          />
          <span
            v-if="fieldError(fieldErrors.portNames[i] ?? '')"
            :id="fieldId(`port-${i}-name-error`)"
            class="csf-error"
            role="alert"
            >{{ fieldError(fieldErrors.portNames[i] ?? '') }}</span
          >
        </label>
        <label class="csf-f"
          >{{ t('containerSpec.containerPort')
          }}<input
            :value="p.containerPort ?? ''"
            class="inp mono"
            inputmode="numeric"
            :aria-label="t('containerSpec.portNumberAria', { n: i + 1 })"
            :aria-invalid="!!fieldError(fieldErrors.portNumbers[i] ?? '')"
            :aria-describedby="
              fieldError(fieldErrors.portNumbers[i] ?? '')
                ? fieldId(`port-${i}-number-error`)
                : undefined
            "
            @input="setPort(i, ($event.target as HTMLInputElement).value)"
          />
          <span
            v-if="fieldError(fieldErrors.portNumbers[i] ?? '')"
            :id="fieldId(`port-${i}-number-error`)"
            class="csf-error"
            role="alert"
            >{{ fieldError(fieldErrors.portNumbers[i] ?? '') }}</span
          >
        </label>
        <label class="csf-f" style="max-width: 120px"
          >{{ t('containerSpec.protocol') }}
          <UiSelect
            :model-value="p.protocol ?? 'http'"
            :aria-label="t('containerSpec.portProtocolAria', { n: i + 1 })"
            @update:model-value="p.protocol = $event as 'http' | 'tcp'"
          >
            <option value="http">http</option>
            <option value="tcp">tcp</option>
          </UiSelect></label
        >
        <UiButton
          variant="secondary"
          size="sm"
          type="button"
          :disabled="spec.ports.length <= 1"
          @click="removePort(i)"
          >{{ t('containerSpec.remove') }}</UiButton
        >
      </div>
      <p v-if="fieldError(fieldErrors.ports)" class="csf-error" role="alert">
        {{ fieldError(fieldErrors.ports) }}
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
      <div class="ch-h"
        ><span class="t">{{ t('containerSpec.resources') }}</span></div
      >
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
        <label class="csf-f"
          >{{ t('containerSpec.replicas') }}
          <input
            v-model.number="spec.replicas"
            class="inp mono"
            type="number"
            min="1"
            max="8"
            :disabled="volumeCount > 0"
            :aria-label="t('containerSpec.replicas')"
            :aria-invalid="!!fieldError(fieldErrors.replicas)"
            :aria-describedby="
              fieldError(fieldErrors.replicas) ? fieldId('replicas-error') : undefined
            "
          />
          <span
            v-if="fieldError(fieldErrors.replicas)"
            :id="fieldId('replicas-error')"
            class="csf-error"
            role="alert"
            >{{ fieldError(fieldErrors.replicas) }}</span
          >
          <span v-if="volumeCount > 0" class="csf-hint">{{
            t('containerSpec.replicasFixed')
          }}</span>
        </label>
        <label class="csf-f"
          >{{ t('containerSpec.restartPolicy') }}
          <UiSelect v-model="spec.restartPolicy" :aria-label="t('containerSpec.restartPolicy')">
            <option value="always">{{ t('containerSpec.restart.always') }}</option>
            <option value="onFailure">{{ t('containerSpec.restart.onFailure') }}</option>
          </UiSelect>
        </label>
        <label class="csf-f"
          >{{ t('containerSpec.stopTimeout') }}
          <input
            :value="spec.stopTimeoutSecs ?? ''"
            class="inp mono"
            type="number"
            min="1"
            max="3600"
            :placeholder="t('containerSpec.cellDefault')"
            :aria-label="t('containerSpec.stopTimeoutAria')"
            :aria-invalid="!!fieldError(fieldErrors.stopTimeout)"
            :aria-describedby="
              fieldError(fieldErrors.stopTimeout) ? fieldId('stop-timeout-error') : undefined
            "
            @input="setStopTimeout(($event.target as HTMLInputElement).value)"
          />
          <span
            v-if="fieldError(fieldErrors.stopTimeout)"
            :id="fieldId('stop-timeout-error')"
            class="csf-error"
            role="alert"
            >{{ fieldError(fieldErrors.stopTimeout) }}</span
          >
          <span class="csf-hint">{{ t('containerSpec.stopTimeoutHint') }}</span>
        </label>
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
      <div class="ch-h"
        ><span class="t">{{ t('containerSpec.healthCheck') }}</span></div
      >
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
          <label class="csf-f"
            >{{ t('containerSpec.kind') }}
            <UiSelect v-model="spec.healthCheck.kind" :aria-label="t('containerSpec.kindAria')">
              <option value="http">HTTP</option>
              <option value="tcp">TCP</option>
            </UiSelect>
          </label>
          <label class="csf-f"
            >{{ t('containerSpec.port') }}
            <UiSelect
              v-model="spec.healthCheck.portName"
              :aria-label="t('containerSpec.portAria')"
              :aria-invalid="!!fieldError(fieldErrors.healthCheckPort)"
              :aria-describedby="
                fieldError(fieldErrors.healthCheckPort) ? fieldId('health-port-error') : undefined
              "
            >
              <option v-for="n in portNames" :key="n" :value="n">{{ n }}</option>
            </UiSelect>
            <span
              v-if="fieldError(fieldErrors.healthCheckPort)"
              :id="fieldId('health-port-error')"
              class="csf-error"
              role="alert"
              >{{ fieldError(fieldErrors.healthCheckPort) }}</span
            >
          </label>
          <label v-if="spec.healthCheck.kind === 'http'" class="csf-f"
            >{{ t('containerSpec.path')
            }}<input
              v-model="spec.healthCheck.path"
              class="inp mono"
              :aria-label="t('containerSpec.pathAria')"
              :aria-invalid="!!fieldError(fieldErrors.healthCheckPath)"
              :aria-describedby="
                fieldError(fieldErrors.healthCheckPath) ? fieldId('health-path-error') : undefined
              "
            />
            <span
              v-if="fieldError(fieldErrors.healthCheckPath)"
              :id="fieldId('health-path-error')"
              class="csf-error"
              role="alert"
              >{{ fieldError(fieldErrors.healthCheckPath) }}</span
            ></label
          >
        </div>
        <div class="csf-row">
          <label class="csf-f"
            >{{ t('containerSpec.interval')
            }}<input
              v-model.number="spec.healthCheck.intervalSecs"
              class="inp mono"
              type="number"
              min="1"
              :aria-label="t('containerSpec.intervalAria')"
              :aria-invalid="!!fieldError(fieldErrors.healthCheckInterval)"
              :aria-describedby="
                fieldError(fieldErrors.healthCheckInterval)
                  ? fieldId('health-interval-error')
                  : undefined
              "
            />
            <span
              v-if="fieldError(fieldErrors.healthCheckInterval)"
              :id="fieldId('health-interval-error')"
              class="csf-error"
              role="alert"
              >{{ fieldError(fieldErrors.healthCheckInterval) }}</span
            ></label
          >
          <label class="csf-f"
            >{{ t('containerSpec.timeout')
            }}<input
              v-model.number="spec.healthCheck.timeoutSecs"
              class="inp mono"
              type="number"
              min="1"
              :aria-label="t('containerSpec.timeoutAria')"
              :aria-invalid="!!fieldError(fieldErrors.healthCheckTimeout)"
              :aria-describedby="
                fieldError(fieldErrors.healthCheckTimeout)
                  ? fieldId('health-timeout-error')
                  : undefined
              "
            />
            <span
              v-if="fieldError(fieldErrors.healthCheckTimeout)"
              :id="fieldId('health-timeout-error')"
              class="csf-error"
              role="alert"
              >{{ fieldError(fieldErrors.healthCheckTimeout) }}</span
            ></label
          >
          <label class="csf-f"
            >{{ t('containerSpec.retries')
            }}<input
              v-model.number="spec.healthCheck.retries"
              class="inp mono"
              type="number"
              min="1"
              :aria-label="t('containerSpec.retriesAria')"
              :aria-invalid="!!fieldError(fieldErrors.healthCheckRetries)"
              :aria-describedby="
                fieldError(fieldErrors.healthCheckRetries)
                  ? fieldId('health-retries-error')
                  : undefined
              "
            />
            <span
              v-if="fieldError(fieldErrors.healthCheckRetries)"
              :id="fieldId('health-retries-error')"
              class="csf-error"
              role="alert"
              >{{ fieldError(fieldErrors.healthCheckRetries) }}</span
            ></label
          >
          <label class="csf-f"
            >{{ t('containerSpec.startPeriod')
            }}<input
              v-model.number="spec.healthCheck.startPeriodSecs"
              class="inp mono"
              type="number"
              min="0"
              :aria-label="t('containerSpec.startPeriodAria')"
              :aria-invalid="!!fieldError(fieldErrors.healthCheckStartPeriod)"
              :aria-describedby="
                fieldError(fieldErrors.healthCheckStartPeriod)
                  ? fieldId('health-start-error')
                  : undefined
              "
            />
            <span
              v-if="fieldError(fieldErrors.healthCheckStartPeriod)"
              :id="fieldId('health-start-error')"
              class="csf-error"
              role="alert"
              >{{ fieldError(fieldErrors.healthCheckStartPeriod) }}</span
            ></label
          >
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
