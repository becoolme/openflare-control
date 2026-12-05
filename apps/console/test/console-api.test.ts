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
