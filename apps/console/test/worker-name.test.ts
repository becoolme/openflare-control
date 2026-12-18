import { describe, expect, it } from 'vitest'
import { isValidWorkerName } from '~/utils/workerPath'

describe('console worker name validation', () => {
  it('accepts canonical names up to 63 characters', () => {
    for (const name of ['a', '1', 'api', 'a-b', 'a-1-b', 'a'.repeat(63)]) {
      expect(isValidWorkerName(name), name).toBe(true)
    }
  })

  it('rejects `--` and trailing hyphens the plane and snapshot validator exclude', () => {
    for (const name of ['a--b', 'a---b', 'a-', 'ab-', '-a', 'a'.repeat(64), 'Api', '']) {
      expect(isValidWorkerName(name), name).toBe(false)
    }
  })
})
