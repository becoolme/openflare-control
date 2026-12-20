import { describe, expect, it } from 'vitest'
import { OF_MAX_SERVICE_PROPS_BYTES, serializeBinding, type OfBindingRecord } from '../src/index.js'

const binding = (over: Partial<OfBindingRecord> & { type: OfBindingRecord['type'] }) =>
  serializeBinding(
    {
      name: 'B',
      resourceId: 'r1',
      permissionRead: true,
      permissionWrite: false,
      ...over,
    } as OfBindingRecord,
    'self',
    null,
    []
  )

/** Object JSON text of exactly `bytes` UTF-8 bytes (ASCII payload). */
const servicePropsAt = (bytes: number): string => `{"pad":"${'x'.repeat(bytes - 10)}"}`

describe('serializeBinding', () => {
  it('VAR / SECRET emit refs and reject invalid identifiers', () => {
    expect(binding({ type: 'VAR', resourceId: 'var:1' })).toEqual({
      type: 'var',
      name: 'B',
      varRef: 'var:1',
    })
    expect(binding({ type: 'SECRET' })).toMatchObject({ type: 'secret', secretRef: 'r1' })
    expect(() => binding({ type: 'VAR', resourceId: 'bad ref' })).toThrow(/varRef/)
    expect(() => binding({ type: 'SECRET', resourceId: 'bad ref' })).toThrow(/secretRef/)
  })

  it('MTLS_CERTIFICATE signs only the reference and rotation fence', () => {
    expect(binding({ type: 'MTLS_CERTIFICATE', resourceId: 'a'.repeat(26) })).toEqual({
      type: 'mtlsCertificate',
      name: 'B',
      certificateId: 'a'.repeat(26),
      certificateRevision: 1,
      permissions: { read: true, write: false },
    })
    expect(
      binding({ type: 'MTLS_CERTIFICATE', resourceId: 'a'.repeat(26), certificateRevision: 7 })
    ).toMatchObject({ certificateRevision: 7 })
    // The wire record carries no certificate or key material field at all.
    const wire = binding({ type: 'MTLS_CERTIFICATE', resourceId: 'a'.repeat(26) })
    expect(Object.keys(wire).sort()).toEqual([
      'certificateId',
      'certificateRevision',
      'name',
      'permissions',
      'type',
    ])
    for (const bad of ['short', 'A'.repeat(26), 'a'.repeat(27), 'not a certificate id']) {
      expect(() => binding({ type: 'MTLS_CERTIFICATE', resourceId: bad })).toThrow(/certificateId/)
    }
    for (const badRevision of [0, -1, 1.5, Number.NaN]) {
      expect(() =>
        binding({
          type: 'MTLS_CERTIFICATE',
          resourceId: 'a'.repeat(26),
          certificateRevision: badRevision,
        })
      ).toThrow(/certificateRevision/)
    }
  })

  it('validates all configured email addresses before publishing', () => {
    expect(
      binding({ type: 'SEND_EMAIL', allowedDestinationAddresses: ['name+tag@example.test'] })
    ).toMatchObject({ allowedDestinationAddresses: ['name+tag@example.test'] })
    for (const field of [
      'destinationAddress',
      'allowedSenderAddresses',
      'allowedDestinationAddresses',
    ]) {
      expect(() =>
        binding({
          type: 'SEND_EMAIL',
          [field]: field === 'destinationAddress' ? 'invalid' : ['invalid'],
        })
      ).toThrow(/bindings.address/)
    }
  })

  it('KV / R2 / D1 / QUEUE carry permissions and validated ids', () => {
    expect(binding({ type: 'KV', resourceId: 'ns1' })).toEqual({
      type: 'kv',
      name: 'B',
      namespaceId: 'ns1',
      permissions: { read: true, write: false },
    })
    expect(binding({ type: 'R2', resourceId: 'my-bucket' })).toMatchObject({
      type: 'r2',
      bucket: 'my-bucket',
    })
    expect(binding({ type: 'D1', resourceId: 'a'.repeat(26) })).toMatchObject({
      type: 'd1',
      databaseId: 'a'.repeat(26),
      epoch: 1,
    })
    expect(binding({ type: 'QUEUE', resourceId: 'b'.repeat(26) })).toMatchObject({
      type: 'queue',
      queueId: 'b'.repeat(26),
      queueName: 'b'.repeat(26),
    })
    expect(() => binding({ type: 'R2', resourceId: 'UPPER' })).toThrow(/bucket/)
    expect(
      binding({
        type: 'D1',
        resourceId: 'a'.repeat(26),
        epoch: 3,
        writerAddr: 'http://of-sql-writer-1:8082',
      })
    ).toMatchObject({
      type: 'd1',
      epoch: 3,
      writerAddr: 'http://of-sql-writer-1:8082',
    })
    expect(() => binding({ type: 'D1', resourceId: 'a'.repeat(26), epoch: 0 })).toThrow(/epoch/)
    expect(() =>
      binding({
        type: 'D1',
        resourceId: 'a'.repeat(26),
        writerAddr: 'http://writer/',
      })
    ).toThrow(/writerAddr/)
    expect(() => binding({ type: 'D1', resourceId: 'short' })).toThrow(/databaseId/)
    expect(() => binding({ type: 'QUEUE', resourceId: 'short' })).toThrow(/queueId/)
  })

  it('PG and HYPERDRIVE emit references only', () => {
    expect(binding({ type: 'PG', resourceId: 'ofpg:t1' })).toMatchObject({
      type: 'pg',
      databaseId: 'ofpg:t1',
      credentialRef: 'ofpgcred:t1',
    })
    const hd = binding({ type: 'HYPERDRIVE', resourceId: 'ofdb:db1' })
    expect(hd).toMatchObject({
      type: 'hyperdrive',
      bindingId: 'ofhdb:db1:B',
      credentialRef: 'ofdbcred:db1',
    })
    expect(hd.syntheticHost).toMatch(/^hd[0-9a-f]{24}\.hyperdrive\.of\.internal$/)
    expect(() => binding({ type: 'PG', resourceId: 'pg:1' })).toThrow(/databaseId/)
    expect(() => binding({ type: 'HYPERDRIVE', resourceId: 'other:1' })).toThrow(/databaseId/)
  })

  it('RATELIMIT parses and bounds the minted shape', () => {
    expect(binding({ type: 'RATELIMIT', resourceId: '123:100:60' })).toEqual({
      type: 'ratelimit',
      name: 'B',
      namespaceId: '123',
      limit: 100,
      period: 60,
    })
    expect(() => binding({ type: 'RATELIMIT', resourceId: '123:0:60' })).toThrow(/ratelimit/)
    expect(() => binding({ type: 'RATELIMIT', resourceId: '123:100:30' })).toThrow(/ratelimit/)
    expect(() => binding({ type: 'RATELIMIT', resourceId: '123:2000000:60' })).toThrow(/limit/)
  })

  it('SERVICE omits the entrypoint unless declared and validates it', () => {
    expect(binding({ type: 'SERVICE', resourceId: 'w2' })).toEqual({
      type: 'service',
      name: 'B',
      workerId: 'w2',
    })
    expect(binding({ type: 'SERVICE', resourceId: 'w2', entrypoint: 'MyEntry' })).toMatchObject({
      entrypoint: 'MyEntry',
    })
    expect(() => binding({ type: 'SERVICE', resourceId: 'w2', entrypoint: 'ofInternal' })).toThrow(
      /entrypoint/
    )
  })

  it('SERVICE stored JSON text becomes a bounded object on the Runtime wire and is omitted when absent', () => {
    expect(
      binding({ type: 'SERVICE', resourceId: 'w2', entrypoint: 'E', props: '{"a":1,"b":"x"}' })
    ).toMatchObject({ entrypoint: 'E', props: { a: 1, b: 'x' } })
    expect(binding({ type: 'SERVICE', resourceId: 'w2', props: null })).toEqual({
      type: 'service',
      name: 'B',
      workerId: 'w2',
    })
    for (const bad of ['[]', '"x"', '1', 'true', 'not json']) {
      expect(() =>
        binding({
          type: 'SERVICE',
          resourceId: 'w2',
          props: bad,
        })
      ).toThrow(/props/)
    }
    // The runtime rejects the WHOLE snapshot above its bound, so the control
    // plane must accept exactly the limit and reject one byte more.
    expect(
      binding({
        type: 'SERVICE',
        resourceId: 'w2',
        props: servicePropsAt(OF_MAX_SERVICE_PROPS_BYTES),
      })
    ).toMatchObject({ props: { pad: expect.any(String) } })
    expect(() =>
      binding({
        type: 'SERVICE',
        resourceId: 'w2',
        props: servicePropsAt(OF_MAX_SERVICE_PROPS_BYTES + 1),
      })
    ).toThrow(/props/)
  })

  it('QUEUE emits deliveryDelaySeconds only when declared, including 0', () => {
    expect(binding({ type: 'QUEUE', resourceId: 'b'.repeat(26) })).not.toHaveProperty(
      'deliveryDelaySeconds'
    )
    expect(
      binding({ type: 'QUEUE', resourceId: 'b'.repeat(26), deliveryDelaySeconds: 0 })
    ).toMatchObject({ deliveryDelaySeconds: 0 })
    expect(
      binding({ type: 'QUEUE', resourceId: 'b'.repeat(26), deliveryDelaySeconds: 86_400 })
    ).toMatchObject({ deliveryDelaySeconds: 86_400 })
    for (const bad of [-1, 86_401, 1.5]) {
      expect(() =>
        binding({ type: 'QUEUE', resourceId: 'b'.repeat(26), deliveryDelaySeconds: bad })
      ).toThrow(/deliveryDelaySeconds/)
    }
  })

  it('DO names the declaring worker only for cross-worker classes', () => {
    expect(binding({ type: 'DO', resourceId: 'team-a:w2:Klass' })).toEqual({
      type: 'durableObject',
      name: 'B',
      className: 'Klass',
      serviceWorkerId: 'team-a:w2',
    })
    expect(binding({ type: 'DO', resourceId: 'w2:Klass' })).toEqual({
      type: 'durableObject',
      name: 'B',
      className: 'Klass',
      serviceWorkerId: 'w2',
    })
    expect(binding({ type: 'DO', resourceId: 'self:Klass' })).toEqual({
      type: 'durableObject',
      name: 'B',
      className: 'Klass',
    })
    expect(() => binding({ type: 'DO', resourceId: 'no-colon' })).toThrow(/durableObject/)
  })

  it('SECRETS_STORE carries the store/secret ref', () => {
    expect(
      binding({
        type: 'SECRETS_STORE',
        resourceId: 'ignored',
        storeId: 'default',
        secretName: 'API_KEY',
      })
    ).toEqual({
      type: 'secretsStore',
      name: 'B',
      storeId: 'default',
      secretName: 'API_KEY',
      secretRef: 'secrets-store:default:API_KEY',
    })
    expect(() => binding({ type: 'SECRETS_STORE', resourceId: 'ignored' })).toThrow(
      /bindings.storeId/
    )
  })

  it('VECTORIZE carries the signed index spec', () => {
    expect(
      binding({
        type: 'VECTORIZE',
        resourceId: 'a'.repeat(26),
        indexName: 'docs-index',
        dimensions: 768,
        metric: 'cosine',
      })
    ).toEqual({
      type: 'vectorize',
      name: 'B',
      indexId: 'a'.repeat(26),
      indexName: 'docs-index',
      dimensions: 768,
      metric: 'cosine',
      permissions: { read: true, write: false },
    })
    expect(() =>
      binding({
        type: 'VECTORIZE',
        resourceId: 'a'.repeat(26),
        indexName: 'docs-index',
        dimensions: 1537,
        metric: 'cosine',
      })
    ).toThrow(/vectorize/)
  })

  it('ASSETS carries the manifest digest and the version routing mode', () => {
    const digest = 'a'.repeat(64)
    expect(
      serializeBinding(
        {
          type: 'ASSETS',
          name: 'B',
          resourceId: digest,
          permissionRead: true,
          permissionWrite: false,
        },
        'self',
        'ASSETS_FIRST',
        ['/api/*']
      )
    ).toMatchObject({
      type: 'assets',
      manifestDigest: digest,
      assetsFirst: true,
      runWorkerFirst: ['/api/*'],
    })
    expect(
      serializeBinding(
        {
          type: 'ASSETS',
          name: 'B',
          resourceId: digest,
          permissionRead: true,
          permissionWrite: false,
        },
        'self',
        'WORKER_FIRST',
        []
      )
    ).toMatchObject({
      assetsFirst: true,
      runWorkerFirst: true,
    })
    expect(
      serializeBinding(
        {
          type: 'ASSETS',
          name: 'B',
          resourceId: digest,
          permissionRead: true,
          permissionWrite: false,
        },
        'self',
        'ASSETS_FIRST',
        ['/api/*', '!/assets/*']
      )
    ).toMatchObject({
      runWorkerFirst: ['/api/*', '!/assets/*'],
    })
    for (const [routing, rules] of [
      [null, ['/api/*']],
      ['WORKER_FIRST', ['/api/*']],
      ['ASSETS_FIRST', ['!/api/*']],
      ['ASSETS_FIRST', ['/api/*', '/api/*']],
      ['ASSETS_FIRST', ['api/*']],
      ['ASSETS_FIRST', [`/${'x'.repeat(100)}`]],
      ['ASSETS_FIRST', Array.from({ length: 101 }, (_, i) => `/${i}`)],
    ] as const) {
      expect(() =>
        serializeBinding(
          {
            type: 'ASSETS',
            name: 'B',
            resourceId: digest,
            permissionRead: true,
            permissionWrite: false,
          },
          'self',
          routing,
          rules
        )
      ).toThrow(/assetsRunWorkerFirst/)
    }
    expect(() => binding({ type: 'ASSETS', resourceId: 'not-hex' })).toThrow(/manifestDigest/)
  })

  it('rejects an unknown binding type', () => {
    expect(() => binding({ type: 'NOPE' as never })).toThrow(/bindings.type/)
  })
})
