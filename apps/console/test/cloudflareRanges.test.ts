// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
// @ts-expect-error — plain .mjs modules, no types
import { CloudflareRangeCache, parseCidrList } from '../server/cloudflareRanges.mjs'

const URLS = { 4: 'https://example.test/v4', 6: 'https://example.test/v6' }

function fakeFetch(bodies: Record<string, string>) {
  return vi.fn(async (url: string) => {
    const body = bodies[String(url)]
    if (body === undefined) throw new Error(`unexpected fetch ${url}`)
    return { ok: true, status: 200, text: async () => body }
  })
}

describe('CloudflareRangeCache', () => {
  it('serves the built-in fallback ranges before any sync', () => {
    const cache = new CloudflareRangeCache({ fetchImpl: fakeFetch({}), urls: URLS })
    expect(cache.isCloudflareIp('104.16.5.5')).toBe(true)
    expect(cache.isCloudflareIp('2606:4700::1')).toBe(true)
    expect(cache.isCloudflareIp('203.0.113.4')).toBe(false)
    expect(cache.lastSyncAt).toBeNull()
  })

  it('replaces ranges with a successful sync, per family', async () => {
    const fetchImpl = fakeFetch({
      'https://example.test/v4': '198.51.100.0/24\n203.0.113.0/24\n',
      'https://example.test/v6': '2001:db8::/32\n',
    })
    const cache = new CloudflareRangeCache({ fetchImpl, urls: URLS })
    const result = await cache.refresh()
    expect(result).toEqual({ v4: true, v6: true })
    expect(cache.isCloudflareIp('198.51.100.9')).toBe(true)
    expect(cache.isCloudflareIp('104.16.5.5')).toBe(false)
    expect(cache.isCloudflareIp('2001:db8::1')).toBe(true)
    expect(cache.lastSyncAt).not.toBeNull()
  })

  it('keeps the previous ranges when a fetch fails', async () => {
    const fetchImpl = fakeFetch({
      'https://example.test/v6': '2001:db8::/32\n',
      // v4 URL intentionally absent -> fetch throws
    })
    const cache = new CloudflareRangeCache({ fetchImpl, urls: URLS })
    const result = await cache.refresh()
    expect(result).toEqual({ v4: false, v6: true })
    // v4 falls back to the built-in snapshot; v6 updated independently.
    expect(cache.isCloudflareIp('104.16.5.5')).toBe(true)
    expect(cache.isCloudflareIp('2001:db8::1')).toBe(true)
  })

  it('rejects garbage bodies instead of replacing ranges with them', async () => {
    const fetchImpl = fakeFetch({
      'https://example.test/v4': '<html>Service Unavailable</html>\n',
      'https://example.test/v6': 'not a cidr list at all\n',
    })
    const cache = new CloudflareRangeCache({ fetchImpl, urls: URLS })
    const result = await cache.refresh()
    expect(result).toEqual({ v4: false, v6: false })
    expect(cache.isCloudflareIp('104.16.5.5')).toBe(true)
    expect(cache.lastSyncAt).toBeNull()
  })

  it('dedupes concurrent refreshes into one fetch per family', async () => {
    const fetchImpl = fakeFetch({
      'https://example.test/v4': '198.51.100.0/24\n',
      'https://example.test/v6': '2001:db8::/32\n',
    })
    const cache = new CloudflareRangeCache({ fetchImpl, urls: URLS })
    const [a, b] = await Promise.all([cache.refresh(), cache.refresh()])
    expect(a).toEqual(b)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('start() kicks an initial sync and stop() clears the timer', async () => {
    const fetchImpl = fakeFetch({
      'https://example.test/v4': '198.51.100.0/24\n',
      'https://example.test/v6': '2001:db8::/32\n',
    })
    const cache = new CloudflareRangeCache({ fetchImpl, urls: URLS, refreshMs: 60_000 })
    const stop = cache.start()
    // Let the initial fire-and-forget refresh settle.
    await vi.waitFor(() => expect(cache.lastSyncAt).not.toBeNull())
    expect(cache.isCloudflareIp('198.51.100.9')).toBe(true)
    stop()
    expect(cache.timer).toBeNull()
  })
})

describe('parseCidrList', () => {
  it('accepts a clean published list and ignores blanks', () => {
    expect(parseCidrList('104.16.0.0/13\n\n173.245.48.0/20\n', 4)).toEqual([
      '104.16.0.0/13',
      '173.245.48.0/20',
    ])
  })

  it('rejects when most lines are not CIDRs of the right version', () => {
    expect(parseCidrList('hello\nworld\n104.16.0.0/13\n', 4)).toBeNull()
    expect(parseCidrList('2606:4700::/32\n', 4)).toBeNull()
    expect(parseCidrList('', 6)).toBeNull()
    expect(parseCidrList('104.16.0.0/99\n', 4)).toBeNull()
  })
})
