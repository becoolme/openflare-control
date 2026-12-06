import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, effectScope, ref, watch } from 'vue'
import type {
  GitDeploymentJobInfo,
  GitDeploymentStatus,
  WorkerInfo,
} from '~/composables/useConsoleApi'

vi.mock('~/composables/useConsoleApi', () => {
  class ConsoleApiError extends Error {
    constructor(
      readonly status: number,
      message: string,
      readonly code?: string
    ) {
      super(message)
    }
  }
  return {
    ConsoleApiError,
    apiGitBinding: vi.fn(),
    apiGitConnections: vi.fn(async () => ({ connections: [] })),
    apiGitDeploymentJobs: vi.fn(),
    apiGitInstallations: vi.fn(),
  }
})

vi.stubGlobal('computed', computed)
vi.stubGlobal('ref', ref)
vi.stubGlobal('watch', watch)
vi.stubGlobal('useCellSelection', () => ({ activeCell: ref('cell-1') }))

const api = await import('~/composables/useConsoleApi')
const { useWorkerGitDeploy } = await import('~/composables/useWorkerGitDeploy')

const installations = vi.mocked(api.apiGitInstallations)
const binding = vi.mocked(api.apiGitBinding)
const jobs = vi.mocked(api.apiGitDeploymentJobs)
const ApiError = api.ConsoleApiError

const worker: WorkerInfo = {
  workerId: 'team-1:worker-1',
  teamId: 'team-1',
  name: 'worker-1',
  status: 'ACTIVE',
  activeVersionId: null,
  entrypoint: 'main.js',
  compatibilityDate: '2026-01-01',
  statusReason: null,
  deployedAt: null,
}

function job(status: GitDeploymentStatus): GitDeploymentJobInfo {
  return {
    deploymentId: 'gd1234567890123456789012',
    bindingId: 'gb1234567890123456789012',
    deliveryId: 'delivery-1',
    installationId: '12345',
    teamId: worker.teamId,
    cellId: 'cell-1',
    workerId: worker.workerId,
    workerName: worker.name,
    repositoryOwner: 'openflare-test',
    repositoryName: 'demo',
    repository: 'openflare-test/demo',
    branch: 'main',
    ref: 'refs/heads/main',
    commitSha: '0123456789abcdef0123456789abcdef01234567',
    beforeCommitSha: null,
    actorLogin: 'octocat',
    rootDirectory: '.',
    installCommand: null,
    buildCommand: null,
    status,
    errorCode: null,
    errorMessage: null,
    artifactDigest: null,
    versionId: null,
    planeRevision: null,
    logRef: null,
    metadata: {},
    runnerId: 'runner-a',
    attemptCount: 1,
    supersededByDeploymentId: null,
    createdAt: '2026-01-03T00:00:00.000Z',
    claimedAt: '2026-01-03T00:01:00.000Z',
    finishedAt: null,
    updatedAt: '2026-01-03T00:01:00.000Z',
  }
}

async function flush() {
  for (let index = 0; index < 8; index++) await Promise.resolve()
}

afterEach(() => {
  vi.useRealTimers()
})

describe('useWorkerGitDeploy availability handling', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    installations.mockResolvedValue({ installations: [] })
    binding.mockRejectedValue(new ApiError(404, 'missing', 'VRT_GIT_BINDING_NOT_FOUND'))
    jobs.mockResolvedValue({ jobs: [] })
  })

  it('treats a missing installations endpoint as not configured without dependent requests', async () => {
    installations.mockRejectedValue(new ApiError(404, 'not found'))
    const state = useWorkerGitDeploy(ref(worker))
    await flush()
    expect(binding).not.toHaveBeenCalled()
    expect(jobs).not.toHaveBeenCalled()
    expect(state.unavailable.value).toBe(true)
    expect(state.error.value).toBeNull()
    expect(state.binding.value).toBeNull()
  })

  it('treats the typed binding 404 as unbound rather than unavailable', async () => {
    const state = useWorkerGitDeploy(ref(worker))
    await flush()
    expect(state.binding.value).toBeNull()
    expect(state.unavailable.value).toBe(false)
    expect(state.error.value).toBeNull()
  })

  it('treats an untyped binding 404 as endpoint absence', async () => {
    binding.mockRejectedValue(new ApiError(404, 'not found'))
    const state = useWorkerGitDeploy(ref(worker))
    await flush()
    expect(state.unavailable.value).toBe(true)
    expect(state.error.value).toBeNull()
  })

  it('keeps real server errors visible inline', async () => {
    jobs.mockRejectedValue(new ApiError(500, 'internal error'))
    const state = useWorkerGitDeploy(ref(worker))
    await flush()
    expect(state.error.value).toBe('internal error')
    expect(state.unavailable.value).toBe(false)
    expect(state.latestJob.value).toBeNull()
  })
})

describe('useWorkerGitDeploy polling', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    installations.mockResolvedValue({ installations: [] })
    binding.mockRejectedValue(new ApiError(404, 'missing', 'VRT_GIT_BINDING_NOT_FOUND'))
    jobs.mockResolvedValue({ jobs: [] })
  })

  it('polls a nonterminal visible job, stops at terminal, and refreshes once more', async () => {
    vi.useFakeTimers()
    let status: GitDeploymentStatus = 'BUILDING'
    jobs.mockImplementation(() => Promise.resolve({ jobs: [job(status)] }))
    const state = useWorkerGitDeploy(ref(worker))
    await flush()
    expect(jobs).toHaveBeenCalledTimes(1)
    expect(state.latestJob.value?.status).toBe('BUILDING')

    await vi.advanceTimersByTimeAsync(1500)
    await flush()
    expect(jobs).toHaveBeenCalledTimes(2)

    status = 'SUCCEEDED'
    await vi.advanceTimersByTimeAsync(1500)
    await flush()
    expect(jobs).toHaveBeenCalledTimes(3)
    expect(state.latestJob.value?.status).toBe('SUCCEEDED')

    // Terminal stops the active poll loop, with exactly one trailing read for
    // completion metadata. No further timer remains after that read.
    await vi.advanceTimersByTimeAsync(1199)
    await flush()
    expect(jobs).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(1)
    await flush()
    expect(jobs).toHaveBeenCalledTimes(4)
    await vi.advanceTimersByTimeAsync(10_000)
    await flush()
    expect(jobs).toHaveBeenCalledTimes(4)
    state.stopPolling()
  })

  it('backs off repeated read errors and stops after bounded retries', async () => {
    vi.useFakeTimers()
    let fail = false
    jobs.mockImplementation(() =>
      fail
        ? Promise.reject(new ApiError(500, 'internal error'))
        : Promise.resolve({ jobs: [job('BUILDING')] })
    )
    useWorkerGitDeploy(ref(worker))
    await flush()
    expect(jobs).toHaveBeenCalledTimes(1)

    fail = true
    await vi.advanceTimersByTimeAsync(1500)
    await flush()
    expect(jobs).toHaveBeenCalledTimes(2)

    // First failure backs the next attempt off from 1.5s to 3s.
    await vi.advanceTimersByTimeAsync(1500)
    await flush()
    expect(jobs).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1500)
    await flush()
    expect(jobs).toHaveBeenCalledTimes(3)

    // Subsequent failures back off further; the fourth consecutive failure
    // stops polling instead of hammering the plane forever.
    await vi.advanceTimersByTimeAsync(6000)
    await flush()
    expect(jobs).toHaveBeenCalledTimes(4)
    await vi.advanceTimersByTimeAsync(12_000)
    await flush()
    expect(jobs).toHaveBeenCalledTimes(5)
    await vi.advanceTimersByTimeAsync(30_000)
    await flush()
    expect(jobs).toHaveBeenCalledTimes(5)
  })

  it('clears polling when the owning effect scope is disposed', async () => {
    vi.useFakeTimers()
    jobs.mockResolvedValue({ jobs: [job('BUILDING')] })
    const scope = effectScope()
    scope.run(() => useWorkerGitDeploy(ref(worker)))
    await flush()
    expect(jobs).toHaveBeenCalledTimes(1)

    scope.stop()
    await vi.advanceTimersByTimeAsync(10_000)
    await flush()
    expect(jobs).toHaveBeenCalledTimes(1)
  })
})

afterAll(() => {
  vi.unstubAllGlobals()
})
