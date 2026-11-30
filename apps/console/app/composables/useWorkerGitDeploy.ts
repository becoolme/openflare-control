import {
  ConsoleApiError,
  apiGitBinding,
  apiGitDeploymentJobs,
  apiGitInstallations,
} from '~/composables/useConsoleApi'
import type {
  GitDeploymentJobInfo,
  GitInstallationInfo,
  GitRepositoryBindingInfo,
  WorkerInfo,
} from '~/composables/useConsoleApi'

type Settled<T> = { value: T; error?: undefined } | { value?: undefined; error: unknown }

async function settle<T>(request: Promise<T>): Promise<Settled<T>> {
  try {
    return { value: await request }
  } catch (error) {
    return { error }
  }
}

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

const transportUnavailable = (error: unknown): boolean =>
  error instanceof ConsoleApiError && [0, 502, 503].includes(error.status)

/**
 * Reads the git-deploy foundation without letting an older/unconfigured plane
 * break the worker page. Binding 404 means "not connected"; endpoint/network
 * absence is exposed as `unavailable`; other server responses remain visible
 * as inline errors.
 */
export function useWorkerGitDeploy(worker: Ref<WorkerInfo | null>) {
  const { activeCell } = useCellSelection()
  const installations = ref<GitInstallationInfo[]>([])
  const binding = ref<GitRepositoryBindingInfo | null>(null)
  const latestJob = ref<GitDeploymentJobInfo | null>(null)
  const pending = ref(false)
  const unavailable = ref(false)
  const error = ref<string | null>(null)
  let refreshSeq = 0
  let loadedScope = ''

  function clear() {
    installations.value = []
    binding.value = null
    latestJob.value = null
    pending.value = false
    unavailable.value = false
    error.value = null
    loadedScope = ''
  }

  async function refresh() {
    const seq = ++refreshSeq
    const current = worker.value
    const cell = activeCell.value
    if (!current || !cell) {
      clear()
      return
    }
    const scopeKey = `${cell}/${current.teamId}/${current.name}`
    if (loadedScope !== scopeKey) {
      binding.value = null
      latestJob.value = null
      loadedScope = scopeKey
    }
    pending.value = true
    unavailable.value = false
    error.value = null

    try {
      const data = await apiGitInstallations()
      if (seq !== refreshSeq) return
      installations.value = data.installations
    } catch (installationsError) {
      if (seq !== refreshSeq) return
      installations.value = []
      binding.value = null
      latestJob.value = null
      if (installationsError instanceof ConsoleApiError && installationsError.status === 404) {
        unavailable.value = true
      } else if (transportUnavailable(installationsError)) {
        unavailable.value = true
      } else {
        error.value = messageOf(installationsError)
      }
      pending.value = false
      return
    }

    const scope = { cell, teamId: current.teamId, name: current.name }
    const [bindingResult, jobsResult] = await Promise.all([
      settle(apiGitBinding(scope.cell, scope.teamId, scope.name)),
      settle(apiGitDeploymentJobs(scope.cell, scope.teamId, scope.name, 1)),
    ])
    if (seq !== refreshSeq) return

    if (bindingResult.value) {
      binding.value = bindingResult.value.binding
    } else if (
      bindingResult.error instanceof ConsoleApiError &&
      bindingResult.error.status === 404 &&
      bindingResult.error.code === 'VRT_GIT_BINDING_NOT_FOUND'
    ) {
      binding.value = null
    } else if (
      (bindingResult.error instanceof ConsoleApiError && bindingResult.error.status === 404) ||
      transportUnavailable(bindingResult.error)
    ) {
      binding.value = null
      unavailable.value = true
    } else {
      binding.value = null
      error.value = messageOf(bindingResult.error)
    }

    if (jobsResult.value) {
      latestJob.value = jobsResult.value.jobs[0] ?? null
    } else if (jobsResult.error instanceof ConsoleApiError && jobsResult.error.status === 404) {
      latestJob.value = null
      unavailable.value = true
    } else if (transportUnavailable(jobsResult.error)) {
      latestJob.value = null
      unavailable.value = true
    } else {
      latestJob.value = null
      error.value ??= messageOf(jobsResult.error)
    }

    pending.value = false
  }

  watch([worker, activeCell], () => void refresh(), { immediate: true })

  const activeInstallations = computed(() =>
    installations.value.filter((installation) => installation.status === 'ACTIVE')
  )

  return {
    installations,
    activeInstallations,
    binding,
    latestJob,
    pending,
    unavailable,
    error,
    refresh,
  }
}
