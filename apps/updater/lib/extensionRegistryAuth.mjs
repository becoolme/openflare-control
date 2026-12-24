// Per-extension registry credentials, stored encrypted at rest in the
// updater state volume. The symmetric key is generated once with mode 0600;
// every credential record is sealed with AES-256-GCM bound to its extension
// id as additional authenticated data, so swapping or truncating a record
// fails closed instead of silently decrypting another extension's secret.

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { chmod, mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { validateExtensionId, validateRegistryAuth } from './extensionOverride.mjs'

const ENVELOPE_VERSION = 1

async function fsyncDirectory(path) {
  let handle
  try {
    handle = await open(path, 'r')
    await handle.sync()
  } catch {
    // Some virtualized Docker filesystems do not support directory fsync.
  } finally {
    await handle?.close().catch(() => {})
  }
}

async function writeAtomic(file, text, mode = 0o600) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}-${randomBytes(6).toString('hex')}.tmp`
  let handle
  try {
    handle = await open(tmp, 'wx', 0o600)
    await handle.writeFile(text, 'utf8')
    await handle.sync()
    await handle.close()
    handle = undefined
    await chmod(tmp, mode)
    await rename(tmp, file)
    await fsyncDirectory(dirname(file))
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {})
    throw error
  } finally {
    await handle?.close().catch(() => {})
  }
}

function additionalData(id) {
  return Buffer.from(`openflare-extension-registry-auth:v1:${id}`, 'utf8')
}

export class RegistryAuthStore {
  constructor(stateDir) {
    if (!stateDir) throw new Error('RegistryAuthStore requires the updater state directory')
    this.dir = join(stateDir, 'extensions', 'registry-auth')
    this.keyFile = join(this.dir, '.key')
  }

  async init() {
    await mkdir(this.dir, { recursive: true, mode: 0o700 })
  }

  async loadKey({ create = false } = {}) {
    let text
    try {
      text = (await readFile(this.keyFile, 'utf8')).trim()
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
      if (!create) throw new Error('registry auth store key is missing', { cause: error })
      const key = randomBytes(32)
      await writeAtomic(this.keyFile, `${key.toString('hex')}\n`, 0o600)
      return key
    }
    if (!/^[0-9a-f]{64}$/.test(text)) {
      throw new Error('registry auth store key file is malformed')
    }
    return Buffer.from(text, 'hex')
  }

  recordPath(id) {
    return join(this.dir, `${validateExtensionId(id)}.json`)
  }

  async set(id, auth) {
    const extensionId = validateExtensionId(id)
    const validated = validateRegistryAuth(auth)
    const key = await this.loadKey({ create: true })
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', key, iv)
    cipher.setAAD(additionalData(extensionId))
    const record = JSON.stringify({
      ...validated,
      ...(validated.server === undefined ? {} : { server: validated.server }),
    })
    const ciphertext = Buffer.concat([cipher.update(record, 'utf8'), cipher.final()])
    const envelope = {
      version: ENVELOPE_VERSION,
      algorithm: 'aes-256-gcm',
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      ciphertext: ciphertext.toString('base64'),
    }
    await writeAtomic(this.recordPath(extensionId), `${JSON.stringify(envelope)}\n`, 0o600)
  }

  async get(id) {
    const extensionId = validateExtensionId(id)
    let text
    try {
      text = await readFile(this.recordPath(extensionId), 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return null
      throw error
    }
    let envelope
    try {
      envelope = JSON.parse(text)
    } catch {
      throw new Error(`registry auth for extension ${extensionId} is unreadable`)
    }
    if (
      !envelope ||
      envelope.version !== ENVELOPE_VERSION ||
      envelope.algorithm !== 'aes-256-gcm' ||
      typeof envelope.iv !== 'string' ||
      typeof envelope.tag !== 'string' ||
      typeof envelope.ciphertext !== 'string'
    ) {
      throw new Error(`registry auth for extension ${extensionId} is unreadable`)
    }
    try {
      const key = await this.loadKey()
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.iv, 'base64'))
      decipher.setAAD(additionalData(extensionId))
      decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'))
      const plaintext = Buffer.concat([
        decipher.update(Buffer.from(envelope.ciphertext, 'base64')),
        decipher.final(),
      ]).toString('utf8')
      return validateRegistryAuth(JSON.parse(plaintext))
    } catch {
      throw new Error(
        `registry auth for extension ${extensionId} is unreadable or was tampered with`
      )
    }
  }

  async delete(id) {
    const extensionId = validateExtensionId(id)
    await rm(this.recordPath(extensionId), { force: true })
  }
}
