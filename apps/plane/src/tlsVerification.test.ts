/** Pure state-machine and wire-mapping tests — no database, no network. */
import { describe, expect, it } from 'vitest'
import type { Pool } from 'pg'
import {
  classifyProbeOutcome,
  mapTlsWireFields,
  probeAndPersistTlsState,
  runTlsVerificationSweep,
  withTlsHostnameLock,
} from './tlsVerification.js'
import { createTlsProbeLimiter } from './tlsProbeLimiter.js'
import type { TlsProbeResult } from './tlsProbe.js'

const now = new Date('2026-01-15T12:00:00Z')
const windowMs = 30 * 60_000
const recentVerify = new Date(now.getTime() - 5 * 60_000)
const oldVerify = new Date(now.getTime() - 60 * 60_000)

const failure = (kind: string): TlsProbeResult => ({
  ok: false,
  kind: kind as never,
  error: `${kind} detail`,
  certExpiresAt: null,
})

const success: TlsProbeResult = { ok: true, certExpiresAt: new Date('2026-04-01T00:00:00Z') }

function classify(
  result: TlsProbeResult,
  verifiedAt: Date | null,
  priorStatus: string | null = null
) {
  return classifyProbeOutcome({ result, verifiedAt, priorStatus, now, pendingWindowMs: windowMs })
}

describe('classifyProbeOutcome', () => {
  it('maps a passing probe to ACTIVE with the observed expiry', () => {
    const verdict = classify(success, recentVerify)
    expect(verdict).toEqual({
      status: 'ACTIVE',
      error: null,
      errorKind: null,
      certExpiresAt: new Date('2026-04-01T00:00:00Z'),
    })
  })

  it('maps infrastructure-consistent failures inside the grace window to PENDING', () => {
    for (const kind of ['dns', 'connect', 'timeout', 'no-cert']) {
      const verdict = classify(failure(kind), recentVerify)
      expect(verdict.status, kind).toBe('PENDING')
      expect(verdict.errorKind).toBe(kind)
      expect(verdict.error).toBe(`${kind} detail`)
    }
  })

  it('maps the same failures outside the grace window to FAILED', () => {
    for (const kind of ['dns', 'connect', 'timeout', 'no-cert']) {
      expect(classify(failure(kind), oldVerify).status, kind).toBe('FAILED')
    }
  })

  it('never returns to PENDING once a valid certificate was observed', () => {
    for (const kind of ['dns', 'connect', 'timeout', 'no-cert']) {
      expect(classify(failure(kind), recentVerify, 'ACTIVE').status, kind).toBe('FAILED')
    }
  })

  it('fails concrete certificate problems immediately, even inside the window', () => {
    for (const kind of ['cert-expired', 'cert-mismatch', 'cert-untrusted', 'tls', 'other']) {
      expect(classify(failure(kind), recentVerify).status, kind).toBe('FAILED')
    }
  })

  it('fails a blocked non-public resolution immediately — it is not issuance still in flight', () => {
    const verdict = classify(failure('blocked'), recentVerify)
    expect(verdict.status).toBe('FAILED')
    expect(verdict.errorKind).toBe('blocked')
  })

  it('treats a missing verified_at as outside the grace window', () => {
    expect(classify(failure('no-cert'), null).status).toBe('FAILED')
  })

  it('keeps the observed certificate expiry even on failure', () => {
    const expiry = new Date('2026-02-01T00:00:00Z')
    const verdict = classify({ ...failure('cert-mismatch'), certExpiresAt: expiry }, recentVerify)
    expect(verdict.certExpiresAt?.toISOString()).toBe(expiry.toISOString())
  })

  it('honors the exact grace window boundary', () => {
    const edge = new Date(now.getTime() - windowMs)
    expect(classify(failure('no-cert'), edge).status).toBe('FAILED')
    expect(classify(failure('no-cert'), new Date(edge.getTime() + 1)).status).toBe('PENDING')
  })
})

describe('mapTlsWireFields', () => {
  it('serializes nothing for never-probed rows — absence IS the untested state', () => {
    expect(mapTlsWireFields({}, 600_000)).toEqual({})
    expect(
      mapTlsWireFields(
        {
          tls_status: null,
          tls_error: null,
          tls_error_kind: null,
          tls_checked_at: null,
          cert_expires_at: null,
        },
        600_000
      )
    ).toEqual({})
  })

  it('serializes probed rows with iso timestamps', () => {
    const checked = new Date('2026-01-15T11:59:00Z')
    const expiry = new Date('2026-04-01T00:00:00Z')
    expect(
      mapTlsWireFields(
        {
          tls_status: 'ACTIVE',
          tls_error: null,
          tls_error_kind: null,
          tls_checked_at: checked,
          cert_expires_at: expiry,
        },
        600_000,
        now
      )
    ).toEqual({
      tlsStatus: 'ACTIVE',
      tlsError: null,
      tlsErrorKind: null,
      tlsCheckedAt: checked.toISOString(),
      certExpiresAt: expiry.toISOString(),
      tlsActionRequired: false,
      tlsNextRetryAt: null,
      tlsStale: false,
    })
  })

  it('serializes the action marker and next automatic retry', () => {
    const checked = new Date('2026-01-15T11:59:00Z')
    const retry = new Date('2026-01-15T12:09:00Z')
    expect(
      mapTlsWireFields(
        {
          tls_status: 'FAILED',
          tls_error: 'no certificate issued',
          tls_error_kind: 'no-cert',
          tls_checked_at: checked,
          tls_action_required: true,
          tls_next_retry_at: retry,
        },
        600_000,
        now
      )
    ).toMatchObject({
      tlsStatus: 'FAILED',
      tlsActionRequired: true,
      tlsNextRetryAt: retry.toISOString(),
    })
  })

  it('derives action-required for rows written before the marker column existed', () => {
    expect(
      mapTlsWireFields(
        { tls_status: 'FAILED', tls_checked_at: new Date('2026-01-15T11:59:00Z') },
        600_000,
        now
      ).tlsActionRequired
    ).toBe(true)
    expect(
      mapTlsWireFields(
        { tls_status: 'PENDING', tls_checked_at: new Date('2026-01-15T11:59:00Z') },
        600_000,
        now
      ).tlsActionRequired
    ).toBe(false)
  })

  it('flags staleness only beyond three sweep intervals', () => {
    const row = { tls_status: 'ACTIVE', tls_checked_at: new Date(now.getTime() - 31 * 60_000) }
    expect(mapTlsWireFields(row, 600_000, now).tlsStale).toBe(true)
    const fresh = { tls_status: 'ACTIVE', tls_checked_at: new Date(now.getTime() - 29 * 60_000) }
    expect(mapTlsWireFields(fresh, 600_000, now).tlsStale).toBe(false)
  })

  it('never claims staleness when the sweep is disabled', () => {
    const row = { tls_status: 'ACTIVE', tls_checked_at: new Date(now.getTime() - 86_400_000) }
    expect(mapTlsWireFields(row, 0, now).tlsStale).toBeUndefined()
    expect(mapTlsWireFields(row, undefined, now).tlsStale).toBeUndefined()
  })
})

/** Scripted single-client pool: records every query and how the client was
 * released, so lock bookkeeping is asserted without a database. */
function scriptedPool(answer: (sql: string) => unknown) {
  const queries: string[] = []
  const releases: unknown[] = []
  const client = {
    query: async (sql: string) => {
      queries.push(sql)
      const value = answer(sql)
      if (value instanceof Error) throw value
      return value
    },
    release: (arg?: unknown) => {
      releases.push(arg)
    },
  }
  return { pool: { connect: async () => client } as unknown as Pool, queries, releases, client }
}

const lockAnswer =
  (opts: { locked?: boolean; lockError?: Error; unlocked?: boolean; unlockError?: Error } = {}) =>
  (sql: string) => {
    if (sql.includes('pg_try_advisory_lock')) {
      return opts.lockError ?? { rows: [{ locked: opts.locked ?? true }] }
    }
    if (sql.includes('pg_advisory_unlock')) {
      return opts.unlockError ?? { rows: [{ unlocked: opts.unlocked ?? true }] }
    }
    return { rows: [] }
  }

describe('withTlsHostnameLock', () => {
  it('runs the critical section on the lock client and returns it to the pool', async () => {
    const db = scriptedPool(lockAnswer())
    let seen: unknown = null
    const result = await withTlsHostnameLock(db.pool, 'app.example.com', async (client) => {
      seen = client
      return 42
    })
    expect(result).toEqual({ acquired: true, value: 42 })
    expect(seen).toBe(db.client)
    expect(db.releases).toEqual([undefined])
  })

  it('does not wait on contention and runs nothing', async () => {
    const db = scriptedPool(lockAnswer({ locked: false }))
    let ran = false
    const result = await withTlsHostnameLock(db.pool, 'app.example.com', async () => {
      ran = true
    })
    expect(result).toEqual({ acquired: false })
    expect(ran).toBe(false)
    expect(db.queries.some((sql) => sql.includes('pg_advisory_unlock'))).toBe(false)
    expect(db.releases).toEqual([undefined])
  })

  it('destroys the client when the lock query itself fails', async () => {
    const db = scriptedPool(lockAnswer({ lockError: new Error('connection lost') }))
    let ran = false
    await expect(
      withTlsHostnameLock(db.pool, 'app.example.com', async () => {
        ran = true
      })
    ).rejects.toThrow('connection lost')
    expect(ran).toBe(false)
    expect(db.releases).toEqual([true])
  })

  it('always unlocks after a failing critical section', async () => {
    const db = scriptedPool(lockAnswer())
    await expect(
      withTlsHostnameLock(db.pool, 'app.example.com', async () => {
        throw new Error('probe persist failed')
      })
    ).rejects.toThrow('probe persist failed')
    expect(db.queries.some((sql) => sql.includes('pg_advisory_unlock'))).toBe(true)
    expect(db.releases).toEqual([undefined])
  })

  it('destroys the client when unlocking fails or releases nothing', async () => {
    const failing = scriptedPool(lockAnswer({ unlockError: new Error('socket closed') }))
    await withTlsHostnameLock(failing.pool, 'app.example.com', async () => 1)
    expect(failing.releases).toEqual([true])
    const nothing = scriptedPool(lockAnswer({ unlocked: false }))
    await withTlsHostnameLock(nothing.pool, 'app.example.com', async () => 1)
    expect(nothing.releases).toEqual([true])
  })
})

describe('probeAndPersistTlsState inside the lock', () => {
  const hostRow = (over: Record<string, unknown> = {}) => ({
    id: 'h1',
    hostname: 'app.example.com',
    verified_at: recentVerify,
    tls_status: 'ACTIVE',
    status: 'VERIFIED',
    kind: 'CUSTOM',
    route_enabled: true,
    tls_error: null,
    tls_error_kind: null,
    tls_checked_at: new Date(Date.now() - 5 * 60_000),
    cert_expires_at: new Date(Date.now() + 60 * 86_400_000),
    tls_action_required: false,
    tls_next_retry_at: null,
    ...over,
  })
  const deps = (pool: Pool, probe: () => Promise<TlsProbeResult>) => ({
    pool,
    probe,
    probeConfig: { timeoutMs: 1000, port: 443 },
    pendingWindowMs: windowMs,
    intervalMs: 600_000,
  })
  const answer = (row: Record<string, unknown>) => (sql: string) =>
    sql.includes('from plane_hostnames where id') ? { rows: [row] } : lockAnswer()(sql)

  it('leaves stored state untouched for an inconclusive probe result', async () => {
    const db = scriptedPool(answer(hostRow()))
    const state = await probeAndPersistTlsState(
      deps(db.pool, async () => ({
        ok: false,
        kind: 'dns',
        error: 'DNS lookup inconclusive (EAI_AGAIN): the resolver did not answer',
        certExpiresAt: null,
        inconclusive: true,
      })),
      { id: 'h1', hostname: 'app.example.com', verified_at: recentVerify, tls_status: 'ACTIVE' }
    )
    expect(state).toMatchObject({ outcome: 'unknown', error: expect.stringContaining('EAI_AGAIN') })
    expect(db.queries.some((sql) => /update plane_hostnames/.test(sql))).toBe(false)
  })

  it('returns the stored verdict without probing inside the minimum interval, even when actionable', async () => {
    const db = scriptedPool(
      answer(
        hostRow({
          tls_status: 'FAILED',
          tls_error: 'no certificate issued',
          tls_error_kind: 'no-cert',
          tls_action_required: true,
          tls_checked_at: new Date(Date.now() - 5_000),
        })
      )
    )
    let probes = 0
    const state = await probeAndPersistTlsState(
      deps(db.pool, async () => {
        probes += 1
        return success
      }),
      { id: 'h1', hostname: 'app.example.com', verified_at: recentVerify, tls_status: 'FAILED' }
    )
    expect(probes).toBe(0)
    expect(state).toMatchObject({ outcome: 'cached', status: 'FAILED', actionRequired: true })
    expect(db.queries.some((sql) => /update plane_hostnames/.test(sql))).toBe(false)
  })

  it('reports busy without touching the row when another probe holds the lock', async () => {
    const db = scriptedPool(lockAnswer({ locked: false }))
    const state = await probeAndPersistTlsState(
      deps(db.pool, async () => success),
      { id: 'h1', hostname: 'app.example.com', verified_at: recentVerify, tls_status: null }
    )
    expect(state).toMatchObject({ outcome: 'busy', hostname: 'app.example.com' })
    expect(db.queries).toHaveLength(1)
  })
})

interface RecordedSweepQuery {
  sql: string
  values: unknown[] | undefined
}

/** In-memory pool double for sweep scheduling tests. The initial pool query
 * honours the LIMIT parameter; each probe then runs through the same lock,
 * re-read and update sequence shape used against Postgres. */
function fakeSweepPool(rows: Array<Record<string, unknown>>) {
  const selections: RecordedSweepQuery[] = []
  const clients: Array<{ queries: RecordedSweepQuery[]; releases: unknown[] }> = []
  const pool = {
    query: async (sql: string, values?: unknown[]) => {
      selections.push({ sql, values })
      const matching = sql.includes('tls_checked_at is not null')
        ? rows.filter((row) => row.tls_checked_at !== null)
        : sql.includes('tls_checked_at is null')
          ? rows.filter((row) => row.tls_checked_at === null)
          : rows
      const limit = typeof values?.[0] === 'number' ? values[0] : matching.length
      return { rows: matching.slice(0, limit) }
    },
    connect: async () => {
      const client = {
        queries: [] as RecordedSweepQuery[],
        releases: [] as unknown[],
        query: async (sql: string, values?: unknown[]) => {
          client.queries.push({ sql, values })
          if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] }
          if (sql.includes('pg_advisory_unlock')) return { rows: [{ unlocked: true }] }
          if (sql.includes('from plane_hostnames where id')) {
            const id = String(values?.[0])
            return { rows: rows.filter((row) => row.id === id) }
          }
          if (sql.includes('update plane_hostnames')) {
            return { rows: [{ team_id: null, owner_name: null }] }
          }
          throw new Error(`unexpected query: ${sql}`)
        },
        release: (arg?: unknown) => {
          client.releases.push(arg)
        },
      }
      clients.push(client)
      return client
    },
  } as unknown as Pool
  return { pool, selections, clients }
}

const sweepRow = (index: number): Record<string, unknown> => ({
  id: `h${index}`,
  hostname: `scale-${index}.example.net`,
  verified_at: oldVerify,
  tls_status: null,
  status: 'VERIFIED',
  kind: 'CUSTOM',
  route_enabled: true,
  tls_error: null,
  tls_error_kind: null,
  tls_checked_at: null,
  cert_expires_at: null,
  tls_action_required: false,
  tls_next_retry_at: null,
})

describe('runTlsVerificationSweep scheduling', () => {
  const depsFor = (
    pool: Pool,
    probe: (hostname: string) => Promise<TlsProbeResult> = async () => success
  ) => ({
    pool,
    probe,
    probeConfig: { timeoutMs: 1000, port: 443 },
    pendingWindowMs: windowMs,
    intervalMs: 600_000,
  })

  it('scans every due candidate instead of stopping at the legacy fixed batch size', async () => {
    const rows = Array.from({ length: 201 }, (_, index) => sweepRow(index))
    const db = fakeSweepPool(rows)
    const probed: string[] = []

    const report = await runTlsVerificationSweep(
      depsFor(db.pool, async (hostname) => {
        probed.push(hostname)
        return success
      }),
      { concurrency: 8, budgetMs: 0 }
    )

    expect(report.scanned).toBe(201)
    expect(report.candidates).toBe(201)
    expect(report.truncated).toBe(false)
    expect(probed).toHaveLength(201)
  })

  it('stops claiming new hostnames when the pass time budget expires', async () => {
    const rows = Array.from({ length: 5 }, (_, index) => sweepRow(index))
    const db = fakeSweepPool(rows)
    let clock = 0

    const report = await runTlsVerificationSweep(
      depsFor(db.pool, async () => {
        clock = 20
        return success
      }),
      { concurrency: 1, budgetMs: 10, now: () => clock }
    )

    expect(report.scanned).toBe(1)
    expect(report.candidates).toBe(5)
    expect(report.truncated).toBe(true)
  })

  it('applies an explicit batch cap to never-probed rows before stale rows', async () => {
    const stale = (index: number) => ({
      ...sweepRow(index),
      tls_status: 'ACTIVE',
      tls_checked_at: new Date(Date.now() - 20 * 60_000),
    })
    const rows = [sweepRow(0), sweepRow(1), stale(2), stale(3)]
    const db = fakeSweepPool(rows)
    const probed: string[] = []

    const report = await runTlsVerificationSweep(
      depsFor(db.pool, async (hostname) => {
        probed.push(hostname)
        return success
      }),
      { batchSize: 3, concurrency: 1, budgetMs: 0 }
    )

    expect(report.candidates).toBe(3)
    expect(report.scanned).toBe(3)
    expect(probed).toEqual(['scale-0.example.net', 'scale-1.example.net', 'scale-2.example.net'])
  })

  it('treats a zero time budget as unbounded', async () => {
    const rows = Array.from({ length: 3 }, (_, index) => sweepRow(index))
    const db = fakeSweepPool(rows)

    const report = await runTlsVerificationSweep(depsFor(db.pool), {
      concurrency: 1,
      budgetMs: 0,
    })

    expect(report.scanned).toBe(3)
    expect(report.truncated).toBe(false)
  })

  it("drains one team's whole backlog despite the per-team on-demand cap", async () => {
    const rows = Array.from({ length: 4 }, (_, index) => ({
      ...sweepRow(index),
      team_id: 'team-a',
    }))
    const db = fakeSweepPool(rows)
    const limiter = createTlsProbeLimiter({ maxConcurrent: 4, maxPerTeam: 1 })
    let started = 0
    let releaseAll!: () => void
    const gate = new Promise<void>((resolve) => (releaseAll = resolve))

    const sweep = runTlsVerificationSweep(
      {
        ...depsFor(db.pool, async () => {
          started += 1
          await gate
          return success
        }),
        limiter,
      },
      { concurrency: 4, budgetMs: 0 }
    )
    // The sweep overrides the per-team cap, so every worker starts its
    // handshake before any of them finishes.
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(started).toBe(4)
    releaseAll()
    const report = await sweep
    expect(report.scanned).toBe(4)
    expect(report.throttled).toBe(0)
    expect(report.truncated).toBe(false)
  })
})

describe('probeAndPersistTlsState probe capacity', () => {
  const hostRow = (over: Record<string, unknown> = {}) => ({
    id: 'h1',
    hostname: 'app.example.com',
    verified_at: recentVerify,
    tls_status: null,
    status: 'VERIFIED',
    kind: 'CUSTOM',
    route_enabled: true,
    tls_error: null,
    tls_error_kind: null,
    tls_checked_at: null,
    cert_expires_at: null,
    tls_action_required: false,
    tls_next_retry_at: null,
    ...over,
  })
  const probeDeps = (pool: Pool, limiter = createTlsProbeLimiter({ maxConcurrent: 1 })) => ({
    pool,
    probe: async () => success,
    probeConfig: { timeoutMs: 1000, port: 443 },
    pendingWindowMs: windowMs,
    intervalMs: 600_000,
    limiter,
  })

  it('refuses an on-demand probe before taking a pooled connection when the process cap is full', async () => {
    const limiter = createTlsProbeLimiter({ maxConcurrent: 1 })
    const held = await limiter.acquire()
    let connects = 0
    const pool = {
      connect: async () => {
        connects += 1
        throw new Error('probe must not connect when its slot was refused')
      },
    } as unknown as Pool
    let probes = 0
    const deps = {
      ...probeDeps(pool, limiter),
      probe: async () => {
        probes += 1
        return success
      },
    }

    const state = await probeAndPersistTlsState(
      deps,
      { id: 'h1', hostname: 'app.example.com', verified_at: recentVerify, tls_status: null },
      { waitForSlot: false }
    )

    expect(state).toMatchObject({ outcome: 'throttled', hostname: 'app.example.com' })
    expect(connects).toBe(0)
    expect(probes).toBe(0)
    held!.release()
    expect(limiter.running).toBe(0)
  })

  it('charges the team of the hostname so one tenant cannot use every probe slot', async () => {
    const limiter = createTlsProbeLimiter({ maxConcurrent: 2, maxPerTeam: 1 })
    const held = await limiter.acquire({ teamId: 'team-a' })
    let connects = 0
    const db = scriptedPool((sql) =>
      sql.includes('from plane_hostnames where id')
        ? { rows: [hostRow({ team_id: 'team-b' })] }
        : lockAnswer()(sql)
    )
    const pool = {
      connect: async () => {
        connects += 1
        return db.client
      },
    } as unknown as Pool
    const deps = probeDeps(pool, limiter)

    const sameTeam = await probeAndPersistTlsState(
      deps,
      {
        id: 'h1',
        hostname: 'app.example.com',
        verified_at: recentVerify,
        tls_status: null,
        team_id: 'team-a',
      },
      { waitForSlot: false }
    )
    expect(sameTeam.outcome).toBe('throttled')
    expect(connects).toBe(0)

    // Another team still has a free slot and keeps probing.
    const otherTeam = await probeAndPersistTlsState(
      deps,
      {
        id: 'h2',
        hostname: 'other.example.com',
        verified_at: recentVerify,
        tls_status: null,
        team_id: 'team-b',
      },
      { waitForSlot: false }
    )
    expect(otherTeam.outcome).toBe('ok')
    expect(connects).toBe(1)
    held!.release()
    expect(limiter.running).toBe(0)
  })

  it('releases the probe slot when the critical section fails', async () => {
    const limiter = createTlsProbeLimiter({ maxConcurrent: 1 })
    const db = scriptedPool(lockAnswer({ lockError: new Error('connection lost') }))
    const deps = probeDeps(db.pool, limiter)

    await expect(
      probeAndPersistTlsState(deps, {
        id: 'h1',
        hostname: 'app.example.com',
        verified_at: recentVerify,
        tls_status: null,
      })
    ).rejects.toThrow('connection lost')
    expect(limiter.running).toBe(0)

    const next = await limiter.acquire({ wait: false })
    expect(next).not.toBeNull()
    next!.release()
  })
})
