import { generateKeyPairSync } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  renewCellPublicationIfDue,
  type SnapshotSigningContext,
  type VrtCellTx,
  type VrtCellWorkerView,
  type VrtStorePublicationDetail,
} from '../src/index.js'

const view = (): VrtCellWorkerView => ({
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
})

function signing(): SnapshotSigningContext {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  return {
    privateKey,
    publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
    keyId: 'a'.repeat(24),
  }
}

const now = new Date('2026-01-01T00:30:00.000Z')

function publication(over: Partial<VrtStorePublicationDetail>): VrtStorePublicationDetail {
  return {
    id: 'p1',
    cellId: 'c1',
    clusterId: 'c1',
    revision: 7,
    payloadDigest: 'd'.repeat(64),
    envelopeDigest: 'e'.repeat(64),
    envelope: {},
    cause: 'DEPLOY',
    publishedById: null,
    publishedBySource: 'USER',
    workerId: null,
    versionId: null,
    issuedAt: new Date('2026-01-01T00:00:00.000Z'),
    expiresAt: new Date('2026-01-01T01:00:00.000Z'),
    ackStatus: 'APPLIED',
    ackedAt: null,
    ackRevision: null,
    ...over,
  } as VrtStorePublicationDetail
}

interface recordedInput {
  revision: number
  cause: string
  publishedById: string | null
  publishedBySource?: 'USER' | 'SYSTEM_RENEWAL'
}

function fakeTx(latest: VrtStorePublicationDetail | null) {
  const recorded: recordedInput[] = []
  let nextRevision = 8
  const tx = {
    cellId: 'c1',
    cellView: async () => [view()],
    pendingDoTombstones: async () => [],
    flagshipApps: async () => [],
    lockCell: async () => true,
    allocateRevision: async () => nextRevision++,
    latestPublication: async () => latest,
    createPublication: async (
      input: recordedInput & { payloadDigest: string; envelopeDigest: string }
    ) => {
      recorded.push(input)
      return {
        id: 'p2',
        cellId: 'c1',
        revision: input.revision,
        payloadDigest: input.payloadDigest,
        envelopeDigest: input.envelopeDigest,
      }
    },
  } as unknown as VrtCellTx
  return { tx, recorded }
}

describe('renewCellPublicationIfDue', () => {
  it('renews when less than two-thirds of the TTL remains, marked SYSTEM_RENEWAL', async () => {
    // issued 00:00, expires 01:00, now 00:30 — 30min left of 60min TTL: due.
    const { tx, recorded } = fakeTx(publication({}))
    const outcome = await renewCellPublicationIfDue(tx, { now, signing: signing() })
    expect(outcome).toEqual({ renewed: true, revision: 8 })
    expect(recorded).toHaveLength(1)
    expect(recorded[0]!.cause).toBe('SYSTEM_RENEWAL')
    expect(recorded[0]!.publishedById).toBeNull()
    expect(recorded[0]!.publishedBySource).toBe('SYSTEM_RENEWAL')
  })

  it('renews an already-expired publication (recovery path)', async () => {
    const expired = publication({ expiresAt: new Date('2026-01-01T00:20:00.000Z') })
    const { tx, recorded } = fakeTx(expired)
    const outcome = await renewCellPublicationIfDue(tx, { now, signing: signing() })
    expect(outcome.renewed).toBe(true)
    expect(recorded).toHaveLength(1)
  })

  it('skips a fresh publication with more than two-thirds remaining', async () => {
    // now 00:10 of a 00:00–01:00 window: 50min left of 60 — not due.
    const fresh = publication({})
    const { tx, recorded } = fakeTx(fresh)
    const early = new Date('2026-01-01T00:10:00.000Z')
    const outcome = await renewCellPublicationIfDue(tx, { now: early, signing: signing() })
    expect(outcome).toEqual({ renewed: false, skip: 'not-due' })
    expect(recorded).toHaveLength(0)
  })

  it('skips a cell that has never been published', async () => {
    const { tx, recorded } = fakeTx(null)
    const outcome = await renewCellPublicationIfDue(tx, { now, signing: signing() })
    expect(outcome).toEqual({ renewed: false, skip: 'no-publication' })
    expect(recorded).toHaveLength(0)
  })

  it('allocates the renewal revision under the cell lock after re-reading', async () => {
    const calls: string[] = []
    const base = fakeTx(publication({}))
    const tx = {
      ...base.tx,
      lockCell: async () => {
        calls.push('lock')
        return true
      },
      latestPublication: async () => {
        calls.push('read')
        return publication({})
      },
      allocateRevision: async () => {
        calls.push('allocate')
        return 8
      },
    } as unknown as VrtCellTx
    await renewCellPublicationIfDue(tx, { now, signing: signing() })
    expect(calls).toEqual(['lock', 'read', 'allocate'])
  })
})
