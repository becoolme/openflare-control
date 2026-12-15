<script setup lang="ts">
import { containerInstanceLabel, type ContainerInstanceType } from '~/utils/containers'
import { INSTANCE_PRESETS, type ContainerSpecDraft } from '~/utils/standaloneContainers'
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
  }>(),
  { volumeCount: 0, currentInstance: null, teamId: null }
)
const spec = defineModel<ContainerSpecDraft>({ required: true })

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
watch(
  () => props.teamId,
  async (team) => {
    credentials.value = null
    if (!team) return
    try {
      const res = await consoleApi<{ credentials: RegistryCredential[] }>(
        registryCredentialsPath(team)
      )
      if (props.teamId === team) credentials.value = res.credentials ?? []
    } catch {
      credentials.value = null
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
        />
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
          >Name<input v-model="p.name" class="inp mono" :aria-label="`Port ${i + 1} name`"
        /></label>
        <label class="csf-f"
          >Container port<input
            :value="p.containerPort ?? ''"
            class="inp mono"
            inputmode="numeric"
            :aria-label="`Port ${i + 1} number`"
            @input="setPort(i, ($event.target as HTMLInputElement).value)"
        /></label>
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
          />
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
            @input="setStopTimeout(($event.target as HTMLInputElement).value)"
          />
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
            <UiSelect v-model="spec.healthCheck.portName" aria-label="Health check port">
              <option v-for="n in portNames" :key="n" :value="n">{{ n }}</option>
            </UiSelect>
          </label>
          <label v-if="spec.healthCheck.kind === 'http'" class="csf-f"
            >Path<input
              v-model="spec.healthCheck.path"
              class="inp mono"
              aria-label="Health check path"
          /></label>
        </div>
        <div class="csf-row">
          <label class="csf-f"
            >Interval (s)<input
              v-model.number="spec.healthCheck.intervalSecs"
              class="inp mono"
              type="number"
              min="1"
              aria-label="Health check interval"
          /></label>
          <label class="csf-f"
            >Timeout (s)<input
              v-model.number="spec.healthCheck.timeoutSecs"
              class="inp mono"
              type="number"
              min="1"
              aria-label="Health check timeout"
          /></label>
          <label class="csf-f"
            >Retries<input
              v-model.number="spec.healthCheck.retries"
              class="inp mono"
              type="number"
              min="1"
              aria-label="Health check retries"
          /></label>
          <label class="csf-f"
            >Start period (s)<input
              v-model.number="spec.healthCheck.startPeriodSecs"
              class="inp mono"
              type="number"
              min="0"
              aria-label="Health check start period"
          /></label>
        </div>
      </template>
    </section>
  </div>
</template>

<style>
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
