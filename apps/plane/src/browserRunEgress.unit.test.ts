import { describe, expect, it } from 'vitest'
import { browserRunRunnerEgressSource } from './admin/browserRunner.js'
import { assertBrowserRunQuickActionUrl, browserRunEgressHostBlocked } from './browserRunEgress.js'
import { normalizeHostname, type OutboundDnsLookup } from './outboundUrl.js'

const runnerEgressEntry = `data:text/javascript;base64,${Buffer.from(
  `${browserRunRunnerEgressSource}\nexport { browserRunBlockedEgressHost, globallyRoutableIp, normalizeHostname }`
).toString('base64')}`

const loadRunnerEgress = async () =>
  (await import(/* @vite-ignore */ runnerEgressEntry)) as {
    browserRunBlockedEgressHost(hostname: string): boolean
    globallyRoutableIp(address: string): boolean
    normalizeHostname(hostname: string): string
  }

describe('browser-run egress host policy', () => {
  it('keeps the embedded runner classifier aligned with the control-plane policy', async () => {
    const runner = await loadRunnerEgress()
    const cases: Array<[string, boolean]> = [
      ['example.com', false],
      ['EXAMPLE.com.', false],
      ['93.184.216.34', false],
      ['172.32.0.1', false],
      ['2001:4860:4860::8888', false],
      ['127.0.0.1', true],
      ['0.0.0.0', true],
      ['10.0.0.8', true],
      ['100.64.0.1', true],
      ['100.100.100.200', true],
      ['169.254.169.254', true],
      ['172.16.0.1', true],
      ['172.31.255.255', true],
      ['192.0.2.1', true],
      ['192.168.1.1', true],
      ['198.51.100.1', true],
      ['203.0.113.1', true],
      ['224.0.0.1', true],
      ['::1', true],
      ['[::1]', true],
      ['fc00::1', true],
      ['fd00:ec2::254', true],
      ['fe80::1', true],
      ['2001:db8::1', true],
      ['::ffff:10.0.0.1', true],
      ['fe80::1%eth0', true],
      ['localhost', true],
      ['LOCALHOST.', true],
      ['service.localhost', true],
      ['metadata', true],
      ['metadata.google.internal', true],
      ['metadata.goog', true],
      ['instance-data', true],
      ['instance-data.ec2.internal', true],
      ['service.internal', true],
      ['service.local', true],
      ['service.lan', true],
      ['service.home.arpa', true],
      ['service.svc', true],
      ['service.svc.cluster.local', true],
      ['service.cluster.local', true],
      ['unqualified', true],
    ]

    for (const [hostname, expected] of cases) {
      expect(browserRunEgressHostBlocked(hostname), hostname).toBe(expected)
      expect(runner.browserRunBlockedEgressHost(hostname), hostname).toBe(expected)
    }
  })

  it('normalizes trailing root dots before rejecting loopback names', async () => {
    const runner = await loadRunnerEgress()
    for (const hostname of ['localhost.', 'localhost..']) {
      expect(runner.normalizeHostname(hostname), hostname).toBe('localhost')
      expect(runner.browserRunBlockedEgressHost(hostname), hostname).toBe(true)
      expect(browserRunEgressHostBlocked(hostname), hostname).toBe(true)
    }
  })

  it('normalizes a long run of dots in linear time', async () => {
    const runner = await loadRunnerEgress()
    const hostname = `${'.'.repeat(200_000)}a`
    for (const normalize of [runner.normalizeHostname, normalizeHostname]) {
      const started = performance.now()
      expect(normalize(hostname) === hostname).toBe(true)
      expect(normalize(`a${'.'.repeat(200_000)}`)).toBe('a')
      expect(performance.now() - started).toBeLessThan(1000)
    }
  })

  it('rejects blocked literal and internal-name URLs before doing DNS', async () => {
    let lookups = 0
    const resolve: OutboundDnsLookup = async () => {
      lookups += 1
      return [{ address: '93.184.216.34', family: 4 }]
    }

    for (const raw of [
      'http://127.0.0.1:8787/internal',
      'http://2130706433/internal',
      'http://[fd00:ec2::254]/metadata',
      'http://169.254.169.254/latest/meta-data',
      'http://service.internal/',
      'http://of-sql.openflare.svc:8082/',
      'http://node-service/',
    ]) {
      await expect(assertBrowserRunQuickActionUrl(raw, resolve)).rejects.toMatchObject({
        status: 400,
        message: 'Browser Run url host is blocked by the egress policy',
      })
    }
    expect(lookups).toBe(0)
  })

  it('rejects public-looking names that resolve only to non-public addresses', async () => {
    const privateResolution: OutboundDnsLookup = async () => [{ address: '10.0.0.8', family: 4 }]
    await expect(
      assertBrowserRunQuickActionUrl('https://private-resolution.example.com/', privateResolution)
    ).rejects.toMatchObject({
      status: 400,
      message:
        'Browser Run url must resolve only to public addresses (private, loopback, link-local and metadata ranges are blocked)',
    })

    const mixedResolution: OutboundDnsLookup = async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '169.254.169.254', family: 4 },
    ]
    await expect(
      assertBrowserRunQuickActionUrl('https://mixed-resolution.example.com/', mixedResolution)
    ).rejects.toMatchObject({ status: 400 })
  })

  it('accepts an http URL whose answers are all globally routable', async () => {
    const resolve: OutboundDnsLookup = async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '2001:4860:4860::8888', family: 6 },
    ]
    const url = await assertBrowserRunQuickActionUrl('https://public.example.com/path?q=1', resolve)
    expect(url.hostname).toBe('public.example.com')
  })
})
