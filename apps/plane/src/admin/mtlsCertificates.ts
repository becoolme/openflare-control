/**
 * Team-scoped client certificates for outbound mTLS bindings.
 *
 * The certificate chain is public metadata; the private key is write-only,
 * sealed with the same row/column-bound cipher as other plane secrets and is
 * never selected by a management read. This first slice is the certificate
 * lifecycle. Binding injection and the egress runtime consume these rows in
 * the follow-up runtime integration.
 */
import { randomBytes } from 'node:crypto'
import type { Context, Hono } from 'hono'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import { OfControlError } from 'openflare-control'
import { auditHint, recordAudit } from '../audit.js'
import {
  MTLS_CERTIFICATE_MAX_CHAIN_BYTES,
  MTLS_CERTIFICATE_MAX_KEY_BYTES,
  MtlsCertificateValidationError,
  validateMtlsCertificateMaterial,
  type ValidatedMtlsCertificateMaterial,
} from '../mtlsCertificates.js'
import { publishCellInTransaction } from '../publish.js'
import { createPlaneCellTx } from '../planeCellTx.js'
import { secretContexts } from '../secretContexts.js'
import {
  type AdminDeps,
  parse,
  readJson,
  requireMasterToken,
  requireTeam,
  resourceId,
  rows,
  teamId,
  withAdvisoryLocks,
} from './context.js'

type Db = AdminDeps | PoolClient

export const MTLS_CERTIFICATES_PER_TEAM = 100

export const mtlsCertificateInput = z
  .object({
    name: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .regex(/^[\p{L}\p{N}\p{M} ._-]+$/u),
    certificatePem: z.string().min(1).max(MTLS_CERTIFICATE_MAX_CHAIN_BYTES),
    privateKeyPem: z.string().min(1).max(MTLS_CERTIFICATE_MAX_KEY_BYTES),
  })
  .strict()

const newCertificateId = () => randomBytes(13).toString('hex')
const lockKey = (team: string) => `mtls-certificates:${team}`

const asDate = (value: unknown): Date => (value instanceof Date ? value : new Date(String(value)))
const iso = (value: unknown): string => asDate(value).toISOString()

function validityStatus(notBefore: Date, notAfter: Date, now = new Date()) {
  if (now.getTime() < notBefore.getTime()) return 'not-yet-valid' as const
  if (now.getTime() >= notAfter.getTime()) return 'expired' as const
  return 'active' as const
}

function view(row: Record<string, unknown>) {
  const notBefore = asDate(row.not_before)
  const notAfter = asDate(row.not_after)
  return {
    certificateId: String(row.certificate_id),
    name: String(row.name),
    fingerprint: String(row.fingerprint),
    subject: String(row.subject),
    issuer: String(row.issuer),
    serialNumber: String(row.serial_number),
    chainCertificates: Number(row.chain_certificates),
    notBefore: notBefore.toISOString(),
    notAfter: notAfter.toISOString(),
    status: validityStatus(notBefore, notAfter),
    revision: Number(row.revision),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  }
}

function validatedOrControlError(body: z.output<typeof mtlsCertificateInput>) {
  try {
    return validateMtlsCertificateMaterial(body)
  } catch (error) {
    if (error instanceof MtlsCertificateValidationError) {
      throw new OfControlError(400, error.message, 'OF_MTLS_CERTIFICATE_INVALID')
    }
    throw error
  }
}

function auditDetails(
  name: string,
  material: ValidatedMtlsCertificateMaterial
): Record<string, unknown> {
  return {
    name,
    fingerprint: material.fingerprint,
    serialNumber: material.serialNumber,
    chainCertificates: material.chainCertificates,
    notBefore: material.notBefore.toISOString(),
    notAfter: material.notAfter.toISOString(),
  }
}

const metadataColumns = `certificate_id, name, fingerprint, subject, issuer, serial_number,
  chain_certificates, not_before, not_after, revision, created_at, updated_at`

async function withCertificateTransaction<T>(
  deps: AdminDeps,
  team: string,
  fn: (client: PoolClient) => Promise<T>
): Promise<T> {
  return withAdvisoryLocks(deps, [lockKey(team)], async (client) => {
    await client.query('begin')
    try {
      const result = await fn(client)
      await client.query('commit')
      return result
    } catch (error) {
      await client.query('rollback').catch(() => {})
      throw error
    }
  })
}

/** Cells whose serving versions reference the certificate, sorted for a
 * canonical lock order (two rotations for different teams can overlap on a
 * shared multi-tenant cell). Versions with status ACTIVE cover exactly the
 * serving set — the primary version plus every traffic-split member. */
async function cellsServingCertificate(
  client: PoolClient,
  team: string,
  certificateId: string
): Promise<string[]> {
  const found = await rows(
    client,
    `select distinct w.cluster_id as cell_id
       from plane_workers w
       join plane_versions v on v.worker_id=w.id and v.status='ACTIVE'
       cross join lateral jsonb_array_elements(
         case when jsonb_typeof(v.row->'bindings')='array'
           then v.row->'bindings' else '[]'::jsonb end
       ) b
      where w.team_id=$1 and w.runtime='OF'
        and b->>'type'='MTLS_CERTIFICATE' and b->>'resourceId'=$2
      order by 1`,
    [team, certificateId]
  )
  return found.map((row) => String(row.cell_id))
}

/** Republish every cell that serves the rotated certificate, inside the
 * rotation's own transaction. The signed binding embeds the certificate
 * row's revision as its rotation fence, so without a republication the
 * render-inputs payload (new revision) and the signed snapshot (old
 * revision) disagree and the provider fails the binding closed — a silent
 * outage. Rolling the publication back with the rotation is the only
 * all-or-nothing answer; a plane without signing cannot propagate anything
 * anyway, so the publish is skipped there exactly like the other
 * lifecycle auto-publishes. */
async function republishCertificateCells(
  deps: AdminDeps,
  client: PoolClient,
  team: string,
  certificateId: string
): Promise<void> {
  if (!deps.signing) return
  for (const cellId of await cellsServingCertificate(client, team, certificateId)) {
    await publishCellInTransaction(createPlaneCellTx(client, cellId), {
      cellId,
      signing: deps.signing,
      cause: 'MTLS_CERTIFICATE_ROTATION',
      requestTeamId: team,
    })
  }
}

export function registerMtlsCertificates(app: Hono, deps: AdminDeps): void {
  const base = '/api/v1/teams/:teamId/mtls-certificates'

  const loadCertificate = async (db: Db, team: string, certificateId: string) => {
    const [row] = resourceId.safeParse(certificateId).success
      ? await rows(
          db,
          `select ${metadataColumns} from plane_mtls_certificates
            where team_id=$1 and certificate_id=$2`,
          [team, certificateId]
        )
      : []
    if (!row) {
      throw new OfControlError(404, 'mTLS certificate not found', 'OF_MTLS_CERTIFICATE_NOT_FOUND')
    }
    return row
  }

  app.get(base, async (c) => {
    requireMasterToken(c, deps)
    const team = parse(teamId, c.req.param('teamId'))
    await requireTeam(deps, team)
    const certificates = await rows(
      deps,
      `select ${metadataColumns} from plane_mtls_certificates
        where team_id=$1 order by name, certificate_id`,
      [team]
    )
    return c.json({ data: { certificates: certificates.map(view) } })
  })

  app.get(`${base}/:certificateId`, async (c) => {
    requireMasterToken(c, deps)
    const team = parse(teamId, c.req.param('teamId'))
    await requireTeam(deps, team)
    return c.json({ data: view(await loadCertificate(deps, team, c.req.param('certificateId')!)) })
  })

  app.post(base, async (c: Context) => {
    requireMasterToken(c, deps)
    const team = parse(teamId, c.req.param('teamId'))
    await requireTeam(deps, team)
    const certificateId = newCertificateId()
    auditHint(c, {
      teamId: team,
      action: 'mtls_certificate.create',
      resourceKind: 'mtls_certificate',
      resourceId: certificateId,
    })
    const body = parse(mtlsCertificateInput, await readJson(c))
    const material = validatedOrControlError(body)
    const details = auditDetails(body.name, material)
    auditHint(c, { details })
    const row = await withCertificateTransaction(deps, team, async (client) => {
      const existing = await rows(
        client,
        `select name, fingerprint from plane_mtls_certificates where team_id=$1`,
        [team]
      )
      if (existing.length >= MTLS_CERTIFICATES_PER_TEAM) {
        throw new OfControlError(
          409,
          `Team may store at most ${MTLS_CERTIFICATES_PER_TEAM} mTLS certificates`,
          'OF_MTLS_CERTIFICATE_QUOTA_EXCEEDED'
        )
      }
      if (existing.some((certificate) => certificate.name === body.name)) {
        throw new OfControlError(
          409,
          `mTLS certificate '${body.name}' already exists`,
          'OF_MTLS_CERTIFICATE_EXISTS'
        )
      }
      if (existing.some((certificate) => certificate.fingerprint === material.fingerprint)) {
        throw new OfControlError(
          409,
          'This certificate material is already uploaded in the team',
          'OF_MTLS_CERTIFICATE_EXISTS'
        )
      }
      const [created] = await rows(
        client,
        `insert into plane_mtls_certificates
           (certificate_id, team_id, name, fingerprint, subject, issuer, serial_number,
            certificate_pem, private_key_enc, chain_certificates, not_before, not_after)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
         returning ${metadataColumns}`,
        [
          certificateId,
          team,
          body.name,
          material.fingerprint,
          material.subject,
          material.issuer,
          material.serialNumber,
          material.certificatePem,
          deps.secrets.encrypt(
            material.privateKeyPem,
            secretContexts.mtlsCertificatePrivateKey(certificateId)
          ),
          material.chainCertificates,
          material.notBefore,
          material.notAfter,
        ]
      )
      await recordAudit(
        c,
        {
          teamId: team,
          action: 'mtls_certificate.create',
          resourceKind: 'mtls_certificate',
          resourceId: certificateId,
          details,
        },
        client
      )
      return created!
    })
    return c.json({ data: view(row) }, 201)
  })

  app.put(`${base}/:certificateId`, async (c: Context) => {
    requireMasterToken(c, deps)
    const team = parse(teamId, c.req.param('teamId'))
    await requireTeam(deps, team)
    const certificateId = parse(resourceId, c.req.param('certificateId'))
    auditHint(c, {
      teamId: team,
      action: 'mtls_certificate.rotate',
      resourceKind: 'mtls_certificate',
      resourceId: certificateId,
    })
    const body = parse(mtlsCertificateInput, await readJson(c))
    const material = validatedOrControlError(body)
    const details = auditDetails(body.name, material)
    auditHint(c, { details })
    const row = await withCertificateTransaction(deps, team, async (client) => {
      const existing = await loadCertificate(client, team, certificateId)
      const [conflict] = await rows(
        client,
        `select 1 from plane_mtls_certificates
          where team_id=$1 and certificate_id<>$2 and (name=$3 or fingerprint=$4) limit 1`,
        [team, certificateId, body.name, material.fingerprint]
      )
      if (conflict) {
        throw new OfControlError(
          409,
          'Another mTLS certificate in the team already uses this name or material',
          'OF_MTLS_CERTIFICATE_EXISTS'
        )
      }
      const [updated] = await rows(
        client,
        `update plane_mtls_certificates set
           name=$3, fingerprint=$4, subject=$5, issuer=$6, serial_number=$7,
           certificate_pem=$8, private_key_enc=$9, chain_certificates=$10,
           not_before=$11, not_after=$12, revision=revision+1, updated_at=now()
         where team_id=$1 and certificate_id=$2
         returning ${metadataColumns}`,
        [
          team,
          certificateId,
          body.name,
          material.fingerprint,
          material.subject,
          material.issuer,
          material.serialNumber,
          material.certificatePem,
          deps.secrets.encrypt(
            material.privateKeyPem,
            secretContexts.mtlsCertificatePrivateKey(certificateId)
          ),
          material.chainCertificates,
          material.notBefore,
          material.notAfter,
        ]
      )
      if (!updated) {
        // loadCertificate already proved existence inside the same team lock;
        // this is only a defence against external writers bypassing it.
        throw new OfControlError(404, 'mTLS certificate not found', 'OF_MTLS_CERTIFICATE_NOT_FOUND')
      }
      await recordAudit(
        c,
        {
          teamId: team,
          action: 'mtls_certificate.rotate',
          resourceKind: 'mtls_certificate',
          resourceId: certificateId,
          details: {
            ...details,
            previousFingerprint: String(existing.fingerprint),
            revision: Number(existing.revision) + 1,
          },
        },
        client
      )
      await republishCertificateCells(deps, client, team, certificateId)
      return updated
    })
    return c.json({ data: view(row) })
  })

  app.delete(`${base}/:certificateId`, async (c: Context) => {
    requireMasterToken(c, deps)
    const team = parse(teamId, c.req.param('teamId'))
    await requireTeam(deps, team)
    const certificateId = parse(resourceId, c.req.param('certificateId'))
    auditHint(c, {
      teamId: team,
      action: 'mtls_certificate.delete',
      resourceKind: 'mtls_certificate',
      resourceId: certificateId,
    })
    await withCertificateTransaction(deps, team, async (client) => {
      // A serving version's signed binding fences on this certificate's
      // revision; deleting the row underneath it would strand the reference
      // and fail every later publication of the cell. Versions with status
      // ACTIVE cover exactly the serving set (primary + traffic-split
      // members); an inactive version is no obstacle because activation
      // revalidates the target and fails closed instead.
      const [referenced] = await rows(
        client,
        `select w.id as worker_id
           from plane_workers w
           join plane_versions v on v.worker_id=w.id and v.status='ACTIVE'
           cross join lateral jsonb_array_elements(
             case when jsonb_typeof(v.row->'bindings')='array'
               then v.row->'bindings' else '[]'::jsonb end
           ) b
          where w.team_id=$1 and w.runtime='OF'
            and b->>'type'='MTLS_CERTIFICATE' and b->>'resourceId'=$2
          limit 1`,
        [team, certificateId]
      )
      if (referenced) {
        throw new OfControlError(
          409,
          `mTLS certificate is referenced by an active version of worker ${String(referenced.worker_id)}`,
          'OF_MTLS_CERTIFICATE_IN_USE'
        )
      }
      const deleted = await client.query(
        `delete from plane_mtls_certificates
          where team_id=$1 and certificate_id=$2
         returning name, fingerprint`,
        [team, certificateId]
      )
      if (deleted.rowCount === 0) {
        throw new OfControlError(404, 'mTLS certificate not found', 'OF_MTLS_CERTIFICATE_NOT_FOUND')
      }
      await recordAudit(
        c,
        {
          teamId: team,
          action: 'mtls_certificate.delete',
          resourceKind: 'mtls_certificate',
          resourceId: certificateId,
          details: {
            name: String(deleted.rows[0]?.name ?? ''),
            fingerprint: String(deleted.rows[0]?.fingerprint ?? ''),
          },
        },
        client
      )
    })
    return c.json({ data: { deleted: true } })
  })
}
