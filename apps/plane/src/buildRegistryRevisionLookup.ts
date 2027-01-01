/**
 * Shared current-revision lookup contract for the build-registry shim.
 *
 * Password verification is stateless, but revocation is not: the hidden
 * credential row in the plane database is the authoritative current revision
 * for one team. The plane exposes that one value through a narrow internal
 * endpoint and the shim queries it on every credential verification. A team
 * without a row is at the first revision because its first build claim is
 * allowed before completion creates the hidden row.
 */
import { createHmac, timingSafeEqual } from 'node:crypto'
import type { Pool } from 'pg'
import { BUILD_REGISTRY_PULL_CREDENTIAL_KIND } from './buildRegistryCredentials.js'
import { readBoundedResponseJson } from './httpResponse.js'

export type BuildRegistryCurrentRevisionLookup = (teamId: string) => Promise<number>

const FIRST_REVISION = 1
const ACCESS_TOKEN_CONTEXT = 'openflare-build-registry-revision-lookup/v1'
const RESPONSE_MAX_BYTES = 4 * 1024
const DEFAULT_TIMEOUT_MS = 2_000

/** Access token for the plane's narrow revision endpoint, derived rather than transmitted. */
export function buildRegistryRevisionAccessToken(credentialSecret: string): string {
  return createHmac('sha256', credentialSecret)
    .update(ACCESS_TOKEN_CONTEXT, 'utf8')
    .digest('base64url')
}

/** Constant-time check for a presented revision-endpoint token. */
export function verifyBuildRegistryRevisionAccessToken(
  credentialSecret: string,
  presented: string
): boolean {
  const expected = Buffer.from(buildRegistryRevisionAccessToken(credentialSecret), 'utf8')
  const got = Buffer.from(presented, 'utf8')
  return expected.length === got.length && timingSafeEqual(expected, got)
}

/** Read one team's current revision from Postgres; a missing hidden row means revision 1. */
export async function readBuildRegistryCurrentRevision(
  pool: Pick<Pool, 'query'>,
  teamId: string
): Promise<number> {
  const { rows } = await pool.query<{ revision: string | number }>(
    `select revision
       from plane_registry_credentials
      where team_id=$1 and kind=$2`,
    [teamId, BUILD_REGISTRY_PULL_CREDENTIAL_KIND]
  )
  const row = rows[0]
  if (!row) return FIRST_REVISION
  const revision = Number(row.revision)
  if (!Number.isSafeInteger(revision) || revision < FIRST_REVISION) {
    throw new Error('build registry credential revision row is invalid')
  }
  return revision
}

/**
 * Query the plane's internal revision endpoint. Lookup failures deliberately
 * propagate: the shim must fail closed rather than guess whether a rotation
 * has happened.
 */
export function createHttpBuildRegistryCurrentRevisionLookup(input: {
  planeUrl: string
  credentialSecret: string
  timeoutMs?: number
  fetch?: typeof fetch
}): BuildRegistryCurrentRevisionLookup {
  const base = input.planeUrl.replace(/\/+$/, '')
  const token = buildRegistryRevisionAccessToken(input.credentialSecret)
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const fetcher = input.fetch ?? fetch
  return async (teamId) => {
    const response = await fetcher(
      `${base}/api/internal/build-registry/credential-revisions/${encodeURIComponent(teamId)}`,
      {
        headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
        // The plane answers this endpoint directly; a redirect is either a
        // misconfiguration or an attempt to move the bearer token, so fail
        // closed instead of following it.
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      }
    )
    if (!response.ok) {
      throw new Error(`build registry revision lookup failed with status ${response.status}`)
    }
    const body = (await readBoundedResponseJson(
      response,
      RESPONSE_MAX_BYTES,
      'build registry revision lookup response'
    )) as { data?: { teamId?: unknown; revision?: unknown } }
    if (
      body.data?.teamId !== teamId ||
      typeof body.data.revision !== 'number' ||
      !Number.isSafeInteger(body.data.revision) ||
      body.data.revision < FIRST_REVISION
    ) {
      throw new Error('build registry revision lookup returned an invalid revision')
    }
    return body.data.revision
  }
}
