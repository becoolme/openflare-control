import { createCipheriv, hkdfSync, randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { createSecretsCipher, secretRowKey } from './secretsCipher.js'
import { secretContexts } from './secretContexts.js'

const cipher = createSecretsCipher('unit-test-signing-secret-0001')
const context = secretContexts.workerSecret('worker-one', 'TOKEN')

function encryptLegacyV1(plaintext: string, secretsKey = 'unit-test-signing-secret-0001'): string {
  const key = Buffer.from(
    hkdfSync(
      'sha256',
      Buffer.from(secretsKey),
      Buffer.from('openflare-secrets-v1'),
      Buffer.from('aes-256-gcm'),
      32
    )
  )
  const iv = randomBytes(12)
  const legacy = createCipheriv('aes-256-gcm', key, iv)
  const body = Buffer.concat([legacy.update(plaintext, 'utf8'), legacy.final()])
  return `enc:v1:${iv.toString('base64')}:${legacy.getAuthTag().toString('base64')}:${body.toString('base64')}`
}

describe('secretsCipher', () => {
  it('round-trips arbitrary values through enc:v2', () => {
    for (const value of ['', 'a', 'héllo wörld', 'line1\nline2', 'x'.repeat(8192)]) {
      const stored = cipher.encrypt(value, context)
      expect(stored.startsWith('enc:v2:')).toBe(true)
      expect(cipher.decrypt(stored, context)).toBe(value)
    }
  })

  it('round-trips opaque bytes without UTF-8 loss', () => {
    const plaintext = Buffer.from([0, 1, 2, 0xff, 0xfe, 0x80, 10, 0])
    const stored = cipher.encryptBytes(plaintext, context)
    expect(stored.subarray(0, 7).toString('utf8')).toBe('enc:v2:')
    expect(cipher.decryptBytes(stored, context)).toEqual(plaintext)
    expect(Buffer.from(cipher.decrypt(stored.toString('utf8'), context), 'utf8')).not.toEqual(
      plaintext
    )
    expect(cipher.decryptBytes(stored, context)).toHaveLength(plaintext.length)
  })

  it('keeps byte encryption bound to the owning row coordinates', () => {
    const stored = cipher.encryptBytes(Buffer.from([0xff, 0x00]), context)
    expect(() =>
      cipher.decryptBytes(stored, secretContexts.workerSecret('worker-two', 'TOKEN'))
    ).toThrow()
  })

  it('never reuses an IV', () => {
    expect(cipher.encrypt('same', context)).not.toBe(cipher.encrypt('same', context))
  })

  it('rejects plaintext outside the explicit legacy migration decoder', () => {
    expect(cipher.isEncrypted('plaintext-legacy-secret')).toBe(false)
    expect(() => cipher.decrypt('plaintext-legacy-secret', context)).toThrow(/unsealed/)
    expect(cipher.decryptLegacyForMigration('plaintext-legacy-secret')).toBe(
      'plaintext-legacy-secret'
    )
    expect(cipher.isEncrypted(cipher.encrypt('sealed', context))).toBe(true)
  })

  it('decrypts v1 only through the explicit legacy migration decoder', () => {
    const legacy = encryptLegacyV1('legacy-secret')
    expect(cipher.isEncrypted(legacy)).toBe(false)
    expect(() => cipher.decrypt(legacy, context)).toThrow(/outside the boot migration/)
    expect(cipher.decryptLegacyForMigration(legacy)).toBe('legacy-secret')
  })

  it('fails authentication when ciphertext is transplanted to another row', () => {
    const stored = cipher.encrypt('secret', context)
    expect(() =>
      cipher.decrypt(stored, secretContexts.workerSecret('worker-two', 'TOKEN'))
    ).toThrow()
    expect(() =>
      cipher.decrypt(stored, secretContexts.workerSecret('worker-one', 'OTHER_TOKEN'))
    ).toThrow()
  })

  it('fails authentication when ciphertext is transplanted to another column or table', () => {
    const stored = cipher.encrypt('secret', context)
    expect(() =>
      cipher.decrypt(stored, {
        table: 'plane_secrets',
        row: context.row,
        column: 'other_column',
      })
    ).toThrow()
    expect(() =>
      cipher.decrypt(stored, {
        table: 'plane_container_secrets',
        row: context.row,
        column: 'value',
      })
    ).toThrow()
  })

  it('canonicalizes composite row keys independent of field order', () => {
    expect(secretRowKey({ worker_id: 'w', key: 'k' })).toBe(
      secretRowKey({ key: 'k', worker_id: 'w' })
    )
  })

  it('refuses a missing or short key', () => {
    expect(() => createSecretsCipher('')).toThrow(/PLANE_SECRETS_KEY/)
    expect(() => createSecretsCipher('too-short')).toThrow(/PLANE_SECRETS_KEY/)
  })

  it('rejects tampered ciphertext', () => {
    const stored = cipher.encrypt('secret', context)
    const tampered = `${stored.slice(0, -4)}AAAA`
    expect(() => cipher.decrypt(tampered, context)).toThrow()
  })

  it('derives a key distinct from another secret', () => {
    const other = createSecretsCipher('unit-test-signing-secret-0002')
    expect(() => other.decrypt(cipher.encrypt('secret', context), context)).toThrow()
  })
})
