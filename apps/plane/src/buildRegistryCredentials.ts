/**
 * First-party build-registry credential contract (docs/image-build-pipeline.md
 * §7.3, §7.5).
 *
 * The plane mints one credential per (purpose, team, revision). Password
 * verification is a stateless HMAC comparison, while revocation is a lookup
 * of the plane-published current revision, so no per-team user database has
 * to be provisioned in the upstream registry itself:
 *
 * - username: `of1.<purpose>.<teamId>.<revision>` with purpose `pull` or
 *   `push`. The username carries every input the derivation needs, and a
 *   credential rotation is a revision bump. Derivation alone can recompute
 *   every older revision under the same shared secret, so the shim also
 *   checks the plane-published per-team current revision and rejects usernames
 *   naming any other revision.
 * - password: base64url(HMAC-SHA256(credentialSecret,
 *   "openflare-build-registry/v1\0<purpose>\0<teamId>\0<revision>")).
 *
 * The plane-side minter (next sub-issue) must use
 * `buildRegistryCredential` from this module so minted credentials and the
 * shim cannot drift. The secret itself is provisioning state shared between
 * the plane and the shim only; it is never rendered to a cell or a runner as
 * anything but the derived per-team password.
 */
import { createHmac, timingSafeEqual } from 'node:crypto'

export const BUILD_REGISTRY_PURPOSES = ['pull', 'push'] as const
export type BuildRegistryPurpose = (typeof BUILD_REGISTRY_PURPOSES)[number]

/** The registry credential username prefix, versioned with the derivation. */
export const BUILD_REGISTRY_USERNAME_PREFIX = 'of1'

/** Hidden per-team pull-credential row kind used as the revision source of truth. */
export const BUILD_REGISTRY_PULL_CREDENTIAL_KIND = 'build_registry_pull'

/**
 * Mirrors the plane team-id pattern (`apps/plane/src/admin/context.ts`). The
 * team id is the first repository path component, so it must also be a
 * valid lowercase OCI repository component.
 */
export const BUILD_REGISTRY_TEAM_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/

const DERIVATION_CONTEXT = 'openflare-build-registry/v1'
const MAX_REVISION = 1_000_000

export interface BuildRegistryPrincipal {
  purpose: BuildRegistryPurpose
  teamId: string
  revision: number
  username: string
}

export interface BuildRegistryCredential {
  username: string
  password: string
}

export function isBuildRegistryTeamId(value: unknown): value is string {
  return typeof value === 'string' && BUILD_REGISTRY_TEAM_ID_PATTERN.test(value)
}

function assertPurpose(purpose: BuildRegistryPurpose): void {
  if (!(BUILD_REGISTRY_PURPOSES as readonly string[]).includes(purpose)) {
    throw new Error(`build registry purpose must be one of ${BUILD_REGISTRY_PURPOSES.join(', ')}`)
  }
}

function assertRevision(revision: number): void {
  if (!Number.isSafeInteger(revision) || revision < 1 || revision > MAX_REVISION) {
    throw new Error(
      `build registry credential revision must be an integer between 1 and ${MAX_REVISION}`
    )
  }
}

/** The canonical username for one (purpose, team, revision) triple. */
export function buildRegistryUsername(
  purpose: BuildRegistryPurpose,
  teamId: string,
  revision: number
): string {
  assertPurpose(purpose)
  if (!isBuildRegistryTeamId(teamId)) throw new Error('build registry teamId is invalid')
  assertRevision(revision)
  return `${BUILD_REGISTRY_USERNAME_PREFIX}.${purpose}.${teamId}.${revision}`
}

/** Derive the password for one principal from the shared credential secret. */
export function deriveBuildRegistryPassword(
  secret: string,
  purpose: BuildRegistryPurpose,
  teamId: string,
  revision: number
): string {
  assertPurpose(purpose)
  if (!isBuildRegistryTeamId(teamId)) throw new Error('build registry teamId is invalid')
  assertRevision(revision)
  if (!secret) throw new Error('build registry credential secret is required')
  const message = [DERIVATION_CONTEXT, purpose, teamId, String(revision)].join('\0')
  return createHmac('sha256', secret).update(message, 'utf8').digest('base64url')
}

/** Mint the username/password pair the plane hands to a runner or a cell. */
export function buildRegistryCredential(
  secret: string,
  input: { purpose: BuildRegistryPurpose; teamId: string; revision: number }
): BuildRegistryCredential {
  return {
    username: buildRegistryUsername(input.purpose, input.teamId, input.revision),
    password: deriveBuildRegistryPassword(secret, input.purpose, input.teamId, input.revision),
  }
}

/** Parse a registry username into its principal, or null when malformed. */
export function parseBuildRegistryUsername(username: string): BuildRegistryPrincipal | null {
  const parts = username.split('.')
  if (parts.length !== 4) return null
  const [prefix, purpose, teamId, revisionText] = parts as [string, string, string, string]
  if (prefix !== BUILD_REGISTRY_USERNAME_PREFIX) return null
  if (!(BUILD_REGISTRY_PURPOSES as readonly string[]).includes(purpose)) return null
  if (!isBuildRegistryTeamId(teamId)) return null
  if (!/^[0-9]+$/.test(revisionText)) return null
  const revision = Number(revisionText)
  if (!Number.isSafeInteger(revision) || revision < 1 || revision > MAX_REVISION) return null
  // Reject non-canonical spellings (leading zeros) so one principal has
  // exactly one username.
  if (String(revision) !== revisionText) return null
  return {
    purpose: purpose as BuildRegistryPurpose,
    teamId,
    revision,
    username,
  }
}

/**
 * Verify a presented username/password pair against the shared secret in
 * constant time. Returns the principal on success, null on any mismatch;
 * malformed usernames and wrong passwords are indistinguishable to callers.
 */
export function verifyBuildRegistryPassword(
  secret: string,
  username: string,
  password: string
): BuildRegistryPrincipal | null {
  if (!secret || !password) return null
  const principal = parseBuildRegistryUsername(username)
  if (!principal) return null
  const expected = deriveBuildRegistryPassword(
    secret,
    principal.purpose,
    principal.teamId,
    principal.revision
  )
  const expectedBytes = Buffer.from(expected, 'utf8')
  const presentedBytes = Buffer.from(password, 'utf8')
  if (expectedBytes.length !== presentedBytes.length) return null
  if (!timingSafeEqual(expectedBytes, presentedBytes)) return null
  return principal
}

/** Actions one purpose may exercise inside its own team's repositories. */
export function buildRegistryActionsForPurpose(purpose: BuildRegistryPurpose): readonly string[] {
  return purpose === 'pull' ? ['pull'] : ['pull', 'push', 'delete']
}

/** Whether a principal's purpose may exercise `action` at all. */
export function buildRegistryPurposeAllowsAction(
  purpose: BuildRegistryPurpose,
  action: string
): boolean {
  return buildRegistryActionsForPurpose(purpose).includes(action)
}
