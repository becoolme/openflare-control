import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

const fetchMock = vi.fn()
vi.stubGlobal('$fetch', fetchMock)

const { consoleApi } = await import('~/composables/useConsoleApi')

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
