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
