import { createPublicKey, verify } from 'node:crypto'
import { generateKeyPairSync } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  buildComputeDesiredPayload,
  canonicalControlPlaneSnapshotV2,
  publicationCoversDesired,
  signAndRecordCellPublication,
  tenantsOverShareCap,
  OfControlError,
  type SnapshotSigningContext,
  type OfCellTx,
  type OfCellWorkerView,
} from '../src/index.js'

const view = (over: Partial<OfCellWorkerView> = {}): OfCellWorkerView => ({
  workerId: 'w1',
  teamId: 't1',
  name: 'hello',
  versionId: 'v1',
  artifactDigest: 'a'.repeat(64),
  compatibilityDate: '2024-01-01',
  compatibilityFlags: [],
  bindings: [],
  hostnames: ['hello.example.com'],
  crons: [],
  quotas: { cpuMs: 10_000, memoryMb: 128, subrequests: 50, outboundConnections: 6 },
  ...over,
})

function signing(): SnapshotSigningContext {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  return {
    privateKey,
    publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
    keyId: 'a'.repeat(24),
  }
}

function fakeTx(workers: OfCellWorkerView[] = [view()]): OfCellTx {
  return {
    cellId: 'c1',
    cellView: async () => workers,
    pendingDoTombstones: async () => [],
    flagshipApps: async () => [],
    createPublication: async (input: {
      revision: number
      payloadDigest: string
      envelopeDigest: string
    }) => ({
      id: 'p1',
      cellId: 'c1',
      revision: input.revision,
      payloadDigest: input.payloadDigest,
      envelopeDigest: input.envelopeDigest,
    }),
  } as unknown as OfCellTx
}

const now = new Date('2026-01-01T00:00:00.000Z')
const window = { issuedAt: now, expiresAt: new Date(now.getTime() + 60 * 60 * 1000) }

describe('signAndRecordCellPublication', () => {
  it('signs the cell view and records it in one call', async () => {
    const ctx = signing()
    const result = await signAndRecordCellPublication(fakeTx(), {
      revision: 4,
      cause: 'DEPLOY',
      publishedById: null,
      now,
      signing: ctx,
    })
    expect(result.publication.revision).toBe(4)
    expect(result.excluded).toEqual([])
    expect(result.payloadWorkerIds).toEqual(['w1'])
    const envelope = result.publication
    expect(envelope.payloadDigest).toHaveLength(64)
  })

  it('reports payload worker ids after exclusions settle', async () => {
    // A worker whose persisted state is poisoned lands in `excluded` and NOT
    // in payloadWorkerIds: publish callers distinguish "excluded with a
    // reason" from "never entered the projection input" through the pair.
    const poisoned = view({
      workerId: 'w2',
      name: 'poisoned',
      hostnames: ['hello.example.com'],
    })
    const result = await signAndRecordCellPublication(fakeTx([view(), poisoned]), {
      revision: 6,
      cause: 'DEPLOY',
      publishedById: null,
      now,
      signing: signing(),
    })
    expect(result.excluded.map((entry) => entry.workerId)).toEqual(['w2'])
    expect(result.payloadWorkerIds).toEqual(['w1'])
  })

  it('produces an envelope verifiable by the printed public key', async () => {
    const ctx = signing()
    const recorded: { envelope: unknown }[] = []
    const tx = {
      cellId: 'c1',
      cellView: async () => [view()],
      pendingDoTombstones: async () => [],
      flagshipApps: async () => [],
      createPublication: async (input: {
        revision: number
        payloadDigest: string
        envelopeDigest: string
        envelope: Record<string, unknown>
      }) => {
        recorded.push({ envelope: input.envelope })
        return {
          id: 'p1',
          cellId: 'c1',
          revision: input.revision,
          payloadDigest: input.payloadDigest,
          envelopeDigest: input.envelopeDigest,
        }
      },
    } as unknown as OfCellTx
    await signAndRecordCellPublication(tx, {
      revision: 2,
      cause: 'DEPLOY',
      publishedById: null,
      now,
      signing: ctx,
    })
    const envelope = recorded[0]!.envelope as { signature: string } & Record<string, unknown>
    const { signature, ...unsigned } = envelope
    expect(
      verify(
        null,
        Buffer.from(canonicalControlPlaneSnapshotV2(unsigned)),
        createPublicKey(ctx.privateKey),
        Buffer.from(signature, 'base64')
      )
    ).toBe(true)
  })

  it('evicts the least stable tenants above the cell tenant capacity', async () => {
    const many = Array.from({ length: 513 }, (_, i) =>
      view({
        workerId: `w${i}`,
        teamId: `t${i}`,
        name: `n${i}`,
        hostnames: [`h${i}.example.com`],
        // Keep committed memory below the cell budget so only the tenant
        // capacity rule can evict here.
        quotas: { ...view().quotas, memoryMb: 1 },
        changedAt: new Date(1_700_000_000_000 + i),
      })
    )
    const result = await signAndRecordCellPublication(fakeTx(many), {
      revision: 5,
      cause: 'SYSTEM_RENEWAL',
      publishedById: null,
      now,
      signing: signing(),
    })
    expect(result.publication.revision).toBe(5)
    expect(result.excluded).toHaveLength(1)
    // Deterministic: the tenant with the OLDEST changedAt is the one dropped.
    expect(result.excluded[0]?.workerId).toBe('w0')
  })

  it('rejects a request that would overflow its own tenant share', async () => {
    // A tiny divisor makes the cap a handful of bytes.
    const error = await signAndRecordCellPublication(fakeTx(), {
      revision: 1,
      cause: 'DEPLOY',
      publishedById: null,
      now,
      signing: signing(),
      requestTeamId: 't1',
      tenantShareDivisor: 100_000,
    }).catch((e) => e)
    expect(error).toBeInstanceOf(OfControlError)
    expect(error.status).toBe(413)
  })
})

describe('signAndRecordCellPublication cell byte budget per team', () => {
  // One worker per team carrying roughly `bytes` of JSON vars. Every team
  // used here stays under the default per-team share (1/8 of 512 KiB), so
  // only the whole-cell budget can overflow.
  const heavy = (teamId: string, bytes: number, changedAtMs: number): OfCellWorkerView => {
    const chunk = 12_000
    const jsonVars = Object.fromEntries(
      Array.from({ length: Math.ceil(bytes / chunk) }, (_, i) => [
        `J${i}`,
        'x'.repeat(Math.min(chunk, bytes - i * chunk)),
      ])
    )
    return view({
      workerId: `${teamId}:w`,
      teamId,
      name: `${teamId}-w`,
      hostnames: [`${teamId}.example.com`],
      jsonVars,
      quotas: { ...view().quotas, memoryMb: 1 },
      changedAt: new Date(changedAtMs),
    })
  }
  const others = (count: number): OfCellWorkerView[] =>
    Array.from({ length: count }, (_, i) =>
      heavy(`team-${String(i).padStart(2, '0')}`, 48_000, 1_700_000_000_000 + i * 1000)
    )
  const requesterAt = 1_800_000_000_000

  function recordingTx(workers: OfCellWorkerView[]) {
    const recorded: { payload: { tenants: { tenantId: string }[] } }[] = []
    const tx = {
      ...fakeTx(workers),
      createPublication: async (input: {
        revision: number
        payloadDigest: string
        envelopeDigest: string
        envelope: { payload: { tenants: { tenantId: string }[] } }
      }) => {
        recorded.push(input.envelope)
        return { id: 'p1', cellId: 'c1', revision: input.revision }
      },
    } as unknown as OfCellTx
    return { tx, recorded }
  }

  const tenantEntries = (payload: { tenants: { tenantId: string }[] }) =>
    new Map(payload.tenants.map((t) => [t.tenantId, canonicalControlPlaneSnapshotV2(t)]))

  it('rejects a requester whose own entries overflow the cell, evicting nobody', async () => {
    const workers = [...others(10), heavy('requester', 60_000, requesterAt)]
    // Every team is within its per-team share; only the cell total overflows.
    expect(tenantsOverShareCap('c1', workers, 8)).toEqual([])
    const { tx, recorded } = recordingTx(workers)
    const error = await signAndRecordCellPublication(tx, {
      revision: 7,
      cause: 'DEPLOY',
      publishedById: null,
      now,
      signing: signing(),
      requestTeamId: 'requester',
    }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(OfControlError)
    expect(error).toMatchObject({ status: 413, errorCode: 'OF_CELL_BUDGET_EXCEEDED' })
    expect((error as Error).message).toContain('team requester')
    // Nothing was recorded: no other team lost its place in the cell.
    expect(recorded).toEqual([])
  })

  it('leaves every other team unchanged when the requester fits', async () => {
    const baseline = recordingTx(others(10))
    await signAndRecordCellPublication(baseline.tx, {
      revision: 7,
      cause: 'DEPLOY',
      publishedById: null,
      now,
      signing: signing(),
    })
    const { tx, recorded } = recordingTx([...others(10), heavy('requester', 8_000, requesterAt)])
    const result = await signAndRecordCellPublication(tx, {
      revision: 7,
      cause: 'DEPLOY',
      publishedById: null,
      now,
      signing: signing(),
      requestTeamId: 'requester',
    })
    expect(result.evictedTenants).toEqual([])
    expect(result.excluded).toEqual([])
    const before = tenantEntries(baseline.recorded[0]!.payload)
    const after = tenantEntries(recorded[0]!.payload)
    expect(before.size).toBe(10)
    for (const [tenantId, entry] of before) expect(after.get(tenantId)).toBe(entry)
    expect(after.has('requester')).toBe(true)
  })

  it('on a system path evicts only the most recently changed tenant', async () => {
    const workers = [...others(10), heavy('requester', 60_000, requesterAt)]
    const { tx, recorded } = recordingTx(workers)
    const result = await signAndRecordCellPublication(tx, {
      revision: 8,
      cause: 'SYSTEM_RENEWAL',
      publishedById: null,
      publishedBySource: 'SYSTEM_RENEWAL',
      now,
      signing: signing(),
    })
    expect(result.evictedTenants).toEqual(['requester'])
    expect(result.excluded).toEqual([
      { workerId: 'requester:w', reason: 'tenant evicted: cell envelope budget' },
    ])
    expect(recorded[0]!.payload.tenants).toHaveLength(10)
  })

  it('falls back to eviction order only when the cell overflows without the requester', async () => {
    // Eleven other teams overflow the cell on their own; the requester's
    // small change did not cause that, so it lands and the system-path order
    // (most recently changed non-requester first) trims the rest.
    const { tx } = recordingTx([...others(11), heavy('requester', 2_000, requesterAt)])
    const result = await signAndRecordCellPublication(tx, {
      revision: 9,
      cause: 'DEPLOY',
      publishedById: null,
      now,
      signing: signing(),
      requestTeamId: 'requester',
    })
    expect(result.evictedTenants).toEqual(['team-10'])
    expect(result.payloadWorkerIds).toContain('requester:w')
  })
})

describe('publicationCoversDesired', () => {
  const payload = buildComputeDesiredPayload({
    cellId: 'c1',
    revision: 3,
    workers: [view()],
    deletions: [],
  }).payload
  const base = { revision: 3, envelope: { payload }, ackStatus: 'APPLIED' as const, ...window }

  it('is true only for an unchanged, fresh, applied publication', async () => {
    expect(await publicationCoversDesired(fakeTx(), base, now)).toBe(true)
    expect(await publicationCoversDesired(fakeTx([view({ name: 'changed' })]), base, now)).toBe(
      false
    )
    expect(await publicationCoversDesired(fakeTx(), { ...base, ackStatus: 'REJECTED' }, now)).toBe(
      false
    )
    expect(
      await publicationCoversDesired(fakeTx(), base, new Date(now.getTime() + 59 * 60_000))
    ).toBe(false)
  })

  it('fails toward publishing when the stored envelope is unusable', async () => {
    expect(await publicationCoversDesired(fakeTx(), { ...base, envelope: null }, now)).toBe(false)
  })
})

describe('tenantsOverShareCap', () => {
  it('reports nothing at the default divisor and the offender at a tiny cap', () => {
    expect(tenantsOverShareCap('c1', [view()], 8)).toEqual([])
    expect(tenantsOverShareCap('c1', [view()], 100_000)).toEqual(['t1'])
  })
})
