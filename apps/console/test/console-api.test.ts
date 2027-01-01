import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, ref } from 'vue'

const fetchMock = vi.fn()
vi.stubGlobal('$fetch', fetchMock)

const { consoleApi, apiUnbindWorkerGit, waitForOp, OpOutcomeUnknownError } =
  await import('~/composables/useConsoleApi')

describe('consoleApi request headers', () => {
  beforeEach(() => {
    fetchMock.mockReset()
    fetchMock.mockResolvedValue({ data: { ok: true } })
  })

  it('adds the console CSRF header to every mutation method', async () => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      await consoleApi('/api/v1/example', { method })
      const headers = fetchMock.mock.calls.at(-1)?.[1]?.headers as Headers
      expect(headers.get('x-openflare-console-request')).toBe('1')
    }
  })

  it('sends the captured binding revision as a quoted If-Match on unbind', async () => {
    await apiUnbindWorkerGit('cell-1', 'team-1', 'worker-1', 'rev/1')
    const [path, init] = fetchMock.mock.calls.at(-1) as [string, Record<string, unknown>]
    expect(path).toBe('/api/v1/cells/cell-1/teams/team-1/workers/worker-1/git-deploy/binding')
    expect(init.method).toBe('DELETE')
    expect((init.headers as Headers).get('If-Match')).toBe('"rev/1"')
  })

  it('leaves GET and HEAD exempt while preserving caller headers', async () => {
    await consoleApi('/api/v1/example', {
      method: 'GET',
      headers: { 'x-test': 'kept' },
    })
    let headers = fetchMock.mock.calls.at(-1)?.[1]?.headers as Headers
    expect(headers.get('x-openflare-console-request')).toBeNull()
    expect(headers.get('x-test')).toBe('kept')

    await consoleApi('/api/v1/example', { method: 'HEAD' })
    headers = fetchMock.mock.calls.at(-1)?.[1]?.headers as Headers
    expect(headers.get('x-openflare-console-request')).toBeNull()
  })
})

describe('consoleApi error identity', () => {
  beforeEach(() => {
    fetchMock.mockReset()
  })

  it('carries the top-level plane errorId onto ConsoleApiError', async () => {
    fetchMock.mockRejectedValue({
      statusCode: 500,
      data: {
        data: null,
        error: { code: 'INTERNAL_ERROR', message: 'internal error' },
        errorId: 'err_plane_1',
      },
    })
    const failure = await consoleApi('/api/v1/cells').catch((error: unknown) => error)
    expect(failure).toMatchObject({
      status: 500,
      code: 'INTERNAL_ERROR',
      errorId: 'err_plane_1',
      serverMessage: 'internal error',
    })
    expect((failure as Error).message).toBe('internal error (errorId: err_plane_1)')
  })

  it('preserves the unified capability payload on ConsoleApiError', async () => {
    fetchMock.mockRejectedValue({
      statusCode: 409,
      data: {
        data: null,
        error: {
          code: 'OF_CELL_CAPABILITY_MISSING',
          message: 'Cell edge-1 lacks capabilities: standaloneContainers',
          missing: ['standaloneContainers'],
          cellId: 'edge-1',
        },
        errorId: 'err_cap_1',
      },
    })
    const failure = await consoleApi('/api/v1/cells').catch((error: unknown) => error)
    expect(failure).toMatchObject({
      status: 409,
      code: 'OF_CELL_CAPABILITY_MISSING',
      missing: ['standaloneContainers'],
      cellId: 'edge-1',
      errorId: 'err_cap_1',
    })
  })
})

describe('consoleApi session expiry', () => {
  const assign = vi.fn()
  beforeEach(() => {
    fetchMock.mockReset()
    assign.mockReset()
    vi.stubGlobal('location', { pathname: '/workers', search: '?team=a', hash: '', assign })
  })

  const reject = (statusCode: number, code: string) =>
    fetchMock.mockRejectedValue({ statusCode, data: { error: { code, message: 'no' } } })

  it('sends the browser to sign-in when the session ended', async () => {
    for (const code of ['OF_SESSION_REQUIRED', 'OF_SESSION_INVALID']) {
      reject(401, code)
      await expect(consoleApi('/api/v1/cells')).rejects.toMatchObject({ status: 401, code })
    }
    expect(assign).toHaveBeenCalledTimes(2)
    expect(assign).toHaveBeenLastCalledWith('/sign-in?next=%2Fworkers%3Fteam%3Da')
  })

  it('leaves other errors and the sign-in page alone', async () => {
    reject(401, 'OF_UNAUTHORIZED')
    await expect(consoleApi('/api/v1/cells')).rejects.toMatchObject({ status: 401 })
    reject(403, 'OF_FORBIDDEN')
    await expect(consoleApi('/api/v1/cells')).rejects.toMatchObject({ status: 403 })
    vi.stubGlobal('location', { pathname: '/sign-in', search: '', hash: '', assign })
    reject(401, 'OF_SESSION_REQUIRED')
    await expect(consoleApi('/api/v1/cells')).rejects.toMatchObject({ status: 401 })
    expect(assign).not.toHaveBeenCalled()
  })
})

afterAll(() => {
  vi.unstubAllGlobals()
})

describe('waitForOp', () => {
  const opPath = '/api/v1/cells/cell-1/ops/op-42?waitMs=500'
  const doneOp = {
    data: { channel: 'cell', op: { id: 'op-42', seq: 1, kind: 'QUEUE_SEND', status: 'DONE' } },
  }
  /** Fake clock: sleep advances time, so deadlines are deterministic. */
  const clockDeps = () => {
    let t = 0
    return {
      now: () => t,
      sleep: async (ms: number) => {
        t += ms
      },
    }
  }
  const serverError = {
    statusCode: 500,
    data: { error: { code: 'INTERNAL_ERROR', message: 'boom' } },
  }

  beforeEach(() => {
    fetchMock.mockReset()
  })

  it('retries a transient poll failure instead of throwing on the first blip', async () => {
    fetchMock.mockRejectedValueOnce(serverError).mockResolvedValue(doneOp)
    const op = await waitForOp('cell-1', 'op-42', 5_000, clockDeps())
    expect(op.status).toBe('DONE')
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock.mock.calls[0]![0]).toBe(opPath)
  })

  it('throws a typed outcome-unknown error carrying the op id when polls keep failing', async () => {
    fetchMock.mockRejectedValue(serverError)
    const failure = await waitForOp('cell-1', 'op-42', 1_000, clockDeps()).catch(
      (error: unknown) => error
    )
    expect(failure).toBeInstanceOf(OpOutcomeUnknownError)
    expect(failure).toMatchObject({ cellId: 'cell-1', opId: 'op-42' })
    expect((failure as Error).message).toContain('op op-42')
    expect(fetchMock.mock.calls.length).toBeGreaterThan(1)
  })

  it('treats a missing op (404) as outcome-unknown without retrying', async () => {
    fetchMock.mockRejectedValue({
      statusCode: 404,
      data: { error: { code: 'NOT_FOUND', message: 'Op not found' } },
    })
    const failure = await waitForOp('cell-1', 'op-42', 60_000, clockDeps()).catch(
      (error: unknown) => error
    )
    expect(failure).toBeInstanceOf(OpOutcomeUnknownError)
    expect(failure).toMatchObject({ opId: 'op-42' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('propagates non-transient errors (403) unchanged', async () => {
    fetchMock.mockRejectedValue({
      statusCode: 403,
      data: { error: { code: 'OF_FORBIDDEN', message: 'no' } },
    })
    await expect(waitForOp('cell-1', 'op-42', 60_000, clockDeps())).rejects.toMatchObject({
      status: 403,
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('returns the PENDING op once the timeout elapses', async () => {
    fetchMock.mockResolvedValue({
      data: { channel: 'cell', op: { id: 'op-42', seq: 1, kind: 'QUEUE_SEND', status: 'PENDING' } },
    })
    const op = await waitForOp('cell-1', 'op-42', 100, clockDeps())
    expect(op.status).toBe('PENDING')
  })
})

describe('metrics api methods', () => {
  beforeEach(() => {
    fetchMock.mockReset()
    fetchMock.mockResolvedValue({ data: { nodes: [], series: [], instances: [], alerts: [] } })
  })

  it('hostMetrics sends node, from, to and step', async () => {
    const { hostMetrics } = await import('~/composables/useConsoleApi')
    await hostMetrics({ node: 'plane', from: 1, to: 2000, step: 1000 })
    expect(fetchMock.mock.calls.at(-1)?.[0]).toBe(
      '/api/v1/metrics/host?node=plane&from=1&to=2000&step=1000'
    )
    await hostMetrics({ from: 1, to: 2000, step: 1000 })
    expect(fetchMock.mock.calls.at(-1)?.[0]).toBe('/api/v1/metrics/host?from=1&to=2000&step=1000')
  })

  it('containerMetrics encodes the path and omits instance when unset', async () => {
    const { containerMetrics } = await import('~/composables/useConsoleApi')
    await containerMetrics('c 1', 't/1', 'api', { from: 1, to: 2000, step: 1000, instance: 'i-1' })
    expect(fetchMock.mock.calls.at(-1)?.[0]).toBe(
      '/api/v1/cells/c%201/teams/t%2F1/containers/api/metrics?from=1&to=2000&step=1000&instance=i-1'
    )
  })

  it('metricAlerts returns the unwrapped alert list', async () => {
    const { metricAlerts } = await import('~/composables/useConsoleApi')
    fetchMock.mockResolvedValue({ data: { alerts: [{ rule: 'x' }] } })
    expect(await metricAlerts('firing')).toEqual({ alerts: [{ rule: 'x' }] })
    expect(fetchMock.mock.calls.at(-1)?.[0]).toBe('/api/v1/metrics/alerts?state=firing')
  })
})

describe('useTeamSelection failures', () => {
  beforeEach(() => {
    fetchMock.mockReset()
    vi.stubGlobal('computed', computed)
    vi.stubGlobal('useCookie', () => ref(null))
    vi.stubGlobal('useState', (_key: string, init: () => unknown) => ref(init()))
  })

  it('stores a refresh error instead of throwing away the failure state', async () => {
    const { useTeamSelection } = await import('~/composables/useConsoleApi')
    const selection = useTeamSelection()
    fetchMock.mockRejectedValueOnce({ statusCode: 503, data: { error: { message: 'teams down' } } })
    await expect(selection.refresh()).resolves.toBeUndefined()
    expect(selection.error.value).toContain('teams down')
    expect(selection.pending.value).toBe(false)
    expect(selection.teams.value).toEqual([])

    fetchMock.mockResolvedValueOnce({ data: { teams: [{ teamId: 'team-1', name: 'Team 1' }] } })
    await selection.refresh()
    expect(selection.error.value).toBeNull()
    expect(selection.teams.value).toEqual([{ teamId: 'team-1', name: 'Team 1' }])
    expect(selection.activeTeam.value).toBe('team-1')
  })

  it('keeps pending until overlapping refreshes finish and reflects their latest completion', async () => {
    const { useTeamSelection } = await import('~/composables/useConsoleApi')
    const selection = useTeamSelection()
    let resolveFetch!: (value: { data: { teams: { teamId: string }[] } }) => void
    fetchMock
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveFetch = resolve
        })
      )
      .mockRejectedValueOnce({ statusCode: 503, data: { error: { message: 'teams down' } } })
    const first = selection.refresh()
    const second = selection.refresh()
    expect(fetchMock).toHaveBeenCalledTimes(2)

    await second
    expect(selection.error.value).toContain('teams down')
    expect(selection.pending.value).toBe(true)

    resolveFetch({ data: { teams: [{ teamId: 'team-1' }] } })
    await first
    expect(selection.pending.value).toBe(false)
    expect(selection.error.value).toBeNull()
    expect(selection.teams.value).toEqual([{ teamId: 'team-1' }])
  })
})
