import { createPublicKey, generateKeyPairSync, verify } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  createDomainConnectHttp,
  DOMAIN_CONNECT_MAX_DISCOVERY_ZONES,
  domainConnectApplyUrl,
  domainConnectConfigPublicKeyRecords,
  domainConnectDiscoveryBase,
  domainConnectOffer,
  domainConnectPublicKeyRecords,
  domainConnectZoneCandidates,
  parseDomainConnectConfig,
  type DomainConnectConfig,
  type DomainConnectHttp,
} from './domainConnect.js'

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })

const config: DomainConnectConfig = {
  providerId: 'service.example',
  serviceId: 'custom-domain',
  syncPubKeyDomain: 'keys.service.example',
  keyName: '_dcpubkeyv1',
  privateKey,
}

function providerHttp(options: {
  settingsStatus?: number
  settings?: Record<string, unknown>
  supportStatus?: number
  onRequest?: (url: string) => void
}): DomainConnectHttp {
  return async (url) => {
    options.onRequest?.(url)
    if (url.includes('/settings')) {
      return {
        status: options.settingsStatus ?? 200,
        text: JSON.stringify(
          options.settings ?? {
            providerId: 'dns.provider.example',
            providerName: 'Example DNS',
            urlSyncUX: 'https://connect.dns.provider.example',
            urlAPI: 'https://api.dns.provider.example',
          }
        ),
      }
    }
    return { status: options.supportStatus ?? 200, text: '' }
  }
}

function offer(
  overrides: Partial<Parameters<typeof domainConnectOffer>[0]> = {},
  http = providerHttp({})
) {
  return domainConnectOffer({
    hostname: 'www.customer.example',
    verificationToken: 'token-123',
    cnameTarget: 'worker.service.example',
    config,
    resolveTxt: async (name) =>
      name === '_domainconnect.customer.example' ? [['connect.dns.provider.example']] : [],
    http,
    ...overrides,
  })
}

describe('parseDomainConnectConfig', () => {
  it('stays disabled when no private key is configured', () => {
    expect(parseDomainConnectConfig({})).toBeUndefined()
  })

  it('rejects a partial configuration instead of silently disabling the feature', () => {
    expect(() => parseDomainConnectConfig({ providerId: 'service.example' })).toThrow(
      'PLANE_DOMAIN_CONNECT_PRIVATE_KEY is required'
    )
    expect(() =>
      parseDomainConnectConfig({
        privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      })
    ).toThrow('PLANE_DOMAIN_CONNECT_PROVIDER_ID is required')
  })

  it('normalizes and validates a complete configuration', () => {
    const parsed = parseDomainConnectConfig({
      privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      providerId: 'Service.Example.',
      serviceId: 'custom-domain',
      syncPubKeyDomain: 'Key.Example.',
      redirectUri: 'https://console.example/workers/demo/domains',
    })
    expect(parsed).toMatchObject({
      providerId: 'service.example',
      serviceId: 'custom-domain',
      syncPubKeyDomain: 'key.example',
      keyName: '_dcpubkeyv1',
      redirectUri: 'https://console.example/workers/demo/domains',
    })
  })

  it('rejects malformed identifiers and weak keys', () => {
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const base = {
      privateKey: pem,
      providerId: 'service.example',
      serviceId: 'custom-domain',
      syncPubKeyDomain: 'key.example',
    }
    expect(() => parseDomainConnectConfig({ ...base, providerId: 'service' })).toThrow(
      'PLANE_DOMAIN_CONNECT_PROVIDER_ID'
    )
    expect(() => parseDomainConnectConfig({ ...base, serviceId: 'custom.domain' })).toThrow(
      'PLANE_DOMAIN_CONNECT_SERVICE_ID'
    )
    expect(() => parseDomainConnectConfig({ ...base, keyName: 'key.example' })).toThrow(
      'PLANE_DOMAIN_CONNECT_KEY_NAME'
    )
    expect(() => parseDomainConnectConfig({ ...base, privateKey: 'not a key' })).toThrow(
      'PEM-encoded private key'
    )
    expect(() =>
      parseDomainConnectConfig({ ...base, redirectUri: 'http://console.example' })
    ).toThrow('must be an https URL')
  })
})

describe('Domain Connect discovery', () => {
  it('decodes an authority plus optional path and rejects non-DNS values', () => {
    expect(domainConnectDiscoveryBase([['domainconnect.cloudflare.com']])).toBe(
      'https://domainconnect.cloudflare.com'
    )
    expect(domainConnectDiscoveryBase([['connect.example/api']])).toBe(
      'https://connect.example/api'
    )
    for (const value of [
      ['https://connect.example'],
      ['connect.example?x=1'],
      ['connect.example#fragment'],
      ['127.0.0.1'],
      ['localhost'],
      ['dc.internal'],
    ]) {
      expect(domainConnectDiscoveryBase([value])).toBeNull()
    }
  })

  it('walks from the hostname to its parents, excluding the bare TLD', () => {
    expect(domainConnectZoneCandidates('a.b.customer.example')).toEqual([
      'a.b.customer.example',
      'b.customer.example',
      'customer.example',
    ])
    expect(domainConnectZoneCandidates('customer.example')).toEqual(['customer.example'])
  })
})

describe('public key records', () => {
  it('splits the key so every TXT character-string fits the DNS limit', () => {
    const records = domainConnectPublicKeyRecords(publicKey)
    expect(records.length).toBeGreaterThan(1)
    for (const record of records) expect(record.length).toBeLessThanOrEqual(255)
    const joined = records.map((record) => /,d=(.*)$/.exec(record)![1]).join('')
    expect(joined).toBe(publicKey.export({ type: 'spki', format: 'der' }).toString('base64'))
    expect(records.map((record) => /^p=(\d+),a=RS256,/.exec(record)![1])).toEqual(
      records.map((_, index) => String(index + 1))
    )
  })

  it('derives the same records from the configured private key', () => {
    expect(domainConnectConfigPublicKeyRecords(config)).toEqual(
      domainConnectPublicKeyRecords(createPublicKey(privateKey))
    )
  })
})

describe('signed apply URL', () => {
  it('signs the encoded query without key/sig and puts sig last', () => {
    const url = domainConnectApplyUrl({
      syncUx: 'https://connect.dns.provider.example',
      zone: 'customer.example',
      host: 'www',
      verificationToken: 'token-123',
      cnameTarget: 'worker.service.example',
      config: { ...config, redirectUri: 'https://console.example/back' },
    })
    const parsed = new URL(url)
    expect(parsed.pathname).toBe(
      '/v2/domainTemplates/providers/service.example/services/custom-domain/apply'
    )
    expect(parsed.searchParams.get('domain')).toBe('customer.example')
    expect(parsed.searchParams.get('host')).toBe('www')
    expect(parsed.searchParams.get('verificationToken')).toBe('token-123')
    expect(parsed.searchParams.get('cnameTarget')).toBe('worker.service.example')
    expect(parsed.searchParams.get('redirect_uri')).toBe('https://console.example/back')
    expect(parsed.searchParams.get('key')).toBe('_dcpubkeyv1')

    const query = url.slice(url.indexOf('?') + 1)
    const keyIndex = query.indexOf('&key=')
    expect(keyIndex).toBeGreaterThan(0)
    expect(query.slice(keyIndex)).toMatch(/^&key=_dcpubkeyv1&sig=[^&]+$/)
    const signed = query.slice(0, keyIndex)
    const signature = parsed.searchParams.get('sig')!
    expect(
      verify('RSA-SHA256', Buffer.from(signed), publicKey, Buffer.from(signature, 'base64'))
    ).toBe(true)
  })
})

describe('domainConnectOffer', () => {
  it('returns a signed apply URL when the provider supports the template', async () => {
    const result = await offer()
    expect(result.supported).toBe(true)
    expect(result.providerName).toBe('Example DNS')
    const parsed = new URL(result.applyUrl!)
    expect(parsed.origin).toBe('https://connect.dns.provider.example')
    expect(parsed.searchParams.get('host')).toBe('www')
    expect(parsed.searchParams.get('verificationToken')).toBe('token-123')
  })

  it('walks up to the zone apex when the subdomain has no discovery record', async () => {
    const seen: string[] = []
    const result = await offer(
      {
        hostname: 'www.deep.customer.example',
        resolveTxt: async (name) => {
          seen.push(name)
          return name === '_domainconnect.customer.example'
            ? [['connect.dns.provider.example']]
            : []
        },
      },
      providerHttp({})
    )
    expect(seen).toEqual([
      '_domainconnect.www.deep.customer.example',
      '_domainconnect.deep.customer.example',
      '_domainconnect.customer.example',
    ])
    expect(result.supported).toBe(true)
    expect(new URL(result.applyUrl!).searchParams.get('host')).toBe('www.deep')
  })

  it('falls back for providers without a Domain Connect record', async () => {
    const result = await offer({ resolveTxt: async () => [] })
    expect(result).toEqual({ supported: false, reason: 'no_domain_connect' })
  })

  it('falls back when the provider does not support the template', async () => {
    const result = await offer({}, providerHttp({ supportStatus: 404 }))
    expect(result).toEqual({
      supported: false,
      providerName: 'Example DNS',
      reason: 'template_not_supported',
    })
  })

  it('does not offer one-click setup at the zone apex', async () => {
    const result = await offer({ hostname: 'customer.example' })
    expect(result).toEqual({
      supported: false,
      providerName: 'Example DNS',
      reason: 'apex_not_supported',
    })
  })

  it('reports unavailable when the provider settings cannot be read', async () => {
    const result = await offer({}, providerHttp({ settingsStatus: 500 }))
    expect(result).toEqual({ supported: false, reason: 'unavailable' })
  })

  it('requires a synchronous UX endpoint', async () => {
    const result = await offer(
      {},
      providerHttp({
        settings: {
          providerId: 'dns.provider.example',
          providerName: 'Async Only',
          urlAPI: 'https://api.dns.provider.example',
        },
      })
    )
    expect(result).toEqual({
      supported: false,
      providerName: 'Async Only',
      reason: 'no_synchronous_flow',
    })
  })

  it('treats transport failures as unavailable, not as a hard error', async () => {
    const result = await offer({}, async () => {
      throw new Error('network down')
    })
    expect(result).toEqual({ supported: false, reason: 'unavailable' })
  })
})

describe('domainConnectOffer bounds', () => {
  it('stops walking after a bounded number of discovery records', async () => {
    let settingsCalls = 0
    const result = await offer(
      {
        hostname: 'a.b.c.d.e.f.g.customer.example',
        // A wildcard record answers every candidate zone.
        resolveTxt: async () => [['connect.dns.provider.example']],
      },
      async (url) => {
        if (url.includes('/settings')) settingsCalls += 1
        return { status: 500, text: '' }
      }
    )
    expect(settingsCalls).toBe(DOMAIN_CONNECT_MAX_DISCOVERY_ZONES)
    expect(result).toEqual({ supported: false, reason: 'unavailable' })
  })

  it('gives up once the offer deadline has passed', async () => {
    let clock = 0
    let lookups = 0
    const result = await offer(
      {
        hostname: 'a.b.c.customer.example',
        now: () => clock,
        resolveTxt: async () => {
          lookups += 1
          clock += 60_000
          return []
        },
      },
      providerHttp({})
    )
    expect(lookups).toBe(1)
    expect(result).toEqual({ supported: false, reason: 'no_domain_connect' })
  })
})

describe('createDomainConnectHttp', () => {
  const publicResolve = async () => [{ address: '93.184.216.34', family: 4 }]

  it('refuses non-https endpoints', async () => {
    await expect(createDomainConnectHttp(publicResolve)('http://api.example/x')).rejects.toThrow(
      /https/
    )
  })

  it('refuses private IP literals without dialing', async () => {
    await expect(createDomainConnectHttp(publicResolve)('https://10.0.0.1/x')).rejects.toThrow(
      /not public/
    )
  })

  it('refuses hostnames that resolve to private addresses', async () => {
    const http = createDomainConnectHttp(async () => [{ address: '169.254.169.254', family: 4 }])
    await expect(http('https://metadata.example/x')).rejects.toThrow()
  })
})
