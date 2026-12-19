#!/usr/bin/env node
/**
 * Build and sign the release-advisory feed.
 *
 * The signing key is a CI/offline secret. This script verifies the finished
 * envelope against the public keys committed to the repository before writing
 * it, so a key mix-up fails the job instead of publishing a feed every client
 * will reject.
 */
import { createPrivateKey, sign } from 'node:crypto'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import {
  BUNDLED_ADVISORY_KEYS,
  MAX_FEED_AGE_MS,
  advisoryFeedSigningBytes,
  validateAdvisoryFeedPayload,
  verifySignedAdvisoryFeed,
} from '../../packages/advisory-feed/index.mjs'

const repoRoot = resolve(new URL('../..', import.meta.url).pathname)

function usage(message) {
  if (message) console.error(`sign-advisories: ${message}`)
  console.error(
    'usage: sign-advisories.mjs --revision N --out FILE [--source DIR] [--key-id ID] ' +
      '[--public-keys FILE] [--issued-at ISO] [--expires-at ISO]'
  )
  process.exit(2)
}

function parseKey(value) {
  const text = value?.trim()
  if (!text) throw new Error('advisory signing key is empty')
  const pem = text.includes('\\n') && !text.includes('\n') ? text.replace(/\\n/g, '\n') : text
  const key = pem.includes('-----BEGIN')
    ? createPrivateKey({ key: pem, format: 'pem' })
    : createPrivateKey({ key: Buffer.from(pem, 'base64'), format: 'der', type: 'pkcs8' })
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('advisory signing key must be Ed25519')
  return key
}

async function readSigningKey() {
  const file = process.env.OPENFLARE_ADVISORY_SIGNING_KEY_FILE
  if (file) return parseKey(await readFile(file, 'utf8'))
  return parseKey(process.env.OPENFLARE_ADVISORY_SIGNING_KEY)
}

async function readPublicKeys(file) {
  const parsed = JSON.parse(await readFile(file, 'utf8'))
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('public key file must be a JSON object of keyId -> base64 SPKI')
  }
  /** @type {Record<string, string>} */
  const keys = {}
  for (const [keyId, value] of Object.entries(parsed)) {
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(keyId) || typeof value !== 'string' || !value) {
      throw new Error(`public key file has an invalid entry: ${keyId}`)
    }
    keys[keyId] = value
  }
  if (Object.keys(keys).length === 0) throw new Error('public key file contains no keys')
  return keys
}

async function readAdvisories(source) {
  let entries
  try {
    entries = await readdir(source, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
  const advisories = []
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue
    advisories.push(JSON.parse(await readFile(join(source, entry.name), 'utf8')))
  }
  return advisories
}

const { values } = parseArgs({
  options: {
    revision: { type: 'string' },
    out: { type: 'string' },
    source: { type: 'string', default: join(repoRoot, 'security/advisories') },
    'key-id': { type: 'string' },
    'public-keys': { type: 'string', default: join(repoRoot, 'security/advisory-keys.json') },
    'issued-at': { type: 'string' },
    'expires-at': { type: 'string' },
    // Fixture-only: production signing must target a key already bundled in
    // the plane/updater images so clients can verify the published feed.
    'allow-unbundled-key': { type: 'boolean', default: false },
  },
  allowPositionals: false,
})

const revision = Number(values.revision)
if (!Number.isSafeInteger(revision) || revision < 1) usage('--revision must be a positive integer')
if (!values.out) usage('--out is required')

const publicKeys = await readPublicKeys(resolve(values['public-keys']))
const keyId =
  values['key-id'] ??
  process.env.OPENFLARE_ADVISORY_KEY_ID ??
  (Object.keys(publicKeys).length === 1 ? Object.keys(publicKeys)[0] : null)
if (!keyId) usage('--key-id is required when the public key file contains multiple keys')
if (!publicKeys[keyId]) usage(`public key file does not contain key id ${keyId}`)
const bundled = BUNDLED_ADVISORY_KEYS[keyId]
if (!bundled) {
  if (!values['allow-unbundled-key']) {
    usage(`key id ${keyId} is not bundled in plane/updater images; release the image first`)
  }
} else if (bundled !== publicKeys[keyId]) {
  usage(`public key ${keyId} differs from the key bundled in plane/updater images`)
}

const now = Date.now()
const issuedAt = values['issued-at'] ?? new Date(now).toISOString()
const expiresAt = values['expires-at'] ?? new Date(now + MAX_FEED_AGE_MS).toISOString()
const payload = validateAdvisoryFeedPayload({
  schemaVersion: 1,
  revision,
  issuedAt,
  expiresAt,
  advisories: await readAdvisories(resolve(values.source)),
})
const unsigned = {
  schemaVersion: 1,
  algorithm: 'ed25519',
  keyId,
  payload,
}
delete payload.issuedAtMs
delete payload.expiresAtMs

const envelope = {
  ...unsigned,
  signature: sign(null, advisoryFeedSigningBytes(unsigned), await readSigningKey()).toString(
    'base64url'
  ),
}

// A wrong/retired private key must fail here, before publication.
verifySignedAdvisoryFeed(envelope, { trustedKeys: publicKeys, now: Date.parse(issuedAt) })

await mkdir(dirname(resolve(values.out)), { recursive: true })
await writeFile(resolve(values.out), `${JSON.stringify(envelope, null, 2)}\n`, { mode: 0o644 })
console.log(
  `signed ${payload.advisories.length} advisory(ies) as revision ${revision} with ${keyId} -> ${values.out}`
)
