import { describe, expect, it } from 'vitest'
import { OfControlError } from 'openflare-control'
import {
  assertPreviewResolveAllowed,
  assertPreviewVersionAllowed,
  isPreviewWorkerName,
  mapPreview,
  previewRef,
  previewUpsertTombstoned,
  previewWorkerName,
} from './gitPreviews.js'
import { validateCustomHostname } from './hostnames.js'

const WORKER = 'team-a:pr-7--site'
const live = { live: true, allowResourceBindings: false }

function denied(fn: () => void): string {
  try {
    fn()
  } catch (error) {
    expect(error).toBeInstanceOf(OfControlError)
    expect((error as OfControlError).errorCode).toBe('OF_PREVIEW_BINDING_DENIED')
    return (error as Error).message
  }
  throw new Error('expected the preview gate to refuse')
}

describe('preview naming', () => {
  it('derives a reserved, DNS-safe worker name', () => {
    expect(previewWorkerName(7, 'site')).toBe('pr-7--site')
    const long = previewWorkerName(123456, 'a'.repeat(63))
    expect(long.length).toBeLessThanOrEqual(63)
    expect(long).toMatch(/^pr-123456--a+-[0-9a-f]{8}$/)
    // Distinct production workers never collide on a truncated prefix.
    expect(previewWorkerName(1, `${'b'.repeat(60)}x`)).not.toBe(
      previewWorkerName(1, `${'b'.repeat(60)}y`)
    )
    expect(isPreviewWorkerName(previewWorkerName(1, 'site'))).toBe(true)
    expect(isPreviewWorkerName('pr-site')).toBe(false)
  })

  it('uses the provider-maintained head ref', () => {
    expect(previewRef('github', 4)).toBe('refs/pull/4/head')
    expect(previewRef('gitea', 4)).toBe('refs/pull/4/head')
    expect(previewRef('gitlab', 4)).toBe('refs/merge-requests/4/head')
  })

  it('maps an app preview to its container target shape', () => {
    const dto = mapPreview({
      preview_id: 'pv1',
      target_type: 'app',
      base_container_id: 'ctr_base',
      base_container_name: 'web',
      preview_container_id: 'ctr_preview',
      preview_container_name: 'pr-1--web',
      port_name: 'http',
      hostname: 'pr-1--web.preview.test',
      pr_number: 1,
      status: 'ACTIVE',
      access_mode: 'PUBLIC',
    })
    expect(dto).toMatchObject({
      targetType: 'app',
      baseWorkerId: null,
      workerName: null,
      baseContainerId: 'ctr_base',
      baseContainerName: 'web',
      previewContainerId: 'ctr_preview',
      previewContainerName: 'pr-1--web',
      portName: 'http',
      url: 'https://pr-1--web.preview.test/',
    })
  })

  it('never exposes the access token in the DTO', () => {
    const dto = mapPreview({
      preview_id: 'pv1',
      hostname: 'pr-1--site.preview.test',
      access_token: 'sealed',
      access_token_sha256: 'abc',
      pr_number: 1,
      status: 'ACTIVE',
      access_mode: 'TOKEN',
    })
    expect(JSON.stringify(dto)).not.toContain('sealed')
    expect(JSON.stringify(dto)).not.toContain('abc')
    expect(dto.url).toBe('https://pr-1--site.preview.test/')
  })
})

describe('preview hostname reservation', () => {
  it('refuses user custom hostnames shaped like preview hosts', () => {
    for (const host of ['pr-7--site.preview.test', 'PR-12--x.preview.test']) {
      expect(() => validateCustomHostname(host, { previewDomain: 'preview.test' })).toThrow(
        /reserved for pull request previews/
      )
    }
    expect(() =>
      validateCustomHostname('pr-7--site.workers.test', { workerBaseDomain: 'workers.test' })
    ).toThrow(/reserved for pull request previews/)
    // Other zones and deeper names are unaffected.
    expect(
      validateCustomHostname('pr-7--site.example.com', { previewDomain: 'preview.test' })
    ).toBe('pr-7--site.example.com')
    expect(validateCustomHostname('www.pr-7--site.example.com')).toBe('www.pr-7--site.example.com')
    expect(validateCustomHostname('pr-site.preview.test', { previewDomain: 'preview.test' })).toBe(
      'pr-site.preview.test'
    )
  })
})

describe('preview tombstone for delayed deliveries', () => {
  const sha = 'a'.repeat(40)
  const otherSha = 'b'.repeat(40)

  it('never tombstones without a latest row or while a preview is live', () => {
    expect(previewUpsertTombstoned(null, { headSha: sha })).toBe(false)
    expect(previewUpsertTombstoned({ status: 'ACTIVE', headSha: sha }, { headSha: sha })).toBe(
      false
    )
    expect(
      previewUpsertTombstoned({ status: 'TEARDOWN_PENDING', headSha: sha }, { headSha: sha })
    ).toBe(false)
  })

  it('tombstones every non-reopen upsert after the pull request closed', () => {
    const closed = { status: 'CLOSED', headSha: sha }
    // The delayed pre-close synchronize, whether it carries the torn-down
    // head or an older intermediate commit, must not resurrect the preview.
    expect(previewUpsertTombstoned(closed, { headSha: sha })).toBe(true)
    expect(previewUpsertTombstoned(closed, { headSha: otherSha })).toBe(true)
    // An explicit reopen is the one upsert that starts a fresh lifetime.
    expect(previewUpsertTombstoned(closed, { headSha: otherSha, reopened: true })).toBe(false)
  })

  it('tombstones only the torn-down head after a plane-side ending', () => {
    for (const status of ['DELETED', 'EXPIRED', 'ORPHANED']) {
      const latest = { status, headSha: sha }
      expect(previewUpsertTombstoned(latest, { headSha: sha })).toBe(true)
      // A genuinely new push to a still-open pull request recreates it.
      expect(previewUpsertTombstoned(latest, { headSha: otherSha })).toBe(false)
      // An explicit maintainer approval of the torn-down head also proceeds.
      expect(previewUpsertTombstoned(latest, { headSha: sha, approveSha: sha })).toBe(false)
      expect(previewUpsertTombstoned(latest, { headSha: sha, reopened: true })).toBe(false)
    }
  })
})

describe('preview deploy gate', () => {
  const version = (extra: Record<string, unknown> = {}) => ({
    bindings: [] as { type: string; name: string; resourceId?: unknown }[],
    ...extra,
  })

  it('is a no-op for non-preview workers', () => {
    expect(() =>
      assertPreviewVersionAllowed(null, 'team-a:site', version({ crons: ['* * * * *'] }))
    ).not.toThrow()
    expect(() =>
      assertPreviewResolveAllowed(null, {
        bindings: { kvNamespaces: [{ binding: 'KV' }] },
        queueConsumers: [{}],
        tailConsumers: [],
        streamingTailConsumers: [],
      })
    ).not.toThrow()
  })

  it('refuses closed previews, crons, consumers and containers', () => {
    denied(() => assertPreviewVersionAllowed({ ...live, live: false }, WORKER, version()))
    denied(() => assertPreviewVersionAllowed(live, WORKER, version({ crons: ['0 * * * *'] })))
    denied(() => assertPreviewVersionAllowed(live, WORKER, version({ queueConsumers: [{}] })))
    denied(() => assertPreviewVersionAllowed(live, WORKER, version({ tailConsumers: [{}] })))
    denied(() =>
      assertPreviewVersionAllowed(live, WORKER, version({ streamingTailConsumers: [{}] }))
    )
    denied(() => assertPreviewVersionAllowed(live, WORKER, version({ containers: [{}] })))
    // Even with the resource opt-in, consumers stay refused.
    denied(() =>
      assertPreviewVersionAllowed(
        { live: true, allowResourceBindings: true },
        WORKER,
        version({ queueConsumers: [{}] })
      )
    )
  })

  it('allows only preview-safe bindings without the resource opt-in', () => {
    const safe = version({
      bindings: [
        { type: 'VAR', name: 'A' },
        { type: 'SECRET', name: 'B' },
        { type: 'ASSETS', name: 'ASSETS' },
        { type: 'DO', name: 'ROOM', resourceId: `${WORKER}:Room` },
      ],
    })
    expect(() => assertPreviewVersionAllowed(live, WORKER, safe)).not.toThrow()
    for (const type of ['KV', 'R2', 'D1', 'QUEUE', 'SERVICE', 'HYPERDRIVE']) {
      expect(
        denied(() =>
          assertPreviewVersionAllowed(live, WORKER, version({ bindings: [{ type, name: 'X' }] }))
        )
      ).toContain('allowResourceBindings')
      expect(() =>
        assertPreviewVersionAllowed(
          { live: true, allowResourceBindings: true },
          WORKER,
          version({ bindings: [{ type, name: 'X' }] })
        )
      ).not.toThrow()
    }
  })

  it('refuses Durable Object bindings to production classes, even with the opt-in', () => {
    for (const resourceId of ['team-a:site:Room', 'Room', '', undefined, `${WORKER}x:Room`]) {
      denied(() =>
        assertPreviewVersionAllowed(
          { live: true, allowResourceBindings: true },
          WORKER,
          version({ bindings: [{ type: 'DO', name: 'ROOM', resourceId }] })
        )
      )
    }
  })

  it('refuses resource families at resolve time unless opted in', () => {
    const body = (bindings: Record<string, unknown>, queueConsumers: unknown[] = []) => ({
      bindings,
      queueConsumers,
      tailConsumers: [],
      streamingTailConsumers: [],
    })
    expect(() =>
      assertPreviewResolveAllowed(live, body({ ratelimit: [{}], kvNamespaces: [] }))
    ).not.toThrow()
    denied(() => assertPreviewResolveAllowed(live, body({ kvNamespaces: [{ binding: 'KV' }] })))
    denied(() => assertPreviewResolveAllowed(live, body({ d1Databases: { DB: {} } })))
    expect(() =>
      assertPreviewResolveAllowed(
        { live: true, allowResourceBindings: true },
        body({ kvNamespaces: [{ binding: 'KV' }] })
      )
    ).not.toThrow()
    denied(() =>
      assertPreviewResolveAllowed({ live: true, allowResourceBindings: true }, body({}, [{}]))
    )
    denied(() =>
      assertPreviewResolveAllowed({ live: false, allowResourceBindings: true }, body({}))
    )
  })

  it('refuses workflows, hostnames, Flagship apps and production Durable Objects on previews', () => {
    const body = (extra: Record<string, unknown> = {}) => ({
      bindings: {},
      queueConsumers: [],
      tailConsumers: [],
      streamingTailConsumers: [],
      ...extra,
    })
    denied(() =>
      assertPreviewVersionAllowed(live, WORKER, version(), {
        workflows: [{ name: 'wf' }],
      })
    )
    denied(() =>
      assertPreviewVersionAllowed(live, WORKER, version(), {
        flagshipApps: [{ appId: 'checkout', config: '{}' }],
      })
    )
    denied(() =>
      assertPreviewVersionAllowed(live, WORKER, version(), {
        hostnames: { hostnames: ['app.example.com'] },
      })
    )
    denied(() => assertPreviewResolveAllowed(live, body({ workflows: [{ name: 'wf' }] }), 'site'))
    denied(() =>
      assertPreviewResolveAllowed(
        live,
        body({ flagshipApps: [{ appId: 'checkout', config: '{}' }] }),
        'site'
      )
    )
    denied(() =>
      assertPreviewResolveAllowed(
        live,
        body({
          hostnames: { hostnames: ['app.example.com'], routeHostnames: [], customDomains: [] },
        }),
        'site'
      )
    )
    denied(() =>
      assertPreviewResolveAllowed(
        live,
        body({ durableObjectBindings: [{ name: 'DO', className: 'Room', scriptName: 'site' }] }),
        'pr-7--site'
      )
    )
    // A preview may still target its own Durable Object class namespace.
    expect(() =>
      assertPreviewResolveAllowed(
        live,
        body({ durableObjectBindings: [{ name: 'DO', className: 'Room' }] }),
        'pr-7--site'
      )
    ).not.toThrow()
    expect(() =>
      assertPreviewVersionAllowed(
        live,
        WORKER,
        version({ bindings: [{ type: 'DO', name: 'DO', resourceId: `${WORKER}:Room` }] }),
        { workflows: [] }
      )
    ).not.toThrow()
  })
})
