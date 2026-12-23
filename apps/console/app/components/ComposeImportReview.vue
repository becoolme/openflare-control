<script setup lang="ts">
import { useI18n } from '~/composables/useI18n'
import { onBeforeUnmount } from 'vue'
import {
  composeDiffValue,
  composeImportApiPath,
  type ComposeDeployResult,
  type ComposePreview,
  type ComposePreviewService,
} from '~/utils/standaloneContainers'
import { useDirtyGuard } from '~/composables/useDirtyGuard'

/**
 * Compose import review screen. The plane compiles the file and returns an
 * HMAC revision of the exact authored text. Deploy resends the same text and
 * revision, so a file that changed after review is refused instead of being
 * applied silently.
 */
const props = defineProps<{ cell: string; team: string }>()
const emit = defineEmits<{
  'busy-change': [busy: boolean]
}>()
const action = useAction()
const { t } = useI18n()
watch(action.pending, (busy) => emit('busy-change', busy), { immediate: true, flush: 'sync' })
onBeforeUnmount(() => {
  if (action.pending.value) emit('busy-change', false)
})

const text = ref('')
const project = ref('')
const environment = ref('production')
const preview = ref<ComposePreview | null>(null)
const deployed = ref<ComposeDeployResult | null>(null)
const confirmed = ref(false)
const error = ref<string | null>(null)
const revisionChanged = ref(false)

const errors = computed(
  () => preview.value?.issues.filter((issue) => issue.severity === 'error') ?? []
)
const warnings = computed(
  () => preview.value?.issues.filter((issue) => issue.severity === 'warning') ?? []
)
const canReview = computed(() => !!props.cell && !!props.team && text.value.trim().length > 0)
const composeDirty = computed(
  () =>
    deployed.value === null &&
    (text.value !== '' || project.value !== '' || environment.value !== 'production')
)
useDirtyGuard(composeDirty)

function resetReview() {
  preview.value = null
  deployed.value = null
  confirmed.value = false
  revisionChanged.value = false
}
// Editing any reviewed input invalidates the preview: the old revision and
// confirmation must not stay deployable for text that was never reviewed.
watch([text, project, environment], () => {
  if (preview.value || deployed.value || confirmed.value) resetReview()
})

async function review() {
  if (!canReview.value) return
  error.value = null
  resetReview()
  const reviewed = { text: text.value, project: project.value, environment: environment.value }
  let result: ComposePreview | undefined
  try {
    result = await action.run(
      () =>
        consoleApi<ComposePreview>(composeImportApiPath(props.cell, props.team, 'import'), {
          method: 'POST',
          body: {
            compose: text.value,
            ...(project.value ? { project: project.value } : {}),
            environment: environment.value,
          },
        }),
      { success: t('composeImport.toast.reviewed') }
    )
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
    return
  }
  if (result === undefined) {
    error.value = action.error.value ?? t('composeImport.reviewFailed')
    return
  }
  // The operator may have edited the input while the review was in flight;
  // never attach the returned revision to text it did not review.
  if (
    text.value !== reviewed.text ||
    project.value !== reviewed.project ||
    environment.value !== reviewed.environment
  ) {
    error.value = t('composeImport.inputChanged')
    return
  }
  preview.value = result
}

async function deploy() {
  if (!preview.value || !preview.value.canDeploy || !confirmed.value) return
  error.value = null
  revisionChanged.value = false
  let result: ComposeDeployResult | undefined
  try {
    result = await action.run(
      () =>
        consoleApi<ComposeDeployResult>(composeImportApiPath(props.cell, props.team, 'deploy'), {
          method: 'POST',
          body: {
            compose: text.value,
            ...(project.value ? { project: project.value } : {}),
            environment: environment.value,
            revision: preview.value!.revision,
            confirm: true,
          },
        }),
      { success: t('composeImport.toast.deployed') }
    )
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
    revisionChanged.value = e instanceof Error && /revision|changed since/i.test(e.message)
    return
  }
  if (result === undefined) {
    error.value = action.error.value ?? t('composeImport.deployFailed')
    const detail = action.errorDetail.value
    revisionChanged.value =
      detail?.code === 'OF_COMPOSE_REVISION_MISMATCH' ||
      /revision|changed since/i.test(error.value ?? '')
    return
  }
  deployed.value = result
  preview.value = null
  confirmed.value = false
}

function changeSummary(service: ComposePreviewService): string {
  if (service.action === 'conflict') return t('composeImport.change.conflict')
  if (service.action === 'resume') return t('composeImport.change.resume')
  return t('composeImport.change.new')
}

function counted(key: string, count: number): string {
  return t(`composeImport.${key}.${count === 1 ? 'one' : 'many'}`, { count })
}
</script>

<template>
  <section class="card csf-sec" data-compose-review>
    <div class="ch-h">
      <span class="t">docker-compose.yml</span>
      <UiBadge v-if="preview" :tone="preview.canDeploy ? 'ok' : 'warn'" dot>
        {{ counted('services', preview.services.length) }}
      </UiBadge>
    </div>
    <p class="csf-hint" style="margin-top: 0">
      {{ t('composeImport.intro') }}
    </p>
    <label class="csf-f">
      <span class="csf-l">{{ t('composeImport.composeFile') }}</span>
      <textarea
        v-model="text"
        class="inp mono"
        rows="14"
        spellcheck="false"
        :aria-label="t('composeImport.composeFile')"
        placeholder='services:&#10;  web:&#10;    image: nginx:1.27&#10;    ports: ["8080:80"]'
        data-compose-text
      />
    </label>
    <div class="csf-row">
      <label class="csf-f">
        <span class="csf-l">{{ t('composeImport.project') }}</span>
        <input
          v-model="project"
          class="inp mono"
          :placeholder="t('composeImport.projectPlaceholder')"
          :aria-label="t('composeImport.project')"
          data-compose-project
        />
      </label>
      <label class="csf-f">
        <span class="csf-l">{{ t('composeImport.environment') }}</span>
        <input
          v-model="environment"
          class="inp mono"
          placeholder="production"
          :aria-label="t('composeImport.environment')"
          data-compose-environment
        />
      </label>
    </div>
    <div style="display: flex; justify-content: flex-end; gap: 8px">
      <UiButton
        variant="primary"
        type="button"
        :disabled="!canReview || action.pending.value"
        data-compose-import
        @click="review"
      >
        {{ action.pending.value ? t('composeImport.reviewing') : t('composeImport.reviewImport') }}
      </UiButton>
    </div>
  </section>

  <UiBanner v-if="error" tone="err" icon="warn" role="alert" data-compose-error>
    {{ error }}
    <template v-if="revisionChanged">{{ t('composeImport.revisionChanged') }}</template>
  </UiBanner>

  <section v-if="deployed" class="card csf-sec" data-compose-deployed>
    <div class="ch-h"
      ><span class="t">{{ t('composeImport.deployedTitle') }}</span
      ><UiBadge tone="ok" dot>{{ t('composeImport.done') }}</UiBadge></div
    >
    <p class="csf-hint" style="margin-top: 0">
      <I18nText keypath="composeImport.deployedBody">
        <template #target
          ><span class="mono"
            >{{ deployed.compose.project }}/{{ deployed.compose.environment }}</span
          ></template
        >
      </I18nText>
    </p>
    <ul style="margin: 0; padding-left: 18px; display: flex; flex-direction: column; gap: 6px">
      <li v-for="service in deployed.services" :key="service.name">
        <NuxtLink
          :to="{
            path: `/apps/${encodeURIComponent(service.name)}`,
            query: { team: service.container.teamId },
          }"
          class="mono"
        >
          {{ service.name }}
        </NuxtLink>
        <span class="dim sm"> {{ t('composeImport.deployed') }}</span>
      </li>
    </ul>
    <p v-if="deployed.skippedServices.length" class="csf-hint">
      <I18nText keypath="composeImport.skippedProfiles">
        <template #profiles
          ><span class="mono">{{ deployed.skippedServices.join(', ') }}</span></template
        >
      </I18nText>
    </p>
  </section>

  <template v-if="preview && !deployed">
    <section class="card csf-sec" data-compose-issues>
      <div class="ch-h">
        <span class="t">{{ t('composeImport.review') }}</span>
        <UiBadge :tone="preview.canDeploy ? 'ok' : 'err'" dot>
          {{
            preview.canDeploy
              ? t('composeImport.readyToDeploy')
              : t('composeImport.blocking', { count: errors.length })
          }}
        </UiBadge>
      </div>
      <div class="nc-kv">
        <div
          ><span class="muted">{{ t('composeImport.revision') }}</span
          ><span class="mono" data-compose-revision>{{ preview.revision.slice(0, 16) }}…</span></div
        >
        <div
          ><span class="muted">{{ t('composeImport.target') }}</span
          ><span class="mono"
            >{{ preview.compose.project }}/{{ preview.compose.environment }}</span
          ></div
        >
      </div>
      <ul v-if="errors.length" role="alert" class="nc-errs" data-compose-errors>
        <li v-for="issue in errors" :key="`${issue.code}-${issue.path}`">
          <span class="mono">{{ issue.path }}</span> — {{ issue.message }}
        </li>
      </ul>
      <ul
        v-if="warnings.length"
        class="csf-hint"
        style="margin: 8px 0 0; padding-left: 18px"
        data-compose-warnings
      >
        <li v-for="issue in warnings" :key="`${issue.code}-${issue.path}`">
          <span class="mono">{{ issue.path }}</span> — {{ issue.message }}
        </li>
      </ul>
      <p v-if="preview.skippedServices.length" class="csf-hint">
        <I18nText keypath="composeImport.skippedProfiles">
          <template #profiles
            ><span class="mono">{{ preview.skippedServices.join(', ') }}</span></template
          >
        </I18nText>
      </p>
    </section>

    <section
      v-for="service in preview.services"
      :key="service.name"
      class="card csf-sec"
      :data-compose-service="service.name"
    >
      <div class="ch-h">
        <span class="t mono">{{ service.name }}</span>
        <UiBadge :tone="service.action === 'conflict' ? 'warn' : 'ok'" dot>{{
          t(`composeImport.action.${service.action}`)
        }}</UiBadge>
      </div>
      <p class="csf-hint" style="margin-top: 0">
        {{ service.service.image }} · {{ counted('ports', service.service.ports.length) }} ·
        {{ counted('volumes', service.service.volumes.length) }} ·
        {{ counted('replicas', service.service.replicas) }} ·
        {{ changeSummary(service) }}
      </p>
      <table v-if="service.changes.length" class="nc-diff">
        <thead
          ><tr
            ><th>{{ t('composeImport.col.field') }}</th
            ><th>{{ t('composeImport.col.deployed') }}</th
            ><th>{{ t('composeImport.col.afterImport') }}</th></tr
          ></thead
        >
        <tbody>
          <tr
            v-for="change in service.changes"
            :key="change.field"
            :data-compose-change="change.field"
          >
            <td class="mono">{{ change.field }}</td>
            <td class="mono dim">{{ composeDiffValue(change.from) }}</td>
            <td class="mono">{{ composeDiffValue(change.to) }}</td>
          </tr>
        </tbody>
      </table>
      <p v-else-if="service.action === 'conflict'" class="csf-hint">{{
        t('composeImport.conflictMatch')
      }}</p>
      <p v-else-if="service.action === 'resume'" class="csf-hint">{{
        t('composeImport.resumeNote')
      }}</p>
      <div class="nc-kv" style="margin-top: 10px">
        <div
          ><span class="muted">{{ t('composeImport.kv.ports') }}</span
          ><span class="mono">{{
            service.service.ports.map((p) => `${p.containerPort}/tcp`).join(', ') || '—'
          }}</span></div
        >
        <div
          ><span class="muted">{{ t('composeImport.kv.envNames') }}</span
          ><span class="mono">{{
            [
              ...service.service.env.map((e) => e.name),
              ...service.service.secrets.map((s) => s.name),
            ].join(', ') || '—'
          }}</span></div
        >
        <div v-if="service.service.volumes.length"
          ><span class="muted">{{ t('composeImport.kv.volumes') }}</span
          ><span class="mono">{{
            service.service.volumes.map((v) => `${v.name}:${v.mountPath}`).join(', ')
          }}</span></div
        >
        <div v-if="service.service.dependsOn.length"
          ><span class="muted">{{ t('composeImport.kv.dependsOn') }}</span
          ><span class="mono">{{
            service.service.dependsOn.map((d) => d.service).join(', ')
          }}</span></div
        >
      </div>
    </section>

    <section class="card csf-sec" data-compose-confirm>
      <label class="csf-check" style="align-items: flex-start">
        <input
          v-model="confirmed"
          type="checkbox"
          :disabled="!preview.canDeploy"
          data-compose-confirm-input
        />
        <span>
          <I18nText
            keypath="composeImport.confirm"
            :params="{ services: counted('services', preview.services.length) }"
          >
            <template #revision
              ><span class="mono">{{ preview.revision.slice(0, 16) }}…</span></template
            >
            <template #target
              ><span class="mono"
                >{{ preview.compose.project }}/{{ preview.compose.environment }}</span
              ></template
            >
          </I18nText>
        </span>
      </label>
      <p class="csf-hint">{{ t('composeImport.orderHint') }}</p>
      <div style="display: flex; justify-content: flex-end">
        <UiButton
          variant="primary"
          type="button"
          :disabled="!preview.canDeploy || !confirmed || action.pending.value"
          data-compose-deploy
          @click="deploy"
        >
          {{
            action.pending.value
              ? t('composeImport.deploying')
              : t('composeImport.deployServices', { count: preview.services.length })
          }}
        </UiButton>
      </div>
    </section>
  </template>
</template>

<style>
.nc-diff {
  width: 100%;
  border-collapse: collapse;
  font-size: 12.5px;
}
.nc-diff th,
.nc-diff td {
  text-align: left;
  padding: 6px 8px;
  border-top: 1px solid var(--b1);
  vertical-align: top;
  word-break: break-word;
}
.nc-diff th {
  color: var(--t3);
  font-weight: 500;
}
</style>
