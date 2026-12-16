<script setup lang="ts">
import type { GitBranchTip, GitCatalogRepository, GitSource } from '~/composables/useConsoleApi'
import { useI18n } from '~/composables/useI18n'

const props = defineProps<{
  installationId: string
  /**
   * Catalog endpoint override (the full `.../installations/{id}/catalog`
   * path, e.g. the container-scoped route for app sources). Omit the query
   * string; pagination is appended here.
   */
  catalogBase?: string
  /** Validation state owned by the parent form. */
  invalid?: boolean
  errorId?: string
}>()
const emit = defineEmits<{ select: [source: GitSource | null] }>()
const { t } = useI18n()
const repositories = ref<GitCatalogRepository[]>([])
const branches = ref<GitBranchTip[]>([])
const repositoryId = ref(0)
const branchName = ref('')
const nextRepos = ref<number | null>(1)
const nextBranches = ref<number | null>(null)
const loading = ref(false)
const error = ref('')
const errorKind = ref<'repositories' | 'branches'>('repositories')
const selectedRepo = computed(() =>
  repositories.value.find((repo) => repo.id === repositoryId.value)
)
const repositoryInvalid = computed(() => props.invalid === true && repositoryId.value === 0)
const branchInvalid = computed(
  () => props.invalid === true && repositoryId.value !== 0 && !branchName.value
)
let generation = 0
/* Identity of the last emitted selection. Loading more branches grows
 * `branches` without changing the selection, and parents reset dependent
 * state (such as a detection preview) on every `select`. */
let lastSelection: string | undefined

function select(source: GitSource | null) {
  const identity = source ? `${source.repository}\n${source.branch}\n${source.commitSha}` : ''
  if (identity === lastSelection) return
  lastSelection = identity
  emit('select', source)
}

function catalogEndpoint(): string {
  if (props.catalogBase) return props.catalogBase
  return '/api/v1/git-deploy/installations/' + encodeURIComponent(props.installationId) + '/catalog'
}

function catalogUrl(page: number): string {
  const base = catalogEndpoint()
  return `${base}${base.includes('?') ? '&' : '?'}page=${page}`
}

async function load(kind: 'repositories' | 'branches', page: number) {
  if (!props.installationId) return
  const token = ++generation
  loading.value = true
  error.value = ''
  try {
    const base = catalogUrl(page)
    if (kind === 'repositories') {
      const result = await consoleApi<{
        repositories: GitCatalogRepository[]
        nextPage: number | null
      }>(base)
      if (generation !== token) return
      repositories.value = [
        ...new Map(
          [...repositories.value, ...result.repositories].map((repo) => [repo.id, repo])
        ).values(),
      ]
      nextRepos.value = result.nextPage
    } else {
      const result = await consoleApi<{ branches: GitBranchTip[]; nextPage: number | null }>(
        base + '&repositoryId=' + repositoryId.value
      )
      if (generation !== token) return
      branches.value = [
        ...new Map(
          [...branches.value, ...result.branches].map((branch) => [branch.name, branch])
        ).values(),
      ]
      nextBranches.value = result.nextPage
      if (
        !branchName.value &&
        result.branches.some((branch) => branch.name === selectedRepo.value?.defaultBranch)
      ) {
        branchName.value = selectedRepo.value!.defaultBranch
      }
    }
  } catch (e) {
    if (generation === token) {
      error.value = e instanceof Error ? e.message : String(e)
      errorKind.value = kind
    }
  } finally {
    if (generation === token) loading.value = false
  }
}

function retryFailedLoad() {
  void load(errorKind.value, 1)
}
watch(
  () => [props.installationId, props.catalogBase],
  () => {
    ++generation
    repositories.value = []
    repositoryId.value = 0
    branches.value = []
    branchName.value = ''
    error.value = ''
    errorKind.value = 'repositories'
    loading.value = false
    nextRepos.value = 1
    nextBranches.value = null
    select(null)
    if (props.installationId) void load('repositories', 1)
  },
  { immediate: true }
)
watch(repositoryId, (id) => {
  branches.value = []
  branchName.value = ''
  select(null)
  nextBranches.value = id ? 1 : null
  if (id) void load('branches', 1)
})
watch([selectedRepo, branchName, branches], () => {
  const repo = selectedRepo.value
  const branch = branches.value.find((entry) => entry.name === branchName.value)
  select(
    repo && branch ? { repository: repo.name, branch: branch.name, commitSha: branch.sha } : null
  )
})
onBeforeUnmount(() => {
  ++generation
})
</script>
<template>
  <div class="git-source">
    <div class="gsp-row">
      <label class="control-field"
        >{{ t('gitSource.authorizedRepository') }}
        <UiSelect
          v-model.number="repositoryId"
          :aria-label="t('gitSource.authorizedRepository')"
          :aria-invalid="repositoryInvalid ? 'true' : undefined"
          :aria-describedby="repositoryInvalid && errorId ? errorId : undefined"
        >
          <option :value="0" disabled>{{ t('gitSource.selectRepository') }}</option>
          <option v-for="repo in repositories" :key="repo.id" :value="repo.id">{{
            repo.name
          }}</option>
        </UiSelect>
      </label>
      <UiButton
        v-if="nextRepos"
        size="sm"
        :disabled="loading || !installationId"
        @click="load('repositories', nextRepos)"
        >{{ t('gitSource.loadRepositories') }}</UiButton
      >
    </div>
    <div v-if="repositoryId" class="gsp-row">
      <label class="control-field"
        >{{ t('gitSource.repositoryBranch') }}
        <UiSelect
          v-model="branchName"
          :aria-label="t('gitSource.repositoryBranch')"
          :aria-invalid="branchInvalid ? 'true' : undefined"
          :aria-describedby="branchInvalid && errorId ? errorId : undefined"
        >
          <option value="" disabled>{{ t('gitSource.selectBranch') }}</option>
          <option v-for="branch in branches" :key="branch.name">{{ branch.name }}</option>
        </UiSelect>
      </label>
      <UiButton
        v-if="nextBranches"
        size="sm"
        :disabled="loading"
        @click="load('branches', nextBranches)"
        >{{ t('gitSource.loadBranches') }}</UiButton
      >
    </div>
    <span v-if="loading" class="gsp-note" role="status">{{ t('common.loading') }}</span>
    <div v-else-if="error" class="gsp-state">
      <span class="gsp-err" role="alert">{{ error }}</span>
      <UiButton size="sm" variant="secondary" :disabled="loading" @click="retryFailedLoad">{{
        t('common.retry')
      }}</UiButton>
    </div>
    <div v-else-if="installationId && !repositories.length" class="gsp-state">
      <span class="gsp-note">{{ t('gitSource.noAccessibleRepositories') }}</span>
      <UiButton
        size="sm"
        variant="secondary"
        :disabled="loading"
        @click="load('repositories', 1)"
        >{{ t('common.retry') }}</UiButton
      >
    </div>
    <div v-else-if="repositoryId && !branches.length" class="gsp-state">
      <span class="gsp-note">{{ t('gitSource.noBranches') }}</span>
      <UiButton size="sm" variant="secondary" :disabled="loading" @click="load('branches', 1)">{{
        t('common.retry')
      }}</UiButton>
    </div>
  </div>
</template>
<style scoped>
.git-source {
  display: grid;
  gap: 10px;
}
.gsp-row {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: 10px;
}
.gsp-row select {
  min-width: 200px;
  max-width: 100%;
}
.gsp-state {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.gsp-note {
  color: var(--t3);
  font-size: 12.5px;
}
.gsp-err {
  color: var(--err);
  font-size: 13px;
}
</style>
