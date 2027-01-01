import { describe, expect, it } from 'vitest'
import { diffSourceLines } from '~/utils/sourceDiff'

describe('diffSourceLines', () => {
  it('marks removed and added lines with unchanged context', () => {
    const lines = diffSourceLines('line 1\nold line\nline 3\n', 'line 1\nnew line\nline 3\n')
    expect(lines).toEqual([
      { kind: 'context', text: 'line 1' },
      { kind: 'remove', text: 'old line' },
      { kind: 'add', text: 'new line' },
      { kind: 'context', text: 'line 3' },
      { kind: 'context', text: '' },
    ])
  })

  it('collapses distant unchanged runs behind a gap marker', () => {
    const before = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n')
    const after = before.replace('line 1', 'line one').replace('line 20', 'line twenty')
    const lines = diffSourceLines(before, after, 1)
    expect(lines.some((line) => line.kind === 'remove' && line.text === 'line 1')).toBe(true)
    expect(lines.some((line) => line.kind === 'add' && line.text === 'line one')).toBe(true)
    expect(lines.some((line) => line.kind === 'add' && line.text === 'line twenty')).toBe(true)
    expect(lines.some((line) => line.kind === 'gap')).toBe(true)
    expect(lines.some((line) => line.text === 'line 10')).toBe(false)
  })

  it('handles empty and newline-only edits', () => {
    expect(diffSourceLines('', '')).toEqual([])
    expect(diffSourceLines('', 'hello')).toEqual([{ kind: 'add', text: 'hello' }])
    expect(diffSourceLines('hello', '')).toEqual([{ kind: 'remove', text: 'hello' }])
  })
})
