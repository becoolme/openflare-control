/**
 * Plane-side first-party build-registry credential issuer
 * (docs/image-build-pipeline.md §7.3).
 *
 * The plane mints one hidden read credential per team and stores it in
 * `plane_registry_credentials` with kind `build_registry_pull`, scoped to
 * `<teamId>/`. Render-inputs publishes it like any other team credential, so a
 * successful build deployment names it in `imageCredentialRef`. The
 * credential is invisible to the member-facing credential API.
 *
 * Push credentials are derived on demand from the same revision and the shared
 * secret and are only ever delivered to a trusted runner in a claim response;
 * they are never stored on the job row.
 *
 * Rotation is a revision bump: when the configured registry host or the shared
 * secret no longer matches the stored row, the row is rewritten with
 * `revision + 1` and a freshly derived password. The registry shim reads that
 * revision as the team's current revision, so the bump retires older pull and push
 * passwords. Only build completion rotates, and it republishes every cell
 * whose active container spec names the credential, so the changed
 * `credentialRevision` reaches those cells with the new render fingerprint.
 * Claims and build-log redaction read the stored revision without writing: a
 * request that does not publish must never rotate.
 */
import { randomBytes } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import {
  BUILD_REGISTRY_PULL_CREDENTIAL_KIND,
  buildRegistryCredential,
  type BuildRegistryCredential,
  type BuildRegistryPurpose,
} from './buildRegistryCredentials.js'
import { normalizeRegistryHost } from './imageResolver.js'
import type { ImageBuildPushCredentialProvider } from './imageBuilds.js'
import type { SecretsCipher } from './secretsCipher.js'
import { secretContexts } from './secretContexts.js'

export { BUILD_REGISTRY_PULL_CREDENTIAL_KIND }
export const BUILD_REGISTRY_PULL_CREDENTIAL_NAME = '__build_registry_pull'
const CREDENTIAL_LOCK_PREFIX = 'registry-credentials:'
const MAX_REVISION = 1_000_000

export interface BuildRegistrySettings {
  /** Normalized registry host[:port]. */
  registry: string
  /** Shared HMAC secret also loaded by the registry auth shim. */
  credentialSecret: string
}

export interface BuildRegistryPullCredential {
  credentialRef: string
  registry: string
  username: string
  password: string
  repositoryPrefix: string
  revision: number
  /** True when this call rewrote an existing row with `revision + 1`. */
  rotated: boolean
  /** True when this call inserted the team's first hidden credential. */
  created: boolean
}

/** Read-only view of the hidden credential for claim and redaction paths. */
export interface BuildRegistryReadCredential {
  /** Null until a completion creates the team's first hidden row. */
  credentialRef: string | null
  registry: string
  username: string
  password: string
  repositoryPrefix: string
  revision: number
}

const newCredentialRef = () => 'rc_' + randomBytes(12).toString('hex')

/** Validate and normalize the operator-provided build-registry settings. */
export function normalizeBuildRegistrySettings(input: {
  registry: string
  credentialSecret: string
}): BuildRegistrySettings {
  const registry = normalizeRegistryHost(input.registry)
  if (!registry)
    throw new Error('build registry host must be a bare host[:port] without a scheme or path')
  if (input.credentialSecret.length < 32)
    throw new Error('build registry credential secret must be at least 32 characters')
  return { registry, credentialSecret: input.credentialSecret }
}

function credentialLockKey(teamId: string): string {
  return `${CREDENTIAL_LOCK_PREFIX}${teamId}`
}

async function lockTeamCredentialRows(client: PoolClient, teamId: string): Promise<void> {
  // The same advisory lock serializes user credential create/patch and the
  // hidden minter, so the reserved name and the one-row-per-kind guarantee
  // cannot race.
  await client.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [
    credentialLockKey(teamId),
  ])
}

function derived(
  settings: BuildRegistrySettings,
  purpose: BuildRegistryPurpose,
  teamId: string,
  revision: number
): BuildRegistryCredential {
  return buildRegistryCredential(settings.credentialSecret, { purpose, teamId, revision })
}

interface StoredCredentialRow {
  credential_ref: string
  registry: string
  username: string
  password: string
  repository_prefix: string
  revision: string | number
  kind: string
}

function nextRevision(current: number): number {
  if (current >= MAX_REVISION)
    throw new Error('build registry pull credential revision limit reached')
  return current + 1
}

/**
 * Ensure the team's hidden read credential exists and matches the configured
 * registry and shared secret. The caller must hold the team credential
 * advisory lock (see `ensureBuildRegistryPullCredentialInTransaction`).
 */
export async function ensureBuildRegistryPullCredentialWithClient(
  client: PoolClient,
  secrets: SecretsCipher,
  settings: BuildRegistrySettings,
  teamId: string
): Promise<BuildRegistryPullCredential> {
  const { rows } = await client.query(
    `select credential_ref, registry, username, password, repository_prefix, revision, kind
       from plane_registry_credentials
      where team_id=$1 and kind=$2
      for update`,
    [teamId, BUILD_REGISTRY_PULL_CREDENTIAL_KIND]
  )
  const row = rows[0] as StoredCredentialRow | undefined
  const repositoryPrefix = `${teamId}/`

  if (!row) {
    const revision = 1
    const credential = derived(settings, 'pull', teamId, revision)
    const credentialRef = newCredentialRef()
    await client.query(
      `insert into plane_registry_credentials
         (credential_ref, team_id, name, registry, username, password, repository_prefix, revision, kind)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        credentialRef,
        teamId,
        BUILD_REGISTRY_PULL_CREDENTIAL_NAME,
        settings.registry,
        credential.username,
        secrets.encrypt(
          credential.password,
          secretContexts.registryCredentialPassword(credentialRef)
        ),
        repositoryPrefix,
        revision,
        BUILD_REGISTRY_PULL_CREDENTIAL_KIND,
      ]
    )
    return {
      credentialRef,
      registry: settings.registry,
      username: credential.username,
      password: credential.password,
      repositoryPrefix,
      revision,
      rotated: false,
      created: true,
    }
  }

  const revision = Number(row.revision)
  const expected = derived(settings, 'pull', teamId, revision)
  let storedPassword: string
  try {
    storedPassword = secrets.decrypt(
      String(row.password),
      secretContexts.registryCredentialPassword(String(row.credential_ref))
    )
  } catch {
    // ignore: a row sealed with a different PLANE_SECRETS_KEY cannot be reused,
    // so it is rotated in place below instead of failing every team build
    storedPassword = ''
  }
  if (
    String(row.registry) === settings.registry &&
    String(row.username) === expected.username &&
    storedPassword === expected.password &&
    String(row.repository_prefix) === repositoryPrefix
  ) {
    return {
      credentialRef: String(row.credential_ref),
      registry: settings.registry,
      username: expected.username,
      password: expected.password,
      repositoryPrefix,
      revision,
      rotated: false,
      created: false,
    }
  }

  const rotatedRevision = nextRevision(revision)
  const rotated = derived(settings, 'pull', teamId, rotatedRevision)
  await client.query(
    `update plane_registry_credentials
        set registry=$3, username=$4, password=$5, repository_prefix=$6,
            revision=$7, updated_at=now()
      where credential_ref=$1 and team_id=$2`,
    [
      String(row.credential_ref),
      teamId,
      settings.registry,
      rotated.username,
      secrets.encrypt(
        rotated.password,
        secretContexts.registryCredentialPassword(String(row.credential_ref))
      ),
      repositoryPrefix,
      rotatedRevision,
    ]
  )
  return {
    credentialRef: String(row.credential_ref),
    registry: settings.registry,
    username: rotated.username,
    password: rotated.password,
    repositoryPrefix,
    revision: rotatedRevision,
    rotated: true,
    created: false,
  }
}

/** Ensure the hidden credential inside an existing transaction. */
export async function ensureBuildRegistryPullCredentialInTransaction(
  client: PoolClient,
  secrets: SecretsCipher,
  settings: BuildRegistrySettings,
  teamId: string
): Promise<BuildRegistryPullCredential> {
  await lockTeamCredentialRows(client, teamId)
  return ensureBuildRegistryPullCredentialWithClient(client, secrets, settings, teamId)
}

/** Ensure the hidden credential on a standalone pool connection. */
export async function ensureBuildRegistryPullCredential(
  pool: Pool,
  secrets: SecretsCipher,
  settings: BuildRegistrySettings,
  teamId: string
): Promise<BuildRegistryPullCredential> {
  const client = await pool.connect()
  try {
    await client.query('begin')
    const credential = await ensureBuildRegistryPullCredentialInTransaction(
      client,
      secrets,
      settings,
      teamId
    )
    await client.query('commit')
    return credential
  } catch (error) {
    await client.query('rollback').catch(() => undefined)
    throw error
  } finally {
    client.release()
  }
}

/**
 * Read the team's hidden credential revision without writing anything.
 *
 * Claim-time push credentials and build-log redaction use this path: they must
 * be able to derive a password for the revision the team's existing
 * deployments reference, but they do not own a cell publication and therefore
 * must not rotate. Deriving from the stored revision under the current shared
 * secret is enough for both the registry shim and the redactor, even when the
 * stored ciphertext is stale. A team with no row yet reads the first revision;
 * the completion that activates its first build creates the row.
 */
export async function readBuildRegistryPullCredential(
  pool: Pool,
  settings: BuildRegistrySettings,
  teamId: string
): Promise<BuildRegistryReadCredential> {
  const { rows } = await pool.query(
    `select credential_ref, revision
       from plane_registry_credentials
      where team_id=$1 and kind=$2`,
    [teamId, BUILD_REGISTRY_PULL_CREDENTIAL_KIND]
  )
  const row = rows[0] as { credential_ref: string; revision: string | number } | undefined
  const revision = row ? Number(row.revision) : 1
  const pull = derived(settings, 'pull', teamId, revision)
  return {
    credentialRef: row ? String(row.credential_ref) : null,
    registry: settings.registry,
    username: pull.username,
    password: pull.password,
    repositoryPrefix: `${teamId}/`,
    revision,
  }
}

/** Claim-time push credential issuer. A build claim fails closed when this
 * provider cannot mint a credential, so it deliberately does not fall back to
 * an ambient registry login. It never rotates the hidden row: the completing
 * build owns the rotation and the republish of every cell that references it. */
export function createBuildRegistryPushCredentialProvider(
  pool: Pool,
  settings: BuildRegistrySettings
): ImageBuildPushCredentialProvider {
  return async (input) => {
    const pull = await readBuildRegistryPullCredential(pool, settings, input.teamId)
    const push = derived(settings, 'push', input.teamId, pull.revision)
    return {
      registry: settings.registry,
      username: push.username,
      password: push.password,
    }
  }
}

/** Completion-time read credential issuer used for manifest verification.
 * Completion rotates first, so this only reads the stored revision. */
export function createBuildRegistryReadCredentialProvider(
  pool: Pool,
  settings: BuildRegistrySettings
) {
  return async (input: { teamId: string }) => {
    const pull = await readBuildRegistryPullCredential(pool, settings, input.teamId)
    return {
      registry: pull.registry,
      username: pull.username,
      password: pull.password,
    }
  }
}

/**
 * Cells whose live container points at the credential. Rotation must publish
 * every one of them, not only the cell that completed the build: cells with an
 * older deployment would otherwise keep rendering the previous password.
 */
export async function listBuildRegistryCredentialCells(
  pool: Pool,
  teamId: string,
  credentialRef: string
): Promise<string[]> {
  const { rows } = await pool.query(
    `select distinct c.cluster_id as cell_id
       from plane_containers c
       join plane_container_deployments d
         on d.deployment_id=c.active_deployment_id
      where c.team_id=$1 and c.deleted_at is null
        and d.spec->>'imageCredentialRef'=$2
      order by c.cluster_id`,
    [teamId, credentialRef]
  )
  return rows.map((row) => String(row.cell_id))
}
