/* eslint-disable @typescript-eslint/no-explicit-any -- WebAuthn options arrive as untyped JSON in these tests */
/**
 * A software WebAuthn authenticator for the plane's passkey e2e tests: one
 * P-256 credential, `none` attestation, user verification unless told
 * otherwise, for the relying party `RP_ID` at `ORIGIN`.
 */
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto'
import { isoCBOR } from '@simplewebauthn/server/helpers'

export const ORIGIN = 'https://console.example.test'
export const RP_ID = 'console.example.test'

export const sha256 = (value: Buffer | string) => createHash('sha256').update(value).digest()
export const b64url = (value: Buffer | Uint8Array) => Buffer.from(value).toString('base64url')

const FLAG_UP = 0x01
const FLAG_UV = 0x04
const FLAG_AT = 0x40

export interface Ceremony {
  origin?: string
  rpId?: string
  uv?: boolean
  counter?: number
  type?: string
  /** The user handle to return; null leaves it out. Default: the one the
   * credential was registered with. */
  userHandle?: string | null
}

/**
 * A minimal platform authenticator: one P-256 credential, `none`
 * attestation, user verification unless told otherwise. `counter` is what
 * the next assertion reports (by default it rises by one each time; a
 * `zeroCounter` authenticator always reports 0, like synced passkeys).
 */
export class SoftAuthenticator {
  readonly credentialId = randomBytes(16)
  private readonly keys: { publicKey: KeyObject; privateKey: KeyObject }
  private userId = ''
  counter = 0

  constructor(private readonly zeroCounter = false) {
    this.keys = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  }

  get id() {
    return b64url(this.credentialId)
  }

  private authData(flags: number, counter: number, attested?: Buffer, rpId = RP_ID) {
    const head = Buffer.alloc(37)
    sha256(rpId).copy(head, 0)
    head[32] = flags
    head.writeUInt32BE(counter, 33)
    return attested ? Buffer.concat([head, attested]) : head
  }

  private clientData(type: string, challenge: string, origin: string) {
    return Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }))
  }

  register(options: any, ceremony: Ceremony = {}) {
    this.userId = options.user.id
    const jwk = this.keys.publicKey.export({ format: 'jwk' })
    const cose = isoCBOR.encode(
      new Map<number, number | Uint8Array>([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, Buffer.from(jwk.x!, 'base64url')],
        [-3, Buffer.from(jwk.y!, 'base64url')],
      ])
    )
    const idLength = Buffer.alloc(2)
    idLength.writeUInt16BE(this.credentialId.length)
    const attested = Buffer.concat([Buffer.alloc(16), idLength, this.credentialId, cose])
    const flags = FLAG_UP | FLAG_AT | (ceremony.uv === false ? 0 : FLAG_UV)
    const authData = this.authData(flags, this.counter, attested, ceremony.rpId)
    const attestationObject = isoCBOR.encode(
      new Map<string, string | Uint8Array | Map<string, string>>([
        ['fmt', 'none'],
        ['attStmt', new Map<string, string>()],
        ['authData', authData],
      ])
    )
    return {
      id: this.id,
      rawId: this.id,
      type: 'public-key',
      response: {
        clientDataJSON: b64url(
          this.clientData(
            ceremony.type ?? 'webauthn.create',
            options.challenge,
            ceremony.origin ?? ORIGIN
          )
        ),
        attestationObject: b64url(attestationObject),
        transports: ['internal'],
      },
      authenticatorAttachment: 'platform',
      clientExtensionResults: {},
    }
  }

  assert(options: any, ceremony: Ceremony = {}) {
    const counter = ceremony.counter ?? (this.zeroCounter ? 0 : ++this.counter)
    const flags = FLAG_UP | (ceremony.uv === false ? 0 : FLAG_UV)
    const authData = this.authData(flags, counter, undefined, ceremony.rpId)
    const clientData = this.clientData(
      ceremony.type ?? 'webauthn.get',
      options.challenge,
      ceremony.origin ?? ORIGIN
    )
    const signature = sign('sha256', Buffer.concat([authData, sha256(clientData)]), {
      key: this.keys.privateKey,
      dsaEncoding: 'der',
    })
    return {
      id: this.id,
      rawId: this.id,
      type: 'public-key',
      response: {
        clientDataJSON: b64url(clientData),
        authenticatorData: b64url(authData),
        signature: b64url(signature),
        ...(ceremony.userHandle === null ? {} : { userHandle: ceremony.userHandle ?? this.userId }),
      },
      authenticatorAttachment: 'platform',
      clientExtensionResults: {},
    }
  }
}
