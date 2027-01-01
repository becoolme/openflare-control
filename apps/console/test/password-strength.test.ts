import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import * as consoleCopy from '../app/utils/passwordStrength'
import * as planeCopy from '../../plane/src/auth/passwordStrength'

/**
 * The account pages check a new password with a copy of the plane's rules so
 * they can explain a refusal in the user's language. The copies must agree,
 * or the page would accept what the plane refuses (or the reverse).
 */
describe('console password strength copy', () => {
  it('keeps the same limits and word list as the plane', () => {
    expect(consoleCopy.PASSWORD_MIN_LENGTH).toBe(planeCopy.PASSWORD_MIN_LENGTH)
    expect(consoleCopy.PASSWORD_MAX_LENGTH).toBe(planeCopy.PASSWORD_MAX_LENGTH)
    expect(consoleCopy.PASSWORD_MIN_DISTINCT).toBe(planeCopy.PASSWORD_MIN_DISTINCT)
    expect(consoleCopy.COMMON_PASSWORD_WORDS).toEqual(planeCopy.COMMON_PASSWORD_WORDS)
  })

  it('keeps the same checking code as the plane', () => {
    const body = (path: string) => {
      const source = readFileSync(new URL(path, import.meta.url), 'utf8')
      const start = source.indexOf('export const PASSWORD_MIN_LENGTH')
      const end = source.indexOf('const MESSAGES')
      return source.slice(start, end === -1 ? undefined : end).trim()
    }
    expect(body('../app/utils/passwordStrength.ts')).toBe(
      body('../../plane/src/auth/passwordStrength.ts')
    )
  })

  it.each([
    ['password1234', {}, 'common'],
    ['qwertyuiop12', {}, 'common'],
    ['aaaaaaaaaaaa', {}, 'fewCharacters'],
    ['admin-console-2025', { login: 'admin' }, 'containsLogin'],
    ['correct horse battery staple', {}, null],
  ] as const)('judges %s like the plane', (password, context, expected) => {
    expect(consoleCopy.passwordWeakness(password, context)).toBe(expected)
    expect(planeCopy.passwordWeakness(password, context)).toBe(expected)
  })
})
