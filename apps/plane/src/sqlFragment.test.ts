import { describe, expect, it } from 'vitest'
import { sqlFragment } from './sqlFragment.js'

describe('sqlFragment', () => {
  it('passes audited structural SQL fragments through unchanged', () => {
    expect(sqlFragment('plane_example')).toBe('plane_example')
    expect(sqlFragment(3)).toBe('3')
  })
})
