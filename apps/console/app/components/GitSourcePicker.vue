<script setup lang="ts">
import type { GitBranchTip, GitCatalogRepository, GitSource } from '~/composables/useConsoleApi'

const props = defineProps<{ installationId: string }>()
const emit = defineEmits<{ select: [source: GitSource | null] }>()
const repositories = ref<GitCatalogRepository[]>([])
const branches = ref<GitBranchTip[]>([])
const repositoryId = ref(0)
const branchName = ref('')
const nextRepos = ref<number | null>(1)
const nextBranches = ref<number | null>(null)
const loading = ref(false)
const error = ref('')
const selectedRepo = computed(() =>
  repositories.value.find((repo) => repo.id === repositoryId.value)
)
let generation = 0

async function load(kind: 'repositories' | 'branches', page: number) {
  if (!props.installationId) return
  const token = ++generation
  loading.value = true
  error.value = ''
  try {
    const base =
      '/api/v1/git-deploy/installations/' +
      encodeURIComponent(props.installationId) +
      '/catalog?page=' +
      page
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
    if (generation === token) error.value = e instanceof Error ? e.message : String(e)
  } finally {
    if (generation === token) loading.value = false
  }
}
watch(
  () => props.installationId,
  () => {
    ++generation
    repositories.value = []
    repositoryId.value = 0
    branches.value = []
    branchName.value = ''
    error.value = ''
    loading.value = false
    nextRepos.value = 1
    nextBranches.value = null
    emit('select', null)
    if (props.installationId) void load('repositories', 1)
  },
  { immediate: true }
)
watch(repositoryId, (id) => {
  branches.value = []
  branchName.value = ''
  emit('select', null)
  nextBranches.value = id ? 1 : null
  if (id) void load('branches', 1)
})
watch([selectedRepo, branchName, branches], () => {
  const repo = selectedRepo.value
  const branch = branches.value.find((entry) => entry.name === branchName.value)
  emit(
    'select',
    repo && branch ? { repository: repo.name, branch: branch.name, commitSha: branch.sha } : null
  )
})
onBeforeUnmount(() => {
  ++generation
})
</script>
<template>
  <div class="git-source">
    <label
      >Authorized repository
      <select v-model.number="repositoryId" aria-label="Authorized repository">
        <option :value="0" disabled>Select repository</option>
        <option v-for="repo in repositories" :key="repo.id" :value="repo.id">{{
          repo.name
        }}</option>
      </select>
    </label>
    <UiButton
      v-if="nextRepos"
      size="sm"
      :disabled="loading || !installationId"
      @click="load('repositories', nextRepos)"
      >Load repositories</UiButton
    >
    <template v-if="repositoryId">
      <label
        >Repository branch
        <select v-model="branchName" aria-label="Repository branch">
          <option value="" disabled>Select branch</option>
          <option v-for="branch in branches" :key="branch.name">{{ branch.name }}</option>
        </select>
      </label>
      <UiButton
        v-if="nextBranches"
        size="sm"
        :disabled="loading"
        @click="load('branches', nextBranches)"
        >Load branches</UiButton
      >
    </template>
    <span v-if="loading" role="status">Loading…</span>
    <span v-else-if="error" role="alert">{{ error }}</span>
    <span v-else-if="installationId && !repositories.length">No accessible repositories</span>
    <span v-else-if="repositoryId && !branches.length">No branches</span>
  </div>
</template>
<style scoped>
.git-source {
  display: grid;
  gap: 8px;
}
.git-source label {
  display: grid;
  gap: 4px;
}
.git-source select {
  min-width: 0;
  padding: 6px;
  color: inherit;
  background: var(--s2);
  border: 1px solid var(--b1);
  border-radius: 5px;
}
.git-source button {
  justify-self: start;
}
</style>
