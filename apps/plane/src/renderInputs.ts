/** FileRenderInputs payload for the reference plane (vars, secrets and provider-only PG credentials). */
import { createHash } from 'node:crypto'
import { workerEnvRef } from './workerEnvRefs.js'
import type { Pool } from 'pg'
import { hyperdriveCredentialRef } from 'openflare-control'
import type { SecretsCipher } from './secretsCipher.js'
import { parseTcpOrigin, type HyperdriveTcpOrigin } from './hyperdriveOrigin.js'
import {
  CONTAINER_MIGRATION_SOURCE_SHADOW_STATES,
  CONTAINER_MIGRATION_TARGET_REGISTRY_STATES,
  CONTAINER_MIGRATION_TARGET_SHADOW_STATES,
} from './containerMigrationShadow.js'
import { decryptEnvSnapshot } from './containerRollbackState.js'
import { secretContexts } from './secretContexts.js'

/** One entry of the cell-global `containerRegistry` map, keyed by the
 * team credential's `credentialRef`. */
export interface ContainerRegistryInput {
  schema: 'of-container-registry-credential/v1'
  tenantId: string
  registry: string
  username: string
  password: string
  repositoryPrefix: string
  credentialRevision: number
}

export interface CellRenderInputs {
  fingerprint: string
  /** Present only when a container on the cell names a registry credential,
   * so cells and fingerprints without private images are unchanged. */
  containerRegistry?: Record<string, ContainerRegistryInput>
  tenants: Record<
    string,
    {
      vars: Record<string, string>
      secrets: Record<string, string>
      pg?: Record<string, unknown>
      /** mTLS client-certificate payloads keyed by certificate id, present
       * only while a serving version of the team references one. The
       * private key exists exclusively in this trusted-side channel — never
       * in signed desired state, API reads or audit records. */
      mtls?: Record<string, { revision: number; certificatePem: string; privateKeyPem: string }>
    }
  >
}

// Rows reach render only after passing the creation-time validation that
// shares this parser, so a parse failure here is defense in depth for rows
// written before the boundary existed — not a degradation path. Omitting
// the credential fails the binding closed rather than silently rendering a
// weaker TLS posture than the origin asks for.
function hyperdriveTcpOrigin(origin: string): HyperdriveTcpOrigin | null {
  const parsed = parseTcpOrigin(origin)
  return parsed.ok ? parsed.parts : null
}

export async function collectRenderInputs(
  pool: Pool,
  cellId: string,
  secrets: SecretsCipher
): Promise<CellRenderInputs> {
  // A LOST cell receives an empty desired-state document, so it must also
  // stop receiving the decrypted secret inputs for workloads that document
  // has torn down. Reactivating the cell dirties the render-input watermark
  // and this same projection becomes available again.
  const cellState = await pool.query<{ status: string }>(
    'select status from plane_cells where cluster_id=$1',
    [cellId]
  )
  if (cellState.rows[0]?.status === 'LOST') {
    const tenants: CellRenderInputs['tenants'] = Object.create(null)
    return {
      fingerprint: createHash('sha256').update(JSON.stringify(tenants)).digest('hex'),
      tenants,
    }
  }
  const workers = await pool.query(
    `select w.id, w.team_id from plane_workers w
     where (
             w.cluster_id=$1 or exists (
               select 1 from plane_worker_moves m
                where m.worker_id=w.id and m.target_cell_id=$1
                  and m.state in ('PENDING','TARGET_APPLIED')
             )
           )
       and w.runtime='OF' and w.status='ACTIVE' and w.active_version_id is not null
     order by w.team_id,w.id`,
    [cellId]
  )
  const tenants: CellRenderInputs['tenants'] = Object.create(null)
  const hyperdriveRefsByTeam = new Map<string, Set<string>>()
  const pgRefsByTeam = new Map<string, Set<string>>()
  const mtlsRefsByTeam = new Map<string, Set<string>>()
  const activeBindings = await pool.query(
    `select w.team_id, v.row->'bindings' as bindings
       from plane_workers w
       join plane_versions v on v.worker_id=w.id and v.version_id=w.active_version_id
      where (
             w.cluster_id=$1 or exists (
               select 1 from plane_worker_moves m
                where m.worker_id=w.id and m.target_cell_id=$1
                  and m.state in ('PENDING','TARGET_APPLIED')
             )
           ) and w.runtime='OF'`,
    [cellId]
  )
  for (const row of activeBindings.rows as { team_id: string; bindings: unknown }[]) {
    if (!Array.isArray(row.bindings)) continue
    for (const binding of row.bindings as {
      type?: string
      resourceId?: unknown
    }[]) {
      if (
        binding.type === 'HYPERDRIVE' &&
        typeof binding.resourceId === 'string' &&
        binding.resourceId.startsWith('ofdb:')
      ) {
        const targetId = binding.resourceId.slice('ofdb:'.length)
        if (/^[a-z0-9]{26}$/.test(targetId)) {
          const hdRefs = hyperdriveRefsByTeam.get(row.team_id) ?? new Set<string>()
          hdRefs.add(targetId)
          hyperdriveRefsByTeam.set(row.team_id, hdRefs)
        }
      }
      if (
        binding.type === 'PG' &&
        typeof binding.resourceId === 'string' &&
        binding.resourceId.startsWith('ofpg:')
      ) {
        const targetId = binding.resourceId.slice('ofpg:'.length)
        if (/^[0-9a-f]{26}$/.test(targetId)) {
          const pgRefs = pgRefsByTeam.get(row.team_id) ?? new Set<string>()
          pgRefs.add(targetId)
          pgRefsByTeam.set(row.team_id, pgRefs)
        }
      }
      if (
        binding.type === 'MTLS_CERTIFICATE' &&
        typeof binding.resourceId === 'string' &&
        /^[a-z0-9]{26}$/.test(binding.resourceId)
      ) {
        const mtlsRefs = mtlsRefsByTeam.get(row.team_id) ?? new Set<string>()
        mtlsRefs.add(binding.resourceId)
        mtlsRefsByTeam.set(row.team_id, mtlsRefs)
      }
    }
  }
  type WorkerEnvironmentRow = { worker_id: string; key: string; value: string }
  const workerRows = workers.rows as { id: string; team_id: string }[]
  const workerIds = workerRows.map((worker) => worker.id)
  const varsByWorker = new Map<string, WorkerEnvironmentRow[]>()
  const secretsByWorker = new Map<string, WorkerEnvironmentRow[]>()
  if (workerIds.length > 0) {
    const vars = await pool.query(
      `select worker_id, key, value from plane_vars
        where worker_id = any($1::text[]) order by worker_id, key`,
      [workerIds]
    )
    for (const row of vars.rows as WorkerEnvironmentRow[]) {
      const rows = varsByWorker.get(row.worker_id) ?? []
      rows.push(row)
      varsByWorker.set(row.worker_id, rows)
    }
    const secretRows = await pool.query(
      `select worker_id, key, value from plane_secrets
        where worker_id = any($1::text[]) order by worker_id, key`,
      [workerIds]
    )
    for (const row of secretRows.rows as WorkerEnvironmentRow[]) {
      const rows = secretsByWorker.get(row.worker_id) ?? []
      rows.push(row)
      secretsByWorker.set(row.worker_id, rows)
    }
  }
  for (const worker of workerRows) {
    const tenant = (tenants[worker.team_id] ??= {
      vars: Object.create(null),
      secrets: Object.create(null),
    })
    for (const row of varsByWorker.get(worker.id) ?? [])
      tenant.vars[workerEnvRef(worker.id, row.key)] = row.value
    for (const row of secretsByWorker.get(worker.id) ?? []) {
      tenant.secrets[workerEnvRef(worker.id, row.key)] = secrets.decrypt(
        row.value,
        secretContexts.workerSecret(worker.id, row.key)
      )
    }
  }
  // Standalone container secrets: the runner reads them from the tenant map
  // under `ctrsec:<containerId>:<NAME>` (the secretRef signed into env).
  const containerSecrets = await pool.query(
    // Restricted to the serving projection (matching planeCellStandalone):
    // a container outside it — provisioning, suspended, or one whose active
    // deployment is gone — is not served by this cell, so its decrypted
    // secrets must not be distributed to the cell either.
    `select c.team_id, s.container_id, s.key, s.value
       from plane_container_secrets s
       join plane_containers c using (container_id)
       join plane_container_deployments d on d.deployment_id = c.active_deployment_id
      where c.cluster_id=$1 and c.deleted_at is null
        and c.status in ('ACTIVE','STOPPED') and d.status='ACTIVE' and d.spec is not null
      order by c.team_id, s.container_id, s.key`,
    [cellId]
  )
  for (const row of containerSecrets.rows as {
    team_id: string
    container_id: string
    key: string
    value: string
  }[]) {
    const tenant = (tenants[row.team_id] ??= {
      vars: Object.create(null),
      secrets: Object.create(null),
    })
    tenant.secrets[`ctrsec:${row.container_id}:${row.key}`] = secrets.decrypt(
      row.value,
      secretContexts.containerSecret(row.container_id, row.key)
    )
  }
  // Only shadows the desired-state projection still renders (active or
  // migration-stopped, undeleted containers) receive values, matching
  // planeCellStandalone. Migration shadows never read mutable secret rows:
  // both the runnable target shadow and the retained stopped source shadow
  // use only the migration's sealed frozen env snapshot. Rolling back,
  // finishing the target shadow or projecting expired source-retention
  // cleanup removes that future distribution scope. Key references
  // deliberately remain the stable `ctrsec:<container>:<KEY>` form signed
  // into the shadow's desired state.
  const migrationSecrets = await pool.query(
    `select mig.team_id, mig.container_id, snap.snapshot_id, snap.ciphertext
       from plane_container_migrations mig
       join plane_containers c on c.container_id=mig.container_id
       left join plane_container_env_snapshots snap on snap.snapshot_id=mig.env_snapshot_id
      where c.cluster_id <> $1 and c.deleted_at is null and c.status in ('ACTIVE','STOPPED')
        and (
          (mig.target_cell_id=$1 and mig.state = any($2::text[]))
          or (
            mig.source_cell_id=$1 and mig.state = any($3::text[])
            and mig.source_cleanup_state='retained'
            and (
              mig.source_retain_until is not null
              or (mig.origin_kind='lost-cell-restore' and mig.source_retain_until is null)
            )
          )
        )
      order by mig.team_id, mig.container_id`,
    [
      cellId,
      [...CONTAINER_MIGRATION_TARGET_SHADOW_STATES],
      [...CONTAINER_MIGRATION_SOURCE_SHADOW_STATES],
    ]
  )
  for (const row of migrationSecrets.rows as {
    team_id: string
    container_id: string
    snapshot_id: string | null
    ciphertext: string | null
  }[]) {
    if (
      typeof row.snapshot_id !== 'string' ||
      typeof row.ciphertext !== 'string' ||
      row.ciphertext.length === 0
    )
      throw new Error('migration shadow is missing its sealed environment snapshot')
    const snapshot = decryptEnvSnapshot(secrets, row.ciphertext, row.snapshot_id)
    const tenant = (tenants[row.team_id] ??= {
      vars: Object.create(null),
      secrets: Object.create(null),
    })
    for (const secret of snapshot.secrets)
      tenant.secrets[`ctrsec:${row.container_id}:${secret.name}`] = secret.value
  }
  // Bridge generations signed by older planes. A bare key is safe only if
  // every retained serving generation that uses it names the same Worker.
  const legacy = await pool.query<{
    team: string
    worker: string
    kind: 'var' | 'secret'
    ref: string
  }>(
    `with applied as (
         select max(revision) as revision from plane_publications where cell_id=$1 and ack_status='APPLIED'
       ), readers as (
         select t->>'tenantId' as team,w->>'workerId' as worker,b->>'type' as kind,
           case b->>'type' when 'var' then b->>'varRef' else b->>'secretRef' end as ref
         from plane_publications p, jsonb_array_elements(p.envelope->'payload'->'tenants') t,
           jsonb_array_elements(t->'workers') w, jsonb_array_elements(w->'bindings') b, applied
         where p.cell_id=$1 and not p.scoped_worker_env and p.revision>=coalesce(applied.revision,0)
           and p.ack_status not in ('REJECTED','EXPIRED') and b->>'type' in ('var','secret')
       ) select team,min(worker) as worker,kind,ref from readers
         group by team,kind,ref having count(distinct worker)=1 order by team,kind,ref`,
    [cellId]
  )
  for (const row of legacy.rows) {
    // Legacy catalog keys use the env-name grammar. Never alias a scoped or
    // provider-owned reference into another Worker's namespace.
    if (!/^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/.test(row.ref)) continue
    const values = tenants[row.team]?.[row.kind === 'var' ? 'vars' : 'secrets']
    const key = workerEnvRef(row.worker, row.ref)
    if (values && Object.hasOwn(values, key)) values[row.ref] = values[key]!
  }
  // Select the referenced coordinates before loading ciphertext. Unbound,
  // paused and other-cell secrets never need decryption for this render.
  const sharedSecrets = await pool.query<{
    team_id: string
    store_id: string
    secret_name: string
    value: string
  }>(
    `select s.team_id,s.store_id,s.secret_name,s.value
       from (
         select distinct w.team_id, b->>'storeId' as store_id, b->>'secretName' as secret_name
         from plane_workers w join plane_versions v on v.worker_id=w.id and v.version_id=w.active_version_id
         cross join lateral jsonb_array_elements(case when jsonb_typeof(v.row->'bindings')='array'
           then v.row->'bindings' else '[]'::jsonb end) b
         where (
             w.cluster_id=$1 or exists (
               select 1 from plane_worker_moves m
                where m.worker_id=w.id and m.target_cell_id=$1
                  and m.state in ('PENDING','TARGET_APPLIED')
             )
           ) and w.runtime='OF' and w.status='ACTIVE' and b->>'type'='SECRETS_STORE'
       ) refs join plane_secrets_store s using (team_id,store_id,secret_name) order by s.team_id,s.store_id,s.secret_name`,
    [cellId]
  )
  for (const row of sharedSecrets.rows) {
    const tenant = tenants[row.team_id]
    if (tenant)
      tenant.secrets[`secrets-store:${row.store_id}:${row.secret_name}`] = secrets.decrypt(
        row.value,
        secretContexts.secretsStoreValue(row.team_id, row.store_id, row.secret_name)
      )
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
            password: secrets.decrypt(
              row.credential_password,
              secretContexts.hyperdriveCredentialPassword(row.hyperdrive_id)
            ),
            database: tcpOrigin.database,
            // libpq connection parameters thread verbatim — never silently
            // reinterpreted. Absent when the origin carries none, which the
            // runtime reads as its default posture (prefer).
            ...(tcpOrigin.sslmode !== undefined ? { sslmode: tcpOrigin.sslmode } : {}),
            ...(tcpOrigin.sslrootcert !== undefined ? { sslrootcert: tcpOrigin.sslrootcert } : {}),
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
        tenant.pg[`ofpgcred:${targetId}`] = {
          token: secrets.decrypt(
            row.credential_token,
            secretContexts.pgTenantCredentialToken(row.pg_id)
          ),
          endpoint: row.endpoint,
          tenantSlug: row.tenant_slug,
          credentialVersion: Number(row.credential_version),
          readOnly: row.read_only,
        }
      }
    }
  }
  // mTLS certificate payloads for the certs a serving version references.
  // Certificates are team-scoped (no cluster column): the scan above already
  // restricted references to versions serving on THIS cell, and the team
  // equality join means a binding can never receive another team's key —
  // whatever id string it carries. Admission validates existence, so an
  // omitted row is defense in depth for rows written before that boundary
  // (or a deletion that bypassed the reference refusal); the provider fails
  // the binding closed on the absent credential either way.
  if (mtlsRefsByTeam.size > 0) {
    const certRows = await pool.query(
      `select certificate_id, team_id, revision, certificate_pem, private_key_enc
         from plane_mtls_certificates
        where team_id = any($1::text[])`,
      [[...mtlsRefsByTeam.keys()]]
    )
    const byId = new Map(
      (
        certRows.rows as {
          certificate_id: string
          team_id: string
          revision: string | number
          certificate_pem: string
          private_key_enc: string
        }[]
      ).map((row) => [`${row.team_id}\u0000${row.certificate_id}`, row])
    )
    for (const [team, refs] of mtlsRefsByTeam) {
      const tenant = tenants[team]
      if (!tenant) continue
      for (const certificateId of refs) {
        const row = byId.get(`${team}\u0000${certificateId}`)
        if (!row) continue
        tenant.mtls ??= {}
        tenant.mtls[certificateId] = {
          revision: Number(row.revision),
          certificatePem: row.certificate_pem,
          privateKeyPem: secrets.decrypt(
            row.private_key_enc,
            secretContexts.mtlsCertificatePrivateKey(row.certificate_id)
          ),
        }
      }
    }
  }
  // Registry credentials named by a container on this cell — standalone
  // containers' active deployment or a worker's active version. The join on
  // team_id means a container can only ever pull with its own team's
  // credential, whatever ref string it carries.
  const registryRows = await pool.query<{
    credential_ref: string
    team_id: string
    registry: string
    username: string
    password: string
    repository_prefix: string
    revision: string | number
  }>(
    `with refs as (
       select c.team_id, d.spec->>'imageCredentialRef' as ref
         from plane_containers c join plane_container_deployments d
           on d.deployment_id=c.active_deployment_id
        where c.cluster_id=$1 and c.deleted_at is null
          and d.status='ACTIVE' and d.spec is not null
       union
       select w.team_id, ctr->>'imageCredentialRef'
         from plane_workers w join plane_versions v
           on v.worker_id=w.id and v.version_id=w.active_version_id
         cross join lateral jsonb_array_elements(case when jsonb_typeof(v.row->'containers')='array'
           then v.row->'containers' else '[]'::jsonb end) ctr
        where (
             w.cluster_id=$1 or exists (
               select 1 from plane_worker_moves m
                where m.worker_id=w.id and m.target_cell_id=$1
                  and m.state in ('PENDING','TARGET_APPLIED')
             )
           ) and w.runtime='OF'
       union
       select w.team_id, ni->>'credentialRef'
         from plane_workers w join plane_versions v
           on v.worker_id=w.id and v.version_id=w.active_version_id
         cross join lateral jsonb_array_elements(case when jsonb_typeof(v.row->'containers')='array'
           then v.row->'containers' else '[]'::jsonb end) ctr
         cross join lateral jsonb_array_elements(case when jsonb_typeof(ctr->'namedImages')='array'
           then ctr->'namedImages' else '[]'::jsonb end) ni
        where (
             w.cluster_id=$1 or exists (
               select 1 from plane_worker_moves m
                where m.worker_id=w.id and m.target_cell_id=$1
                  and m.state in ('PENDING','TARGET_APPLIED')
             )
           ) and w.runtime='OF'
       union
       select mig.team_id, d.spec->>'imageCredentialRef'
         from plane_container_migrations mig
         join plane_containers c on c.container_id=mig.container_id
         join plane_container_deployments d
           on d.deployment_id=mig.deployment_id and d.container_id=mig.container_id
        where c.cluster_id <> $1 and c.deleted_at is null and c.status in ('ACTIVE','STOPPED')
          and (
            (mig.target_cell_id=$1 and mig.state = any($2::text[]))
            or (
              mig.source_cell_id=$1 and mig.state = any($3::text[])
              and mig.source_cleanup_state='retained'
              and (
                mig.source_retain_until is not null
                or (mig.origin_kind='lost-cell-restore' and mig.source_retain_until is null)
              )
            )
          )
     )
     select distinct r.credential_ref, r.team_id, r.registry, r.username, r.password,
            r.repository_prefix, r.revision
       from refs join plane_registry_credentials r
         on r.credential_ref=refs.ref and r.team_id=refs.team_id
      order by r.credential_ref`,
    [
      cellId,
      [...CONTAINER_MIGRATION_TARGET_REGISTRY_STATES],
      [...CONTAINER_MIGRATION_SOURCE_SHADOW_STATES],
    ]
  )
  const containerRegistry: Record<string, ContainerRegistryInput> = Object.create(null)
  for (const row of registryRows.rows)
    containerRegistry[row.credential_ref] = {
      schema: 'of-container-registry-credential/v1',
      tenantId: row.team_id,
      registry: row.registry,
      username: row.username,
      password: secrets.decrypt(
        row.password,
        secretContexts.registryCredentialPassword(row.credential_ref)
      ),
      repositoryPrefix: row.repository_prefix,
      credentialRevision: Number(row.revision),
    }
  const hasRegistry = Object.keys(containerRegistry).length > 0
  const fingerprint = createHash('sha256')
    .update(JSON.stringify(hasRegistry ? { tenants, containerRegistry } : tenants))
    .digest('hex')
  return hasRegistry ? { fingerprint, containerRegistry, tenants } : { fingerprint, tenants }
}
