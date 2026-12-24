import type { Hono } from 'hono'
import { z } from 'zod'
import { CONTAINER_PORT_NAME_RE, OfControlError } from 'openflare-control'
import {
  buildEnvironmentDraft,
  readBuildEnvironment,
  resolveBuildEnvironment,
  sealBuildEnvironment,
} from '../gitBuildEnvironment.js'
import {
  APP_PREVIEW_INSTANCE_PRESETS,
  APP_PREVIEW_VOLUME_MODES,
  DEFAULT_APP_PREVIEW_IDLE_STOP_SECONDS,
  DEFAULT_PREVIEW_TTL_SECONDS,
  PREVIEW_LIVE_SQL,
  PREVIEW_TOKEN_PARAM,
  approvePreview,
  mapPreview,
  resumeAppPreview,
  teardownPreviews,
  type PreviewDeps,
} from '../gitPreviews.js'
import { gitWorkerScope } from './gitBuildEnvironment.js'
import {
  type AdminDeps,
  cellId,
  parse,
  readJson,
  readJsonOrEmpty,
  resourceId,
  rows,
  teamId,
  validationIssueDetail,
  workerName,
} from './context.js'
import { secretContexts } from '../secretContexts.js'
import { actorOf } from './standaloneContainers.js'
import { containerName } from '../containerSpec.js'
import { sqlFragment } from '../sqlFragment.js'

const approvalLabelInput = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .refine(
    (v) =>
      ![...v].some((ch) => {
        const code = ch.charCodeAt(0)
        return code < 32 || code === 127
      }),
    'Invalid label'
  )
  .nullable()

export const previewSettingsInput = z
  .object({
    enabled: z.boolean().optional(),
    ttlSeconds: z.number().int().min(3600).max(7_776_000).optional(),
    approvalLabel: approvalLabelInput.optional(),
    accessMode: z.enum(['TOKEN', 'PUBLIC']).optional(),
    allowResourceBindings: z.boolean().optional(),
    /** Preview-only runtime variables; secret values may be omitted to keep them. */
    environment: buildEnvironmentDraft.optional(),
  })
  .strict()

/**
 * Settings for a standalone-app preview. The strict object deliberately omits
 * the Worker-only `allowResourceBindings` field: an app preview never points at
 * production resources through it. Secret preview variables use the same
 * write-only draft shape as the Worker preview settings.
 */
export const appPreviewSettingsInput = z
  .object({
    enabled: z.boolean().optional(),
    ttlSeconds: z.number().int().min(3600).max(7_776_000).optional(),
    /** `null` disables idle stopping. The range matches the design. */
    idleStopAfterSeconds: z.number().int().min(900).max(604_800).nullable().optional(),
    approvalLabel: approvalLabelInput.optional(),
    accessMode: z.enum(['TOKEN', 'PUBLIC']).optional(),
    instancePreset: z.enum(APP_PREVIEW_INSTANCE_PRESETS).optional(),
    portName: z.string().regex(CONTAINER_PORT_NAME_RE).nullable().optional(),
    volumeMode: z.enum(APP_PREVIEW_VOLUME_MODES).optional(),
    ephemeralVolumeSizeGb: z.number().int().min(1).max(5).optional(),
    environment: buildEnvironmentDraft.optional(),
  })
  .strict()

function parseAppPreviewSettings(raw: unknown): z.output<typeof appPreviewSettingsInput> {
  const result = appPreviewSettingsInput.safeParse(raw)
  if (result.success) return result.data
  if (result.error.issues.some((issue) => issue.path.join('.') === 'instancePreset')) {
    throw new OfControlError(
      400,
      'App preview instancePreset must be one of: lite, basic',
      'OF_APP_PREVIEW_INSTANCE_TOO_LARGE'
    )
  }
  throw new OfControlError(400, `Invalid request: ${validationIssueDetail(result.error.issues[0])}`)
}

export const previewListQuery = z
  .object({
    state: z.enum(['live', 'all']).optional(),
    limit: z
      .string()
      .regex(/^[0-9]{1,3}$/)
      .optional(),
  })
  .strict()

export const approvePreviewInput = z
  .object({ headSha: z.string().regex(/^[0-9a-f]{40}$/) })
  .strict()
const emptyBody = z.object({}).strict()

function scope(c: { req: { param: (name: string) => string | undefined } }) {
  return {
    cell: parse(cellId, c.req.param('cellId')),
    team: parse(teamId, c.req.param('teamId')),
    worker: parse(workerName, c.req.param('name')),
  }
}

/** Standalone-app preview routes, beside the app git binding surface. */
export const appGitScope = '/api/v1/cells/:cellId/teams/:teamId/containers/:name/git-deploy'

function appScope(c: { req: { param: (name: string) => string | undefined } }) {
  return {
    cell: parse(cellId, c.req.param('cellId')),
    team: parse(teamId, c.req.param('teamId')),
    // Container names follow the container-name rule, not the canonical
    // worker-name rule: `--` is legal there (only workers use it as the
    // `<worker>--<team>` hostname separator).
    container: parse(containerName, c.req.param('name')),
  }
}

/** The production Worker's git binding; previews hang off it. */
async function bindingFor(
  deps: AdminDeps,
  params: { cell: string; team: string; worker: string }
): Promise<string> {
  const [row] = await rows(
    deps,
    `select b.binding_id from plane_git_repositories b
       join plane_workers w on w.id=b.worker_id
      where w.cluster_id=$1 and w.team_id=$2 and w.name=$3`,
    [params.cell, params.team, params.worker]
  )
  if (!row) {
    throw new OfControlError(404, 'Git repository binding not found', 'OF_GIT_BINDING_NOT_FOUND')
  }
  return String(row.binding_id)
}

/** The standalone container's app-target git binding; previews hang off it. */
async function appBindingFor(
  deps: AdminDeps,
  params: { cell: string; team: string; container: string }
): Promise<string> {
  const [row] = await rows(
    deps,
    `select b.binding_id
       from plane_git_repositories b
       join plane_containers c on c.container_id=b.container_id
      where b.target_type='app'
        and c.cluster_id=$1 and c.team_id=$2 and c.name=$3 and c.deleted_at is null`,
    [params.cell, params.team, params.container]
  )
  if (!row) {
    throw new OfControlError(404, 'Git repository binding not found', 'OF_GIT_BINDING_NOT_FOUND')
  }
  return String(row.binding_id)
}

function previewDepsOf(deps: AdminDeps): PreviewDeps {
  const previewDomain = deps.previewDomain ?? deps.defaultWorkerDomain
  return {
    ...(previewDomain ? { previewDomain } : {}),
    ...(deps.reservedWorkerLabels ? { reservedWorkerLabels: deps.reservedWorkerLabels } : {}),
    ...(deps.consolePublicOrigin ? { consoleBaseUrl: deps.consolePublicOrigin } : {}),
    secrets: deps.secrets,
  }
}

function mapSettings(deps: AdminDeps, row: Record<string, unknown> | undefined) {
  const environment = readBuildEnvironment(
    deps.secrets,
    row?.environment == null ? null : String(row.environment),
    secretContexts.gitPreviewSettingsEnvironment(String(row?.binding_id ?? ''))
  )
  const previewDomain = deps.previewDomain ?? deps.defaultWorkerDomain ?? null
  return {
    enabled: row?.enabled === true,
    ttlSeconds: row?.ttl_seconds == null ? DEFAULT_PREVIEW_TTL_SECONDS : Number(row.ttl_seconds),
    approvalLabel: row?.approval_label == null ? null : String(row.approval_label),
    accessMode: row?.access_mode === 'PUBLIC' ? 'PUBLIC' : 'TOKEN',
    allowResourceBindings: row?.allow_resource_bindings === true,
    environment: environment.map((i) => (i.secret ? { name: i.name, secret: true } : i)),
    previewDomain,
  }
}

/**
 * App preview settings. A missing row reports the documented defaults; an
 * existing row with a null `idle_stop_after_seconds` reports `null` because
 * that is the explicit "idle stopping disabled" value. Secret variables are
 * reduced to their names before leaving the plane.
 */
function mapAppSettings(deps: AdminDeps, row: Record<string, unknown> | undefined) {
  const environment = readBuildEnvironment(
    deps.secrets,
    row?.environment == null ? null : String(row.environment),
    secretContexts.gitPreviewSettingsEnvironment(String(row?.binding_id ?? ''))
  )
  const previewDomain = deps.previewDomain ?? deps.defaultWorkerDomain ?? null
  return {
    enabled: row?.enabled === true,
    ttlSeconds: row?.ttl_seconds == null ? DEFAULT_PREVIEW_TTL_SECONDS : Number(row.ttl_seconds),
    idleStopAfterSeconds:
      row === undefined
        ? DEFAULT_APP_PREVIEW_IDLE_STOP_SECONDS
        : row.idle_stop_after_seconds == null
          ? null
          : Number(row.idle_stop_after_seconds),
    approvalLabel: row?.approval_label == null ? null : String(row.approval_label),
    accessMode: row?.access_mode === 'PUBLIC' ? 'PUBLIC' : 'TOKEN',
    instancePreset: row?.instance_preset === 'basic' ? 'basic' : 'lite',
    portName: row?.port_name == null ? null : String(row.port_name),
    volumeMode: row?.volume_mode === 'EPHEMERAL' ? 'EPHEMERAL' : 'NONE',
    ephemeralVolumeSizeGb:
      row?.ephemeral_volume_size_gb == null ? 1 : Number(row.ephemeral_volume_size_gb),
    environment: environment.map((i) => (i.secret ? { name: i.name, secret: true } : i)),
    previewDomain,
  }
}

/**
 * Pull request preview management for one project (production Worker with a
 * git binding). Authorization follows the surrounding `git-deploy` scope:
 * reads need `git-deploy:read`, every mutation `git-deploy:write`.
 */
export function registerGitPreviews(app: Hono, deps: AdminDeps): void {
  const base = gitWorkerScope

  app.get(`${base}/preview-settings`, async (c) => {
    const bindingId = await bindingFor(deps, scope(c))
    const [row] = await rows(deps, 'select * from plane_git_preview_settings where binding_id=$1', [
      bindingId,
    ])
    c.header('Cache-Control', 'no-store')
    return c.json({ data: { settings: mapSettings(deps, row) } })
  })

  app.put(`${base}/preview-settings`, async (c) => {
    const bindingId = await bindingFor(deps, scope(c))
    const body = parse(previewSettingsInput, await readJson(c, 128 * 1024))
    let teardownIds: string[] = []
    let saved: Record<string, unknown> | undefined
    const client = await deps.pool.connect()
    try {
      await client.query('begin')
      await client.query(
        'insert into plane_git_preview_settings (binding_id) values ($1) on conflict do nothing',
        [bindingId]
      )
      const current = (
        await client.query(
          'select * from plane_git_preview_settings where binding_id=$1 for update',
          [bindingId]
        )
      ).rows[0] as Record<string, unknown>
      let environment = current.environment == null ? null : String(current.environment)
      if (body.environment) {
        const previous = readBuildEnvironment(
          deps.secrets,
          environment,
          secretContexts.gitPreviewSettingsEnvironment(bindingId)
        )
        environment = sealBuildEnvironment(
          deps.secrets,
          resolveBuildEnvironment(body.environment, previous),
          secretContexts.gitPreviewSettingsEnvironment(bindingId)
        )
      }
      saved = (
        await client.query(
          `update plane_git_preview_settings
              set enabled=coalesce($2, enabled),
                  ttl_seconds=coalesce($3, ttl_seconds),
                  approval_label=case when $4::boolean then $5 else approval_label end,
                  access_mode=coalesce($6, access_mode),
                  allow_resource_bindings=coalesce($7, allow_resource_bindings),
                  environment=$8,
                  updated_at=now()
            where binding_id=$1
            returning *`,
          [
            bindingId,
            body.enabled ?? null,
            body.ttlSeconds ?? null,
            body.approvalLabel !== undefined,
            body.approvalLabel ?? null,
            body.accessMode ?? null,
            body.allowResourceBindings ?? null,
            environment,
          ]
        )
      ).rows[0] as Record<string, unknown>
      if (saved.enabled !== true) {
        // Turning previews off removes every live preview of the project.
        const marked = await client.query(
          `update plane_git_previews
              set status='TEARDOWN_PENDING', teardown_status='DELETED', updated_at=now()
            where binding_id=$1 and status in ${sqlFragment(PREVIEW_LIVE_SQL)} and status<>'TEARDOWN_PENDING'
            returning preview_id`,
          [bindingId]
        )
        teardownIds = marked.rows.map((r) => String(r.preview_id))
      }
      await client.query('commit')
    } catch (error) {
      await client.query('rollback').catch(() => {})
      throw error
    } finally {
      client.release()
    }
    if (teardownIds.length) await teardownPreviews(deps, teardownIds)
    c.header('Cache-Control', 'no-store')
    return c.json({ data: { settings: mapSettings(deps, saved), tornDown: teardownIds.length } })
  })

  app.get(`${base}/previews`, async (c) => {
    const bindingId = await bindingFor(deps, scope(c))
    const query = parse(previewListQuery, c.req.query())
    const limit = Math.min(Math.max(Number(query.limit ?? '50'), 1), 200)
    const list = await rows(
      deps,
      `select * from plane_git_previews
        where binding_id=$1 ${query.state === 'live' ? `and status in ${PREVIEW_LIVE_SQL}` : ''}
        order by (status in ${PREVIEW_LIVE_SQL}) desc, updated_at desc, preview_id desc
        limit $2`,
      [bindingId, limit]
    )
    return c.json({ data: { previews: list.map(mapPreview) } })
  })

  app.get(`${base}/previews/:previewId`, async (c) => {
    const bindingId = await bindingFor(deps, scope(c))
    const previewId = parse(resourceId, c.req.param('previewId'))
    const [row] = await rows(
      deps,
      'select * from plane_git_previews where preview_id=$1 and binding_id=$2',
      [previewId, bindingId]
    )
    if (!row) throw new OfControlError(404, 'Preview not found', 'OF_PREVIEW_NOT_FOUND')
    return c.json({ data: { preview: mapPreview(row) } })
  })

  /**
   * Shareable link for a protected preview. It carries the preview token (the
   * edge exchanges it for an HttpOnly cookie and strips it before the Worker
   * sees the request), so it is a write-scoped POST rather than part of the
   * read surface.
   */
  app.post(`${base}/previews/:previewId/link`, async (c) => {
    const bindingId = await bindingFor(deps, scope(c))
    const previewId = parse(resourceId, c.req.param('previewId'))
    parse(emptyBody, await readJsonOrEmpty(c, 1024))
    const [row] = await rows(
      deps,
      'select * from plane_git_previews where preview_id=$1 and binding_id=$2',
      [previewId, bindingId]
    )
    if (!row) throw new OfControlError(404, 'Preview not found', 'OF_PREVIEW_NOT_FOUND')
    const preview = mapPreview(row)
    let accessUrl: string | null = null
    if (preview.status === 'ACTIVE') {
      if (preview.accessMode === 'PUBLIC') accessUrl = preview.url
      else if (row.access_token != null) {
        const token = deps.secrets.decrypt(
          String(row.access_token),
          secretContexts.gitPreviewAccessToken(previewId)
        )
        accessUrl = `${preview.url}?${PREVIEW_TOKEN_PARAM}=${encodeURIComponent(token)}`
      }
    }
    c.header('Cache-Control', 'no-store')
    return c.json({ data: { preview, accessUrl } })
  })

  app.post(`${base}/previews/:previewId/approve`, async (c) => {
    const bindingId = await bindingFor(deps, scope(c))
    const previewId = parse(resourceId, c.req.param('previewId'))
    const body = parse(approvePreviewInput, await readJson(c, 1024))
    const client = await deps.pool.connect()
    let step: Awaited<ReturnType<typeof approvePreview>>
    try {
      await client.query('begin')
      step = await approvePreview(client, previewDepsOf(deps), {
        bindingId,
        previewId,
        headSha: body.headSha,
        actor: actorOf(c),
      })
      await client.query('commit')
    } catch (error) {
      await client.query('rollback').catch(() => {})
      throw error
    } finally {
      client.release()
    }
    const [row] = await rows(deps, 'select * from plane_git_previews where preview_id=$1', [
      previewId,
    ])
    return c.json({
      data: {
        outcome: step.outcome,
        deploymentId: step.deploymentId,
        preview: row ? mapPreview(row) : null,
      },
    })
  })

  app.delete(`${base}/previews/:previewId`, async (c) => {
    const bindingId = await bindingFor(deps, scope(c))
    const previewId = parse(resourceId, c.req.param('previewId'))
    parse(emptyBody, await readJsonOrEmpty(c, 1024))
    const [existing] = await rows(
      deps,
      'select status from plane_git_previews where preview_id=$1 and binding_id=$2',
      [previewId, bindingId]
    )
    if (!existing) throw new OfControlError(404, 'Preview not found', 'OF_PREVIEW_NOT_FOUND')
    await deps.pool.query(
      `update plane_git_previews
          set status='TEARDOWN_PENDING', teardown_status='DELETED', updated_at=now()
        where preview_id=$1 and status in ${sqlFragment(PREVIEW_LIVE_SQL)} and status<>'TEARDOWN_PENDING'`,
      [previewId]
    )
    // Retries a pending teardown too; a terminal preview is a no-op.
    await teardownPreviews(deps, [previewId])
    const [row] = await rows(deps, 'select * from plane_git_previews where preview_id=$1', [
      previewId,
    ])
    return c.json({ data: { preview: row ? mapPreview(row) : null } })
  })

  // ------------------------------------------------ standalone app previews
  const appBase = appGitScope

  app.get(`${appBase}/preview-settings`, async (c) => {
    const bindingId = await appBindingFor(deps, appScope(c))
    const [row] = await rows(deps, 'select * from plane_git_preview_settings where binding_id=$1', [
      bindingId,
    ])
    c.header('Cache-Control', 'no-store')
    return c.json({ data: { settings: mapAppSettings(deps, row) } })
  })

  app.put(`${appBase}/preview-settings`, async (c) => {
    const bindingId = await appBindingFor(deps, appScope(c))
    const body = parseAppPreviewSettings(await readJson(c, 128 * 1024))
    let teardownIds: string[] = []
    let saved: Record<string, unknown> | undefined
    const client = await deps.pool.connect()
    try {
      await client.query('begin')
      await client.query(
        'insert into plane_git_preview_settings (binding_id) values ($1) on conflict do nothing',
        [bindingId]
      )
      const current = (
        await client.query(
          'select * from plane_git_preview_settings where binding_id=$1 for update',
          [bindingId]
        )
      ).rows[0] as Record<string, unknown>
      let environment = current.environment == null ? null : String(current.environment)
      if (body.environment) {
        const previous = readBuildEnvironment(
          deps.secrets,
          environment,
          secretContexts.gitPreviewSettingsEnvironment(bindingId)
        )
        environment = sealBuildEnvironment(
          deps.secrets,
          resolveBuildEnvironment(body.environment, previous),
          secretContexts.gitPreviewSettingsEnvironment(bindingId)
        )
      }
      saved = (
        await client.query(
          `update plane_git_preview_settings
              set enabled=coalesce($2, enabled),
                  ttl_seconds=coalesce($3, ttl_seconds),
                  approval_label=case when $4::boolean then $5 else approval_label end,
                  access_mode=coalesce($6, access_mode),
                  idle_stop_after_seconds=case when $7::boolean then $8 else idle_stop_after_seconds end,
                  instance_preset=coalesce($9, instance_preset),
                  port_name=case when $10::boolean then $11 else port_name end,
                  volume_mode=coalesce($12, volume_mode),
                  ephemeral_volume_size_gb=coalesce($13, ephemeral_volume_size_gb),
                  environment=$14,
                  updated_at=now()
            where binding_id=$1
            returning *`,
          [
            bindingId,
            body.enabled ?? null,
            body.ttlSeconds ?? null,
            body.approvalLabel !== undefined,
            body.approvalLabel ?? null,
            body.accessMode ?? null,
            body.idleStopAfterSeconds !== undefined,
            body.idleStopAfterSeconds ?? null,
            body.instancePreset ?? null,
            body.portName !== undefined,
            body.portName ?? null,
            body.volumeMode ?? null,
            body.ephemeralVolumeSizeGb ?? null,
            environment,
          ]
        )
      ).rows[0] as Record<string, unknown>
      if (saved.enabled !== true) {
        // Turning previews off removes every live preview of the app.
        const marked = await client.query(
          `update plane_git_previews
              set status='TEARDOWN_PENDING', teardown_status='DELETED', updated_at=now()
            where binding_id=$1 and status in ${sqlFragment(PREVIEW_LIVE_SQL)} and status<>'TEARDOWN_PENDING'
            returning preview_id`,
          [bindingId]
        )
        teardownIds = marked.rows.map((r) => String(r.preview_id))
      }
      await client.query('commit')
    } catch (error) {
      await client.query('rollback').catch(() => {})
      throw error
    } finally {
      client.release()
    }
    if (teardownIds.length) await teardownPreviews(deps, teardownIds)
    c.header('Cache-Control', 'no-store')
    return c.json({
      data: { settings: mapAppSettings(deps, saved), tornDown: teardownIds.length },
    })
  })

  app.get(`${appBase}/previews`, async (c) => {
    const bindingId = await appBindingFor(deps, appScope(c))
    const query = parse(previewListQuery, c.req.query())
    const limit = Math.min(Math.max(Number(query.limit ?? '50'), 1), 200)
    const list = await rows(
      deps,
      `select * from plane_git_previews
        where binding_id=$1 ${query.state === 'live' ? `and status in ${PREVIEW_LIVE_SQL}` : ''}
        order by (status in ${PREVIEW_LIVE_SQL}) desc, updated_at desc, preview_id desc
        limit $2`,
      [bindingId, limit]
    )
    return c.json({ data: { previews: list.map(mapPreview) } })
  })

  app.get(`${appBase}/previews/:previewId`, async (c) => {
    const bindingId = await appBindingFor(deps, appScope(c))
    const previewId = parse(resourceId, c.req.param('previewId'))
    const [row] = await rows(
      deps,
      'select * from plane_git_previews where preview_id=$1 and binding_id=$2',
      [previewId, bindingId]
    )
    if (!row) throw new OfControlError(404, 'Preview not found', 'OF_PREVIEW_NOT_FOUND')
    return c.json({ data: { preview: mapPreview(row) } })
  })

  app.post(`${appBase}/previews/:previewId/link`, async (c) => {
    const bindingId = await appBindingFor(deps, appScope(c))
    const previewId = parse(resourceId, c.req.param('previewId'))
    parse(emptyBody, await readJsonOrEmpty(c, 1024))
    const [row] = await rows(
      deps,
      'select * from plane_git_previews where preview_id=$1 and binding_id=$2',
      [previewId, bindingId]
    )
    if (!row) throw new OfControlError(404, 'Preview not found', 'OF_PREVIEW_NOT_FOUND')
    const preview = mapPreview(row)
    let accessUrl: string | null = null
    if (preview.status === 'ACTIVE') {
      if (preview.accessMode === 'PUBLIC') accessUrl = preview.url
      else if (row.access_token != null) {
        const token = deps.secrets.decrypt(
          String(row.access_token),
          secretContexts.gitPreviewAccessToken(previewId)
        )
        accessUrl = `${preview.url}?${PREVIEW_TOKEN_PARAM}=${encodeURIComponent(token)}`
      }
    }
    c.header('Cache-Control', 'no-store')
    return c.json({ data: { preview, accessUrl } })
  })

  app.post(`${appBase}/previews/:previewId/approve`, async (c) => {
    const bindingId = await appBindingFor(deps, appScope(c))
    const previewId = parse(resourceId, c.req.param('previewId'))
    const body = parse(approvePreviewInput, await readJson(c, 1024))
    const client = await deps.pool.connect()
    let step: Awaited<ReturnType<typeof approvePreview>>
    try {
      await client.query('begin')
      step = await approvePreview(client, previewDepsOf(deps), {
        bindingId,
        previewId,
        headSha: body.headSha,
        actor: actorOf(c),
      })
      await client.query('commit')
    } catch (error) {
      await client.query('rollback').catch(() => {})
      throw error
    } finally {
      client.release()
    }
    const [row] = await rows(deps, 'select * from plane_git_previews where preview_id=$1', [
      previewId,
    ])
    return c.json({
      data: {
        outcome: step.outcome,
        deploymentId: step.deploymentId,
        preview: row ? mapPreview(row) : null,
      },
    })
  })

  app.post(`${appBase}/previews/:previewId/resume`, async (c) => {
    const bindingId = await appBindingFor(deps, appScope(c))
    const previewId = parse(resourceId, c.req.param('previewId'))
    parse(emptyBody, await readJsonOrEmpty(c, 1024))
    const [existing] = await rows(
      deps,
      'select status from plane_git_previews where preview_id=$1 and binding_id=$2',
      [previewId, bindingId]
    )
    if (!existing) throw new OfControlError(404, 'Preview not found', 'OF_PREVIEW_NOT_FOUND')
    if (!['ACTIVE', 'IDLE_STOPPED'].includes(String(existing.status))) {
      throw new OfControlError(
        409,
        `Preview is ${existing.status}; only a live preview can be resumed`,
        'OF_PREVIEW_INVALID_STATE'
      )
    }
    const resumed = await resumeAppPreview(
      { pool: deps.pool, signing: deps.signing ?? null, secrets: deps.secrets },
      previewId,
      { bindingId }
    )
    const [row] = await rows(deps, 'select * from plane_git_previews where preview_id=$1', [
      previewId,
    ])
    return c.json({
      data: {
        preview: row ? mapPreview(row) : null,
        resumed: resumed.outcome === 'RESUMED',
      },
    })
  })

  app.delete(`${appBase}/previews/:previewId`, async (c) => {
    const bindingId = await appBindingFor(deps, appScope(c))
    const previewId = parse(resourceId, c.req.param('previewId'))
    parse(emptyBody, await readJsonOrEmpty(c, 1024))
    const [existing] = await rows(
      deps,
      'select status from plane_git_previews where preview_id=$1 and binding_id=$2',
      [previewId, bindingId]
    )
    if (!existing) throw new OfControlError(404, 'Preview not found', 'OF_PREVIEW_NOT_FOUND')
    await deps.pool.query(
      `update plane_git_previews
          set status='TEARDOWN_PENDING', teardown_status='DELETED', updated_at=now()
        where preview_id=$1 and status in ${sqlFragment(PREVIEW_LIVE_SQL)} and status<>'TEARDOWN_PENDING'`,
      [previewId]
    )
    await teardownPreviews(deps, [previewId])
    const [row] = await rows(deps, 'select * from plane_git_previews where preview_id=$1', [
      previewId,
    ])
    return c.json({ data: { preview: row ? mapPreview(row) : null } })
  })
}
