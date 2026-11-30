import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, ref, watch } from 'vue'
import type { WorkerInfo } from '~/composables/useConsoleApi'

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

async function flush() {
  for (let index = 0; index < 8; index++) await Promise.resolve()
}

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

afterAll(() => {
  vi.unstubAllGlobals()
})
