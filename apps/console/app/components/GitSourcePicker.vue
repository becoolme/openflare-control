<script setup lang="ts">
/**
 * Repository and branch picker for one GitHub installation.
 *
 * Repositories load as soon as an installation is chosen: every catalog page
 * is fetched in turn (up to AUTO_REPOSITORY_PAGES) so the searchable list
 * covers the whole account. GitHub's installation repository list has no
 * search or sort, so filtering and the "recently updated" order both run over
 * the loaded list, using the catalog's `pushedAt`.
 */
import { nextTick, useId } from 'vue'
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
const { t, locale } = useI18n()

/** Catalog pages (100 repositories each) fetched without a click. */
const AUTO_REPOSITORY_PAGES = 10
/** Rows shown while the search box is empty. */
const RECENT_LIMIT = 8
/** Rows rendered for a search, so a huge account stays responsive. */
const MATCH_LIMIT = 50

const repositories = ref<GitCatalogRepository[]>([])
const branches = ref<GitBranchTip[]>([])
const repositoryId = ref(0)
const branchName = ref('')
const nextRepos = ref<number | null>(null)
const repoPagesLoaded = ref(0)
const nextBranches = ref<number | null>(null)
const reposLoading = ref(false)
const reposAnswered = ref(false)
const branchesLoading = ref(false)
const error = ref('')
const errorKind = ref<'repositories' | 'branches'>('repositories')
const errorPage = ref(1)
const selectedRepo = computed(() =>
  repositories.value.find((repo) => repo.id === repositoryId.value)
)
const repositoryInvalid = computed(() => props.invalid === true && repositoryId.value === 0)
const branchInvalid = computed(
  () => props.invalid === true && repositoryId.value !== 0 && !branchName.value
)
const loading = computed(() => reposLoading.value || branchesLoading.value)
/* Repository and branch reads have their own generations: a branch read for
 * the chosen repository must not cancel the remaining repository pages. */
let repoGeneration = 0
let branchGeneration = 0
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

/**
 * Fetch repository pages from `page` on. With `follow`, keep going until the
 * catalog ends or the automatic page budget is spent.
 */
async function loadRepositories(page: number, follow: boolean) {
  if (!props.installationId) return
  const token = ++repoGeneration
  reposLoading.value = true
  if (errorKind.value === 'repositories') error.value = ''
  let current: number | null = page
  try {
    while (current !== null) {
      const result: { repositories: GitCatalogRepository[]; nextPage: number | null } =
        await consoleApi(catalogUrl(current))
      if (repoGeneration !== token) return
      repositories.value = [
        ...new Map(
          [...repositories.value, ...result.repositories].map((repo) => [repo.id, repo])
        ).values(),
      ]
      repoPagesLoaded.value += 1
      reposAnswered.value = true
      nextRepos.value = result.nextPage
      current =
        follow && result.nextPage !== null && repoPagesLoaded.value < AUTO_REPOSITORY_PAGES
          ? result.nextPage
          : null
    }
  } catch (e) {
    if (repoGeneration === token) {
      error.value = e instanceof Error ? e.message : String(e)
      errorKind.value = 'repositories'
      errorPage.value = current ?? page
    }
  } finally {
    if (repoGeneration === token) reposLoading.value = false
  }
}

async function loadBranches(page: number) {
  if (!props.installationId || !repositoryId.value) return
  const token = ++branchGeneration
  branchesLoading.value = true
  if (errorKind.value === 'branches') error.value = ''
  try {
    const result = await consoleApi<{ branches: GitBranchTip[]; nextPage: number | null }>(
      catalogUrl(page) + '&repositoryId=' + repositoryId.value
    )
    if (branchGeneration !== token) return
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
  } catch (e) {
    if (branchGeneration === token) {
      error.value = e instanceof Error ? e.message : String(e)
      errorKind.value = 'branches'
      errorPage.value = page
    }
  } finally {
    if (branchGeneration === token) branchesLoading.value = false
  }
}

function retryFailedLoad() {
  if (errorKind.value === 'branches') void loadBranches(errorPage.value)
  else void loadRepositories(errorPage.value, true)
}

function reloadRepositories() {
  repoPagesLoaded.value = 0
  void loadRepositories(1, true)
}

/* ---------- searchable repository combobox ---------- */
const query = ref('')
const open = ref(false)
const active = ref(0)
const comboId = `gsp-repo-${useId()}`
const listId = `${comboId}-list`

function activityTime(repo: GitCatalogRepository): number {
  const parsed = repo.pushedAt ? Date.parse(repo.pushedAt) : NaN
  return Number.isFinite(parsed) ? parsed : -Infinity
}

/** Most recently pushed first; repositories without a time sort by name. */
const byRecency = computed(() =>
  [...repositories.value].sort(
    (a, b) => activityTime(b) - activityTime(a) || a.name.localeCompare(b.name)
  )
)

const searching = computed(() => {
  const text = query.value.trim()
  return text !== '' && text !== selectedRepo.value?.name
})

const matches = computed(() => {
  if (!searching.value) return byRecency.value.slice(0, RECENT_LIMIT)
  const needle = query.value.trim().toLowerCase()
  const leaf = (name: string) => name.slice(name.indexOf('/') + 1).toLowerCase()
  const hits = byRecency.value.filter((repo) => repo.name.toLowerCase().includes(needle))
  // Repository names that start with the search come before other matches.
  const prefix = hits.filter((repo) => leaf(repo.name).startsWith(needle))
  const rest = hits.filter((repo) => !leaf(repo.name).startsWith(needle))
  return [...prefix, ...rest].slice(0, MATCH_LIMIT)
})

const pushedFormat = computed(
  () => new Intl.DateTimeFormat(locale.value, { year: 'numeric', month: 'short', day: 'numeric' })
)
function pushedLabel(repo: GitCatalogRepository): string {
  const at = activityTime(repo)
  return Number.isFinite(at) ? pushedFormat.value.format(at) : ''
}

function openList() {
  if (open.value) return
  open.value = true
  active.value = 0
}

function closeList() {
  open.value = false
  // Leaving the box with half-typed text shows the current choice again.
  if (selectedRepo.value) query.value = selectedRepo.value.name
}

function choose(repo: GitCatalogRepository) {
  repositoryId.value = repo.id
  query.value = repo.name
  open.value = false
}

function onQueryInput() {
  openList()
  active.value = 0
  if (repositoryId.value && query.value.trim() !== selectedRepo.value?.name) {
    repositoryId.value = 0
  }
}

function reveal() {
  void nextTick(() =>
    document.getElementById(`${listId}-opt-${active.value}`)?.scrollIntoView?.({ block: 'nearest' })
  )
}

function onQueryKeydown(event: KeyboardEvent) {
  const count = matches.value.length
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault()
    if (!open.value) {
      openList()
      return
    }
    if (!count) return
    const step = event.key === 'ArrowDown' ? 1 : -1
    active.value = (active.value + step + count) % count
    reveal()
  } else if (event.key === 'Enter') {
    if (!open.value) return
    event.preventDefault()
    const repo = matches.value[active.value]
    if (repo) choose(repo)
  } else if (event.key === 'Escape') {
    if (!open.value) return
    event.preventDefault()
    event.stopPropagation()
    closeList()
  }
}

watch(
  () => [props.installationId, props.catalogBase],
  () => {
    ++repoGeneration
    ++branchGeneration
    repositories.value = []
    repositoryId.value = 0
    branches.value = []
    branchName.value = ''
    error.value = ''
    errorKind.value = 'repositories'
    reposLoading.value = false
    reposAnswered.value = false
    branchesLoading.value = false
    nextRepos.value = null
    repoPagesLoaded.value = 0
    nextBranches.value = null
    query.value = ''
    open.value = false
    select(null)
    if (props.installationId) void loadRepositories(1, true)
  },
  { immediate: true }
)
watch(repositoryId, (id) => {
  ++branchGeneration
  branches.value = []
  branchName.value = ''
  branchesLoading.value = false
  if (errorKind.value === 'branches') error.value = ''
  select(null)
  nextBranches.value = id ? 1 : null
  if (id) void loadBranches(1)
})
watch([selectedRepo, branchName, branches], () => {
  const repo = selectedRepo.value
  const branch = branches.value.find((entry) => entry.name === branchName.value)
  select(
    repo && branch ? { repository: repo.name, branch: branch.name, commitSha: branch.sha } : null
  )
})
onBeforeUnmount(() => {
  ++repoGeneration
  ++branchGeneration
})
</script>
<template>
  <div class="git-source">
    <div class="gsp-row">
      <div class="control-field gsp-repo-field">
        <label :for="comboId">{{ t('gitSource.authorizedRepository') }}</label>
        <div class="gsp-combo">
          <input
            :id="comboId"
            v-model="query"
            class="inp"
            type="text"
            role="combobox"
            autocomplete="off"
            spellcheck="false"
            aria-autocomplete="list"
            data-git-repository-search
            :aria-label="t('gitSource.authorizedRepository')"
            :placeholder="t('gitSource.searchRepositories')"
            :aria-expanded="open ? 'true' : 'false'"
            :aria-controls="listId"
            :aria-activedescendant="open && matches.length ? `${listId}-opt-${active}` : undefined"
            :aria-invalid="repositoryInvalid ? 'true' : undefined"
            :aria-describedby="repositoryInvalid && errorId ? errorId : undefined"
            @focus="openList"
            @click="openList"
            @input="onQueryInput"
            @keydown="onQueryKeydown"
            @blur="closeList"
          />
          <ul
            v-show="open"
            :id="listId"
            class="gsp-list"
            role="listbox"
            :aria-label="t('gitSource.repositorySuggestions')"
            data-git-repository-list
            @mousedown.prevent
          >
            <li v-if="!searching && matches.length" class="gsp-list-head" role="presentation">
              {{ t('gitSource.recentRepositories') }}
            </li>
            <li
              v-for="(repo, index) in matches"
              :id="`${listId}-opt-${index}`"
              :key="repo.id"
              class="gsp-opt"
              role="option"
              :data-repository="repo.name"
              :aria-selected="repo.id === repositoryId ? 'true' : 'false'"
              :class="{ 'is-active': index === active, 'is-selected': repo.id === repositoryId }"
              @mousemove="active = index"
              @click="choose(repo)"
            >
              <span class="gsp-opt-name">{{ repo.name }}</span>
              <span v-if="pushedLabel(repo)" class="gsp-opt-meta">{{ pushedLabel(repo) }}</span>
            </li>
            <li
              v-if="reposLoading"
              class="gsp-list-note"
              role="presentation"
              data-git-repositories-loading
            >
              {{ t('common.loading') }}
            </li>
            <li
              v-else-if="reposAnswered && repositories.length && !matches.length"
              class="gsp-list-note"
              role="presentation"
            >
              {{ t('common.noMatches') }}
            </li>
            <li
              v-if="!reposLoading && nextRepos"
              class="gsp-list-more"
              role="presentation"
              data-git-more-repositories
              @click="loadRepositories(nextRepos, false)"
            >
              {{ t('gitSource.loadMoreRepositories', { count: repositories.length }) }}
            </li>
          </ul>
        </div>
      </div>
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
        :disabled="branchesLoading"
        @click="loadBranches(nextBranches)"
        >{{ t('gitSource.loadBranches') }}</UiButton
      >
    </div>
    <span v-if="loading && !open" class="gsp-note" role="status">{{ t('common.loading') }}</span>
    <div v-else-if="error" class="gsp-state">
      <span class="gsp-err" role="alert">{{ error }}</span>
      <UiButton size="sm" variant="secondary" :disabled="loading" @click="retryFailedLoad">{{
        t('common.retry')
      }}</UiButton>
    </div>
    <div v-else-if="installationId && reposAnswered && !repositories.length" class="gsp-state">
      <span class="gsp-note">{{ t('gitSource.noAccessibleRepositories') }}</span>
      <UiButton size="sm" variant="secondary" :disabled="loading" @click="reloadRepositories">{{
        t('common.retry')
      }}</UiButton>
    </div>
    <div v-else-if="repositoryId && !branchesLoading && !branches.length" class="gsp-state">
      <span class="gsp-note">{{ t('gitSource.noBranches') }}</span>
      <UiButton size="sm" variant="secondary" :disabled="loading" @click="loadBranches(1)">{{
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
.gsp-repo-field {
  flex: 1 1 320px;
  max-width: 520px;
}
.gsp-combo {
  position: relative;
}
.gsp-combo > .inp {
  width: 100%;
}
.gsp-list {
  position: absolute;
  z-index: 50;
  top: calc(100% + 4px);
  left: 0;
  right: 0;
  max-height: 320px;
  overflow-y: auto;
  margin: 0;
  padding: 4px;
  list-style: none;
  background: var(--s2);
  border: 1px solid var(--b2);
  border-radius: 10px;
  box-shadow: 0 16px 40px rgba(0, 0, 0, 0.35);
  font-size: 13px;
  color: var(--t2);
}
.gsp-list-head {
  padding: 4px 9px 6px;
  color: var(--t3);
  font-size: 11.5px;
}
.gsp-opt {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 30px;
  padding: 0 9px;
  border-radius: 6px;
  cursor: pointer;
  user-select: none;
}
.gsp-opt.is-active {
  background: var(--s3);
  color: var(--t1);
}
.gsp-opt.is-selected {
  color: var(--t1);
  font-weight: 500;
}
.gsp-opt-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.gsp-opt-meta {
  flex: none;
  color: var(--t3);
  font-size: 11.5px;
}
.gsp-list-note {
  padding: 6px 9px;
  color: var(--t3);
}
.gsp-list-more {
  padding: 6px 9px;
  color: var(--accent);
  cursor: pointer;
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
