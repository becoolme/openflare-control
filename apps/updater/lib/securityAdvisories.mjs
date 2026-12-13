/**
 * Signed release-advisory cache for the in-panel updater.
 *
 * The feed is fetched over HTTPS and verified by the shared advisory-feed
 * module. The highest accepted revision is persisted in the updater state
 * volume so a restart cannot be walked back to a correctly signed older feed.
 */
import { readFile, rename, writeFile } from 'node:fs/promises'
import {
  BUNDLED_ADVISORY_KEYS,
  OFFICIAL_ADVISORY_FEED_URL,
  AdvisoryFeedError,
  advisoryPayloadDigest,
  evaluateAdvisories,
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
  if (payload === undefined || payload === null) return null
  try {
    return advisoryPayloadDigest(payload)
  } catch {
    return null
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

  async readState() {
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
    const revision = Number(parsed?.revision)
    if (!parsed || typeof parsed !== 'object' || !Number.isSafeInteger(revision) || revision < 1) {
      throw advisoryStateError('ADVISORY_STATE_CORRUPT', 'corrupt')
    }
    return { revision, envelope: parsed.envelope, fetchedAt: parsed.fetchedAt ?? null }
  }

  async writeState(state) {
    const tmp = `${this.stateFile}.${process.pid}.tmp`
    await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })
    await rename(tmp, this.stateFile)
  }

  async fetchEnvelope() {
    const response = await this.fetchImpl(this.config.feedUrl, {
      headers: { accept: 'application/json', 'user-agent': 'openflare-updater-advisories/1' },
      redirect: 'follow',
      signal: AbortSignal.timeout(FEED_TIMEOUT_MS),
    })
    if (!response.ok) throw new Error(`advisory feed fetch failed: HTTP ${response.status}`)
    if (response.url) {
      const finalUrl = new URL(response.url)
      if (finalUrl.protocol !== 'https:') {
        await response.body?.cancel?.().catch?.(() => undefined)
        throw new Error('advisory feed redirected to a non-https URL')
      }
    }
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
        await this.writeState({
          revision: verified.revision,
          envelope: JSON.parse(text),
          fetchedAt: new Date(this.now()).toISOString(),
        })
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
