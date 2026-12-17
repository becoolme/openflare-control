import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { PoolClient } from 'pg'
import {
  assertNotReservedLabel,
  claimHostname,
  normalizeBaseDomain,
  normalizeHostname,
  parseReservedWorkerLabels,
  preemptHostnameClaim,
  resetHostnameWriteGateForTests,
  validateCustomHostname,
  validateManagedHostname,
} from './hostnames.js'

describe('hostname normalization', () => {
  it.each([
    ['EXAMPLE.com.', 'example.com'],
    ['Api-V2.Example.COM', 'api-v2.example.com'],
    ['bücher.example', 'xn--bcher-kva.example'],
    ['example.com。', 'example.com'],
    ['a-b.example.com', 'a-b.example.com'],
    ['123.example.com', '123.example.com'],
  ])('canonicalizes %s', (input, expected) => {
    expect(normalizeHostname(input)).toBe(expected)
  })

  it.each([
    '',
    '.',
    ' example.com',
    'example.com ',
    'http://example.com',
    'example.com:443',
    'example.com/path',
    'example.com\\path',
    'a..example.com',
    '.example.com',
    'example.com..',
    'a_b.example.com',
    '*.example.com',
    '-bad.example.com',
    'bad-.example.com',
    '1.2.3.4',
    '1234',
    'singlelabel',
    `${'a'.repeat(64)}.example.com`,
    `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(62)}`,
  ])('rejects invalid hostname %j', (input) => {
    let error: unknown
    try {
      normalizeHostname(input)
    } catch (caught) {
      error = caught
    }
    expect(error).toMatchObject({ status: 400, errorCode: 'OF_HOSTNAME_INVALID' })
  })

  it('normalizes base domains with the same canonical rules', () => {
    expect(normalizeBaseDomain('Bücher.Example.')).toBe('xn--bcher-kva.example')
    expect(() => normalizeBaseDomain('')).toThrowError()
  })
})

describe('managed hostname invariant and reserved labels', () => {
  it('accepts exactly one generated label under the normalized base domain', () => {
    expect(validateManagedHostname('API-V2.Example.COM.', 'EXAMPLE.com')).toEqual({
      hostname: 'api-v2.example.com',
      label: 'api-v2',
    })
  })

  it.each(['demo.apps.example.com', 'example.com', 'worker.xexample.com', 'demo.other.com'])(
    'rejects non-single-label or out-of-suffix managed hostname %s',
    (input) => {
      expect(() => validateManagedHostname(input, 'example.com')).toThrowError()
    }
  )

  it('accepts digits-only labels that a WHATWG host parser would read as IPv4', () => {
    expect(validateManagedHostname('001.example.com', 'example.com')).toEqual({
      hostname: '001.example.com',
      label: '001',
    })
    expect(() => assertNotReservedLabel('123')).not.toThrow()
    expect(parseReservedWorkerLabels('007')).toEqual(['007'])
    expect(() => assertNotReservedLabel('1.2.3.4')).toThrowError(/single DNS label/)
  })

  it('rejects default reserved labels at the worker boundary', () => {
    let error: unknown
    try {
      validateManagedHostname('console.example.com', 'example.com')
    } catch (caught) {
      error = caught
    }
    expect(error).toMatchObject({ status: 400, errorCode: 'OF_WORKER_LABEL_RESERVED' })
    expect(() => assertNotReservedLabel('hooks')).toThrowError()
    expect(() => assertNotReservedLabel('hello')).not.toThrowError()
  })

  it('treats an explicit reserved-label list as the replacement policy', () => {
    expect(
      validateManagedHostname('console.example.com', 'example.com', ['internal']).hostname
    ).toBe('console.example.com')
    expect(() =>
      validateManagedHostname('internal.example.com', 'example.com', ['internal'])
    ).toThrowError()
  })

  it('parses reserved-label configuration with defaults, normalization, and deduplication', () => {
    expect(parseReservedWorkerLabels(undefined)).toContain('console')
    expect(parseReservedWorkerLabels(' Internal ,API,internal ')).toEqual(['internal', 'api'])
    expect(() => parseReservedWorkerLabels('')).toThrowError()
    expect(() => parseReservedWorkerLabels('internal,,api')).toThrowError()
  })

  it('applies infrastructure reservations to custom names inside the worker domain', () => {
    expect(() =>
      validateCustomHostname('console.example.com', { workerBaseDomain: 'example.com' })
    ).toThrowError()
    expect(validateCustomHostname('console.other.com', { workerBaseDomain: 'example.com' })).toBe(
      'console.other.com'
    )
    expect(validateCustomHostname('CUSTOM.Example.com.')).toBe('custom.example.com')
  })
})

describe('claimHostname', () => {
  beforeEach(() => {
    // The write-gate positive verdict is latched per boot; these mock-client
    // tests must re-run the probe queries on every test.
    resetHostnameWriteGateForTests()
  })

  // The fail-closed write gate audits migration state through two probe
  // queries (table audit, then index presence) before the claim itself.
  const gateClean = (query: ReturnType<typeof vi.fn>) =>
    query.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [{ present: true }] })

  it('maps a database unique violation to the public 409 contract', async () => {
    const unique = Object.assign(new Error('duplicate key'), { code: '23505' })
    const query = vi.fn()
    gateClean(query)
    query
      .mockResolvedValueOnce({ rows: [] }) // advisory lock
      .mockResolvedValueOnce({ rows: [] }) // existing claims
      .mockResolvedValueOnce({ rows: [{ team_id: 'team' }] }) // claimant team
      .mockResolvedValueOnce({ rows: [] }) // release cooldown
      .mockRejectedValueOnce(unique)
    const client = { query } as unknown as PoolClient

    await expect(
      claimHostname(client, { workerId: 'team:w', hostname: 'TAKEN.example.com' })
    ).rejects.toMatchObject({
      status: 409,
      errorCode: 'OF_HOSTNAME_TAKEN',
    })
  })

  const conflictingClaim = (overrides: Record<string, unknown> = {}) => ({
    id: 'held',
    hostname: 'held.example.com',
    worker_id: 'team:owner',
    container_id: null,
    container_port: null,
    status: 'VERIFIED',
    kind: 'CUSTOM',
    team_id: 'team',
    expired: false,
    ...overrides,
  })

  const conflictClient = (row: Record<string, unknown>, claimantTeam: string | null) => {
    const query = vi.fn()
    gateClean(query)
    query
      .mockResolvedValueOnce({ rows: [] }) // advisory lock
      .mockResolvedValueOnce({ rows: [row] }) // existing claims
      .mockResolvedValueOnce({ rows: [{ team_id: claimantTeam }] }) // claimant team
    return { query, client: { query } as unknown as PoolClient }
  }

  it('names the owning worker when the conflicting claim is in the same team', async () => {
    const { client } = conflictClient(conflictingClaim(), 'team')

    await expect(
      claimHostname(client, { workerId: 'team:claimant', hostname: 'held.example.com' })
    ).rejects.toMatchObject({
      status: 409,
      errorCode: 'OF_HOSTNAME_TAKEN',
      message: "Hostname already claimed by worker 'team:owner'",
    })
  })

  it('resolves a container claimant before naming a same-team worker owner', async () => {
    const { query, client } = conflictClient(conflictingClaim(), 'team')

    await expect(
      claimHostname(client, { containerId: 'claimant-container', hostname: 'held.example.com' })
    ).rejects.toMatchObject({
      status: 409,
      errorCode: 'OF_HOSTNAME_TAKEN',
      message: "Hostname already claimed by worker 'team:owner'",
    })
    expect(query.mock.calls[4]?.[1]).toEqual([null, 'claimant-container'])
  })

  it('names the owning container when the conflicting claim is in the same team', async () => {
    const { client } = conflictClient(
      conflictingClaim({ worker_id: null, container_id: 'container-1', container_port: 'web' }),
      'team'
    )

    await expect(
      claimHostname(client, { workerId: 'team:claimant', hostname: 'held.example.com' })
    ).rejects.toMatchObject({
      status: 409,
      errorCode: 'OF_HOSTNAME_TAKEN',
      message: "Hostname already claimed by container 'container-1'",
    })
  })

  it('keeps cross-team conflicts byte-identical to the opaque public error', async () => {
    const { client } = conflictClient(conflictingClaim(), 'other-team')

    await expect(
      claimHostname(client, { workerId: 'other-team:claimant', hostname: 'held.example.com' })
    ).rejects.toMatchObject({
      status: 409,
      errorCode: 'OF_HOSTNAME_TAKEN',
      message: 'Hostname already claimed',
    })
  })

  it.each([
    ['owner team is null', null, 'team'],
    ['claimant team is null', 'team', null],
    ['team ids differ only by case', 'Team', 'team'],
  ])('keeps the opaque error when %s', async (_label, ownerTeam, claimantTeam) => {
    const { client } = conflictClient(conflictingClaim({ team_id: ownerTeam }), claimantTeam)

    await expect(
      claimHostname(client, { workerId: 'team:claimant', hostname: 'held.example.com' })
    ).rejects.toMatchObject({
      status: 409,
      errorCode: 'OF_HOSTNAME_TAKEN',
      message: 'Hostname already claimed',
    })
  })

  it('canonicalizes before taking the claim lock and inserting', async () => {
    const query = vi.fn()
    gateClean(query)
    query
      .mockResolvedValueOnce({ rows: [] }) // advisory lock
      .mockResolvedValueOnce({ rows: [] }) // existing claims
      .mockResolvedValueOnce({ rows: [{ team_id: 'team' }] }) // claimant team
      .mockResolvedValueOnce({ rows: [] }) // release cooldown
      .mockResolvedValueOnce({
        rows: [{ id: 'h', hostname: 'bücher.example', status: 'VERIFIED', kind: 'CUSTOM' }],
      })
    const client = { query } as unknown as PoolClient

    const claim = await claimHostname(client, {
      workerId: 'team:w',
      hostname: 'Bücher.Example.',
    })
    expect(claim.created).toBe(true)
    expect(query.mock.calls[2]?.[1]).toEqual(['plane-hostname:xn--bcher-kva.example'])
    // The release cooldown is checked against the canonical name, too.
    expect(query.mock.calls[5]?.[1]?.[0]).toBe('xn--bcher-kva.example')
    expect(query.mock.calls[6]?.[1]?.[1]).toBe('xn--bcher-kva.example')
    expect(query.mock.calls[6]?.[1]?.[7]).toBe('team')
  })

  it('fails closed with a typed 503 while the migration state is dirty', async () => {
    const query = vi
      .fn()
      // One legacy non-canonical row in the audit, and the index missing.
      .mockResolvedValueOnce({
        rows: [{ id: 'h1', hostname: 'Legacy.Example.com', worker_id: 'team:other' }],
      })
      .mockResolvedValueOnce({ rows: [{ present: false }] })
    const client = { query } as unknown as PoolClient

    await expect(
      claimHostname(client, { workerId: 'team:w', hostname: 'fresh.example.com' })
    ).rejects.toMatchObject({
      status: 503,
      errorCode: 'OF_HOSTNAME_MIGRATION_REQUIRED',
    })
    // The claim must fail before taking the advisory lock or writing.
    expect(query).toHaveBeenCalledTimes(2)
  })
})

describe('preemptHostnameClaim', () => {
  beforeEach(() => {
    resetHostnameWriteGateForTests()
  })

  it('refuses a stale or mismatched challenge token inside the claim lock', async () => {
    const query = vi.fn()
    query.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [{ present: true }] })
    query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({
        rows: [{ id: 'h', status: 'PENDING', kind: 'CUSTOM', verified_at: null, expired: false }],
      })
      .mockResolvedValueOnce({ rows: [] })
    const client = { query } as unknown as PoolClient

    await expect(
      preemptHostnameClaim(client, {
        workerId: 'team:w',
        hostname: 'race.example.com',
        token: 'stale-token',
      })
    ).resolves.toBe(false)
    expect(query).toHaveBeenCalledTimes(5)
    expect(query.mock.calls[4]?.[1]).toEqual(['race.example.com', 'team:w', null, 'stale-token'])
  })
})
