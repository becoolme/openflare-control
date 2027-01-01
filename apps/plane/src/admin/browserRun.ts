import { randomBytes, randomUUID } from 'node:crypto'
import type { Hono } from 'hono'
import { z } from 'zod'
import { buildRuntimeBundle, OfControlError, type OfStoreVersion } from 'openflare-control'
import { mutateCellAndPublish } from '../publish.js'
import { assertTeamWorkerQuota, lockTeamWorkerQuota } from '../teamQuotas.js'
import {
  BROWSER_RUN_RUNNER_NAME,
  BROWSER_RUN_TOKEN_VAR,
  browserRunRunnerSource,
} from './browserRunner.js'
import { uploadPlaneBundle } from './bundles.js'
import { requireApiKeyOp } from './apiKeys.js'
import {
  browserRunArtifactRef,
  DEFAULT_BROWSER_RUN_ARTIFACT_MAX_BYTES,
} from '../browserRunArtifacts.js'
import { MAX_BROWSER_RUN_EXPIRY_SECONDS, sealBrowserRunToken } from '../browserRunPayload.js'
import { assertBrowserRunQuickActionUrl } from '../browserRunEgress.js'
import {
  type AdminDeps,
  claimHostname,
  key,
  opExpiresAt,
  opStatusUrl,
  parse,
  readJson,
  requireTeam,
  rows,
  sha256,
  teamId,
  workerId,
} from './context.js'
import { secretContexts } from '../secretContexts.js'
import { cellCapabilityMissingError } from '../capabilityMissing.js'
import {
  activateVersionInTransaction,
  createVersion,
  lockWorkerEnvAndKeysBeforeCell,
  versionAdmissionLockKeys,
  versionBody,
  type VersionBody,
} from './workers.js'
import { workerVersionWire } from './workerVersionIdentifiers.js'

const RUNNER_COMPATIBILITY_DATE = '2025-01-01'
export const QUICK_ACTIONS = ['content', 'screenshot', 'pdf'] as const
const RUNNER_BUNDLE = buildRuntimeBundle({
  mainModule: 'main.js',
  modules: [{ name: 'main.js', type: 'esModule', text: browserRunRunnerSource }],
  compatibilityDate: RUNNER_COMPATIBILITY_DATE,
  compatibilityFlags: [],
})

export const browserBindingInput = z
  .object({
    action: z.enum(['upsert', 'remove']),
    name: key.default('BROWSER'),
    activate: z.boolean().default(true),
    publish: z.boolean().default(true),
  })
  .strict()

type BrowserBindingRow = {
  name?: unknown
  type?: unknown
  resourceId?: unknown
}

function runnerHost(id: string): string {
  // cell-controller independently derives exactly this host from the op row's
  // worker scope and refuses payloads whose Host does not match it.
  return `br-${sha256(id).slice(0, 16)}.browser-run.internal`
}

function browserBindings(versionRow: unknown): { name: string; resourceId: string }[] {
  const list = (versionRow as { bindings?: BrowserBindingRow[] } | null)?.bindings
  return (Array.isArray(list) ? list : [])
    .filter((binding) => binding?.type === 'BROWSER' && typeof binding?.name === 'string')
    .map((binding) => ({
      name: String(binding.name),
      resourceId: typeof binding.resourceId === 'string' ? binding.resourceId : 'browser',
    }))
}

async function readRunnerToken(deps: AdminDeps, id: string): Promise<string | null> {
  const [row] = await rows(deps, 'select value from plane_secrets where worker_id=$1 and key=$2', [
    id,
    BROWSER_RUN_TOKEN_VAR,
  ])
  if (!row) return null
  try {
    return deps.secrets.decrypt(
      String(row.value),
      secretContexts.workerSecret(id, BROWSER_RUN_TOKEN_VAR)
    )
  } catch {
    return null
  }
}

/** Clone the serving immutable bundle/configuration with only the singleton
 * BROWSER binding changed. The actual creation, activation and publication are
 * one cell transaction, so a failed publication never leaves a serving edit
 * stranded in Postgres. */
function registerBrowserBindingRoute(app: Hono, deps: AdminDeps): void {
  app.post('/api/v1/cells/:cellId/teams/:teamId/workers/:name/browser-binding', async (c) => {
    const { cellId: cell, teamId: team, name } = c.req.param()
    const id = workerId(team, name)
    const body = parse(browserBindingInput, await readJson(c))
    const [worker] = await rows(
      deps,
      'select id, active_version_id, status from plane_workers where id=$1 and cluster_id=$2',
      [id, cell]
    )
    if (!worker) throw new OfControlError(404, 'Worker not found')
    const activeVersionId = worker.active_version_id as string | null
    const activeVersion = activeVersionId
      ? await deps.store.getVersionByVersionId(id, activeVersionId)
      : null
    if (!activeVersion) throw new OfControlError(409, 'Worker has no active version to clone')

    const existing = activeVersion.bindings.filter((binding) => binding.type === 'BROWSER')
    if (
      body.action === 'upsert' &&
      existing.length === 1 &&
      existing[0]?.name === body.name &&
      existing[0]?.resourceId === 'browser'
    ) {
      return c.json({
        data: {
          version: workerVersionWire(activeVersion),
          created: false,
          activated: false,
          revision: null,
          changed: false,
          browserBinding: existing[0],
        },
      })
    }
    if (body.action === 'remove' && existing.length === 0) {
      return c.json({
        data: {
          version: workerVersionWire(activeVersion),
          created: false,
          activated: false,
          revision: null,
          changed: false,
          browserBinding: null,
        },
      })
    }

    const withoutBrowser = activeVersion.bindings.filter((binding) => binding.type !== 'BROWSER')
    const browserBinding =
      body.action === 'upsert'
        ? {
            name: body.name,
            type: 'BROWSER' as const,
            resourceId: 'browser',
            permissionRead: true,
            permissionWrite: true,
          }
        : null
    const nextBindings = browserBinding ? [...withoutBrowser, browserBinding] : withoutBrowser
    const jsonVars = activeVersion.jsonVars ?? {}

    const clone = parse(versionBody, {
      versionId: `v-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`,
      bundleSha256: activeVersion.bundleSha256,
      bundleBytes: activeVersion.bundleBytes,
      mainModule: activeVersion.mainModule,
      modules: activeVersion.modules,
      compatibilityDate: activeVersion.compatibilityDate,
      compatibilityFlags: activeVersion.compatibilityFlags,
      crons: activeVersion.crons,
      quotas: activeVersion.quotas,
      vars: jsonVars,
      bindings: nextBindings,
      observability: activeVersion.observability ?? null,
      cache: activeVersion.cache ?? null,
      tag: activeVersion.tag || undefined,
      versionMetadata: activeVersion.versionMetadata,
      tailConsumers: activeVersion.tailConsumers ?? undefined,
      streamingTailConsumers: activeVersion.streamingTailConsumers ?? undefined,
      queueConsumers: activeVersion.queueConsumers ?? undefined,
      assetsRouting: activeVersion.assetsRouting,
      assetsRunWorkerFirst: activeVersion.assetsRunWorkerFirst,
      assetsBasePath: activeVersion.assetsBasePath,
      exportedClassNames: activeVersion.exportedClassNames ?? undefined,
      containers: activeVersion.containers ?? undefined,
    })
    if (body.publish && !deps.signing) throw new OfControlError(501, 'Signing is not configured')

    const mutation = await mutateCellAndPublish<{
      version: OfStoreVersion
      created: boolean
      activated: boolean
      browserBinding: typeof browserBinding
    }>(
      deps,
      {
        cellId: cell,
        cause: 'CONFIG',
        publish: body.publish,
        target: (result) => ({
          workerId: id,
          versionId: (result.version as { versionId: string }).versionId,
          requestTeamId: team,
        }),
        beforeCellLock: lockWorkerEnvAndKeysBeforeCell(
          id,
          versionAdmissionLockKeys(id, clone),
          deps.advisoryLockTimeoutMs
        ),
      },
      async (client, tx) => {
        const current = await client.query(
          'select active_version_id,status from plane_workers where id=$1 and cluster_id=$2 for update',
          [id, cell]
        )
        if (!current.rowCount) throw new OfControlError(404, 'Worker not found')
        if (current.rows[0].active_version_id !== activeVersionId) {
          throw new OfControlError(409, 'Active version changed. Reload Browser Run state.')
        }
        if (body.activate && current.rows[0].status !== 'ACTIVE') {
          throw new OfControlError(409, 'Worker must be active to publish a browser binding')
        }
        const text = await client.query(
          'select key,value from plane_vars where worker_id=$1 order by key',
          [id]
        )
        if (text.rows.some((row) => Object.hasOwn(jsonVars, row.key))) {
          throw new OfControlError(409, 'JSON variable conflicts with a text variable')
        }
        clone.vars = {
          ...jsonVars,
          ...Object.fromEntries(text.rows.map((row) => [row.key, row.value])),
        } as VersionBody['vars']
        const result = await createVersion(deps, id, clone, { client })
        let activated = false
        if (body.activate) {
          await activateVersionInTransaction(tx, team, id, result.version, body.publish)
          activated = true
        }
        return { ...result, activated, browserBinding }
      }
    )
    return c.json(
      {
        data: {
          ...mutation.result,
          version: workerVersionWire(mutation.result.version),
          revision: mutation.revision,
          changed: true,
        },
      },
      mutation.result.created ? 201 : 200
    )
  })
}

/**
 * Quick-action request shape. The `expiresAt` distance bound depends on the
 * request time, so the handler checks it after parsing (see the quick-action
 * route) instead of baking a captured `now` into a schema refinement.
 */
export const browserRunQuickActionInput = z
  .object({
    input: z
      .object({
        url: z.string().url().max(2048).optional(),
        html: z
          .string()
          .min(1)
          .max(128 * 1024)
          .optional(),
        timeout: z.number().int().min(1000).max(25000).optional(),
        waitForTimeout: z.number().int().min(0).max(5000).optional(),
        viewport: z.record(z.string(), z.unknown()).optional(),
        screenshotOptions: z.record(z.string(), z.unknown()).optional(),
        pdfOptions: z.record(z.string(), z.unknown()).optional(),
      })
      .strict()
      .refine((input) => Boolean(input.url) !== Boolean(input.html), {
        message: 'exactly one of url or html is required',
      })
      .refine((input) => {
        if (!input.url) return true
        try {
          const protocol = new URL(input.url).protocol
          return protocol === 'http:' || protocol === 'https:'
        } catch {
          return false
        }
      }, 'url must be http or https'),
    expiresAt: opExpiresAt,
  })
  .strict()

/**
 * Browser Run is not a resource table in Cloudflare's model: an account
 * attaches the name-only browser binding to a Worker, and sessions/actions are
 * usage of that binding. These routes expose that model honestly and use the
 * hardened BROWSER_RUN cell-op bridge for control-plane quick actions.
 */
/** Support notes of the Browser Run overview. `noteCode` is the stable id the
 * console translates; `note` stays as the English fallback. */
export const BROWSER_RUN_SUPPORT_NOTES = {
  cdp_session_protocol:
    'env.<binding> exposes the Browser Rendering CDP/session protocol used by @cloudflare/puppeteer launch/connect.',
  runner_bridge:
    'Control-plane execution is available for content, screenshot and pdf through the tenant-local runner bridge.',
  runner_bridge_missing:
    'The cell has not reported the browserRun execution bridge capability yet.',
  control_plane_runs_only:
    'Shows control-plane-initiated Quick Action operations only; tenant workers that open CDP sessions themselves are not inventoried.',
  session_registry_internal:
    'The tenant session registry is internal to facade-browser; no privacy-safe control-plane read path exists yet.',
} as const
export type BrowserRunSupportNoteCode = keyof typeof BROWSER_RUN_SUPPORT_NOTES

function supportNote(noteCode: BrowserRunSupportNoteCode) {
  return { noteCode, note: BROWSER_RUN_SUPPORT_NOTES[noteCode] }
}

export function registerBrowserRun(app: Hono, deps: AdminDeps): void {
  registerBrowserBindingRoute(app, deps)

  app.get('/api/v1/cells/:cellId/browser-run', async (c) => {
    const cell = c.req.param('cellId')
    const [exists] = await rows(deps, 'select 1 from plane_cells where cell_id=$1', [cell])
    if (!exists) throw new OfControlError(404, 'Cell not found', 'OF_CELL_NOT_FOUND')

    const capabilities = await deps.store.cellCapabilities(cell)
    const capability = capabilities?.browser === true
    const bridge = capabilities?.browser === true && capabilities?.browserRun === true
    const workersRows = await rows(
      deps,
      `select w.id, w.team_id, w.name, w.compatibility_date, w.active_version_id,
              v.row as version_row,
              coalesce((select array_agg(h.hostname order by h.hostname)
                          from plane_hostnames h
                         where h.worker_id=w.id and h.status='VERIFIED'), '{}') as hostnames
         from plane_workers w
         join plane_versions v on v.worker_id=w.id and v.version_id=w.active_version_id
        where w.cluster_id=$1 and w.runtime='OF' and w.status='ACTIVE'
        order by w.team_id, w.name`,
      [cell]
    )

    const workers = workersRows
      .map((row) => ({
        workerId: String(row.id),
        teamId: String(row.team_id),
        name: String(row.name),
        compatibilityDate: String(row.compatibility_date),
        activeVersionId: String(row.active_version_id),
        hostnames: Array.isArray(row.hostnames) ? row.hostnames.map(String) : [],
        bindings: browserBindings(row.version_row),
      }))
      .filter((worker) => worker.bindings.length > 0)
    const bindingCount = workers.reduce((sum, worker) => sum + worker.bindings.length, 0)
    return c.json({
      data: {
        cellId: cell,
        capability,
        capabilitiesKnown: capabilities !== null,
        engine: 'kitesurf',
        bindingResourceId: 'browser',
        runnerName: BROWSER_RUN_RUNNER_NAME,
        totals: { workers: workers.length, bindings: bindingCount },
        workers,
        support: {
          browserSessions: {
            status: capability ? 'supported' : 'unavailable',
            ...supportNote('cdp_session_protocol'),
          },
          quickActions: {
            status: bridge ? 'supported' : 'unsupported',
            ...supportNote(bridge ? 'runner_bridge' : 'runner_bridge_missing'),
          },
          runs: {
            status: 'supported',
            ...supportNote('control_plane_runs_only'),
          },
          liveSessions: {
            status: 'unsupported',
            ...supportNote('session_registry_internal'),
          },
        },
      },
    })
  })

  /** Provision/redeploy the platform-managed runner for one team. The runner
   * is a reserved system worker, but it executes inside that team's tenant
   * boundary and uses only its own singleton BROWSER binding. */
  app.post('/api/v1/cells/:cellId/teams/:teamId/browser-run/runner', async (c) => {
    const cell = c.req.param('cellId')
    const team = parse(teamId, c.req.param('teamId'))
    if (!deps.signing) throw new OfControlError(501, 'Signing is not configured')
    await requireTeam(deps, team)
    const [exists] = await rows(deps, 'select 1 from plane_cells where cell_id=$1', [cell])
    if (!exists) throw new OfControlError(404, 'Cell not found', 'OF_CELL_NOT_FOUND')

    const id = workerId(team, BROWSER_RUN_RUNNER_NAME)
    const host = runnerHost(id)
    const bundle = RUNNER_BUNDLE
    const bytes = new Uint8Array(bundle.bytes)
    await uploadPlaneBundle(deps, bundle.digest, bytes, { requireRuntimeBundle: true })

    const versionInput: VersionBody = {
      versionId: `v-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`,
      bundleSha256: bundle.digest,
      bundleBytes: bytes.byteLength,
      mainModule: 'main.js',
      modules: ['main.js'],
      compatibilityDate: RUNNER_COMPATIBILITY_DATE,
      compatibilityFlags: [],
      crons: [],
      vars: {},
      bindings: [
        {
          name: 'BROWSER',
          type: 'BROWSER',
          resourceId: 'browser',
          permissionRead: true,
          permissionWrite: true,
        },
      ],
      queueConsumers: [],
      tailConsumers: [],
      streamingTailConsumers: [],
      exportedClassNames: [],
    }
    const mutation = await mutateCellAndPublish<{
      versionId: string
      created: boolean
    }>(
      deps,
      {
        cellId: cell,
        cause: 'DEPLOY',
        target: (result) => ({
          workerId: id,
          versionId: result.versionId,
          requestTeamId: team,
        }),
        beforeCellLock: lockWorkerEnvAndKeysBeforeCell(
          id,
          versionAdmissionLockKeys(id, versionInput),
          deps.advisoryLockTimeoutMs
        ),
      },
      async (client, tx) => {
        await lockTeamWorkerQuota(client, team)
        const existingPlacement = await client.query('select 1 from plane_workers where id=$1', [
          id,
        ])
        if ((existingPlacement.rowCount ?? 0) === 0) {
          const {
            rows: [cellRow],
          } = await client.query('select status from plane_cells where cluster_id=$1', [cell])
          if (cellRow?.status === 'LOST') {
            throw new OfControlError(
              409,
              'Cell is lost: new worker placement is refused until it is activated again',
              'OF_CELL_LOST'
            )
          }
          await assertTeamWorkerQuota(client, team)
        }
        await client.query(
          `insert into plane_workers (id, team_id, cluster_id, name, entrypoint, compatibility_date)
           values ($1,$2,$3,$4,$5,$6)
           on conflict (id) do nothing`,
          [id, team, cell, BROWSER_RUN_RUNNER_NAME, 'main.js', RUNNER_COMPATIBILITY_DATE]
        )
        const owned = await client.query(
          'select cluster_id,status from plane_workers where id=$1 for update',
          [id]
        )
        if (!owned.rowCount) throw new Error('browser runner worker was not persisted')
        if (owned.rows[0].cluster_id !== cell) {
          throw new OfControlError(409, 'Browser Run runner exists in another cell')
        }
        if (owned.rows[0].status !== 'ACTIVE') {
          await client.query("update plane_workers set status='ACTIVE' where id=$1", [id])
        }
        await claimHostname(client, {
          workerId: id,
          hostname: host,
          status: 'VERIFIED',
          kind: 'MANAGED',
        })

        const existing = await client.query(
          'select value from plane_secrets where worker_id=$1 and key=$2',
          [id, BROWSER_RUN_TOKEN_VAR]
        )
        let token: string | null = null
        if (existing.rows[0]) {
          try {
            token = deps.secrets.decrypt(
              String(existing.rows[0].value),
              secretContexts.workerSecret(id, BROWSER_RUN_TOKEN_VAR)
            )
          } catch {
            token = null
          }
        }
        if (!token || token.length < 32) {
          token = randomBytes(32).toString('base64url')
          await client.query(
            `insert into plane_secrets (worker_id, key, value) values ($1,$2,$3)
             on conflict (worker_id,key) do update set value=excluded.value`,
            [
              id,
              BROWSER_RUN_TOKEN_VAR,
              deps.secrets.encrypt(token, secretContexts.workerSecret(id, BROWSER_RUN_TOKEN_VAR)),
            ]
          )
        }
        // Vars and secrets share one env namespace. The runner is fully
        // platform-managed, so the secret always wins this reserved key.
        await client.query('delete from plane_vars where worker_id=$1 and key=$2', [
          id,
          BROWSER_RUN_TOKEN_VAR,
        ])

        const result = await createVersion(deps, id, versionInput, { client })
        await activateVersionInTransaction(tx, team, id, result.version)
        return { versionId: result.version.versionId, created: result.created }
      }
    )
    return c.json({
      data: {
        workerId: id,
        name: BROWSER_RUN_RUNNER_NAME,
        host,
        versionId: mutation.result.versionId,
        revision: mutation.revision,
        actions: QUICK_ACTIONS,
      },
    })
  })

  /** Recent control-plane-initiated Quick Actions. Payloads are used only to
   * summarize the requested input; bearer tokens and result bodies never leave
   * this inventory endpoint. */
  app.get('/api/v1/cells/:cellId/teams/:teamId/browser-run/runs', async (c) => {
    const cell = c.req.param('cellId')
    const team = parse(teamId, c.req.param('teamId'))
    await requireTeam(deps, team)
    const id = workerId(team, BROWSER_RUN_RUNNER_NAME)
    const list = await rows(
      deps,
      `select id, status, payload, result, error, expires_at, created_at
         from plane_cell_ops
        where cell_id=$1 and worker_id=$2 and kind='BROWSER_RUN'
        order by seq desc limit 51`,
      [cell, id]
    )
    const truncated = list.length > 50
    const page = truncated ? list.slice(0, 50) : list
    return c.json({
      data: {
        scope: 'control-plane-quick-actions',
        truncated,
        runs: page.map((row) => {
          const payload = (row.payload ?? {}) as {
            action?: string
            host?: string
            input?: { url?: string; html?: string }
          }
          const result = (row.result ?? null) as {
            contentType?: string
            encoding?: string
            body?: string
            bodyBytes?: number
            bodySha256?: string
            bodyRef?: unknown
          } | null
          return {
            id: String(row.id),
            status: String(row.status),
            action: typeof payload.action === 'string' ? payload.action : null,
            runner: id,
            host: typeof payload.host === 'string' ? payload.host : null,
            input: payload.input?.url
              ? { type: 'url', url: payload.input.url }
              : payload.input?.html
                ? { type: 'html', bytes: Buffer.byteLength(payload.input.html, 'utf8') }
                : null,
            result: result
              ? {
                  contentType: result.contentType ?? null,
                  encoding: result.encoding ?? null,
                  bytes:
                    typeof result.bodyBytes === 'number'
                      ? result.bodyBytes
                      : typeof result.body === 'string'
                        ? result.encoding === 'base64'
                          ? Buffer.from(result.body, 'base64').byteLength
                          : Buffer.byteLength(result.body, 'utf8')
                        : 0,
                  sha256: typeof result.bodySha256 === 'string' ? result.bodySha256 : null,
                  artifact: Boolean(result.bodyRef),
                }
              : null,
            error: row.error ?? null,
            createdAt: row.created_at,
            expiresAt: row.expires_at,
          }
        }),
      },
    })
  })

  /** Explicitly resolve a digest-checked artifact reference. Inline results
   * remain in the op JSON; this endpoint is only for the side-channel form.
   * Responses are attachments so captured HTML can never execute as same-origin
   * management-console content. */
  app.get('/api/v1/cells/:cellId/teams/:teamId/browser-run/runs/:opId/artifact', async (c) => {
    const cell = c.req.param('cellId')
    const team = parse(teamId, c.req.param('teamId'))
    const opId = parse(z.string().uuid(), c.req.param('opId'))
    await requireTeam(deps, team)
    const store = deps.browserRunArtifactStore
    if (!store) {
      throw new OfControlError(503, 'Browser Run artifact store is not configured')
    }
    const id = workerId(team, BROWSER_RUN_RUNNER_NAME)
    const [row] = await rows(
      deps,
      `select o.status, o.payload, o.result, a.sha256, a.bytes, a.content_type
           from plane_cell_ops o
           left join plane_browser_run_artifacts a on a.op_id=o.id
          where o.cell_id=$1 and o.id=$2 and o.worker_id=$3 and o.kind='BROWSER_RUN'`,
      [cell, opId, id]
    )
    if (!row) throw new OfControlError(404, 'Browser Run op not found', 'OF_OP_NOT_FOUND')
    if (row.status !== 'DONE') {
      throw new OfControlError(409, 'Browser Run op is not complete')
    }
    const ref = browserRunArtifactRef(
      row.result,
      opId,
      (row.payload as { action?: unknown } | null)?.action,
      deps.browserRunArtifactMaxBytes ?? DEFAULT_BROWSER_RUN_ARTIFACT_MAX_BYTES
    )
    if (ref === 'none') {
      throw new OfControlError(409, 'Browser Run result is inline, not an artifact')
    }
    if (
      ref === 'invalid' ||
      !row.sha256 ||
      row.sha256 !== ref.sha256 ||
      Number(row.bytes) !== ref.bytes ||
      row.content_type !== ref.contentType
    ) {
      throw new OfControlError(409, 'Browser Run artifact metadata is inconsistent')
    }
    const bytes = await store.get(cell, opId, ref.sha256)
    if (!bytes || bytes.byteLength !== ref.bytes || sha256(bytes) !== ref.sha256) {
      throw new OfControlError(
        410,
        'Browser Run artifact bytes are missing or corrupt',
        'OF_BROWSER_ARTIFACT_MISSING'
      )
    }
    const ext =
      ref.contentType === 'application/pdf'
        ? 'pdf'
        : ref.contentType === 'image/jpeg'
          ? 'jpg'
          : ref.contentType === 'image/png'
            ? 'png'
            : 'html'
    return new Response(Buffer.from(bytes), {
      headers: {
        'content-type': ref.contentType,
        'content-length': String(ref.bytes),
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'content-disposition': `attachment; filename="browser-run-${opId}.${ext}"`,
      },
    })
  })

  /** Enqueue one control-plane quick action. The payload's host/token are
   * server-injected; callers can never steer the bridge at an arbitrary worker. */
  app.post('/api/v1/cells/:cellId/teams/:teamId/browser-run/quick-actions/:action', async (c) => {
    const cell = c.req.param('cellId')
    const team = parse(teamId, c.req.param('teamId'))
    const action = c.req.param('action')
    if (!(QUICK_ACTIONS as readonly string[]).includes(action)) {
      throw new OfControlError(400, 'Unsupported Browser Run action')
    }
    const nowSeconds = Math.floor(Date.now() / 1000)
    const body = parse(browserRunQuickActionInput, await readJson(c, 256 * 1024))
    if (
      body.expiresAt !== undefined &&
      body.expiresAt > nowSeconds + MAX_BROWSER_RUN_EXPIRY_SECONDS
    ) {
      throw new OfControlError(
        400,
        `expiresAt must be at most ${MAX_BROWSER_RUN_EXPIRY_SECONDS} seconds away`
      )
    }
    requireApiKeyOp(c, { channel: 'cell', kind: 'BROWSER_RUN' })
    if (body.input.url) {
      await assertBrowserRunQuickActionUrl(body.input.url, deps.browserRunDnsLookup)
    }
    const capabilities = await deps.store.cellCapabilities(cell)
    const missing = [
      capabilities?.browser === true ? null : 'browser',
      capabilities?.browserRun === true ? null : 'browserRun',
    ].filter(Boolean)
    if (missing.length > 0) {
      throw cellCapabilityMissingError(cell, missing as string[], capabilities)
    }
    const id = workerId(team, BROWSER_RUN_RUNNER_NAME)
    const [runner] = await rows(
      deps,
      `select w.id, w.active_version_id, v.bundle_sha256, v.row as version_row
         from plane_workers w
         left join plane_versions v on v.worker_id=w.id and v.version_id=w.active_version_id
        where w.id=$1 and w.cluster_id=$2 and w.status='ACTIVE'`,
      [id, cell]
    )
    if (!runner?.active_version_id) {
      throw new OfControlError(409, 'Browser Run runner is not provisioned for this team')
    }
    if (runner.bundle_sha256 !== RUNNER_BUNDLE.digest) {
      throw new OfControlError(409, 'Browser Run runner is outdated; reprovision it')
    }
    if (!browserBindings(runner.version_row).length) {
      throw new OfControlError(409, 'Browser Run runner lost its BROWSER binding; reprovision it')
    }
    const token = await readRunnerToken(deps, id)
    if (!token || token.length < 32) {
      throw new OfControlError(409, 'Browser Run runner token is missing; reprovision it')
    }
    const host = runnerHost(id)
    const [hostRow] = await rows(
      deps,
      `select 1 from plane_hostnames where worker_id=$1 and hostname=$2 and status='VERIFIED'`,
      [id, host]
    )
    if (!hostRow)
      throw new OfControlError(409, 'Browser Run runner host is missing; reprovision it')

    const opId = randomUUID()
    const expiresAt = body.expiresAt ?? nowSeconds + 45
    await deps.pool.query(
      `insert into plane_cell_ops (id, cell_id, worker_id, resource_key, kind, payload, expires_at)
       values ($1,$2,$3,$4,'BROWSER_RUN',$5,to_timestamp($6::double precision))`,
      [
        opId,
        cell,
        id,
        host,
        { host, action, input: body.input, token: sealBrowserRunToken(deps.secrets, token, opId) },
        expiresAt,
      ]
    )
    return c.json(
      { data: { opId, channel: 'cell', action, runner: id, statusUrl: opStatusUrl(cell, opId) } },
      202
    )
  })
}
