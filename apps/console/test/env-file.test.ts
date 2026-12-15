import { describe, it, expect } from 'vitest'
import { formatEnvFile, parseEnvFile } from '../app/utils/envFile'

describe('console .env', () => {
  it('round-trips literal backslashes, quotes, spaces, comments and newlines', () => {
    const entries = [
      { key: 'CONFIG', value: ' #start\r\n"quoted"\\n\t ' },
      { key: 'EMPTY', value: '' },
    ]
    expect(parseEnvFile(formatEnvFile(entries))).toEqual({ entries, errors: [] })
  })
  it('accepts exported and multiline assignments', () => {
    expect(parseEnvFile("export ONE = 'two\nthree' # note\r\nTWO=2 # comment").entries).toEqual([
      { key: 'ONE', value: 'two\nthree' },
      { key: 'TWO', value: '2' },
    ])
  })
  it('reports every malformed assignment without including secret values', () => {
    const { errors } = parseEnvFile('ok=v\nok=secret\n3bad=secret\nBAD="secret')
    expect(errors).toHaveLength(3)
    expect(errors.map((error) => error.kind)).toEqual([
      'duplicateKey',
      'invalidAssignment',
      'invalidQuotedValue',
    ])
    expect(JSON.stringify(errors)).not.toContain('secret')
  })
})
