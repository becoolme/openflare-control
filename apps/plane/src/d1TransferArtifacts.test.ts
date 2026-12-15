import { describe, expect, it } from 'vitest'
import { D1TransferQuota } from './d1TransferArtifacts.js'

type Usage = { bytes: string | number; n: number }

const runnerFor = (usage: Usage) => ({
  query: async () => ({ rows: [usage] }),
})

describe('D1TransferQuota', () => {
  it('counts in-flight bytes and releases them', async () => {
    const quota = new D1TransferQuota(128, 8)
    const empty = runnerFor({ bytes: '0', n: 0 })

    const first = await quota.reserve(empty, 'team', 96)
    expect(first).toBeTypeOf('function')
    expect(await quota.reserve(empty, 'team', 33)).toBeNull()

    const second = await quota.reserve(empty, 'team', 32)
    expect(second).toBeTypeOf('function')

    first!()
    second!()
    const afterRelease = await quota.reserve(empty, 'team', 128)
    expect(afterRelease).toBeTypeOf('function')
    afterRelease!()
  })

  it('counts in-flight artifact slots independently of the byte ceiling', async () => {
    const quota = new D1TransferQuota(1024, 2)
    const empty = runnerFor({ bytes: '0', n: 0 })

    const first = await quota.reserve(empty, 'team', 1)
    const second = await quota.reserve(empty, 'team', 1)
    expect(first).toBeTypeOf('function')
    expect(second).toBeTypeOf('function')
    expect(await quota.reserve(empty, 'team', 1)).toBeNull()

    first!()
    const afterOneRelease = await quota.reserve(empty, 'team', 1)
    expect(afterOneRelease).toBeTypeOf('function')
    second!()
    afterOneRelease!()
  })

  it('makes the concurrent check-and-reserve step atomic inside one plane process', async () => {
    const pending: Array<(value: { rows: Usage[] }) => void> = []
    const runner = {
      query: () =>
        new Promise<{ rows: Usage[] }>((resolve) => {
          pending.push(resolve)
        }),
    }
    const quota = new D1TransferQuota(128, 8)
    const firstPromise = quota.reserve(runner, 'team', 96)
    const secondPromise = quota.reserve(runner, 'team', 96)
    expect(pending).toHaveLength(2)

    // Resolve both usage reads before either reservation exists. The first
    // continuation must synchronously publish its reservation before the
    // second continuation performs its own check.
    pending[0]!({ rows: [{ bytes: '0', n: 0 }] })
    pending[1]!({ rows: [{ bytes: '0', n: 0 }] })
    const [first, second] = await Promise.all([firstPromise, secondPromise])
    expect(first).toBeTypeOf('function')
    expect(second).toBeNull()
    first!()
  })

  it('includes durable artifact rows in both ceilings', async () => {
    const byteQuota = new D1TransferQuota(128, 8)
    const durableBytes = runnerFor({ bytes: '96', n: 1 })
    expect(await byteQuota.reserve(durableBytes, 'team', 33)).toBeNull()
    const fits = await byteQuota.reserve(durableBytes, 'team', 32)
    expect(fits).toBeTypeOf('function')
    fits!()

    const countQuota = new D1TransferQuota(1024, 2)
    const durableCount = runnerFor({ bytes: '0', n: 2 })
    expect(await countQuota.reserve(durableCount, 'team', 1)).toBeNull()
  })
})
