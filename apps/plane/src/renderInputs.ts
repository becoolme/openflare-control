/** FileRenderInputs payload for the reference plane (vars, secrets and provider-only PG credentials). */
import { createHash } from 'node:crypto'
import type { Pool } from 'pg'
import { hyperdriveCredentialRef } from 'openflare-control'
import type { SecretsCipher } from './secretsCipher.js'

export interface CellRenderInputs {
  fingerprint: string
  tenants: Record<
    string,
    {
      vars: Record<string, string>
      secrets: Record<string, string>
      pg?: Record<string, unknown>
    }
  >
}

function hyperdriveTcpOrigin(
  origin: string
): { host: string; port: number; database: string } | null {
  try {
    const url = new URL(origin)
    if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') return null
    if (!url.hostname || !url.pathname || url.pathname === '/') return null
    const database = decodeURIComponent(url.pathname.slice(1))
    if (!database) return null
    return { host: url.hostname, port: url.port ? Number(url.port) : 5432, database }
  } catch {
    return null
  }
}

export async function collectRenderInputs(
  pool: Pool,
  cellId: string,
  secrets: SecretsCipher
): Promise<CellRenderInputs> {
  const workers = await pool.query(
    `select w.id, w.team_id from plane_workers w
     where w.cluster_id=$1 and w.runtime='VRT' and w.active_version_id is not null`,
    [cellId]
  )
  const tenants: CellRenderInputs['tenants'] = {}
  const storeSecretsByTeam = new Map<string, Record<string, string>>()
  const storeRefsByTeam = new Map<string, Set<string>>()
  const hyperdriveRefsByTeam = new Map<string, Set<string>>()
  const pgRefsByTeam = new Map<string, Set<string>>()
  const activeBindings = await pool.query(
    `select w.team_id, v.row->'bindings' as bindings
       from plane_workers w
       join plane_versions v on v.worker_id=w.id and v.version_id=w.active_version_id
      where w.cluster_id=$1 and w.runtime='VRT'`,
    [cellId]
  )
  for (const row of activeBindings.rows as { team_id: string; bindings: unknown }[]) {
    if (!Array.isArray(row.bindings)) continue
    const refs = storeRefsByTeam.get(row.team_id) ?? new Set<string>()
    for (const binding of row.bindings as {
      type?: string
      storeId?: unknown
      secretName?: unknown
      resourceId?: unknown
    }[]) {
      if (
        binding.type === 'SECRETS_STORE' &&
        typeof binding.storeId === 'string' &&
        typeof binding.secretName === 'string'
      ) {
        refs.add(`${binding.storeId}:${binding.secretName}`)
      }
      if (
        binding.type === 'HYPERDRIVE' &&
        typeof binding.resourceId === 'string' &&
        binding.resourceId.startsWith('vrtdb:')
      ) {
        const targetId = binding.resourceId.slice('vrtdb:'.length)
        if (/^[a-z0-9]{26}$/.test(targetId)) {
          const hdRefs = hyperdriveRefsByTeam.get(row.team_id) ?? new Set<string>()
          hdRefs.add(targetId)
          hyperdriveRefsByTeam.set(row.team_id, hdRefs)
        }
      }
      if (
        binding.type === 'PG' &&
        typeof binding.resourceId === 'string' &&
        binding.resourceId.startsWith('vrtpg:')
      ) {
        const targetId = binding.resourceId.slice('vrtpg:'.length)
        if (/^[0-9a-f]{26}$/.test(targetId)) {
          const pgRefs = pgRefsByTeam.get(row.team_id) ?? new Set<string>()
          pgRefs.add(targetId)
          pgRefsByTeam.set(row.team_id, pgRefs)
        }
      }
    }
    storeRefsByTeam.set(row.team_id, refs)
  }
  for (const worker of workers.rows as { id: string; team_id: string }[]) {
    const tenant = (tenants[worker.team_id] ??= { vars: {}, secrets: {} })
    const vars = await pool.query('select key, value from plane_vars where worker_id=$1', [
      worker.id,
    ])
    for (const row of vars.rows as { key: string; value: string }[])
      tenant.vars[row.key] = row.value
    const secretRows = await pool.query('select key, value from plane_secrets where worker_id=$1', [
      worker.id,
    ])
    // Ship only the secrets-store values an active version actually binds —
    // the rest of the team's store rows must not leave the plane just because
    // a worker on the same team is deployed here.
    const boundRefs = storeRefsByTeam.get(worker.team_id)
    if (boundRefs && boundRefs.size > 0) {
      let storeSecrets = storeSecretsByTeam.get(worker.team_id)
      if (!storeSecrets) {
        storeSecrets = {}
        const storeRows = await pool.query(
          'select store_id, secret_name, value from plane_secrets_store where team_id=$1',
          [worker.team_id]
        )
        for (const row of storeRows.rows as {
          store_id: string
          secret_name: string
          value: string
        }[]) {
          storeSecrets[`secrets-store:${row.store_id}:${row.secret_name}`] = secrets.decrypt(
            row.value
          )
        }
        storeSecretsByTeam.set(worker.team_id, storeSecrets)
      }
      for (const ref of boundRefs) {
        const key = `secrets-store:${ref}`
        const value = storeSecrets[key]
        if (value !== undefined) tenant.secrets[key] = value
      }
    }
    for (const row of secretRows.rows as { key: string; value: string }[]) {
      const plaintext = secrets.decrypt(row.value)
      tenant.secrets[row.key] = plaintext
      // Upgrade a pre-encryption row on the first read instead of leaving it
      // in plaintext forever. The value guard makes concurrent readers
      // idempotent: only the first sealer rewrites the row.
      if (!secrets.isEncrypted(row.value)) {
        try {
          await pool.query(
            `update plane_secrets set value=$3
              where worker_id=$1 and key=$2 and value=$4`,
            [worker.id, row.key, secrets.encrypt(plaintext), row.value]
          )
        } catch (error) {
          // Rendering must not fail just because the best-effort re-seal
          // could not write; the secret is already available in memory.
          console.error(
            '[openflare-plane] failed to seal a legacy secret:',
            error instanceof Error ? error.message : 'unknown error'
          )
        }
      }
    }
  }
  if (hyperdriveRefsByTeam.size > 0) {
    const hdRows = await pool.query(
      `select hyperdrive_id, team_id, origin, credential_user, credential_password, credential_version
         from plane_hyperdrives where cluster_id=$1`,
      [cellId]
    )
    const byId = new Map(
      (
        hdRows.rows as {
          hyperdrive_id: string
          team_id: string
          origin: string
          credential_user: string | null
          credential_password: string | null
          credential_version: string | number
        }[]
      ).map((row) => [row.hyperdrive_id, row])
    )
    for (const [team, refs] of hyperdriveRefsByTeam) {
      const tenant = tenants[team]
      if (!tenant) continue
      for (const targetId of refs) {
        const row = byId.get(targetId)
        if (!row || row.team_id !== team || !row.credential_user || !row.credential_password)
          continue
        const tcpOrigin = hyperdriveTcpOrigin(row.origin)
        if (!tcpOrigin) continue
        tenant.pg ??= {}
        tenant.pg[hyperdriveCredentialRef('database', targetId)] = {
          token: '',
          endpoint: '',
          tenantSlug: team,
          credentialVersion: Number(row.credential_version),
          readOnly: false,
          tcp: {
            host: tcpOrigin.host,
            port: tcpOrigin.port,
            user: row.credential_user,
            password: secrets.decrypt(row.credential_password),
            database: tcpOrigin.database,
          },
        }
      }
    }
  }
  if (pgRefsByTeam.size > 0) {
    const pgRows = await pool.query(
      `select pg_id, team_id, endpoint, tenant_slug, read_only, credential_token, credential_version
         from plane_pg_tenants where cluster_id=$1`,
      [cellId]
    )
    const byId = new Map(
      (
        pgRows.rows as {
          pg_id: string
          team_id: string
          endpoint: string
          tenant_slug: string
          read_only: boolean
          credential_token: string | null
          credential_version: string | number
        }[]
      ).map((row) => [row.pg_id, row])
    )
    for (const [team, refs] of pgRefsByTeam) {
      const tenant = tenants[team]
      if (!tenant) continue
      for (const targetId of refs) {
        const row = byId.get(targetId)
        // Version creation validates ownership and credential presence; the
        // omission here is defense in depth for rows written before that
        // boundary existed, not a graceful degradation path.
        if (!row || row.team_id !== team || !row.credential_token) continue
        tenant.pg ??= {}
        tenant.pg[`vrtpgcred:${targetId}`] = {
          token: secrets.decrypt(row.credential_token),
          endpoint: row.endpoint,
          tenantSlug: row.tenant_slug,
          credentialVersion: Number(row.credential_version),
          readOnly: row.read_only,
        }
      }
    }
  }
  const fingerprint = createHash('sha256').update(JSON.stringify(tenants)).digest('hex')
  return { fingerprint, tenants }
}
