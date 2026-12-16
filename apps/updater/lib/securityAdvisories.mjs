/**
 * Signed release-advisory cache for the in-panel updater.
 *
 * The feed is fetched over HTTPS and verified by the shared advisory-feed
 * module. The highest accepted revision is persisted in the updater state
 * volume so a restart cannot be walked back to a correctly signed older feed.
 */
import { randomUUID } from 'node:crypto'
import { link, mkdir, open, readFile, readdir, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  BUNDLED_ADVISORY_KEYS,
  OFFICIAL_ADVISORY_FEED_URL,
  AdvisoryFeedError,
  advisoryPayloadDigest,
  evaluateAdvisories,
  fetchWithValidatedHttpsRedirects,
  normalizeAdvisoryDigests,
  parseAndVerifyAdvisoryFeed,
} from 'openflare-advisory-feed'
import { readBoundedResponseBody } from './httpResponse.mjs'

const FEED_MAX_BYTES = 512 * 1024
const FEED_TIMEOUT_MS = 8000
export const DEFAULT_ADVISORY_REFRESH_MS = 6 * 60 * 60 * 1000

function parseTrustedKeys(raw) {
  if (raw === undefined || raw.trim() === '') return { ...BUNDLED_ADVISORY_KEYS }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error('OPENFLARE_ADVISORY_PUBLIC_KEYS must be a JSON object of keyId -> base64 SPKI')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('OPENFLARE_ADVISORY_PUBLIC_KEYS must be a JSON object of keyId -> base64 SPKI')
  }
  const keys = {}
  for (const [keyId, value] of Object.entries(parsed)) {
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(keyId) || typeof value !== 'string' || !value) {
      throw new Error('OPENFLARE_ADVISORY_PUBLIC_KEYS contains an invalid key entry')
    }
    keys[keyId] = value
  }
  if (Object.keys(keys).length === 0) {
    throw new Error('OPENFLARE_ADVISORY_PUBLIC_KEYS must contain at least one key')
  }
  return keys
}

/** Digest of the payload accepted at the persisted revision floor, or null. */
function statePayloadDigest(state) {
  const payload = state?.envelope?.payload
  if (payload !== undefined && payload !== null) {
    try {
      return advisoryPayloadDigest(payload)
    } catch {
      return null
    }
  }
  return typeof state?.payloadDigest === 'string' ? state.payloadDigest : null
}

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

function advisoryStateError(code, condition, cause = undefined) {
  const error = new Error(
    `advisory feed state is ${condition}; refusing to replace it because the persisted revision floor is unknown`
  )
  error.code = code
  error.cause = cause
  return error
}

const FLOOR_RECORD_NAME = /^(\d+)\.json$/
const FLOOR_DIGEST = /^[0-9a-f]{64}$/

async function readFloorRecord(file, revision) {
  let text
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    throw advisoryStateError('ADVISORY_STATE_UNREADABLE', 'unreadable', error)
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw advisoryStateError('ADVISORY_STATE_CORRUPT', 'corrupt', error)
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    parsed.schemaVersion !== 1 ||
    parsed.revision !== revision ||
    !FLOOR_DIGEST.test(parsed.payloadDigest)
  ) {
    throw advisoryStateError('ADVISORY_STATE_CORRUPT', 'corrupt')
  }
  return { revision, payloadDigest: parsed.payloadDigest }
}

function parseInstalledDigests(raw) {
  if (raw === undefined || raw.trim() === '') return []
  let value = raw
  if (raw.trim().startsWith('{')) {
    try {
      value = JSON.parse(raw)
    } catch {
      throw new Error('OPENFLARE_IMAGE_DIGESTS must be a JSON object or comma-separated digests')
    }
  }
  return normalizeAdvisoryDigests(value)
}

export function normalizeAdvisoryFeedUrl(raw) {
  let url
  try {
    url = new URL(raw)
  } catch {
    throw new Error('advisory feed URL is invalid')
  }
  if (url.protocol !== 'https:') throw new Error('advisory feed URL must use https')
  if (url.username || url.password) {
    throw new Error('advisory feed URL must not embed credentials')
  }
  return url.toString()
}

export function advisoryConfigFromEnv(env = process.env) {
  const enabled = env.OPENFLARE_ADVISORY_FEED_ENABLED !== '0'
  const refreshMs = Number(env.OPENFLARE_ADVISORY_REFRESH_MS ?? DEFAULT_ADVISORY_REFRESH_MS)
  if (
    !Number.isSafeInteger(refreshMs) ||
    refreshMs < 60_000 ||
    refreshMs > 7 * 24 * 60 * 60 * 1000
  ) {
    throw new Error('OPENFLARE_ADVISORY_REFRESH_MS must be between 60000 and 604800000')
  }
  return {
    enabled,
    feedUrl: normalizeAdvisoryFeedUrl(
      env.OPENFLARE_ADVISORY_FEED_URL?.trim() || OFFICIAL_ADVISORY_FEED_URL
    ),
    trustedKeys: parseTrustedKeys(env.OPENFLARE_ADVISORY_PUBLIC_KEYS),
    digests: parseInstalledDigests(env.OPENFLARE_IMAGE_DIGESTS),
    refreshMs,
  }
}

export class AdvisoryFeedStore {
  constructor(stateFile, config, options = {}) {
    if (!stateFile) throw new Error('AdvisoryFeedStore requires a state file')
    this.stateFile = stateFile
    this.config = config
    this.fetchImpl = options.fetchImpl ?? fetch
    this.now = options.now ?? Date.now
    this.inflight = null
    this.lastError = null
    this.timer = null
  }

  floorDirectory() {
    return `${this.stateFile}.floors`
  }

  floorFile(revision) {
    return join(this.floorDirectory(), `${revision}.json`)
  }

  async readFloor() {
    let names
    try {
      names = await readdir(this.floorDirectory())
    } catch (error) {
      if (error?.code === 'ENOENT') return null
      throw advisoryStateError('ADVISORY_STATE_UNREADABLE', 'unreadable', error)
    }
    let highestRevision = null
    for (const name of names) {
      if (name.endsWith('.tmp')) continue
      const match = FLOOR_RECORD_NAME.exec(name)
      const revision = match ? Number(match[1]) : Number.NaN
      if (!match || String(revision) !== match[1] || !Number.isSafeInteger(revision)) {
        throw advisoryStateError('ADVISORY_STATE_CORRUPT', 'corrupt')
      }
      if (highestRevision === null || revision > highestRevision) highestRevision = revision
    }
    if (highestRevision === null) return null
    return readFloorRecord(this.floorFile(highestRevision), highestRevision)
  }

  async readCurrentState() {
    let text
    try {
      text = await readFile(this.stateFile, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return null
      throw advisoryStateError('ADVISORY_STATE_UNREADABLE', 'unreadable', error)
    }
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      throw advisoryStateError('ADVISORY_STATE_CORRUPT', 'corrupt', error)
    }
    const revision = parsed?.revision
    if (!parsed || typeof parsed !== 'object' || !Number.isSafeInteger(revision) || revision < 1) {
      throw advisoryStateError('ADVISORY_STATE_CORRUPT', 'corrupt')
    }
    return { revision, envelope: parsed.envelope, fetchedAt: parsed.fetchedAt ?? null }
  }

  async readState() {
    let current = null
    let currentError = null
    try {
      current = await this.readCurrentState()
    } catch (error) {
      // A corrupt cache pointer (torn write from a crashed rename) must not
      // brick the feed when a valid floor record exists: the floor already
      // pins the highest accepted revision and payload digest, so refresh
      // can verify against it and rewrite the pointer. Without a floor the
      // corruption stays fatal — the revision floor would be unknown.
      if (error?.code !== 'ADVISORY_STATE_CORRUPT') throw error
      currentError = error
    }
    const floor = await this.readFloor()
    if (currentError) {
      if (!floor) throw currentError
      return {
        revision: floor.revision,
        envelope: null,
        fetchedAt: null,
        payloadDigest: floor.payloadDigest,
      }
    }
    if (!floor) {
      if (!current) return null
      return { ...current, payloadDigest: statePayloadDigest(current) }
    }
    const floorOnly = {
      revision: floor.revision,
      envelope: null,
      fetchedAt: null,
      payloadDigest: floor.payloadDigest,
    }
    if (!current) return floorOnly
    const currentDigest = statePayloadDigest(current)
    if (
      floor.revision > current.revision ||
      (floor.revision === current.revision && floor.payloadDigest !== currentDigest)
    ) {
      return floorOnly
    }
    return { ...current, payloadDigest: currentDigest }
  }

  async publishFloor(revision, payloadDigest) {
    await mkdir(this.floorDirectory(), { recursive: true, mode: 0o700 })
    const file = this.floorFile(revision)
    const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`
    let handle
    try {
      // Crash-durable like writeState below: this record is the rollback
      // floor, so its bytes and directory entry must survive power loss.
      handle = await open(tmp, 'wx', 0o600)
      await handle.writeFile(
        `${JSON.stringify({ schemaVersion: 1, revision, payloadDigest })}\n`,
        'utf8'
      )
      await handle.sync()
      await handle.close()
      handle = undefined
      try {
        await link(tmp, file)
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error
        const existing = await readFloorRecord(file, revision)
        if (existing.payloadDigest !== payloadDigest) {
          throw new AdvisoryFeedError(
            'ADVISORY_FEED_ROLLBACK',
            'feed reuses the highest accepted revision for a different document'
          )
        }
      }
      await fsyncDirectory(this.floorDirectory())
    } finally {
      await handle?.close().catch(() => {})
      await rm(tmp, { force: true }).catch(() => {})
    }
  }

  async writeState(state) {
    const tmp = `${this.stateFile}.${process.pid}.${randomUUID()}.tmp`
    let handle
    try {
      // Crash-durable like writeEnvAtomic: without syncing the file data
      // and the directory entry, a power loss after the rename can leave
      // the renamed state file zero-length or truncated while its entry
      // persists — and a torn pointer bricks every later refresh.
      handle = await open(tmp, 'wx', 0o600)
      await handle.writeFile(`${JSON.stringify(state, null, 2)}\n`, 'utf8')
      await handle.sync()
      await handle.close()
      handle = undefined
      await rename(tmp, this.stateFile)
      await fsyncDirectory(dirname(this.stateFile))
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => {})
      throw error
    } finally {
      await handle?.close().catch(() => {})
    }
  }

  async fetchEnvelope() {
    const response = await fetchWithValidatedHttpsRedirects(this.fetchImpl, this.config.feedUrl, {
      headers: { accept: 'application/json', 'user-agent': 'openflare-updater-advisories/1' },
      signal: AbortSignal.timeout(FEED_TIMEOUT_MS),
    })
    if (!response.ok) throw new Error(`advisory feed fetch failed: HTTP ${response.status}`)
    const body = await readBoundedResponseBody(response, FEED_MAX_BYTES, 'advisory feed')
    return body.toString('utf8')
  }

  async refresh() {
    if (!this.config.enabled) return
    if (this.inflight) return this.inflight
    this.inflight = (async () => {
      try {
        const previous = await this.readState()
        const text = await this.fetchEnvelope()
        const verified = parseAndVerifyAdvisoryFeed(text, {
          trustedKeys: this.config.trustedKeys,
          now: this.now(),
          revisionFloor: previous?.revision ?? 0,
          acceptedPayloadDigest: statePayloadDigest(previous),
        })
        await this.publishFloor(verified.revision, verified.payloadDigest)
        const floor = await this.readFloor()
        if (!floor || floor.revision < verified.revision) {
          throw advisoryStateError('ADVISORY_STATE_CORRUPT', 'corrupt')
        }
        if (floor.revision === verified.revision) {
          await this.writeState({
            revision: verified.revision,
            envelope: JSON.parse(text),
            fetchedAt: new Date(this.now()).toISOString(),
          })
        }
        this.lastError = null
      } catch (error) {
        this.lastError = error instanceof Error ? error.message : String(error)
        throw error
      }
    })().finally(() => {
      this.inflight = null
    })
    return this.inflight
  }

  async current({ version = null, digests = this.config.digests } = {}) {
    if (!this.config.enabled) {
      return {
        status: 'unavailable',
        error: 'advisory feed is disabled',
        feed: null,
        advisories: [],
      }
    }
    let state
    try {
      state = await this.readState()
    } catch (error) {
      if (error?.code !== 'ADVISORY_STATE_UNREADABLE' && error?.code !== 'ADVISORY_STATE_CORRUPT') {
        throw error
      }
      return {
        status: 'unavailable',
        error: `advisory feed unavailable: ${error.message}`,
        feed: null,
        advisories: [],
      }
    }
    if (!state) {
      return {
        status: 'unavailable',
        error: this.lastError
          ? `advisory feed unavailable: ${this.lastError}`
          : 'advisory feed has not been fetched yet',
        feed: null,
        advisories: [],
      }
    }
    try {
      const verified = parseAndVerifyAdvisoryFeed(JSON.stringify(state.envelope), {
        trustedKeys: this.config.trustedKeys,
        now: this.now(),
        revisionFloor: state.revision,
        acceptedPayloadDigest: statePayloadDigest(state),
      })
      return {
        status: 'ok',
        error: null,
        feed: {
          revision: verified.revision,
          issuedAt: verified.issuedAt,
          expiresAt: verified.expiresAt,
          fetchedAt: state.fetchedAt,
          keyId: verified.keyId,
        },
        advisories: evaluateAdvisories(verified.feed, { version, digests }),
      }
    } catch (error) {
      return {
        status: 'unavailable',
        error:
          error instanceof AdvisoryFeedError
            ? `advisory feed unavailable: ${error.message}`
            : 'advisory feed unavailable',
        feed: null,
        advisories: [],
      }
    }
  }

  start() {
    if (!this.config.enabled || this.timer) return
    void this.refresh().catch((error) => {
      console.warn(
        '[openflare-updater] advisory feed refresh failed (non-fatal):',
        error instanceof Error ? error.message : error
      )
    })
    this.timer = setInterval(() => {
      void this.refresh().catch((error) => {
        console.warn(
          '[openflare-updater] advisory feed refresh failed (non-fatal):',
          error instanceof Error ? error.message : error
        )
      })
    }, this.config.refreshMs)
    this.timer.unref?.()
  }

  stop() {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }
}
