import { describe, expect, it } from 'vitest'
import { D1TransferQuota } from './d1TransferArtifacts.js'

type Usage = { bytes: string | number; n: number }

const runnerFor = (usage: Usage) => ({
  query: async () => ({ rows: [usage] }),
})

describe('D1TransferQuota', () => {
  it('counts durable rows, in-flight bytes and artifact slots, then releases them', async () => {
    const quota = new D1TransferQuota(128, 2)
    const empty = runnerFor({ bytes: '0', n: 0 })

    const first = await quota.reserve(empty, 'team', 96)
    expect(first).toBeTypeOf('function')
    expect(await quota.reserve(empty, 'team', 33)).toBeNull()

    const second = await quota.reserve(empty, 'team', 32)
    expect(second).toBeTypeOf('function')
    // Both artifact slots are now reserved, independently of the byte total.
    expect(await quota.reserve(empty, 'team', 1)).toBeNull()

    first!()
    second!()
    const afterRelease = await quota.reserve(empty, 'team', 128)
    expect(afterRelease).toBeTypeOf('function')
    afterRelease!()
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
    const quota = new D1TransferQuota(128, 2)
    const durable = runnerFor({ bytes: '96', n: 1 })
    expect(await quota.reserve(durable, 'team', 33)).toBeNull()
    const fits = await quota.reserve(durable, 'team', 32)
    expect(fits).toBeTypeOf('function')
    expect(await quota.reserve(durable, 'team', 1)).toBeNull()
    fits!()
  })
})
