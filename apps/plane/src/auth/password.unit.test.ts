import { describe, expect, it } from 'vitest'
import {
  PASSWORD_MIN_LENGTH,
  burnPasswordCheck,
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
    await expect(burnPasswordCheck('anything')).resolves.toBeUndefined()
  })

  it('names weak passwords', () => {
    expect(passwordProblem('short', 'alice')).toMatch(String(PASSWORD_MIN_LENGTH))
    expect(passwordProblem('alice-is-my-password', 'alice')).toMatch(/login/)
    expect(passwordProblem('ofm_' + 'a'.repeat(64), 'bob')).toMatch(/credential/)
    expect(passwordProblem('x'.repeat(1025), 'bob')).toBeTruthy()
    expect(passwordProblem('a perfectly fine passphrase', 'bob')).toBeNull()
  })
})
