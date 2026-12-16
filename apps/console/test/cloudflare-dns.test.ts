import { effectScope, ref } from 'vue'
import { vi, it, expect, afterEach, beforeEach } from 'vitest'
import { useCloudflareDns } from '~/composables/useCloudflareDns'
const ok = vi.fn()
const fetcher = vi.fn()
const pending = { statusCode: 409, data: { error: { message: 'TXT record does not match' } } }
const result = { hostname: 'one.example.org', cloudflareDns: 'configured' } as const
let scope = effectScope()
beforeEach(() => {
  scope = effectScope()
  vi.useFakeTimers()
  vi.stubGlobal('useToasts', () => ({ ok, err: vi.fn() }))
  vi.stubGlobal('$fetch', fetcher)
})
afterEach(() => {
  scope.stop()
  vi.unstubAllGlobals()
  vi.useRealTimers()
  vi.resetAllMocks()
})
function setup() {
  const path = ref('/domain-list')
  const refresh = vi.fn().mockResolvedValue(undefined)
  const dns = scope.run(() => useCloudflareDns(() => path.value, refresh))!
  dns.track(path.value, result)
  return { path, refresh, dns }
}
it('retries DNS propagation silently and publishes only after verification', async () => {
  fetcher
    .mockRejectedValueOnce(pending)
    .mockResolvedValueOnce({ data: { status: 'VERIFIED', revision: 42 } })
  const { dns, refresh } = setup()
  expect(dns.message(result, 'added')).toContain(result.hostname)
  await vi.advanceTimersByTimeAsync(5000)
  expect(ok).not.toHaveBeenCalled()
  expect(refresh).not.toHaveBeenCalled()
  expect(fetcher).toHaveBeenCalledWith(
    '/domain-list/one.example.org/verify',
    expect.objectContaining({ method: 'POST' })
  )
  await vi.advanceTimersByTimeAsync(10000)
  expect(refresh).toHaveBeenCalledWith(42)
  expect(ok).toHaveBeenCalledTimes(1)
  expect(dns.states.get(result.hostname)?.phase).toBe('verified')
})
it('keeps a manual fallback after the last check and never polls conflicts', async () => {
  fetcher.mockRejectedValue(pending)
  const { dns, path } = setup()
  dns.track(path.value, { hostname: 'two.example.org', cloudflareDns: 'conflict' })
  await vi.runAllTimersAsync()
  expect(fetcher).toHaveBeenCalledTimes(6)
  expect(dns.states.get(result.hostname)?.phase).toBe('manual')
  expect(dns.states.get('two.example.org')?.cloudflareDns).toBe('conflict')
})
it('cancels stale attempts on navigation, rebind, removal and leaving the page', async () => {
  const { path, dns } = setup()
  path.value = '/other'
  dns.track('/domain-list', result)
  dns.track(path.value, result)
  dns.clear(result.hostname)
  dns.track(path.value, { ...result, hostname: 'removed.example.org' })
  scope.stop()
  await vi.runAllTimersAsync()
  expect(fetcher).not.toHaveBeenCalled()
})
it('does not retry rejected verification', async () => {
  fetcher.mockRejectedValue({ statusCode: 403 })
  const { dns } = setup()
  await vi.runAllTimersAsync()
  expect(fetcher).toHaveBeenCalledTimes(1)
  expect(dns.states.get(result.hostname)?.phase).toBe('manual')
})

it('ignores a late successful response after a team switch', async () => {
  let finish!: (result: unknown) => void
  fetcher.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve
      })
  )
  const { path, refresh, dns } = setup()
  await vi.advanceTimersByTimeAsync(5000)
  expect(dns.states.get(result.hostname)?.phase).toBe('checking')
  path.value = '/another-team'
  expect(fetcher.mock.calls[0]?.[1].signal.aborted).toBe(true)
  finish({ data: { status: 'VERIFIED', revision: 1 } })
  await vi.runAllTimersAsync()
  expect(ok).not.toHaveBeenCalled()
  expect(refresh).not.toHaveBeenCalled()
  expect(dns.states.size).toBe(0)
})
