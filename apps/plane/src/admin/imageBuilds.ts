/** Trusted-runner image-build queue endpoints (image build pipeline §4.3). */
import type { Hono } from 'hono'
import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import { z } from 'zod'
import { OfControlError } from 'openflare-control'
import { requireBuildRunner } from '../buildRunnerAuth.js'
import { appBuildDetectionSchema, appBuildFrameworkSchema } from '../appBuildSchemas.js'
import {
  IMAGE_BUILD_EFFECTIVE_DOCKERFILE_BYTES,
  IMAGE_BUILD_METADATA_BYTES,
  IMAGE_BUILD_STAGE_LOG_BYTES,
  IMAGE_BUILD_STAGES,
  claimNextImageBuild,
  failImageBuild,
  heartbeatImageBuild,
  lockImageBuildContext,
  recordImageBuildStageLog,
  releaseImageBuild,
  transitionImageBuildState,
  type ImageBuildClaim,
} from '../imageBuilds.js'
import { completeImageBuild } from '../imageBuildCompletion.js'
import { Redactor, sanitizeJson } from '../redaction.js'
import { type AdminDeps, parse, readJson } from './context.js'

const buildId = z.string().regex(/^bld_[0-9a-f]{24}$/)
const runnerId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/)
const attempt = z.number().int().positive().max(2_147_483_647)
const metadata = z.record(z.string(), z.unknown()).optional()
const claimBody = z.object({ runnerId }).strict()
const attemptBody = z.object({ runnerId, attempt }).strict()
const stateBody = attemptBody
  .extend({
    state: z.enum(['PREPARING', 'BUILDING', 'PUSHING']),
    step: z.string().max(64).optional(),
    message: z.string().max(2048).nullable().optional(),
    metadata: metadata,
    // Runner-reported resolution (image build pipeline §10). All optional:
    // an omitted field keeps the value stored at enqueue (or by an earlier
    // attempt). `detection` wins over the standalone framework/templateId.
    resolvedStrategy: z.enum(['dockerfile', 'generated']).optional(),
    framework: appBuildFrameworkSchema.nullable().optional(),
    templateId: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9@._-]{0,127}$/)
      .nullable()
      .optional(),
    detection: appBuildDetectionSchema.nullable().optional(),
    effectiveDockerfile: z
      .string()
      .max(IMAGE_BUILD_EFFECTIVE_DOCKERFILE_BYTES)
      .nullable()
      .optional(),
  })
  .strict()
const logBody = attemptBody
  .extend({
    stdout: z.string(),
    stderr: z.string(),
    truncated: z.boolean(),
  })
  .strict()
const completeBody = attemptBody
  .extend({
    digest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
    imageRef: z.string().min(1).max(512),
  })
  .strict()
const failBody = attemptBody
  .extend({
    errorCode: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/),
    errorMessage: z.string().max(2048).nullable().optional(),
    step: z.string().max(64).optional(),
    message: z.string().max(2048).nullable().optional(),
    metadata: metadata,
  })
  .strict()

function imageBuildsEnabled(deps: AdminDeps): boolean {
  return deps.imageBuilds?.enabled === true
}

function assertImageBuildsEnabled(deps: AdminDeps): void {
  if (!imageBuildsEnabled(deps)) {
    throw new OfControlError(
      409,
      'Image builds are disabled on this control plane',
      'OF_IMAGE_BUILDS_DISABLED'
    )
  }
}

function redactMetadataKeys(value: unknown, redactor: Redactor, depth = 0): unknown {
  if (depth >= 5) return value
  if (Array.isArray(value)) {
    return value.map((entry) => redactMetadataKeys(entry, redactor, depth + 1))
  }
  if (!value || typeof value !== 'object') return value
  const out: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    out[redactor.redact(key)] = redactMetadataKeys(entry, redactor, depth + 1)
  }
  return out
}

function boundedRedactedMetadata(
  value: Record<string, unknown> | undefined,
  redactor: Redactor
): Record<string, unknown> {
  if (value === undefined) return {}
  const sanitized = sanitizeJson(redactMetadataKeys(value, redactor), {
    maxDepth: 5,
    maxEntries: 50,
    maxString: 2048,
    redactString: (text) => redactor.redact(text),
  }) as Record<string, unknown>
  let encoded: string | undefined
  let clean: Record<string, unknown>
  try {
    // Keys are runner-controlled text too. Redact the encoded object once so
    // a credential cannot be persisted by moving it into a property name.
    encoded = redactor.redact(JSON.stringify(sanitized))
    clean = JSON.parse(encoded) as Record<string, unknown>
  } catch {
    throw new OfControlError(400, 'metadata must be JSON-serializable')
  }
  if (!encoded || Buffer.byteLength(encoded, 'utf8') > IMAGE_BUILD_METADATA_BYTES) {
    throw new OfControlError(400, 'metadata exceeds the 16 KiB limit')
  }
  return clean
}

async function digestOf(stream: Readable): Promise<{ sha256: string; bytes: number }> {
  const hash = createHash('sha256')
  let bytes = 0
  for await (const chunk of stream) {
    const buffer = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk)
    bytes += buffer.byteLength
    hash.update(buffer)
  }
  return { sha256: hash.digest('hex'), bytes }
}

export function registerImageBuilds(app: Hono, deps: AdminDeps): void {
  // Memory-only redaction material for the lifetime of one attempt. The values
  // are exactly the values already placed in that attempt's claim response;
  // they are never written to Postgres or log rows. A small FIFO bound keeps a
  // long-lived plane from accumulating one entry per historical build.
  const attemptSecrets = new Map<string, string[]>()
  const rememberAttemptSecrets = (claim: ImageBuildClaim): void => {
    const key = `${claim.buildId}:${claim.attempt}`
    attemptSecrets.delete(key)
    const values = [
      claim.push.username,
      claim.push.password,
      ...claim.buildEnvironment.filter((entry) => entry.secret).map((entry) => entry.value),
    ]
    attemptSecrets.set(key, values)
    while (attemptSecrets.size > 1024) {
      const oldest = attemptSecrets.keys().next().value
      if (oldest === undefined) break
      attemptSecrets.delete(oldest)
    }
  }
  const attemptSecretValues = (build: string, attemptNumber: number) => [
    deps.buildRunnerToken,
    ...(attemptSecrets.get(`${build}:${attemptNumber}`) ?? []),
  ]
  const redactorFor = (build: string, attemptNumber: number): Redactor =>
    new Redactor(attemptSecretValues(build, attemptNumber))

  app.use('/api/internal/image-builds/*', async (c, next) => {
    c.header('Cache-Control', 'no-store')
    requireBuildRunner(c, deps)
    await next()
  })

  app.post('/api/internal/image-builds/jobs/claim', async (c) => {
    assertImageBuildsEnabled(deps)
    const body = parse(claimBody, await readJson(c, 16 * 1024))
    const job = await claimNextImageBuild(deps.pool, body.runnerId, {
      leaseMs: deps.imageBuilds?.leaseMs,
      limits: deps.imageBuilds?.limits,
      pushCredentialProvider: deps.imageBuilds?.pushCredentialProvider,
      secrets: deps.secrets,
      metrics: deps.metrics,
    })
    if (job) rememberAttemptSecrets(job)
    return c.json({ data: { job } })
  })

  app.post('/api/internal/image-builds/jobs/:buildId/heartbeat', async (c) => {
    const id = parse(buildId, c.req.param('buildId'))
    const body = parse(attemptBody, await readJson(c, 16 * 1024))
    const job = await heartbeatImageBuild(deps.pool, id, body, {
      leaseMs: deps.imageBuilds?.leaseMs,
      metrics: deps.metrics,
    })
    return c.json({ data: { job } })
  })

  app.post('/api/internal/image-builds/jobs/:buildId/state', async (c) => {
    const id = parse(buildId, c.req.param('buildId'))
    // The state body may carry the rendered Dockerfile (256 KiB cap) plus its
    // detection evidence; JSON escaping can expand that further, so the read
    // cap sits well above the field caps the core enforces.
    const body = parse(stateBody, await readJson(c, 1024 * 1024))
    const redactor = redactorFor(id, body.attempt)
    const job = await transitionImageBuildState(
      deps.pool,
      id,
      {
        ...body,
        step: body.step == null ? undefined : redactor.redact(body.step).slice(0, 64),
        message: body.message == null ? null : redactor.redact(body.message).slice(0, 2048),
        metadata: boundedRedactedMetadata(body.metadata, redactor),
        // A secret value must never be persisted inside the rendered
        // Dockerfile or the detection evidence (pipeline §14): redact with
        // the attempt's memory-only credential material before storage.
        effectiveDockerfile:
          body.effectiveDockerfile == null ? null : redactor.redact(body.effectiveDockerfile),
        detection:
          body.detection == null
            ? null
            : (JSON.parse(redactor.redact(JSON.stringify(body.detection))) as never),
      },
      { leaseMs: deps.imageBuilds?.leaseMs, metrics: deps.metrics }
    )
    return c.json({ data: { job } })
  })

  app.get('/api/internal/image-builds/jobs/:buildId/context', async (c) => {
    const store = deps.containerUploadStore
    if (!store) {
      throw new OfControlError(
        503,
        'Container upload object store is not configured',
        'OF_BUILD_CONTEXT_STORE_UNAVAILABLE'
      )
    }
    const id = parse(buildId, c.req.param('buildId'))
    const runner = c.req.header('x-openflare-runner-id') ?? c.req.query('runnerId') ?? ''
    const attemptValue = Number(
      c.req.header('x-openflare-build-attempt') ?? c.req.query('attempt') ?? ''
    )
    const parsedRunner = parse(runnerId, runner)
    const parsedAttempt = parse(attempt, attemptValue)
    const access = await lockImageBuildContext(
      deps.pool,
      id,
      {
        runnerId: parsedRunner,
        attempt: parsedAttempt,
      },
      { metrics: deps.metrics }
    )
    const verifyStream = await store.open(access.storageKey)
    if (!verifyStream) {
      throw new OfControlError(410, 'Build context upload has expired', 'OF_BUILD_CONTEXT_EXPIRED')
    }
    const digest = await digestOf(verifyStream)
    if (digest.sha256 !== access.sha256 || digest.bytes !== access.bytes) {
      throw new OfControlError(
        409,
        'Build context object does not match its pinned SHA-256',
        'OF_BUILD_CONTEXT_INTEGRITY'
      )
    }
    const responseStream = await store.open(access.storageKey)
    if (!responseStream) {
      throw new OfControlError(410, 'Build context upload has expired', 'OF_BUILD_CONTEXT_EXPIRED')
    }
    return new Response(Readable.toWeb(responseStream) as never, {
      status: 200,
      headers: {
        'content-type': 'application/gzip',
        'content-length': String(access.bytes),
        'x-openflare-context-sha256': access.sha256,
        'cache-control': 'no-store',
      },
    })
  })

  app.put('/api/internal/image-builds/jobs/:buildId/logs/:stage', async (c) => {
    const id = parse(buildId, c.req.param('buildId'))
    const stage = parse(z.enum(IMAGE_BUILD_STAGES), c.req.param('stage'))
    const body = parse(logBody, await readJson(c, 2 * IMAGE_BUILD_STAGE_LOG_BYTES + 16 * 1024))
    if (body.stdout.includes('\0') || body.stderr.includes('\0')) {
      throw new OfControlError(400, 'Invalid log text')
    }
    const redactor = redactorFor(id, body.attempt)
    const stdout = redactor.redact(body.stdout)
    const stderr = redactor.redact(body.stderr)
    if (
      Buffer.byteLength(stdout, 'utf8') + Buffer.byteLength(stderr, 'utf8') >
      IMAGE_BUILD_STAGE_LOG_BYTES
    ) {
      throw new OfControlError(
        413,
        'Stage log exceeds the 2 MiB per-stage limit',
        'OF_BUILD_STAGE_LOG_TOO_LARGE'
      )
    }
    const written = await recordImageBuildStageLog(
      deps.pool,
      id,
      {
        ...body,
        stage,
        stdout,
        stderr,
      },
      { metrics: deps.metrics }
    )
    return c.json({ data: written })
  })

  app.post('/api/internal/image-builds/jobs/:buildId/complete', async (c) => {
    const id = parse(buildId, c.req.param('buildId'))
    const body = parse(completeBody, await readJson(c, 64 * 1024))
    try {
      const result = await completeImageBuild(deps, c, {
        buildId: id,
        runnerId: body.runnerId,
        attempt: body.attempt,
        digest: body.digest,
        imageRef: body.imageRef,
      })
      attemptSecrets.delete(`${id}:${body.attempt}`)
      if (result.replayed) c.set('auditHandled', true)
      return c.json({
        data: {
          job: result.job,
          deploymentId: result.deploymentId,
          digest: result.digest,
          imageRef: result.imageRef,
          revision: result.revision,
          replayed: result.replayed,
        },
      })
    } catch (error) {
      if (
        error instanceof OfControlError &&
        (error.errorCode === 'OF_BUILD_MANIFEST_UNRESOLVED' ||
          error.errorCode === 'OF_BUILD_DIGEST_MISMATCH')
      ) {
        attemptSecrets.delete(`${id}:${body.attempt}`)
      }
      throw error
    }
  })

  app.post('/api/internal/image-builds/jobs/:buildId/release', async (c) => {
    const id = parse(buildId, c.req.param('buildId'))
    const body = parse(attemptBody, await readJson(c, 16 * 1024))
    const job = await releaseImageBuild(deps.pool, id, body, { metrics: deps.metrics })
    attemptSecrets.delete(`${id}:${body.attempt}`)
    return c.json({ data: { job } })
  })

  app.post('/api/internal/image-builds/jobs/:buildId/fail', async (c) => {
    const id = parse(buildId, c.req.param('buildId'))
    const body = parse(failBody, await readJson(c, 64 * 1024))
    const redactor = redactorFor(id, body.attempt)
    const errorMessage =
      body.errorMessage == null ? null : redactor.redact(body.errorMessage).slice(0, 2048)
    const job = await failImageBuild(
      deps.pool,
      id,
      {
        ...body,
        errorMessage,
        step: body.step == null ? undefined : redactor.redact(body.step).slice(0, 64),
        message: body.message == null ? errorMessage : redactor.redact(body.message).slice(0, 2048),
        metadata: boundedRedactedMetadata(body.metadata, redactor),
      },
      { metrics: deps.metrics, notificationSecrets: attemptSecretValues(id, body.attempt) }
    )
    attemptSecrets.delete(`${id}:${body.attempt}`)
    return c.json({ data: { job } })
  })
}
