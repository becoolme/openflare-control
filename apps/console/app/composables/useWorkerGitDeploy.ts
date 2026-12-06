import { computed, getCurrentScope, onScopeDispose, ref, watch } from 'vue'
import {
  ConsoleApiError,
  apiGitBinding,
  apiGitConnections,
  apiGitDeploymentJobs,
  apiGitInstallations,
} from '~/composables/useConsoleApi'
import type {
  GitConnectionInfo,
  GitDeploymentJobInfo,
  GitInstallationInfo,
  GitRepositoryBindingInfo,
  WorkerInfo,
} from '~/composables/useConsoleApi'
import { isTerminalGitDeploymentStatus } from '~/utils/gitDeploy'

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
  const connections = ref<GitConnectionInfo[]>([])
  const binding = ref<GitRepositoryBindingInfo | null>(null)
  const jobs = ref<GitDeploymentJobInfo[]>([])
  const latestJob = computed(() => jobs.value[0] ?? null)
  const pending = ref(false)
  const unavailable = ref(false)
  const error = ref<string | null>(null)
  let refreshSeq = 0
  let loadedScope = ''
  let pollTimer: ReturnType<typeof setTimeout> | null = null
  let terminalRefreshTimer: ReturnType<typeof setTimeout> | null = null
  let terminalRefreshJobId: string | null = null
  let consecutiveRefreshErrors = 0
  let disposed = false

  const POLL_MS = 1500
  const TERMINAL_REFRESH_MS = 1200
  const MAX_ERROR_POLLS = 4

  function clearPollTimer() {
    if (pollTimer) clearTimeout(pollTimer)
    pollTimer = null
  }

  function clearTerminalRefresh() {
    if (terminalRefreshTimer) clearTimeout(terminalRefreshTimer)
    terminalRefreshTimer = null
    terminalRefreshJobId = null
  }

  function stopPolling() {
    clearPollTimer()
    clearTerminalRefresh()
  }

  function syncPolling() {
    clearPollTimer()
    if (disposed || consecutiveRefreshErrors >= MAX_ERROR_POLLS) return
    const job = latestJob.value
    if (!job || isTerminalGitDeploymentStatus(job.status)) return
    // Repeated transport/server failures back off exponentially and then stop;
    // a manual action/refresh restarts the loop through the same path.
    const delay = POLL_MS * 2 ** Math.min(consecutiveRefreshErrors, 3)
    pollTimer = setTimeout(() => {
      pollTimer = null
      if (typeof document !== 'undefined' && document.hidden) {
        syncPolling()
        return
      }
      void refresh()
    }, delay)
  }

  function noteRefreshOutcome() {
    if (error.value || unavailable.value) {
      consecutiveRefreshErrors = Math.min(consecutiveRefreshErrors + 1, MAX_ERROR_POLLS)
    } else {
      consecutiveRefreshErrors = 0
    }
  }

  function scheduleTerminalRefresh(jobId: string) {
    if (terminalRefreshJobId === jobId && terminalRefreshTimer) return
    clearTerminalRefresh()
    terminalRefreshJobId = jobId
    terminalRefreshTimer = setTimeout(() => {
      terminalRefreshTimer = null
      if (!disposed) void refresh()
    }, TERMINAL_REFRESH_MS)
  }

  function clear() {
    stopPolling()
    consecutiveRefreshErrors = 0
    installations.value = []
    connections.value = []
    binding.value = null
    jobs.value = []
    pending.value = false
    unavailable.value = false
    error.value = null
    loadedScope = ''
  }

  async function refresh() {
    if (disposed) return
    const seq = ++refreshSeq
    const current = worker.value
    const cell = activeCell.value
    if (!current || !cell) {
      clear()
      return
    }
    const scopeKey = `${cell}/${current.teamId}/${current.name}`
    if (loadedScope !== scopeKey) {
      clearPollTimer()
      clearTerminalRefresh()
      consecutiveRefreshErrors = 0
      binding.value = null
      jobs.value = []
      loadedScope = scopeKey
    }
    pending.value = true
    unavailable.value = false
    error.value = null

    try {
      // Forge connections are optional: a plane without them (404) or a
      // failed read simply offers GitHub only.
      const [data, forges] = await Promise.all([apiGitInstallations(), settle(apiGitConnections())])
      if (disposed || seq !== refreshSeq) return
      installations.value = data.installations
      connections.value = forges.value?.connections ?? []
    } catch (installationsError) {
      if (disposed || seq !== refreshSeq) return
      installations.value = []
      connections.value = []
      binding.value = null
      jobs.value = []
      if (installationsError instanceof ConsoleApiError && installationsError.status === 404) {
        unavailable.value = true
      } else if (transportUnavailable(installationsError)) {
        unavailable.value = true
      } else {
        error.value = messageOf(installationsError)
      }
      pending.value = false
      noteRefreshOutcome()
      syncPolling()
      return
    }

    const scope = { cell, teamId: current.teamId, name: current.name }
    const priorJob = latestJob.value
    const [bindingResult, jobsResult] = await Promise.all([
      settle(apiGitBinding(scope.cell, scope.teamId, scope.name)),
      settle(apiGitDeploymentJobs(scope.cell, scope.teamId, scope.name, 25)),
    ])
    if (disposed || seq !== refreshSeq) return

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
      // Keep the last factual binding visible next to the error; dropping it
      // would make a transient read failure look like a disconnected worker.
      error.value = messageOf(bindingResult.error)
    }

    if (jobsResult.value) {
      const nextJob = jobsResult.value.jobs[0] ?? null
      jobs.value = jobsResult.value.jobs
      if (
        priorJob &&
        nextJob &&
        priorJob.deploymentId === nextJob.deploymentId &&
        !isTerminalGitDeploymentStatus(priorJob.status) &&
        isTerminalGitDeploymentStatus(nextJob.status)
      ) {
        // The terminal row is already factual; one trailing read picks up any
        // post-completion fields without continuing the active-job poll loop.
        scheduleTerminalRefresh(nextJob.deploymentId)
      }
    } else if (jobsResult.error instanceof ConsoleApiError && jobsResult.error.status === 404) {
      jobs.value = []
      unavailable.value = true
    } else if (transportUnavailable(jobsResult.error)) {
      jobs.value = []
      unavailable.value = true
    } else {
      // Preserve the last known job on a read error. It is clearly paired with
      // the inline error, while wiping it would fabricate "no deployments".
      error.value ??= messageOf(jobsResult.error)
    }

    pending.value = false
    noteRefreshOutcome()
    syncPolling()
  }

  if (getCurrentScope()) {
    onScopeDispose(() => {
      disposed = true
      stopPolling()
    })
  }

  watch([worker, activeCell], () => void refresh(), { immediate: true })

  const activeInstallations = computed(() =>
    installations.value.filter((installation) => installation.status === 'ACTIVE')
  )

  const activeConnections = computed(() =>
    connections.value.filter((connection) => connection.status === 'ACTIVE')
  )

  return {
    installations,
    activeInstallations,
    connections,
    activeConnections,
    binding,
    jobs,
    latestJob,
    pending,
    unavailable,
    error,
    refresh,
    stopPolling,
  }
}
