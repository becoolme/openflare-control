/**
 * Signed release-advisory feed for the plane.
 *
 * The plane keeps the last accepted signed envelope in Postgres so a restart
 * does not forget the highest revision it has seen. Every read re-verifies
 * the envelope: an expired document, a document signed by an untrusted key or
 * a revision below the stored floor never becomes visible advisories.
 */
import {
  BUNDLED_ADVISORY_KEYS,
  OFFICIAL_ADVISORY_FEED_URL,
  AdvisoryFeedError,
  advisoryPayloadDigest,
  evaluateAdvisories,
  fetchWithValidatedHttpsRedirects,
  normalizeAdvisoryDigests,
  parseAndVerifyAdvisoryFeed,
  parseSemver,
  type Advisory,
  type AdvisoryFeedPayload,
  type EvaluatedAdvisory,
} from 'openflare-advisory-feed'
import type { Pool } from 'pg'

const FEED_MAX_BYTES = 512 * 1024
const FEED_TIMEOUT_MS = 8000
const DEFAULT_REFRESH_MS = 6 * 60 * 60 * 1000
export const ADVISORY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

/** Rejected dismissal input. Callers map this (and only this) to a 400;
 * database or pool failures must stay distinguishable from bad input so they
 * surface as retryable infrastructure errors instead. */
export class AdvisoryInputError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AdvisoryInputError'
  }
}

export interface AdvisoryFeedConfig {
  enabled: boolean
  feedUrl: string
  trustedKeys: Record<string, string>
  installedVersion: string | null
  installedDigests: string[]
  refreshMs: number
}

export interface AdvisoriesResponse {
  status: 'ok' | 'unavailable'
  error: string | null
  feed: {
    revision: number
    issuedAt: string
    expiresAt: string
    fetchedAt: string
    keyId: string
  } | null
  installedVersion: string | null
  installedDigests: string[]
  advisories: Array<EvaluatedAdvisory & { dismissed: boolean }>
}

interface StoredFeedRow {
  revision: string | number
  payload_digest: string | null
  envelope: unknown
  fetched_at: Date | string
}

/** Digest of the payload accepted at the stored revision floor, or null. */
function storedPayloadDigest(stored: StoredFeedRow | null): string | null {
  const envelope = stored?.envelope
  if (!envelope || typeof envelope !== 'object' || !('payload' in envelope)) return null
  try {
    return advisoryPayloadDigest((envelope as { payload: unknown }).payload)
  } catch {
    // ignore: an unreadable stored payload only drops the digest floor; verification still runs
    return null
  }
}

function parseTrustedKeys(raw: string | undefined): Record<string, string> {
  if (raw === undefined || raw.trim() === '') return { ...BUNDLED_ADVISORY_KEYS }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error('OPENFLARE_ADVISORY_PUBLIC_KEYS must be a JSON object of keyId -> base64 SPKI')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('OPENFLARE_ADVISORY_PUBLIC_KEYS must be a JSON object of keyId -> base64 SPKI')
  }
  const keys: Record<string, string> = {}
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

function parseInstalledDigests(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim() === '') return []
  let value: unknown = raw
  if (raw.trim().startsWith('{')) {
    try {
      value = JSON.parse(raw)
    } catch {
      throw new Error('OPENFLARE_IMAGE_DIGESTS must be a JSON object or comma-separated digests')
    }
  }
  return normalizeAdvisoryDigests(value as string | Record<string, string>)
}

export function normalizeAdvisoryFeedUrl(raw: string): string {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error('advisory feed URL is invalid')
  }
  if (url.protocol !== 'https:') {
    throw new Error('advisory feed URL must use https')
  }
  if (url.username || url.password) {
    throw new Error('advisory feed URL must not embed credentials')
  }
  return url.toString()
}

/** The running plane release as deployment wiring injects it. Shared by the
 * advisory matcher and the installation identity endpoint so both report the
 * same version. Null in source-tree development. */
export function installedVersionFromEnv(env: NodeJS.ProcessEnv = process.env): string | null {
  return env.OPENFLARE_VERSION?.trim() || env.OF_VERSION?.trim() || null
}

export function advisoryConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  bundledKeys: Record<string, string> = BUNDLED_ADVISORY_KEYS
): AdvisoryFeedConfig {
  const enabled =
    env.PLANE_ADVISORY_FEED_ENABLED !== '0' && env.OPENFLARE_ADVISORY_FEED_ENABLED !== '0'
  if (!enabled) {
    return {
      enabled,
      feedUrl: OFFICIAL_ADVISORY_FEED_URL,
      trustedKeys: { ...bundledKeys },
      installedVersion: null,
      installedDigests: [],
      refreshMs: DEFAULT_REFRESH_MS,
    }
  }
  const feedUrl = normalizeAdvisoryFeedUrl(
    env.OPENFLARE_ADVISORY_FEED_URL?.trim() || OFFICIAL_ADVISORY_FEED_URL
  )
  const refreshMs = Number(
    env.OPENFLARE_ADVISORY_REFRESH_MS ?? env.PLANE_ADVISORY_REFRESH_MS ?? DEFAULT_REFRESH_MS
  )
  if (
    !Number.isSafeInteger(refreshMs) ||
    refreshMs < 60_000 ||
    refreshMs > 7 * 24 * 60 * 60 * 1000
  ) {
    throw new Error('PLANE_ADVISORY_REFRESH_MS must be an integer between 60000 and 604800000')
  }
  const version = installedVersionFromEnv(env)
  const digests = parseInstalledDigests(env.OPENFLARE_IMAGE_DIGESTS)
  return {
    enabled,
    feedUrl,
    trustedKeys: parseTrustedKeys(env.OPENFLARE_ADVISORY_PUBLIC_KEYS),
    installedVersion: version,
    installedDigests: digests,
    refreshMs,
  }
}

export function advisoryActorKey(actor: { kind: string; id: string } | undefined | null) {
  return actor ? `${actor.kind}:${actor.id}` : 'member:unknown'
}

export class AdvisoryService {
  private readonly pool: Pool
  private readonly config: AdvisoryFeedConfig
  private readonly fetchImpl: typeof fetch
  private readonly now: () => number
  private refreshPromise: Promise<void> | null = null
  private lastError: string | null = null
  private timer: ReturnType<typeof setInterval> | null = null

  constructor(
    pool: Pool,
    config: AdvisoryFeedConfig,
    options: {
      fetchImpl?: typeof fetch
      now?: () => number
    } = {}
  ) {
    this.pool = pool
    this.config = config
    this.fetchImpl = options.fetchImpl ?? fetch
    this.now = options.now ?? Date.now
  }

  get enabled() {
    return this.config.enabled
  }

  start(): void {
    if (!this.config.enabled || this.timer) return
    void this.refresh().catch((error) => {
      console.warn(
        '[openflare-plane] advisory feed refresh failed (non-fatal):',
        error instanceof Error ? error.message : error
      )
    })
    this.timer = setInterval(() => {
      void this.refresh().catch((error) => {
        console.warn(
          '[openflare-plane] advisory feed refresh failed (non-fatal):',
          error instanceof Error ? error.message : error
        )
      })
    }, this.config.refreshMs)
    this.timer.unref()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  private async readStored(): Promise<StoredFeedRow | null> {
    const { rows } = await this.pool.query<StoredFeedRow>(
      'select revision, payload_digest, envelope, fetched_at from plane_advisory_feed_state where id=1'
    )
    return rows[0] ?? null
  }

  private async backfillStoredPayloadDigest(stored: StoredFeedRow): Promise<void> {
    if (stored.payload_digest) return
    const digest = storedPayloadDigest(stored)
    if (!digest) return
    await this.pool.query(
      `update plane_advisory_feed_state
          set payload_digest=$1
        where id=1 and revision=$2 and envelope=$3::jsonb and payload_digest is null`,
      [digest, stored.revision, JSON.stringify(stored.envelope)]
    )
  }

  private async fetchEnvelope(): Promise<string> {
    // Redirects are followed for the release-asset CDN, but never downgraded.
    const response = await fetchWithValidatedHttpsRedirects(this.fetchImpl, this.config.feedUrl, {
      headers: { accept: 'application/json', 'user-agent': 'openflare-plane-advisories/1' },
      signal: AbortSignal.timeout(FEED_TIMEOUT_MS),
    })
    if (!response.ok) throw new Error(`advisory feed fetch failed: HTTP ${response.status}`)
    const declared = Number(response.headers.get('content-length') ?? '0')
    if (Number.isFinite(declared) && declared > FEED_MAX_BYTES) {
      await response.body?.cancel().catch(() => {})
      throw new Error('advisory feed response is too large')
    }
    if (!response.body) return ''
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        total += value.byteLength
        if (total > FEED_MAX_BYTES) {
          await reader.cancel().catch(() => {})
          throw new Error('advisory feed response is too large')
        }
        chunks.push(value)
      }
    } finally {
      reader.releaseLock()
    }
    return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8')
  }

  /** Fetch and persist a newer envelope. Failures leave the last accepted one. */
  async refresh(): Promise<void> {
    if (!this.config.enabled) return
    if (this.refreshPromise) return this.refreshPromise
    this.refreshPromise = (async () => {
      try {
        const stored = await this.readStored()
        const floor = stored ? Number(stored.revision) : 0
        if (stored) await this.backfillStoredPayloadDigest(stored)
        const text = await this.fetchEnvelope()
        const verified = parseAndVerifyAdvisoryFeed(text, {
          trustedKeys: this.config.trustedKeys,
          now: this.now(),
          revisionFloor: floor,
          acceptedPayloadDigest: storedPayloadDigest(stored),
        })
        const envelope = JSON.parse(text)
        // The floor was read before the fetch, so the atomic fence must repeat
        // both monotonicity and same-revision identity in the database. Equal
        // revisions rewrite only the same payload, which lets an unchanged feed
        // advance fetched_at without accepting a replacement document.
        await this.pool.query(
          `insert into plane_advisory_feed_state
             (id, revision, payload_digest, envelope, issued_at, expires_at, fetched_at)
           values (1,$1,$2,$3,$4,$5,now())
           on conflict (id) do update set
             revision=excluded.revision, payload_digest=excluded.payload_digest,
             envelope=excluded.envelope,
             issued_at=excluded.issued_at, expires_at=excluded.expires_at,
             fetched_at=excluded.fetched_at
           where excluded.revision > plane_advisory_feed_state.revision
              or (excluded.revision = plane_advisory_feed_state.revision
                and excluded.payload_digest = plane_advisory_feed_state.payload_digest)`,
          [
            verified.revision,
            verified.payloadDigest,
            JSON.stringify(envelope),
            verified.feed.issuedAt,
            verified.feed.expiresAt,
          ]
        )
        this.lastError = null
      } catch (error) {
        this.lastError = error instanceof Error ? error.message : String(error)
        throw error
      }
    })().finally(() => {
      this.refreshPromise = null
    })
    return this.refreshPromise
  }

  private async maybeRefresh(): Promise<void> {
    if (!this.config.enabled) return
    try {
      const stored = await this.readStored()
      const fetchedAt = stored ? Date.parse(String(stored.fetched_at)) : Number.NaN
      if (
        !stored ||
        !Number.isFinite(fetchedAt) ||
        this.now() - fetchedAt >= this.config.refreshMs
      ) {
        await this.refresh()
      }
    } catch {
      // ignore: refresh is best effort; a stale-but-valid stored feed still renders
    }
  }

  private async dismissedIds(actor: string): Promise<Set<string>> {
    const { rows } = await this.pool.query<{ advisory_id: string }>(
      'select advisory_id from plane_advisory_dismissals where actor=$1',
      [actor]
    )
    return new Set(rows.map((row) => row.advisory_id))
  }

  async current(actor = 'member:unknown'): Promise<AdvisoriesResponse> {
    const base = {
      installedVersion: this.config.installedVersion,
      installedDigests: this.config.installedDigests,
      advisories: [] as Array<EvaluatedAdvisory & { dismissed: boolean }>,
    }
    if (!this.config.enabled) {
      return {
        ...base,
        status: 'unavailable',
        error: 'advisory feed is disabled on this plane',
        feed: null,
      }
    }
    await this.maybeRefresh()

    const stored = await this.readStored()
    if (!stored) {
      return {
        ...base,
        status: 'unavailable',
        error: this.lastError
          ? `advisory feed unavailable: ${this.lastError}`
          : 'advisory feed has not been fetched yet',
        feed: null,
      }
    }
    let verified
    try {
      verified = parseAndVerifyAdvisoryFeed(JSON.stringify(stored.envelope), {
        trustedKeys: this.config.trustedKeys,
        now: this.now(),
        revisionFloor: Number(stored.revision),
        acceptedPayloadDigest: storedPayloadDigest(stored),
      })
    } catch (error) {
      // ignore: the failure is returned to the caller as status "unavailable"
      return {
        ...base,
        status: 'unavailable',
        error:
          error instanceof AdvisoryFeedError
            ? `advisory feed unavailable: ${error.message}`
            : 'advisory feed unavailable',
        feed: null,
      }
    }
    const dismissed = await this.dismissedIds(actor)
    const advisories = evaluateAdvisories(verified.feed, {
      version: this.config.installedVersion,
      digests: this.config.installedDigests,
    }).map((advisory) => ({ ...advisory, dismissed: dismissed.has(advisory.id) }))
    return {
      ...base,
      status: 'ok',
      error: null,
      feed: {
        revision: verified.revision,
        issuedAt: verified.issuedAt,
        expiresAt: verified.expiresAt,
        fetchedAt: new Date(stored.fetched_at).toISOString(),
        keyId: verified.keyId,
      },
      advisories,
    }
  }

  async setDismissed(actor: string, advisoryId: string, dismissed: boolean): Promise<void> {
    if (!ADVISORY_ID_PATTERN.test(advisoryId)) throw new AdvisoryInputError('invalid advisory id')
    if (!actor || actor.length > 200) throw new AdvisoryInputError('invalid advisory actor')
    if (dismissed) {
      await this.pool.query(
        `insert into plane_advisory_dismissals (actor, advisory_id)
         values ($1,$2) on conflict (actor, advisory_id) do update set dismissed_at=now()`,
        [actor, advisoryId]
      )
    } else {
      await this.pool.query(
        'delete from plane_advisory_dismissals where actor=$1 and advisory_id=$2',
        [actor, advisoryId]
      )
    }
  }
}

/** Whether the installed release tag is a valid version (used by tests/docs). */
export function advisoryVersionIsKnown(version: string | null): boolean {
  return Boolean(version && parseSemver(version))
}

export type { Advisory, AdvisoryFeedPayload }
