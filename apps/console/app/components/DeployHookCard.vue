<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import {
  apiAppDeployHook,
  apiCreateDeployHook,
  apiListDeployHooks,
  apiRevokeDeployHook,
  apiWorkerDeployHook,
  consoleApi,
} from '~/composables/useConsoleApi'
import { useAction } from '~/composables/useAction'
import { useCopy } from '~/composables/useCopy'
import { useI18n } from '~/composables/useI18n'
import {
  deployHookCurl,
  deployHookPath,
  isValidDeployHookEnv,
  type CreatedDeployHookToken,
  type DeployHookBuild,
  type DeployHookKind,
  type DeployHookParams,
  type DeployHookResult,
  type DeployHookTokenInfo,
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
const origin = computed(() => (typeof window !== 'undefined' ? window.location.origin : ''))
const hookCurl = computed(() => deployHookCurl(hookPath.value, origin.value || null))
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

// ------------------------------------------------------ secret hook URLs
// Managed master-token-only on the plane; in a session without that grant
// the list read fails and the section shows the unavailable hint instead of
// pretending there are no tokens.
const secretHooks = ref<DeployHookTokenInfo[] | null>(null)
const secretState = ref<'loading' | 'ready' | 'unavailable'>('loading')
const secretLabel = ref('')
const createdSecret = ref<CreatedDeployHookToken | null>(null)
const revokeArmId = ref<string | null>(null)

async function loadSecretHooks() {
  try {
    const data = await apiListDeployHooks(props.kind, props.cell, props.teamId, props.name)
    secretHooks.value = data.hooks
    secretState.value = 'ready'
  } catch {
    secretHooks.value = null
    secretState.value = 'unavailable'
  }
}
onMounted(() => void loadSecretHooks())

const createdSecretUrl = computed(() =>
  createdSecret.value ? `${origin.value}${createdSecret.value.path}` : ''
)
const createdSecretCurl = computed(() =>
  createdSecret.value
    ? deployHookCurl(createdSecret.value.path, origin.value || null, { authorization: false })
    : ''
)
function fmtDate(iso: string | null): string {
  return iso ? new Date(iso).toLocaleString() : '—'
}

async function createSecretHook() {
  const label = secretLabel.value.trim()
  if (!label || action.pending.value) return
  const result = await action.run(
    () => apiCreateDeployHook(props.kind, props.cell, props.teamId, props.name, label),
    { success: t('deployHook.secretCreated') }
  )
  if (!result) return
  createdSecret.value = result
  secretLabel.value = ''
  await loadSecretHooks()
}

async function revokeSecretHook(hookId: string) {
  if (action.pending.value) return
  const result = await action.run(() =>
    apiRevokeDeployHook(props.kind, props.cell, props.teamId, props.name, hookId)
  )
  revokeArmId.value = null
  if (result) await loadSecretHooks()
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

      <div
        style="
          border-top: 1px solid var(--b1);
          padding-top: 14px;
          display: flex;
          flex-direction: column;
          gap: 10px;
        "
        data-deploy-hook-secret
      >
        <span class="sec-t" style="font-size: 13px">{{ t('deployHook.secretTitle') }}</span>
        <p class="muted" style="font-size: 12.5px; margin: 0">{{ t('deployHook.secretDesc') }}</p>
        <p v-if="secretState === 'unavailable'" class="muted" style="font-size: 12.5px; margin: 0">
          {{ t('deployHook.secretUnavailable') }}
        </p>
        <UiSkeleton v-else-if="secretState === 'loading'" :lines="2" />
        <template v-else-if="secretState === 'ready'">
          <div v-if="createdSecret" style="display: flex; flex-direction: column; gap: 6px">
            <span style="font-size: 12.5px">{{ t('deployHook.secretOnce') }}</span>
            <span style="display: flex; gap: 8px; align-items: center">
              <input
                :value="createdSecretUrl"
                class="inp mono"
                readonly
                data-test="deploy-hook-secret-url"
                :aria-label="t('deployHook.secretOnce')"
                style="flex: 1"
              />
              <UiButton
                variant="secondary"
                size="sm"
                data-test="deploy-hook-secret-copy-url"
                @click="copy(createdSecretUrl)"
              >
                {{ t('deployHook.copyUrl') }}
              </UiButton>
              <UiButton
                variant="secondary"
                size="sm"
                data-test="deploy-hook-secret-copy-curl"
                @click="copy(createdSecretCurl)"
              >
                {{ t('deployHook.copyCurl') }}
              </UiButton>
            </span>
            <span class="muted" style="font-size: 12.5px">{{
              t('deployHook.secretParamsHint')
            }}</span>
          </div>
          <div style="display: flex; gap: 8px; align-items: center">
            <input
              v-model="secretLabel"
              class="inp"
              data-test="deploy-hook-secret-label"
              :aria-label="t('deployHook.secretLabel')"
              :placeholder="t('deployHook.secretLabelPlaceholder')"
              maxlength="80"
              style="flex: 1; max-width: 240px"
            />
            <UiButton
              variant="secondary"
              size="sm"
              data-test="deploy-hook-secret-create"
              :disabled="!secretLabel.trim() || action.pending.value"
              @click="createSecretHook"
            >
              {{ t('deployHook.secretCreate') }}
            </UiButton>
          </div>
          <p v-if="!secretHooks?.length" class="muted" style="font-size: 12.5px; margin: 0">
            {{ t('deployHook.secretListEmpty') }}
          </p>
          <ul
            v-else
            style="
              list-style: none;
              margin: 0;
              padding: 0;
              display: flex;
              flex-direction: column;
              gap: 6px;
            "
          >
            <li
              v-for="hook in secretHooks"
              :key="hook.id"
              style="display: flex; gap: 8px; align-items: center; font-size: 13px"
            >
              <span style="font-weight: 600">{{ hook.label }}</span>
              <span class="muted mono" style="font-size: 12px">{{ hook.id }}</span>
              <span class="muted" style="font-size: 12.5px">
                {{
                  hook.revokedAt
                    ? t('deployHook.secretRevoked')
                    : t('deployHook.secretLastUsed', {
                        when: hook.lastUsedAt
                          ? fmtDate(hook.lastUsedAt)
                          : t('deployHook.secretNeverUsed'),
                      })
                }}
              </span>
              <UiBadge v-if="hook.revokedAt" tone="err" dot>{{
                t('deployHook.secretRevoked')
              }}</UiBadge>
              <template v-else-if="revokeArmId === hook.id">
                <UiButton
                  variant="secondary"
                  size="sm"
                  class="danger"
                  data-test="deploy-hook-secret-revoke-confirm"
                  :disabled="action.pending.value"
                  @click="revokeSecretHook(hook.id)"
                >
                  {{ t('deployHook.secretRevokeConfirm') }}
                </UiButton>
                <UiButton variant="secondary" size="sm" @click="revokeArmId = null">
                  {{ t('common.cancel') }}
                </UiButton>
              </template>
              <UiButton
                v-else
                variant="secondary"
                size="sm"
                data-test="deploy-hook-secret-revoke"
                :disabled="action.pending.value"
                @click="revokeArmId = hook.id"
              >
                {{ t('deployHook.secretRevoke') }}
              </UiButton>
            </li>
          </ul>
        </template>
      </div>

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
