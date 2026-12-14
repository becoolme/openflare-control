import { describe, expect, it } from 'vitest'
import {
  allocateMigrationPublicPorts,
  classifyMigrationPublication,
} from './containerMigrationCutover.js'

const request = (portName: string, sourceHostPort: number) => ({
  portName,
  sourceHostPort,
  allowCidrs: ['127.0.0.1/32'],
})

describe('allocateMigrationPublicPorts', () => {
  it('prefers the source host port when it is in the target pool and free', () => {
    expect(
      allocateMigrationPublicPorts({
        poolRange: [40000, 40010],
        busyHostPorts: [],
        requests: [request('raw', 40003)],
      })
    ).toEqual([{ ...request('raw', 40003), hostPort: 40003, endpointChanged: false }])
  })

  it('falls back to the first free pool port and records the endpoint change', () => {
    expect(
      allocateMigrationPublicPorts({
        poolRange: [40000, 40010],
        busyHostPorts: [40003],
        requests: [request('raw', 40003)],
      })
    ).toEqual([{ ...request('raw', 40003), hostPort: 40000, endpointChanged: true }])
  })

  it('does not hand the same port to two exposures of one migration', () => {
    const allocations = allocateMigrationPublicPorts({
      poolRange: [40000, 40010],
      busyHostPorts: [],
      requests: [request('a', 40003), request('b', 40003)],
    })
    expect(allocations?.map((allocation) => allocation.hostPort)).toEqual([40003, 40000])
  })

  it('treats an out-of-range source port as changed, not as a reason to skip the pool', () => {
    expect(
      allocateMigrationPublicPorts({
        poolRange: [41000, 41002],
        busyHostPorts: [],
        requests: [request('raw', 40003)],
      })?.[0]
    ).toMatchObject({ hostPort: 41000, endpointChanged: true })
  })

  it('returns null when the pool is exhausted or missing', () => {
    expect(
      allocateMigrationPublicPorts({
        poolRange: [40000, 40001],
        busyHostPorts: [40000, 40001],
        requests: [request('raw', 40003)],
      })
    ).toBeNull()
    expect(
      allocateMigrationPublicPorts({
        poolRange: null,
        busyHostPorts: [],
        requests: [request('raw', 40003)],
      })
    ).toBeNull()
  })

  it('needs no pool when the container exposes no public ports', () => {
    expect(
      allocateMigrationPublicPorts({ poolRange: null, busyHostPorts: [], requests: [] })
    ).toEqual([])
  })
})

describe('classifyMigrationPublication', () => {
  const classify = (input: {
    causedAck: string | null
    latestAck?: string | null
    latestMatchesCausedDigest?: boolean
  }) =>
    classifyMigrationPublication({
      causedAck: input.causedAck,
      latestAck: input.latestAck ?? null,
      latestMatchesCausedDigest: input.latestMatchesCausedDigest ?? false,
    })

  it('publishes when the attempt minted nothing yet', () => {
    expect(classify({ causedAck: null })).toEqual({ kind: 'publish' })
  })

  it('waits on in-flight caused publications', () => {
    expect(classify({ causedAck: 'PENDING' })).toEqual({ kind: 'wait' })
    expect(classify({ causedAck: 'ACKED' })).toEqual({ kind: 'wait' })
  })

  it('accepts the caused publication once applied', () => {
    expect(classify({ causedAck: 'APPLIED' })).toEqual({ kind: 'ready-caused' })
  })

  it('accepts a same-digest renewal that applied after superseding ours', () => {
    expect(
      classify({ causedAck: 'SUPERSEDED', latestAck: 'APPLIED', latestMatchesCausedDigest: true })
    ).toEqual({ kind: 'ready-latest' })
    expect(
      classify({ causedAck: 'PENDING', latestAck: 'APPLIED', latestMatchesCausedDigest: true })
    ).toEqual({ kind: 'ready-latest' })
  })

  it('republishes when superseded by a different payload', () => {
    expect(
      classify({ causedAck: 'SUPERSEDED', latestAck: 'APPLIED', latestMatchesCausedDigest: false })
    ).toEqual({ kind: 'publish' })
  })

  it('fails the attempt on terminal cell outcomes', () => {
    expect(classify({ causedAck: 'REJECTED' })).toEqual({ kind: 'failed', reason: 'rejected' })
    expect(classify({ causedAck: 'EXPIRED' })).toEqual({ kind: 'failed', reason: 'expired' })
    expect(classify({ causedAck: 'PARTIAL' })).toEqual({ kind: 'failed', reason: 'partial' })
  })
})
