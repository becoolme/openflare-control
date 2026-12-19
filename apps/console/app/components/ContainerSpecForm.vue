<script setup lang="ts">
import { useId } from 'vue'
import { containerInstanceLabel, type ContainerInstanceType } from '~/utils/containers'
import {
  INSTANCE_PRESETS,
  specFieldErrors,
  type ContainerSpecDraft,
} from '~/utils/standaloneContainers'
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
const fieldErrors = computed(() => specFieldErrors(spec.value, props.volumeCount))
function fieldError(error: string): string {
  return props.showErrors ? error : ''
}
const uid = useId()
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
      <div class="ch-h"><span class="t">Image</span></div>
      <label class="csf-f"
        ><span class="csf-l">Image reference</span>
        <input
          v-model="spec.image"
          class="inp mono"
          placeholder="ghcr.io/acme/api:1.4 or …@sha256:…"
          aria-label="Image reference"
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
        <span class="csf-hint"
          >Tags are resolved to a digest at deploy time; the digest is what runs.</span
        >
      </label>
      <label class="csf-f"
        ><span class="csf-l">Registry credential <span class="dim">(optional)</span></span>
        <UiSelect
          v-if="credentials"
          v-model="spec.imageCredentialRef"
          aria-label="Registry credential"
        >
          <option value="">None — public image</option>
          <option v-for="c in credentials" :key="c.credentialRef" :value="c.credentialRef">
            {{ c.name }} · {{ c.registry }}/{{ c.repositoryPrefix }}
          </option>
          <option v-if="unknownRef" :value="unknownRef">{{ unknownRef }} (not found)</option>
        </UiSelect>
        <UiSkeleton v-else-if="credentialsPending" height="32px" />
        <input
          v-else
          v-model="spec.imageCredentialRef"
          class="inp mono"
          placeholder="credential ref, e.g. rc_…"
          aria-label="Registry credential"
        />
        <span class="csf-hint"
          >Pulls private images. The image must sit under the credential's registry and repository
          prefix.
          <NuxtLink class="csf-link" :to="REGISTRY_CREDENTIALS_PAGE"
            >Manage credentials</NuxtLink
          ></span
        >
      </label>
      <div class="csf-row">
        <label class="csf-f"
          ><span class="csf-l">Command <span class="dim">(optional)</span></span
          ><input
            v-model="spec.command"
            class="inp mono"
            placeholder="image default"
            aria-label="Command"
        /></label>
        <label class="csf-f"
          ><span class="csf-l">Args <span class="dim">(optional)</span></span
          ><input
            v-model="spec.args"
            class="inp mono"
            placeholder="image default"
            aria-label="Args"
        /></label>
      </div>
    </section>

    <section class="card csf-sec">
      <div class="ch-h"
        ><span class="t">Ports</span
        ><span class="muted" style="font-size: 12px"
          >up to 16 · TCP ports (databases, caches) take no domain and can be exposed publicly from
          the Overview tab</span
        ></div
      >
      <div v-for="(p, i) in spec.ports" :key="i" class="csf-row csf-port" data-port-row>
        <label class="csf-f"
          >Name<input
            v-model="p.name"
            class="inp mono"
            :aria-label="`Port ${i + 1} name`"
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
          >Container port<input
            :value="p.containerPort ?? ''"
            class="inp mono"
            inputmode="numeric"
            :aria-label="`Port ${i + 1} number`"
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
          >Protocol
          <UiSelect
            :model-value="p.protocol ?? 'http'"
            :aria-label="`Port ${i + 1} protocol`"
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
          >Remove</UiButton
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
          ><UiIcon name="plus" :size="12" />Add port</UiButton
        ></div
      >
    </section>

    <section class="card csf-sec">
      <div class="ch-h"><span class="t">Resources</span></div>
      <div class="csf-presets" role="radiogroup" aria-label="Instance size">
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
          <span class="csf-preset-n">Current</span>
          <span class="csf-preset-spec mono"
            ><span
              v-for="part in containerInstanceLabel(currentInstance).split(' · ')"
              :key="part"
              >{{ part }}</span
            ></span
          >
        </button>
      </div>
      <p class="csf-hint"
        >Disk is a quota only where the host filesystem supports it; elsewhere it is not
        enforced.</p
      >
      <div class="csf-row csf-row-top">
        <label class="csf-f"
          >Replicas
          <input
            v-model.number="spec.replicas"
            class="inp mono"
            type="number"
            min="1"
            max="8"
            :disabled="volumeCount > 0"
            aria-label="Replicas"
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
          <span v-if="volumeCount > 0" class="csf-hint"
            >Fixed at 1 — a container with volumes runs one replica.</span
          >
        </label>
        <label class="csf-f"
          >Restart policy
          <UiSelect v-model="spec.restartPolicy" aria-label="Restart policy">
            <option value="always">Always</option>
            <option value="onFailure">On failure</option>
          </UiSelect>
        </label>
        <label class="csf-f"
          >Stop timeout (s)
          <input
            :value="spec.stopTimeoutSecs ?? ''"
            class="inp mono"
            type="number"
            min="1"
            max="3600"
            placeholder="Cell default"
            aria-label="Stop timeout seconds"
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
          <span class="csf-hint"
            >Grace between the image stop signal and SIGKILL when the container is replaced or
            removed. Blank uses the cell default; raise it for slow-shutting-down databases.</span
          >
        </label>
      </div>
      <label class="csf-check">
        <input
          v-model="spec.readonlyRootfs"
          type="checkbox"
          aria-label="Read-only root filesystem"
        />
        <span class="csf-check-body">
          <span class="csf-check-t"
            >Read-only root filesystem <UiBadge tone="ok">recommended</UiBadge></span
          >
          <span class="csf-hint"
            >Writes go to volumes or the <code>/tmp</code> tmpfs. Turn off only for images that must
            write elsewhere.</span
          >
        </span>
      </label>
    </section>

    <section class="card csf-sec">
      <div class="ch-h"><span class="t">Health check</span></div>
      <label class="csf-check">
        <input
          v-model="spec.healthCheck.enabled"
          type="checkbox"
          aria-label="Enable health check"
        />
        <span>Probe the container and replace replicas that stay unhealthy</span>
      </label>
      <template v-if="spec.healthCheck.enabled">
        <div class="csf-row">
          <label class="csf-f"
            >Kind
            <UiSelect v-model="spec.healthCheck.kind" aria-label="Health check kind">
              <option value="http">HTTP</option>
              <option value="tcp">TCP</option>
            </UiSelect>
          </label>
          <label class="csf-f"
            >Port
            <UiSelect
              v-model="spec.healthCheck.portName"
              aria-label="Health check port"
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
            >Path<input
              v-model="spec.healthCheck.path"
              class="inp mono"
              aria-label="Health check path"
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
            >Interval (s)<input
              v-model.number="spec.healthCheck.intervalSecs"
              class="inp mono"
              type="number"
              min="1"
              aria-label="Health check interval"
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
            >Timeout (s)<input
              v-model.number="spec.healthCheck.timeoutSecs"
              class="inp mono"
              type="number"
              min="1"
              aria-label="Health check timeout"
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
            >Retries<input
              v-model.number="spec.healthCheck.retries"
              class="inp mono"
              type="number"
              min="1"
              aria-label="Health check retries"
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
            >Start period (s)<input
              v-model.number="spec.healthCheck.startPeriodSecs"
              class="inp mono"
              type="number"
              min="0"
              aria-label="Health check start period"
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
