/**
 * Canonical hostname validation and claiming.
 *
 * Hostnames are case-insensitive DNS names, but the database is not. Every
 * writer must therefore store exactly one canonical form (lowercase punycode,
 * no trailing root dot) and must use `claimHostname` so uniqueness races are
 * resolved by PostgreSQL rather than by a check-then-insert sequence.
 */
import { randomUUID } from 'node:crypto'
import { isIP } from 'node:net'
import { domainToASCII } from 'node:url'
import type { PoolClient } from 'pg'
import { SNAPSHOT_MAX_TTL_MS, OfControlError, type OfStoreHostname } from 'openflare-control'
import { formatHostnameMigrationIssues, inspectHostnameMigration } from './hostnameMigration.js'

/** Infrastructure labels reserved by default under the worker base domain. */
export const DEFAULT_RESERVED_WORKER_LABELS = [
  'console',
  'api',
  'www',
  'mail',
  'smtp',
  'imap',
  'pop',
  'auth',
  'admin',
  'status',
  'traefik',
  'dashboard',
  'hooks',
] as const

function invalidHostname(message: string, errorCode = 'OF_HOSTNAME_INVALID'): never {
  throw new OfControlError(400, message, errorCode)
}

function normalizeDnsName(value: string, subject: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    invalidHostname(`${subject} must not be empty`)
  }
  if (/\s/u.test(value)) invalidHostname(`${subject} must not contain whitespace`)

  // Reject URL-shaped and otherwise non-DNS ASCII before domainToASCII: that
  // helper intentionally parses some URL syntax (notably `?` and `#`) rather
  // than treating the input as an opaque hostname.
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0
    if (code >= 128 || /[A-Za-z0-9.-]/.test(ch)) continue
    if (ch === ':' || ch === '/' || ch === '\\') {
      invalidHostname(`${subject} must not include a scheme, port, or path`)
    }
    invalidHostname(`${subject} contains invalid character ${JSON.stringify(ch)}`)
  }

  // A single trailing dot is the DNS root marker on a fully-qualified name.
  // Strip exactly one. IDNA also maps ideographic dots to ASCII dots; only
  // strip that mapped root marker when the original spelling did not already
  // consume the one permitted trailing ASCII dot. Anything further leaves an
  // empty label and is rejected below.
  const hadTrailingAsciiDot = value.endsWith('.')
  const input = hadTrailingAsciiDot ? value.slice(0, -1) : value
  if (!input) invalidHostname(`${subject} must not be empty`)
  let normalized = domainToASCII(input)
  if (!normalized) invalidHostname(`${subject} is not a valid IDNA hostname`)
  if (!hadTrailingAsciiDot && normalized.endsWith('.')) normalized = normalized.slice(0, -1)
  normalized = normalized.toLowerCase()

  if (!normalized) invalidHostname(`${subject} must not be empty`)
  if (normalized.length > 253) invalidHostname(`${subject} must be at most 253 characters`)
  if (isIP(normalized) !== 0) invalidHostname(`${subject} must not be an IP address`)

  for (const label of normalized.split('.')) {
    if (label.length < 1 || label.length > 63) {
      invalidHostname(`${subject} labels must be 1-63 characters`)
    }
    if (!/^[a-z0-9-]+$/.test(label)) {
      invalidHostname(`${subject} labels may only contain letters, digits, and hyphens`)
    }
    if (label.startsWith('-') || label.endsWith('-')) {
      invalidHostname(`${subject} labels must not start or end with a hyphen`)
    }
  }
  return normalized
}

/**
 * Canonicalize something that is meant to be one label (or a label prefix)
 * of a longer DNS name. `domainToASCII` follows the WHATWG host parser, which
 * reads a bare numeric name such as `001` as IPv4 (`0.0.0.1`). A digits-only
 * label is valid inside `001.example.com`, so normalize it with a non-numeric
 * placeholder suffix and strip that suffix again.
 */
function normalizeDnsLabel(value: string, subject: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    invalidHostname(`${subject} must not be empty`)
  }
  // Keep normalizeDnsName's tolerance for exactly one trailing root dot.
  const input = value.endsWith('.') ? value.slice(0, -1) : value
  if (!input) invalidHostname(`${subject} must not be empty`)
  const suffix = '.invalid'
  const normalized = normalizeDnsName(input + suffix, subject)
  return normalized.slice(0, -suffix.length)
}

/** Canonical ASCII/punycode form of a managed or custom hostname. */
export function normalizeHostname(value: string): string {
  const normalized = normalizeDnsName(value, 'hostname')
  // The management API has always required a dotted DNS name. Keep that
  // boundary: worker base labels are validated separately and must not be
  // accepted as routable custom hostnames merely because they are syntactic
  // DNS labels.
  if (!normalized.includes('.')) invalidHostname('hostname must contain at least two labels')
  return normalized
}

/** Canonical form of the worker base domain. Empty input is a configuration error. */
export function normalizeBaseDomain(value: string): string {
  return normalizeDnsName(value, 'worker base domain')
}

/** Validate and canonicalize an operator-supplied reserved-label set. */
export function normalizeReservedWorkerLabels(labels: Iterable<string>): readonly string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const value of labels) {
    const label = normalizeDnsLabel(value, 'reserved worker label')
    if (label.includes('.')) {
      invalidHostname(
        'reserved worker labels must be single DNS labels',
        'OF_RESERVED_WORKER_LABEL_INVALID'
      )
    }
    if (!seen.has(label)) {
      seen.add(label)
      out.push(label)
    }
  }
  return Object.freeze(out)
}

/**
 * Parse `PLANE_RESERVED_WORKER_LABELS`. An unset variable uses the secure
 * default set; a set-but-empty or malformed variable is a configuration error
 * rather than silently exposing infrastructure labels.
 */
export function parseReservedWorkerLabels(value: string | undefined): readonly string[] {
  if (value === undefined) return normalizeReservedWorkerLabels(DEFAULT_RESERVED_WORKER_LABELS)
  const parts = value.split(',').map((part) => part.trim())
  if (parts.length === 0 || parts.some((part) => part.length === 0)) {
    invalidHostname(
      'PLANE_RESERVED_WORKER_LABELS must be a comma-separated list of DNS labels',
      'OF_RESERVED_WORKER_LABEL_INVALID'
    )
  }
  return normalizeReservedWorkerLabels(parts)
}

/** Reject a worker label that would collide with infrastructure subdomains. */
export function assertNotReservedLabel(
  label: string,
  reservedLabels: Iterable<string> = DEFAULT_RESERVED_WORKER_LABELS
): void {
  const normalized = normalizeDnsLabel(label, 'worker label')
  if (normalized.includes('.')) {
    invalidHostname('worker label must be a single DNS label')
  }
  const reserved = new Set(normalizeReservedWorkerLabels(reservedLabels))
  if (reserved.has(normalized)) {
    throw new OfControlError(
      400,
      `worker label "${normalized}" is reserved`,
      'OF_WORKER_LABEL_RESERVED'
    )
  }
}

export interface ValidatedManagedHostname {
  readonly hostname: string
  readonly label: string
}

/**
 * Validate a platform-managed hostname. The name must be exactly one label
 * beneath the worker base domain: `demo.example.com` is valid while
 * `demo.apps.example.com` and `notexample.com` are not managed names.
 */
export function validateManagedHostname(
  value: string,
  workerBaseDomain: string,
  reservedLabels?: Iterable<string>
): ValidatedManagedHostname {
  const base = normalizeBaseDomain(workerBaseDomain)
  const hostname = normalizeHostname(value)
  const suffix = `.${base}`
  if (!hostname.endsWith(suffix)) {
    invalidHostname(`managed hostname must end with ${suffix}`)
  }
  const label = hostname.slice(0, -suffix.length)
  if (!label || label.includes('.')) {
    invalidHostname('managed hostname must be exactly one label under the worker base domain')
  }
  assertNotReservedLabel(label, reservedLabels ?? DEFAULT_RESERVED_WORKER_LABELS)
  return { hostname, label }
}

export interface CustomHostnameValidationOptions {
  readonly workerBaseDomain?: string | undefined
  readonly reservedWorkerLabels?: Iterable<string> | undefined
  /** Zone serving pull request previews (defaults to the worker base domain). */
  readonly previewDomain?: string | undefined
}

/** `pr-<n>--` and `vp-...-<digest>-...` labels belong to the previews lifecycle. */
const PREVIEW_HOST_LABEL = /^pr-[0-9]+--/
const VERSION_PREVIEW_HOST_LABEL = /^vp-[a-z0-9-]*-[0-9a-f]{8}-[a-z0-9]+(?:-[a-z0-9]+)*$/

/**
 * Validate a custom hostname with the same canonical DNS rules as a managed
 * hostname. When it is a single-label name inside the worker base domain,
 * infrastructure reservations apply there as well.
 */
export function validateCustomHostname(
  value: string,
  opts: CustomHostnameValidationOptions = {}
): string {
  const hostname = normalizeHostname(value)
  // Never let a user claim a name the previews lifecycle would mint, in the
  // preview zone or in the worker base domain.
  for (const zone of [opts.previewDomain, opts.workerBaseDomain]) {
    if (!zone) continue
    const suffix = `.${normalizeBaseDomain(zone)}`
    if (!hostname.endsWith(suffix)) continue
    const label = hostname.slice(0, -suffix.length)
    if (PREVIEW_HOST_LABEL.test(label) && !label.includes('.')) {
      invalidHostname('pr-<number>-- hostnames are reserved for pull request previews')
    }
    if (VERSION_PREVIEW_HOST_LABEL.test(label) && !label.includes('.')) {
      invalidHostname('vp-<version>-- hostnames are reserved for version previews')
    }
  }
  if (opts.workerBaseDomain !== undefined) {
    const base = normalizeBaseDomain(opts.workerBaseDomain)
    const suffix = `.${base}`
    if (hostname.endsWith(suffix)) {
      const label = hostname.slice(0, -suffix.length)
      if (label && !label.includes('.')) {
        assertNotReservedLabel(label, opts.reservedWorkerLabels ?? DEFAULT_RESERVED_WORKER_LABELS)
      }
    }
  }
  return hostname
}

export const isUniqueViolation = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && (error as { code?: unknown }).code === '23505'

export interface ClaimHostnameInput {
  /** Exactly one of workerId / containerId owns the claim. */
  readonly workerId?: string
  readonly containerId?: string
  /** Port name a container hostname routes to. */
  readonly containerPort?: string
  readonly hostname: string
  readonly kind?: OfStoreHostname['kind']
  readonly status?: OfStoreHostname['status']
}

export interface HostnameClaim extends OfStoreHostname {
  readonly created: boolean
}

const hostnameTaken = (): OfControlError =>
  new OfControlError(409, 'Hostname already claimed', 'OF_HOSTNAME_TAKEN')

interface HostnameConflictOwner {
  readonly worker_id: string | null
  readonly container_id: string | null
  readonly team_id: string | null
}

/**
 * Same-team operators may be told which of their own resources holds a
 * hostname; cross-team conflicts stay opaque so the error does not confirm
 * another tenant's use of the name.
 */
const hostnameTakenFor = (
  owner: HostnameConflictOwner | undefined,
  claimantTeam: string | null
): OfControlError => {
  if (!owner || claimantTeam === null || owner.team_id === null || owner.team_id !== claimantTeam) {
    return hostnameTaken()
  }
  if (owner.worker_id !== null) {
    return new OfControlError(
      409,
      `Hostname already claimed by worker '${owner.worker_id}'`,
      'OF_HOSTNAME_TAKEN'
    )
  }
  if (owner.container_id !== null) {
    return new OfControlError(
      409,
      `Hostname already claimed by container '${owner.container_id}'`,
      'OF_HOSTNAME_TAKEN'
    )
  }
  return hostnameTaken()
}

/**
 * How long a released routable hostname stays reserved for the team that
 * released it. It equals the signed-snapshot protocol maximum: a cell that
 * never pulls the publication removing the route still stops serving it once
 * its last snapshot expires, so after this window no cell can route the name
 * to the old owner. See docs/security/domain-lifecycle.md.
 */
export const HOSTNAME_RELEASE_COOLDOWN_MS = SNAPSHOT_MAX_TTL_MS

const hostnameCoolingDown = (): OfControlError =>
  new OfControlError(
    409,
    'Hostname was recently released by another team and is reserved until every cell has dropped the old route',
    'OF_HOSTNAME_COOLDOWN'
  )

/**
 * Refuse a directly-routable claim of a hostname another team released
 * within the cooldown. The releasing team may reclaim at once — unless the
 * claimant's team row was created after the release, i.e. a deleted team id
 * was recreated, which is a different tenant under the same id.
 */
export async function assertReleaseCooldownClear(
  client: PoolClient,
  hostname: string,
  claimantTeam: string | null
): Promise<void> {
  const release = (
    await client.query(
      `select r.team_id,
              (t.team_id is not null and t.created_at > r.released_at) as team_recreated
         from plane_hostname_releases r
         left join plane_teams t on t.team_id = r.team_id
        where r.hostname = $1
          and r.released_at > now() - make_interval(secs => $2)`,
      [hostname, HOSTNAME_RELEASE_COOLDOWN_MS / 1000]
    )
  ).rows[0] as { team_id: string | null; team_recreated: boolean } | undefined
  if (!release) return
  const sameTeam =
    claimantTeam !== null && release.team_id === claimantTeam && !release.team_recreated
  if (!sameTeam) throw hostnameCoolingDown()
}

/**
 * Fail-closed write gate for hostname uniqueness migration state.
 *
 * The exact-match claim SELECT and the claim advisory lock only see canonical
 * spellings. While the global unique index is missing — or while legacy rows
 * still differ from their canonical storage form, making them invisible to
 * the claim path — accepting a write can give two workers DNS-equivalent
 * hostnames. Writes therefore refuse to run until the operator migration
 * state is fully clean: index present, no canonical duplicates, no invalid
 * rows, and no pending representation updates. Read paths are unaffected.
 *
 * The verdict is re-audited through the real TypeScript canonicalizer on the
 * writing transaction. A clean verdict is cached for the rest of the boot:
 * every write path canonicalizes before storing, so normal writes can never
 * regress a fully migrated table. A dirty verdict is deliberately NOT cached
 * — every write re-audits and fails closed, so writes resume in the same
 * process as soon as `migrateHostnames --apply` completes. Probe errors are
 * never cached either; the next write re-evaluates.
 */
let hostnameWritesVerifiedClean = false

/**
 * Test hook for simulated migration states. The per-boot positive cache is
 * sound in production because nothing legitimate drops the index or inserts
 * non-canonical rows at runtime; tests do exactly that and must reset it.
 */
export function resetHostnameWriteGateForTests(): void {
  hostnameWritesVerifiedClean = false
}

export async function assertHostnameWritesSafe(client: PoolClient): Promise<void> {
  if (hostnameWritesVerifiedClean) return
  const plan = await inspectHostnameMigration(client)
  const clean =
    plan.indexPresent &&
    plan.duplicates.length === 0 &&
    plan.invalidRows.length === 0 &&
    plan.updates.length === 0
  if (!clean) {
    throw new OfControlError(
      503,
      `hostname writes are disabled until the hostname uniqueness migration completes: ` +
        `${formatHostnameMigrationIssues(plan)}; ` +
        'run `node dist/migrateHostnames.js --apply` after resolving duplicates/invalid rows',
      'OF_HOSTNAME_MIGRATION_REQUIRED'
    )
  }
  hostnameWritesVerifiedClean = true
}

/**
 * Claim a canonical hostname for one worker.
 *
 * The caller must already have begun a transaction on `client`. The advisory
 * transaction lock serializes cooperating writers even on a legacy database
 * whose global unique index has not been installed yet; the database unique
 * constraint remains the final defense and a racing 23505 is mapped to the
 * public 409 contract. Re-claiming a name already owned by the same worker is
 * idempotent. A MANAGED claim upgrades that worker's own row to
 * MANAGED/VERIFIED but never takes a row away from another worker.
 */
export async function claimHostname(
  client: PoolClient,
  input: ClaimHostnameInput
): Promise<HostnameClaim> {
  const hostname = normalizeHostname(input.hostname)
  if ((input.workerId === undefined) === (input.containerId === undefined)) {
    throw new Error('claimHostname requires exactly one of workerId or containerId')
  }
  const ownerWorker = input.workerId ?? null
  const ownerContainer = input.containerId ?? null
  const ownedBy = (row: { worker_id: string | null; container_id: string | null }): boolean =>
    (row.worker_id ?? null) === ownerWorker && (row.container_id ?? null) === ownerContainer
  const kind = input.kind ?? 'CUSTOM'
  const status = input.status ?? 'VERIFIED'

  // Fail closed before any write — including idempotent re-claims and managed
  // upgrades — while the uniqueness migration is incomplete. The exact-match
  // SELECT below cannot see legacy non-canonical rows, so this gate is the
  // only thing standing between an unmigrated table and ambiguous ownership.
  await assertHostnameWritesSafe(client)

  await client.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [
    `plane-hostname:${hostname}`,
  ])
  const claims = (
    await client.query(
      `select id, hostname, worker_id, container_id, container_port, status, kind, team_id,
          (kind='CUSTOM' and status='PENDING' and verification_expires_at<=now()) as expired
         from plane_hostnames
        where hostname=$1
        for update`,
      [hostname]
    )
  ).rows as {
    id: string
    hostname: string
    worker_id: string | null
    container_id: string | null
    container_port: string | null
    expired?: boolean
    status: OfStoreHostname['status']
    kind: OfStoreHostname['kind']
    team_id: string | null
  }[]

  const expired = claims.filter((row) => row.expired)
  if (expired.length)
    await client.query('delete from plane_hostnames where id=any($1::text[])', [
      expired.map((row) => row.id),
    ])
  const existing = claims.filter((row) => !row.expired)

  // Resolve the claimant inside the transaction only when a conflict or a
  // new insert needs it. A worker or container created earlier in the same
  // transaction is visible here, while an idempotent re-claim keeps its old
  // query pattern. The same team value is stored on a new claim for the
  // release-cooldown trigger.
  let claimantTeam: string | null | undefined
  const resolveClaimantTeam = async (): Promise<string | null> => {
    if (claimantTeam !== undefined) return claimantTeam
    claimantTeam =
      ((
        await client.query(
          `select coalesce(
             (select team_id from plane_workers where id=$1),
             (select team_id from plane_containers where container_id=$2)
           ) as team_id`,
          [ownerWorker, ownerContainer]
        )
      ).rows[0]?.team_id as string | null | undefined) ?? null
    return claimantTeam
  }

  const conflicts = existing.filter((row) => !ownedBy(row))
  if (conflicts.length > 0) {
    const team = await resolveClaimantTeam()
    const sameTeam = conflicts.find(
      (row) => team !== null && row.team_id !== null && row.team_id === team
    )
    throw hostnameTakenFor(sameTeam, team)
  }
  const own = existing.find(ownedBy)
  if (
    own &&
    ownerContainer !== null &&
    (own.container_port ?? null) !== (input.containerPort ?? null)
  ) {
    await client.query('update plane_hostnames set container_port=$2 where id=$1', [
      own.id,
      input.containerPort ?? null,
    ])
  }
  if (own) {
    if (kind === 'MANAGED' && (own.kind !== 'MANAGED' || own.status !== 'VERIFIED')) {
      const updated = (
        await client.query(
          `update plane_hostnames
              set kind='MANAGED', status='VERIFIED'
            where id=$1
            returning id, hostname, status, kind`,
          [own.id]
        )
      ).rows[0] as
        | {
            id: string
            hostname: string
            status: OfStoreHostname['status']
            kind: OfStoreHostname['kind']
          }
        | undefined
      if (updated) return { ...updated, created: false }
    }
    return {
      id: own.id,
      hostname: own.hostname,
      status: own.status,
      kind: own.kind,
      created: false,
    }
  }

  // A claim that routes without a DNS proof must not take over a name another
  // team released while some cell may still serve the old snapshot. A
  // PENDING custom claim is fine: it routes only after TXT verification.
  const insertTeam = await resolveClaimantTeam()
  if (status === 'VERIFIED') await assertReleaseCooldownClear(client, hostname, insertTeam)

  const id = randomUUID()
  try {
    const inserted = (
      await client.query(
        `insert into plane_hostnames
           (id, hostname, worker_id, container_id, container_port, status, kind, team_id)
         values ($1,$2,$3,$4,$5,$6,$7,$8)
         returning id, hostname, status, kind`,
        [
          id,
          hostname,
          ownerWorker,
          ownerContainer,
          input.containerPort ?? null,
          status,
          kind,
          insertTeam,
        ]
      )
    ).rows[0] as {
      id: string
      hostname: string
      status: OfStoreHostname['status']
      kind: OfStoreHostname['kind']
    }
    return { ...inserted, created: true }
  } catch (error) {
    if (isUniqueViolation(error)) throw hostnameTaken()
    throw error
  }
}

export interface HostnameChallengeOwnership {
  workerId?: string
  containerId?: string
  containerPort?: string
}

function challengeOwnerColumns(input: HostnameChallengeOwnership): [string | null, string | null] {
  if ((input.workerId === undefined) === (input.containerId === undefined)) {
    throw new Error('hostname challenge requires exactly one of workerId or containerId')
  }
  return [input.workerId ?? null, input.containerId ?? null]
}

/** True when every claim row for the hostname is an unverified custom
 * pending claim — the one constellation a proof-holding challenger may
 * pre-empt. A verified or managed row is legitimate occupancy no challenger
 * may disturb, and an expired pending row is squatting debris the
 * preemption itself removes inside the claim lock. */
export async function hostnameSquattableByOthers(
  client: PoolClient,
  hostname: string
): Promise<boolean> {
  const rows = (
    await client.query(`select status, kind, verified_at from plane_hostnames where hostname=$1`, [
      hostname,
    ])
  ).rows as { status: string; kind: string; verified_at: unknown }[]
  return (
    rows.length > 0 &&
    rows.every((row) => row.status === 'PENDING' && row.kind === 'CUSTOM' && !row.verified_at)
  )
}

/** Issue or renew the claimant's own preemption challenge for a hostname
 * squatting-blocked claim. Renewal mirrors the claim-row token semantics the
 * attach endpoint already uses: an unexpired challenge keeps its token (the
 * DNS proof in progress is not invalidated), an expired one rolls over. */
export async function issueHostnameChallenge(
  client: PoolClient,
  input: HostnameChallengeOwnership & { hostname: string; token: string }
): Promise<{ token: string; expiresAt: unknown }> {
  const [workerId, containerId] = challengeOwnerColumns(input)
  const row = (
    await client.query(
      `insert into plane_hostname_challenges (hostname, worker_id, container_id, token, container_port, expires_at)
         values ($1, $2, $3, $4, $5, now() + interval '24 hours')
         on conflict (hostname, coalesce(worker_id, ''), coalesce(container_id, ''))
         do update set
           token = case when plane_hostname_challenges.expires_at > now()
                     then plane_hostname_challenges.token else excluded.token end,
           expires_at = case when plane_hostname_challenges.expires_at > now()
                          then plane_hostname_challenges.expires_at else excluded.expires_at end,
           container_port = excluded.container_port
         returning token, expires_at`,
      [input.hostname, workerId, containerId, input.token, input.containerPort ?? null]
    )
  ).rows[0] as { token: string; expires_at: unknown }
  return { token: row.token, expiresAt: row.expires_at }
}

/** The claimant's live challenge for a hostname, when one exists. */
export async function liveHostnameChallenge(
  client: PoolClient,
  input: HostnameChallengeOwnership & { hostname: string }
): Promise<{ token: string } | null> {
  const [workerId, containerId] = challengeOwnerColumns(input)
  const row = (
    await client.query(
      `select token from plane_hostname_challenges
        where hostname=$1 and expires_at > now()
          and worker_id is not distinct from $2 and container_id is not distinct from $3`,
      [input.hostname, workerId, containerId]
    )
  ).rows[0] as { token: string } | undefined
  return row ? { token: row.token } : null
}

interface HostnameChallengeQueryable {
  query(text: string, values: unknown[]): Promise<{ rows: unknown[] }>
}

export interface HostnamePreemptionChallenge {
  hostname: string
  workerId: string | null
  containerId: string | null
  token: string
  containerPort: string | null
  expiresAt: unknown
  competing: boolean
}

export async function hostnamePreemptionChallenges(
  client: HostnameChallengeQueryable,
  input: {
    workerId?: string | readonly string[]
    containerId?: string | readonly string[]
    hostname?: string
    includeExpired?: boolean
  }
): Promise<HostnamePreemptionChallenge[]> {
  const workerIds =
    input.workerId === undefined
      ? []
      : Array.isArray(input.workerId)
        ? input.workerId
        : [input.workerId]
  const containerIds =
    input.containerId === undefined
      ? []
      : Array.isArray(input.containerId)
        ? input.containerId
        : [input.containerId]
  if ((workerIds.length === 0) === (containerIds.length === 0)) {
    throw new Error('hostname challenge listing requires exactly one owner kind')
  }
  const ownerColumn = workerIds.length ? 'worker_id' : 'container_id'
  const otherColumn = workerIds.length ? 'container_id' : 'worker_id'
  const ownerIds = workerIds.length ? workerIds : containerIds
  const rows = (
    await client.query(
      `select hostname, worker_id, container_id, token, container_port, expires_at,
                exists (
                  select 1 from plane_hostnames h
                   where h.hostname=plane_hostname_challenges.hostname
                     and h.status='PENDING'
                     and h.kind='CUSTOM'
                     and h.verified_at is null
                     and (h.verification_expires_at is null or h.verification_expires_at > now())
                ) as competing
         from plane_hostname_challenges
        where ${input.includeExpired === true ? 'true' : 'expires_at > now()'}
          and ${ownerColumn} = any($1::text[])
          and ($2::text is null or hostname=$2)
          and ${otherColumn} is null
          and not exists (
            select 1 from plane_hostnames h
             where h.hostname=plane_hostname_challenges.hostname
               and h.worker_id is not distinct from plane_hostname_challenges.worker_id
               and h.container_id is not distinct from plane_hostname_challenges.container_id
          )
          and not exists (
            select 1 from plane_hostnames h
             where h.hostname=plane_hostname_challenges.hostname
               and not (h.status='PENDING' and h.kind='CUSTOM' and h.verified_at is null)
          )
        order by hostname`,
      [ownerIds, input.hostname ?? null]
    )
  ).rows as {
    hostname: string
    worker_id: string | null
    container_id: string | null
    token: string
    container_port: string | null
    expires_at: unknown
    competing: boolean
  }[]
  return rows.map((row) => ({
    hostname: row.hostname,
    workerId: row.worker_id,
    containerId: row.container_id,
    token: row.token,
    containerPort: row.container_port,
    expiresAt: row.expires_at,
    competing: row.competing,
  }))
}

/** Pre-empt a squatted hostname claim with a proven DNS challenge. Runs the
 * same hostname-scoped advisory lock as claimHostname so the transfer cannot
 * interleave with a claim or another preemption, re-checks that every row is
 * still an unverified pending squat — a verified or managed row that appeared
 * since the challenge was issued wins the race — and transfers the claim to
 * the challenger as VERIFIED. Returns false when the race was lost. */
export async function preemptHostnameClaim(
  client: PoolClient,
  input: HostnameChallengeOwnership & { hostname: string; token: string }
): Promise<boolean> {
  const hostname = normalizeHostname(input.hostname)
  const [workerId, containerId] = challengeOwnerColumns(input)
  await assertHostnameWritesSafe(client)
  await client.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [
    `plane-hostname:${hostname}`,
  ])
  const claims = (
    await client.query(
      `select id, status, kind, verified_at,
          (kind='CUSTOM' and status='PENDING' and verification_expires_at<=now()) as expired
         from plane_hostnames where hostname=$1 for update`,
      [hostname]
    )
  ).rows as {
    id: string
    status: string
    kind: string
    verified_at: unknown
    expired: boolean
  }[]
  const live = claims.filter((row) => !row.expired)
  if (!live.every((row) => row.status === 'PENDING' && row.kind === 'CUSTOM' && !row.verified_at)) {
    return false
  }
  // The challenger's intended container port travels on its challenge row:
  // unlike a claim holder, a challenger never got to write the claim row.
  const challengeRow = (
    await client.query(
      `select container_port from plane_hostname_challenges
        where hostname=$1 and worker_id is not distinct from $2 and container_id is not distinct from $3
          and token=$4 and expires_at > now()
        for update`,
      [hostname, workerId, containerId, input.token]
    )
  ).rows[0] as { container_port: string | null } | undefined
  if (!challengeRow) return false
  const containerPort = input.containerPort ?? challengeRow.container_port ?? null
  const claimantTeam =
    ((
      await client.query(
        `select coalesce(
           (select team_id from plane_workers where id=$1),
           (select team_id from plane_containers where container_id=$2)
         ) as team_id`,
        [workerId, containerId]
      )
    ).rows[0]?.team_id as string | null | undefined) ?? null
  if (live.length === 0) {
    // Only expired debris (or nothing) remains: claim fresh exactly like a
    // first-time attach, already verified by the proven TXT record.
    await client.query('delete from plane_hostnames where hostname=$1', [hostname])
    await client.query(
      `insert into plane_hostnames
         (id, hostname, worker_id, container_id, container_port, status, kind, team_id,
          verified_at, last_checked_at)
       values ($1,$2,$3,$4,$5,'VERIFIED','CUSTOM',$6, now(), now())`,
      [randomUUID(), hostname, workerId, containerId, containerPort, claimantTeam]
    )
  } else {
    await client.query(
      `update plane_hostnames set
         worker_id=$2, container_id=$3, container_port=$4, team_id=$5,
         status='VERIFIED', verified_at=now(), last_checked_at=now(),
         verification_error=null, verification_token=null, verification_expires_at=null,
         tls_status=null, tls_error=null, tls_error_kind=null, tls_checked_at=null,
         cert_expires_at=null, tls_action_required=false, tls_next_retry_at=null
       where hostname=$1`,
      [hostname, workerId, containerId, containerPort, claimantTeam]
    )
  }
  await client.query('delete from plane_hostname_challenges where hostname=$1', [hostname])
  return true
}
