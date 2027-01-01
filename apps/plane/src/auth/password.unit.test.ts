import { describe, expect, it } from 'vitest'
import { consolePasswordBootProblem } from './consolePasswordBoot.js'
import {
  PASSWORD_MIN_LENGTH,
  burnPasswordCheck,
  consolePasswordProblem,
  hashPassword,
  passwordProblem,
  verifyPassword,
} from './password.js'

describe('console passwords', () => {
  it('hashes with scrypt and verifies only the same password', async () => {
    const stored = await hashPassword('correct horse battery staple')
    expect(stored).toMatch(/^scrypt\$15\$8\$1\$[A-Za-z0-9_-]{22}\$[A-Za-z0-9_-]{43}$/)
    expect(await verifyPassword('correct horse battery staple', stored)).toBe(true)
    expect(await verifyPassword('correct horse battery stapler', stored)).toBe(false)
    // A fresh salt every time.
    expect(await hashPassword('correct horse battery staple')).not.toBe(stored)
  })

  it('normalizes Unicode before hashing', async () => {
    const stored = await hashPassword('ｐａｓｓｗｏｒｄ-ｗｉｄｅ-ｆｏｒｍ')
    expect(await verifyPassword('password-wide-form', stored)).toBe(true)
  })

  it('refuses malformed or out-of-bounds hashes instead of throwing', async () => {
    expect(await verifyPassword('anything', 'plain')).toBe(false)
    expect(await verifyPassword('anything', 'scrypt$40$8$1$AAAA$AAAA')).toBe(false)
    expect(await verifyPassword('anything', 'bcrypt$10$abc')).toBe(false)
    // Well formed, but scrypt would need more than its memory cap: a failed
    // check, not a thrown error.
    const salt = 'A'.repeat(22)
    const key = 'A'.repeat(43)
    expect(await verifyPassword('anything', ['scrypt', 16, 8, 1, salt, key].join('$'))).toBe(false)
    expect(await verifyPassword('anything', ['scrypt', 20, 8, 1, salt, key].join('$'))).toBe(false)
    await expect(burnPasswordCheck('anything')).resolves.toBeUndefined()
  })

  it('runs a bounded number of checks and refuses the overflow with 429', async () => {
    const stored = await hashPassword('a perfectly fine passphrase')
    // Two run and sixteen wait; the nineteenth is refused at once.
    const results = await Promise.allSettled(
      Array.from({ length: 19 }, () => verifyPassword('a perfectly fine passphrase', stored))
    )
    const refused = results.filter((r) => r.status === 'rejected')
    expect(refused).toHaveLength(1)
    expect((refused[0] as PromiseRejectedResult).reason).toMatchObject({
      status: 429,
      errorCode: 'OF_PASSWORD_BUSY',
    })
    expect(results.filter((r) => r.status === 'fulfilled' && r.value === true)).toHaveLength(18)
    // Every slot came back.
    expect(await verifyPassword('a perfectly fine passphrase', stored)).toBe(true)
  })

  it('names weak passwords', () => {
    expect(passwordProblem('short', 'alice')).toMatch(String(PASSWORD_MIN_LENGTH))
    expect(passwordProblem('alice-is-my-password', 'alice')).toMatch(/login/)
    expect(passwordProblem('ofm_' + 'a'.repeat(64), 'bob')).toMatch(/credential/)
    expect(passwordProblem('x'.repeat(1025), 'bob')).toBeTruthy()
    expect(passwordProblem('a perfectly fine passphrase', 'bob')).toBeNull()
  })

  it('refuses a predictable CONSOLE_AUTH_PASSWORD like a setup password', () => {
    // Length alone used to be the only boot check; these are all >= 16.
    expect(consolePasswordProblem('openflare-console-2025')).toMatch(/common|predictable/)
    expect(consolePasswordProblem('changeme-changeme-changeme')).toMatch(/common|predictable/)
    expect(consolePasswordProblem('correct horse battery staple')).toBeNull()
  })

  it('applies the exact console boot acceptance contract', () => {
    expect(consolePasswordBootProblem('short')).toBe('must be at least 16 characters')
    expect(consolePasswordBootProblem('openflare-console-2025')).toMatch(
      /^is too weak: .*(common|predictable)/
    )
    expect(consolePasswordBootProblem('correct horse battery staple')).toBeNull()
  })
})
