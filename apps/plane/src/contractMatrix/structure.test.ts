import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { executeStructuralCase, type MatrixCase } from './adapters.js'

const plan = JSON.parse(
  readFileSync(new URL('../../../../contract/generated/plan.json', import.meta.url), 'utf8')
)
const cases = (plan.cases as MatrixCase[]).filter((testCase) => testCase.layer === 'structure')

describe('contract matrix structural replay', () => {
  it('contains generated structural cases', () => {
    expect(cases.length).toBeGreaterThan(0)
  })
  for (const testCase of cases) {
    it(testCase.id, () => {
      const result = executeStructuralCase(testCase)
      expect(result.detail).not.toBe('')
      expect(result.status, result.detail).toBe('passed')
    })
  }
})
