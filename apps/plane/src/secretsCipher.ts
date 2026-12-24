/**
 * At-rest encryption for plane-held secret values. Worker secrets are readable
 * by design (render-inputs hands them to the cell), but a Postgres dump,
 * backup or volume leak must not hand them out in cleartext. AES-256-GCM
 * with a random IV per write; the key is HKDF-derived from
 * PLANE_SECRETS_KEY. It is deliberately independent of the Ed25519 signing
 * secret: rotating the signing key must not make every stored secret
 * unreadable.
 *
 * Stored shape: `enc:v2:<iv_b64>:<tag_b64>:<ct_b64>`. The v2 cipher text is
 * bound with AES-GCM additional authenticated data to the table, row primary
 * key and column that own it, so moving the bytes to another row or column
 * makes authentication fail. `enc:v1:` values had no such binding and plain
 * values predate at-rest encryption; both are accepted only by the explicit
 * boot migration decoder, never by normal reads.
 */
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto'

const V1_PREFIX = 'enc:v1:'
const V2_PREFIX = 'enc:v2:'

/** Storage coordinates authenticated with every v2 ciphertext. `row` is the
 * canonical primary-key encoding produced by {@link secretRowKey}. */
export interface SecretEncryptionContext {
  table: string
  row: string
  column: string
}

/** Canonical primary-key encoding for AAD. Objects are rebuilt in sorted key
 * order so every caller and the boot migration derive byte-identical context
 * for composite keys. */
export function secretRowKey(fields: Record<string, string>): string {
  const sorted = Object.fromEntries(
    Object.entries(fields).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
  )
  return JSON.stringify(sorted)
}

export class SecretDecryptionError extends Error {
  constructor(message = 'stored secret value cannot be decrypted') {
    super(message)
    this.name = 'SecretDecryptionError'
  }
}

export type SealedSecretFormat = 'v1' | 'v2' | null

export function sealedSecretFormat(stored: string): SealedSecretFormat {
  if (stored.startsWith(V1_PREFIX)) return 'v1'
  if (stored.startsWith(V2_PREFIX)) return 'v2'
  return null
}

export interface SecretsCipher {
  encrypt(plaintext: string, context: SecretEncryptionContext): string
  /** Binary form of {@link encrypt}; the stored bytes are the same ASCII
   * `enc:v2` envelope, suitable for a bytea column. */
  encryptBytes(plaintext: Uint8Array, context: SecretEncryptionContext): Buffer
  /** Decrypt a current v2 value for exactly its owning table, row and column.
   * Plaintext and v1 values are migration input, not valid stored data. */
  decrypt(stored: string, context: SecretEncryptionContext): string
  /** Binary form of {@link decrypt} for opaque bytea values. Unlike the
   * string decoder it never passes the plaintext through UTF-8. */
  decryptBytes(stored: Uint8Array, context: SecretEncryptionContext): Buffer
  /** Explicit upgrade-only decoder for `enc:v1:` and pre-encryption plaintext.
   * It exists so the boot migration can reseal rows; normal feature code must
   * use `decrypt` and therefore fail closed outside that migration. */
  decryptLegacyForMigration(stored: string): string
  /** True when a stored value carries the current bound v2 shape. */
  isEncrypted(stored: string): boolean
  /** Domain-separated HMAC-SHA256 over `message`, keyed from the same root
   * as the cipher but never reuse of the encryption key itself — the
   * `domain` label is the HKDF info, so two features can never
   * cross-verify each other's tags. Used for signed download URLs. */
  hmacSha256Hex(domain: string, message: string): string
}

function contextAad(context: SecretEncryptionContext): Buffer {
  if (!context.table || !context.row || !context.column) {
    throw new Error('secret encryption context is incomplete')
  }
  return Buffer.from(
    JSON.stringify({
      aad: 'openflare-secret-storage-v2',
      table: context.table,
      row: context.row,
      column: context.column,
    }),
    'utf8'
  )
}

function parseSecret(stored: string, prefix: string): [Buffer, Buffer, Buffer] {
  const parts = stored
    .slice(prefix.length)
    .split(':')
    .map((part) => Buffer.from(part, 'base64'))
  const [iv, tag, body] = parts
  // Empty ciphertext is legitimate — the GCM of an empty secret is
  // zero bytes. IVs and tags have fixed sizes for every value this plane writes.
  if (parts.length !== 3 || iv?.length !== 12 || tag?.length !== 16 || body === undefined) {
    throw new SecretDecryptionError(`malformed ${prefix.slice(0, -1)} secret value`)
  }
  return [iv, tag, body]
}

export function createSecretsCipher(secretsKey: string): SecretsCipher {
  if (!secretsKey || secretsKey.length < 16) {
    throw new Error('PLANE_SECRETS_KEY must be at least 16 characters')
  }
  const deriveKey = (domain: string) =>
    Buffer.from(
      hkdfSync(
        'sha256',
        Buffer.from(secretsKey),
        Buffer.from(domain),
        Buffer.from('aes-256-gcm'),
        32
      )
    )
  const v1Key = deriveKey('openflare-secrets-v1')
  const v2Key = deriveKey('openflare-secrets-v2')
  const decryptParts = (
    key: Buffer,
    iv: Buffer,
    tag: Buffer,
    body: Buffer,
    aad?: Buffer
  ): Buffer => {
    const decipher = createDecipheriv('aes-256-gcm', key, iv)
    if (aad) decipher.setAAD(aad)
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(body), decipher.final()])
  }
  const decryptV2 = (stored: string, context: SecretEncryptionContext): Buffer => {
    const format = sealedSecretFormat(stored)
    if (format === null) throw new SecretDecryptionError('unsealed secret value')
    if (format === 'v1')
      throw new SecretDecryptionError('enc:v1 secret value outside the boot migration')
    const [iv, tag, body] = parseSecret(stored, V2_PREFIX)
    try {
      return decryptParts(v2Key, iv, tag, body, contextAad(context))
    } catch (error) {
      if (error instanceof SecretDecryptionError) throw error
      throw new SecretDecryptionError()
    }
  }
  const encryptV2 = (plaintext: Uint8Array, context: SecretEncryptionContext): Buffer => {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', v2Key, iv)
    cipher.setAAD(contextAad(context))
    const body = Buffer.concat([cipher.update(plaintext), cipher.final()])
    return Buffer.from(
      `${V2_PREFIX}${iv.toString('base64')}:${cipher.getAuthTag().toString('base64')}:${body.toString('base64')}`,
      'utf8'
    )
  }
  return {
    hmacSha256Hex(domain, message) {
      const hk = Buffer.from(
        hkdfSync(
          'sha256',
          Buffer.from(secretsKey),
          Buffer.from('openflare-hmac-v1'),
          Buffer.from(domain),
          32
        )
      )
      return createHmac('sha256', hk).update(message, 'utf8').digest('hex')
    },
    encrypt(plaintext, context) {
      return encryptV2(Buffer.from(plaintext, 'utf8'), context).toString('utf8')
    },
    encryptBytes(plaintext, context) {
      return encryptV2(plaintext, context)
    },
    isEncrypted(stored) {
      return stored.startsWith(V2_PREFIX)
    },
    decrypt(stored, context) {
      return decryptV2(stored, context).toString('utf8')
    },
    decryptBytes(stored, context) {
      return decryptV2(Buffer.from(stored).toString('utf8'), context)
    },
    decryptLegacyForMigration(stored) {
      if (!stored.startsWith(V1_PREFIX)) return stored
      const [iv, tag, body] = parseSecret(stored, V1_PREFIX)
      try {
        return decryptParts(v1Key, iv, tag, body).toString('utf8')
      } catch (error) {
        if (error instanceof SecretDecryptionError) throw error
        throw new SecretDecryptionError()
      }
    },
  }
}
