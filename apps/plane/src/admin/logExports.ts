import { randomBytes } from 'node:crypto'
import type { Context, Hono } from 'hono'
import { z } from 'zod'
import { OfControlError } from 'openflare-control'
import { auditHint } from '../audit.js'
import {
  iso,
  parse,
  readJson,
  requireTeam,
  rows,
  teamId as teamIdSchema,
  workerId,
  withAdvisoryLocks,
  type AdminDeps,
  type Row,
} from './context.js'
import { secretContexts } from '../secretContexts.js'
import { generateWebhookSecret } from '../notifications/webhook.js'
import {
  createLogExportInput,
  MAX_LOG_EXPORTS_PER_TEAM,
  parseStoredLogExportDestination,
  patchLogExportInput,
  publicLogExportDestination,
  validateLogExportDestination,
  type StoredLogExportDestination,
} from '../logExport/config.js'

const exportIdSchema = z.string().regex(/^[a-z0-9]{26}$/)
const lockKey = (team: string) => `log-exports:${team}`

function decryptDestination(deps: AdminDeps, row: Row): StoredLogExportDestination {
  return parseStoredLogExportDestination(
    deps.secrets.decrypt(
      String(row.destination_sealed),
      secretContexts.logExportDestination(String(row.export_id))
    )
  )
}

function workerNameOf(row: Row): string | null {
  if (row.worker_id == null) return null
  const id = String(row.worker_id)
  return id.slice(String(row.team_id).length + 1)
}

function mapExport(deps: AdminDeps, row: Row) {
  const destination = decryptDestination(deps, row)
  const cursorTsMs = row.cursor_ts_ms == null ? null : Number(row.cursor_ts_ms)
  return {
    exportId: String(row.export_id),
    teamId: String(row.team_id),
    workerId: row.worker_id == null ? null : String(row.worker_id),
    workerName: workerNameOf(row),
    name: String(row.name),
    enabled: row.enabled === true,
    destination: publicLogExportDestination(destination),
    format: String(row.format),
    batchIntervalMs: Number(row.batch_interval_ms),
    batchSize: Number(row.batch_size),
    startAtMs: Number(row.start_ts_ms),
    cursor: row.cursor == null ? null : String(row.cursor),
    cursorTsMs,
    nextAttemptAt: iso(row.next_attempt_at),
    leaseExpiresAt: iso(row.lease_expires_at),
    consecutiveFailures: Number(row.consecutive_failures ?? 0),
    lastError: row.last_error == null ? null : String(row.last_error),
    lastErrorAt: iso(row.last_error_at),
    lastSuccessAt: iso(row.last_success_at),
    lastDeliveryId: row.last_delivery_id == null ? null : String(row.last_delivery_id),
    lastBatchRecords: row.last_batch_records == null ? null : Number(row.last_batch_records),
    lastBatchBytes: row.last_batch_bytes == null ? null : Number(row.last_batch_bytes),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  }
}

async function loadExport(deps: AdminDeps, team: string, id: string): Promise<Row> {
  const exportId = parse(exportIdSchema, id)
  const [row] = await rows(
    deps,
    'select * from plane_log_exports where team_id=$1 and export_id=$2',
    [team, exportId]
  )
  if (!row) throw new OfControlError(404, 'Log export not found', 'OF_NOT_FOUND')
  return row
}

async function requireOwnedWorker(deps: AdminDeps, team: string, name: string): Promise<string> {
  const id = workerId(team, name)
  const [row] = await rows(deps, 'select id from plane_workers where team_id=$1 and id=$2', [
    team,
    id,
  ])
  if (!row) throw new OfControlError(404, 'Worker not found', 'OF_WORKER_NOT_FOUND')
  return id
}

function provisionDestination(
  input: z.infer<typeof createLogExportInput>['destination'],
  existing?: StoredLogExportDestination
): { stored: StoredLogExportDestination; generatedWebhookSecret?: string } {
  if (input.type !== 'webhook') return { stored: input }
  if (input.secret) return { stored: { ...input, secret: input.secret } }
  if (existing?.type === 'webhook') {
    return { stored: { ...input, secret: existing.secret } }
  }
  const generatedWebhookSecret = generateWebhookSecret()
  return { stored: { ...input, secret: generatedWebhookSecret }, generatedWebhookSecret }
}

/**
 * Team-owned batched worker-log exports. Destination credential material is
 * sealed as one JSON document and is never returned by list/read responses;
 * a generated webhook signing secret appears only in the write response that
 * generated it. Export state fields are deliberately visible here because
 * they are the primary operator observability surface for delivery failure.
 */
export function registerLogExports(app: Hono, deps: AdminDeps): void {
  const base = '/api/v1/teams/:teamId/log-exports'
  const resolveTeam = async (c: Context): Promise<string> => {
    const id = parse(teamIdSchema, c.req.param('teamId'))
    await requireTeam(deps, id)
    return id
  }

  app.get(base, async (c) => {
    const team = await resolveTeam(c)
    const list = await rows(
      deps,
      'select * from plane_log_exports where team_id=$1 order by created_at, export_id',
      [team]
    )
    return c.json({ data: { exports: list.map((row) => mapExport(deps, row)) } })
  })

  app.post(base, async (c) => {
    const team = await resolveTeam(c)
    const body = parse(createLogExportInput, await readJson(c, 64 * 1024))
    await validateLogExportDestination(body.destination, deps.logExports?.network ?? {})
    const ownedWorkerId = body.workerName
      ? await requireOwnedWorker(deps, team, body.workerName)
      : null
    const id = randomBytes(13).toString('hex').slice(0, 26)
    const provisioned = provisionDestination(body.destination)
    const sealedDestination = deps.secrets.encrypt(
      JSON.stringify(provisioned.stored),
      secretContexts.logExportDestination(id)
    )
    const startAtMs = body.startAtMs ?? Date.now()

    await withAdvisoryLocks(deps, [lockKey(team)], async (client) => {
      await client.query('begin')
      try {
        const [{ count } = { count: 0 }] = await rows(
          client,
          'select count(*)::int as count from plane_log_exports where team_id=$1',
          [team]
        )
        if (Number(count) >= MAX_LOG_EXPORTS_PER_TEAM) {
          throw new OfControlError(
            409,
            `at most ${MAX_LOG_EXPORTS_PER_TEAM} log exports per team`,
            'OF_CONFLICT'
          )
        }
        await client.query(
          `insert into plane_log_exports
             (export_id, team_id, worker_id, name, enabled, destination_kind,
              destination_sealed, format, batch_interval_ms, batch_size, start_ts_ms,
              next_attempt_at)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::bigint,
                   to_timestamp($11::double precision / 1000.0))`,
          [
            id,
            team,
            ownedWorkerId,
            body.name,
            body.enabled,
            body.destination.type,
            sealedDestination,
            body.format,
            body.batchIntervalMs,
            body.batchSize,
            startAtMs,
          ]
        )
        await client.query('commit')
      } catch (error) {
        await client.query('rollback').catch(() => {})
        throw error
      }
    })

    auditHint(c, {
      resourceId: id,
      details: {
        name: body.name,
        workerName: body.workerName ?? null,
        destinationType: body.destination.type,
      },
    })
    const created = await loadExport(deps, team, id)
    return c.json(
      {
        data: {
          export: mapExport(deps, created),
          ...(provisioned.generatedWebhookSecret
            ? { webhookSigningSecret: provisioned.generatedWebhookSecret }
            : {}),
        },
      },
      201
    )
  })

  app.get(`${base}/:exportId`, async (c) => {
    const team = await resolveTeam(c)
    return c.json({
      data: { export: mapExport(deps, await loadExport(deps, team, c.req.param('exportId'))) },
    })
  })

  app.patch(`${base}/:exportId`, async (c) => {
    const team = await resolveTeam(c)
    const current = await loadExport(deps, team, c.req.param('exportId'))
    const body = parse(patchLogExportInput, await readJson(c, 64 * 1024))
    let sealedDestination: string | null = null
    let generatedWebhookSecret: string | undefined
    let destinationKind: string | null = null
    if (body.destination !== undefined) {
      await validateLogExportDestination(body.destination, deps.logExports?.network ?? {})
      // A complete destination replacement must remain a repair path even
      // when the old sealed value is corrupt. The old plaintext is needed
      // only to preserve an existing webhook signing secret for a webhook
      // patch that deliberately omitted `secret`; if it cannot be read, a
      // fresh secret is generated instead of failing the repair.
      let existing: StoredLogExportDestination | undefined
      if (
        body.destination.type === 'webhook' &&
        !body.destination.secret &&
        current.destination_kind === 'webhook'
      ) {
        try {
          existing = decryptDestination(deps, current)
        } catch {
          // ignore: an unreadable sealed destination gets a fresh webhook secret below instead of failing the repair
          existing = undefined
        }
      }
      const provisioned = provisionDestination(body.destination, existing)
      generatedWebhookSecret = provisioned.generatedWebhookSecret
      destinationKind = body.destination.type
      sealedDestination = deps.secrets.encrypt(
        JSON.stringify(provisioned.stored),
        secretContexts.logExportDestination(String(current.export_id))
      )
    }

    // Any destination or cadence patch makes the row immediately eligible for
    // the next sweep. This both verifies replacement configuration promptly
    // and clears backoff after an operator fixes a broken destination. The
    // delivery cursor itself never resets on patch.
    await rows(
      deps,
      `update plane_log_exports
          set name=coalesce($2, name),
              enabled=coalesce($3, enabled),
              destination_kind=coalesce($4, destination_kind),
              destination_sealed=coalesce($5, destination_sealed),
              batch_interval_ms=coalesce($6, batch_interval_ms),
              batch_size=coalesce($7, batch_size),
              next_attempt_at=now(),
              consecutive_failures=0,
              updated_at=now()
        where team_id=$8 and export_id=$1`,
      [
        String(current.export_id),
        body.name ?? null,
        body.enabled ?? null,
        destinationKind,
        sealedDestination,
        body.batchIntervalMs ?? null,
        body.batchSize ?? null,
        team,
      ]
    )
    auditHint(c, {
      resourceId: String(current.export_id),
      details: {
        changed: Object.keys(body).filter((key) => body[key as keyof typeof body] !== undefined),
        destinationType: body.destination?.type ?? String(current.destination_kind),
      },
    })
    const updated = await loadExport(deps, team, String(current.export_id))
    return c.json({
      data: {
        export: mapExport(deps, updated),
        ...(generatedWebhookSecret ? { webhookSigningSecret: generatedWebhookSecret } : {}),
      },
    })
  })

  app.delete(`${base}/:exportId`, async (c) => {
    const team = await resolveTeam(c)
    const current = await loadExport(deps, team, c.req.param('exportId'))
    await rows(deps, 'delete from plane_log_exports where team_id=$1 and export_id=$2', [
      team,
      String(current.export_id),
    ])
    auditHint(c, {
      resourceId: String(current.export_id),
      details: { name: String(current.name), workerName: workerNameOf(current) },
    })
    return c.json({ data: { deleted: true } })
  })
}
