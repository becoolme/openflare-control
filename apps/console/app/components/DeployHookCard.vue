<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { apiAppDeployHook, apiWorkerDeployHook, consoleApi } from '~/composables/useConsoleApi'
import { useAction } from '~/composables/useAction'
import { useCopy } from '~/composables/useCopy'
import { useI18n } from '~/composables/useI18n'
import {
  deployHookCurl,
  deployHookPath,
  isValidDeployHookEnv,
  type DeployHookBuild,
  type DeployHookKind,
  type DeployHookParams,
  type DeployHookResult,
} from '~/utils/deployHook'

/**
 * Deploy-hook card (Worker and container settings): choose env/build/cache
 * for one request, trigger it in-page (session auth), or copy the URL/curl
 * for an external caller. The request shape itself lives in
 * utils/deployHook so the button, URL, and curl can never drift apart.
 */
const props = withDefaults(
  defineProps<{
    kind: DeployHookKind
    cell: string
    teamId: string
    name: string
    /** Current environment, prefilled into the env field. Undefined means
     *  "unknown yet": for Workers the card reads it from the environment
     *  endpoint; containers always pass it from their detail. */
    environment?: string | null
    canTrigger?: boolean
    deploymentsTo?: string
  }>(),
  { canTrigger: true }
)
const emit = defineEmits<{ triggered: [result: DeployHookResult] }>()

const { t } = useI18n()
const action = useAction()
const { copy } = useCopy()

const envInput = ref(props.environment ?? '')
const envTouched = ref(false)
watch(
  () => props.environment,
  (value) => {
    if (!envTouched.value && value != null) envInput.value = value
  }
)
onMounted(async () => {
  // Worker detail does not carry the environment name (WorkerEnvironments
  // reads the same endpoint), so a Worker card prefilled from props alone
  // would start blank. Best-effort only: a failed read leaves the field
  // empty, which the server treats as "the only candidate".
  if (props.kind !== 'worker' || props.environment !== undefined || envTouched.value) return
  try {
    const data = await consoleApi<{ environment: string | null }>(
      `/api/v1/cells/${encodeURIComponent(props.cell)}/teams/${encodeURIComponent(props.teamId)}/workers/${encodeURIComponent(props.name)}/environment`
    )
    if (!envTouched.value && data.environment) envInput.value = data.environment
  } catch {
    // Leave the field empty; the hint tells the user when env is required.
  }
})

const build = ref<DeployHookBuild>('latest')
const useCache = ref(true)
const envInvalid = computed(() => !isValidDeployHookEnv(envInput.value))
const params = computed<DeployHookParams>(() => ({
  env: envInput.value.trim() || undefined,
  build: build.value,
  cache: useCache.value,
}))
const hookPath = computed(() =>
  deployHookPath(props.kind, props.cell, props.teamId, props.name, params.value)
)
const hookCurl = computed(() =>
  deployHookCurl(hookPath.value, typeof window !== 'undefined' ? window.location.origin : null)
)
const scopeHint = computed(() => (props.kind === 'worker' ? 'workers:write' : 'containers:write'))

const lastResult = ref<DeployHookResult | null>(null)
async function trigger() {
  if (!props.canTrigger || action.pending.value || envInvalid.value) return
  const result = await action.run(
    () =>
      props.kind === 'worker'
        ? apiWorkerDeployHook(props.cell, props.teamId, props.name, params.value)
        : apiAppDeployHook(props.cell, props.teamId, props.name, params.value),
    {
      success: (r) =>
        t(r.built ? 'deployHook.successBuilt' : 'deployHook.success', {
          action: t(`deployHook.action.${r.action}`),
        }),
    }
  )
  if (result) {
    lastResult.value = result
    emit('triggered', result)
  }
}
</script>

<template>
  <section class="card" style="padding: 0" data-deploy-hook-card>
    <div style="padding: 12px 16px; border-bottom: 1px solid var(--b1)">
      <span class="sec-t" style="font-size: 14px">{{ t('deployHook.title') }}</span>
      <p class="muted" style="font-size: 12.5px; margin: 4px 0 0">{{
        t('deployHook.description')
      }}</p>
    </div>
    <div style="padding: 16px; display: flex; flex-direction: column; gap: 14px">
      <label class="dlg-field">
        {{ t('deployHook.environment') }}
        <input
          v-model="envInput"
          class="inp mono"
          data-test="deploy-hook-env"
          :aria-label="t('deployHook.environment')"
          :aria-invalid="envInvalid ? 'true' : undefined"
          placeholder="production"
          autocomplete="off"
          spellcheck="false"
          @input="envTouched = true"
        />
      </label>
      <p v-if="envInvalid" role="alert" style="color: var(--err); font-size: 13px; margin: 0">
        {{ t('deployHook.environmentInvalid') }}
      </p>
      <p v-else class="muted" style="font-size: 12.5px; margin: 0">
        {{ t('deployHook.environmentHint') }}
      </p>

      <div>
        <UiSegmented
          :aria-label="t('deployHook.buildLatest') + ' / ' + t('deployHook.buildCurrent')"
        >
          <UiSegment :pressed="build === 'latest'" @click="build = 'latest'">
            {{ t('deployHook.buildLatest') }}
          </UiSegment>
          <UiSegment :pressed="build === 'current'" @click="build = 'current'">
            {{ t('deployHook.buildCurrent') }}
          </UiSegment>
        </UiSegmented>
        <p class="muted" style="font-size: 12.5px; margin: 6px 0 0">
          {{ t(build === 'latest' ? 'deployHook.buildHintLatest' : 'deployHook.buildHintCurrent') }}
        </p>
      </div>

      <label class="csf-check">
        <input v-model="useCache" type="checkbox" data-test="deploy-hook-cache" />
        <span>
          <b>{{ t('deployHook.useCache') }}</b>
          <span class="muted" style="display: block; font-size: 12.5px">
            {{ t('deployHook.cacheHint') }}
          </span>
        </span>
      </label>

      <label class="dlg-field">
        {{ t('deployHook.hookUrl') }}
        <span style="display: flex; gap: 8px; align-items: center">
          <input
            :value="hookPath"
            class="inp mono"
            readonly
            data-test="deploy-hook-url"
            :aria-label="t('deployHook.hookUrl')"
            style="flex: 1"
          />
          <UiButton
            variant="secondary"
            size="sm"
            data-test="deploy-hook-copy-url"
            @click="copy(hookPath)"
          >
            {{ t('deployHook.copyUrl') }}
          </UiButton>
          <UiButton
            variant="secondary"
            size="sm"
            data-test="deploy-hook-copy-curl"
            @click="copy(hookCurl)"
          >
            {{ t('deployHook.copyCurl') }}
          </UiButton>
        </span>
      </label>

      <p class="muted" style="font-size: 12.5px; margin: 0">
        {{ t('deployHook.authHint', { scope: scopeHint }) }}
        <NuxtLink to="/api-keys">API keys</NuxtLink>
      </p>

      <p
        v-if="action.error.value"
        role="alert"
        style="color: var(--err); font-size: 13px; margin: 0"
      >
        {{ action.error.value }}
      </p>

      <div style="display: flex; gap: 8px; align-items: center">
        <UiButton
          variant="primary"
          data-test="deploy-hook-trigger"
          :disabled="!canTrigger || action.pending.value || envInvalid"
          @click="trigger"
        >
          {{ action.pending.value ? t('deployHook.triggering') : t('deployHook.trigger') }}
        </UiButton>
        <NuxtLink v-if="lastResult && deploymentsTo" :to="deploymentsTo">
          {{ t('deployHook.viewDeployments') }}
        </NuxtLink>
      </div>
    </div>
  </section>
</template>
