/** Trusted-runner image-build queue endpoints (image build pipeline §4.3). */
import type { Hono } from 'hono'
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { z } from 'zod'
import { OfControlError } from 'openflare-control'
import { requireBuildRunner } from '../buildRunnerAuth.js'
import {
  appBuildBaseImageSchema,
  appBuildDetectionSchema,
  appBuildFrameworkSchema,
} from '../appBuildSchemas.js'
import {
  IMAGE_BUILD_EFFECTIVE_DOCKERFILE_BYTES,
  IMAGE_BUILD_EVENT_METADATA_RESERVE_BYTES,
  IMAGE_BUILD_MAX_BASE_IMAGES,
  IMAGE_BUILD_METADATA_BYTES,
  IMAGE_BUILD_STAGE_LOG_BYTES,
  IMAGE_BUILD_STAGES,
  claimNextImageBuild,
  failImageBuild,
  heartbeatImageBuild,
  loadImageBuildRedactionValues,
  lockImageBuildContext,
  recordImageBuildStageLog,
  releaseImageBuild,
  transitionImageBuildState,
} from '../imageBuilds.js'
import { jsonbTextByteLength } from '../jsonbText.js'
import { completeImageBuild } from '../imageBuildCompletion.js'
import { auditHint } from '../audit.js'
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
    baseImages: z
      .array(appBuildBaseImageSchema)
      .max(IMAGE_BUILD_MAX_BASE_IMAGES)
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
  // The event column CHECK measures `octet_length(metadata::text)`, which adds
  // whitespace to the compact JSON measured above. Reserve the room the core
  // adds for `attempt`, the resolution summary and `errorCode`, so a payload
  // that fits here can never fail the column constraint (a 500) after the
  // build row has already moved.
  if (
    !encoded ||
    jsonbTextByteLength(clean) + IMAGE_BUILD_EVENT_METADATA_RESERVE_BYTES >
      IMAGE_BUILD_METADATA_BYTES
  ) {
    throw new OfControlError(400, 'metadata exceeds the 16 KiB limit')
  }
  return clean
}

/** A context fetch may not outlive this bound. A stalled object store would
 * otherwise hold the runner's request open until its lease expires and every
 * retry pays the same hung read again. */
export const BUILD_CONTEXT_FETCH_TIMEOUT_MS = 2 * 60_000

/** Read one stored context object once into a local temp file while hashing
 * it, so the runner is served a verified spooled copy instead of a second
 * full read from the object store. The read stops as soon as the object
 * exceeds its pinned byte count, and the deadline destroys a stalled source:
 * neither a lying store nor a hung one can make the plane buffer an
 * unbounded object or wait forever. */
async function spoolContext(
  source: Readable,
  expectedBytes: number,
  timeoutMs: number
): Promise<{ dir: string; path: string; sha256: string; bytes: number }> {
  const dir = await mkdtemp(join(tmpdir(), 'of-build-context-'))
  const path = join(dir, 'context')
  const hash = createHash('sha256')
  let bytes = 0
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    source.destroy(new Error('build context fetch timed out'))
  }, timeoutMs)
  timer.unref()
  const counting = async function* () {
    for await (const chunk of source) {
      const buffer = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk)
      bytes += buffer.byteLength
      if (bytes > expectedBytes) {
        throw new OfControlError(
          409,
          'Build context object does not match its pinned SHA-256',
          'OF_BUILD_CONTEXT_INTEGRITY'
        )
      }
      hash.update(buffer)
      yield buffer
    }
  }
  try {
    await pipeline(counting(), createWriteStream(path, { mode: 0o600 }))
  } catch (error) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
    if (error instanceof OfControlError) throw error
    if (timedOut) {
      throw new OfControlError(
        504,
        'Build context fetch did not complete in time',
        'OF_BUILD_CONTEXT_TIMEOUT'
      )
    }
    throw error
  } finally {
    clearTimeout(timer)
  }
  return { dir, path, sha256: hash.digest('hex'), bytes }
}

export function registerImageBuilds(app: Hono, deps: AdminDeps): void {
  // Redaction material is re-derived from durable state on every report, not
  // kept in this process after the claim: a restarted plane or another
  // replica serves later stage logs and state reports for the same attempt.
  const attemptSecretValues = async (build: string, attemptNumber: number) => [
    deps.buildRunnerToken,
    ...(await loadImageBuildRedactionValues(deps.pool, build, attemptNumber, {
      pushCredentialProvider: deps.imageBuilds?.pushCredentialProvider,
      secrets: deps.secrets,
    })),
  ]
  const redactorFor = async (build: string, attemptNumber: number): Promise<Redactor> =>
    new Redactor(await attemptSecretValues(build, attemptNumber))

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
    const redactor = await redactorFor(id, body.attempt)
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
    const source = await store.open(access.storageKey)
    if (!source) {
      throw new OfControlError(410, 'Build context upload has expired', 'OF_BUILD_CONTEXT_EXPIRED')
    }
    const spooled = await spoolContext(
      source,
      access.bytes,
      deps.imageBuilds?.contextFetchTimeoutMs ?? BUILD_CONTEXT_FETCH_TIMEOUT_MS
    )
    if (spooled.sha256 !== access.sha256 || spooled.bytes !== access.bytes) {
      await rm(spooled.dir, { recursive: true, force: true }).catch(() => undefined)
      throw new OfControlError(
        409,
        'Build context object does not match its pinned SHA-256',
        'OF_BUILD_CONTEXT_INTEGRITY'
      )
    }
    const body = createReadStream(spooled.path)
    const dispose = () => {
      void rm(spooled.dir, { recursive: true, force: true }).catch(() => undefined)
    }
    body.once('close', dispose)
    body.once('error', dispose)
    // Diagnostic: a runner reporting "0 compressed bytes read" means the
    // stream it received was empty even though this handler verified the
    // spool. Log the spool facts so a truncation can be attributed to the
    // spool, the read or the transfer instead of guessed at.
    console.log(
      `[image-builds] context ${id} attempt ${parsedAttempt}: ` +
        `spooled=${spooled.bytes} claimed=${access.bytes} path=${spooled.path}`
    )
    return new Response(Readable.toWeb(body) as never, {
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
    const redactor = await redactorFor(id, body.attempt)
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
    const result = await completeImageBuild(deps, c, {
      buildId: id,
      runnerId: body.runnerId,
      attempt: body.attempt,
      digest: body.digest,
      imageRef: body.imageRef,
    })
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
  })

  app.post('/api/internal/image-builds/jobs/:buildId/release', async (c) => {
    const id = parse(buildId, c.req.param('buildId'))
    const body = parse(attemptBody, await readJson(c, 16 * 1024))
    const job = await releaseImageBuild(deps.pool, id, body, { metrics: deps.metrics })
    return c.json({ data: { job } })
  })

  app.post('/api/internal/image-builds/jobs/:buildId/fail', async (c) => {
    const id = parse(buildId, c.req.param('buildId'))
    const body = parse(failBody, await readJson(c, 64 * 1024))
    const secretValues = await attemptSecretValues(id, body.attempt)
    const redactor = new Redactor(secretValues)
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
      { metrics: deps.metrics, notificationSecrets: secretValues }
    )
    // The fail route is audited for every terminal report. Name the
    // deliberate leak rejection in it so operators can alert on the guard
    // without the event ever carrying a matched value.
    if (body.errorCode === 'BUILD_SECRET_LEAK') {
      auditHint(c, { details: { errorCode: body.errorCode } })
    }
    return c.json({ data: { job } })
  })
}
