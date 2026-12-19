import { AsyncLocalStorage } from 'node:async_hooks'
import { randomBytes } from 'node:crypto'
import type { Context, MiddlewareHandler } from 'hono'
import { matchedRoutes } from 'hono/route'
import { redactText, sanitizeJson } from './redaction.js'

export const REQUEST_ID_SHAPE = /^[A-Za-z0-9._:-]{1,128}$/

export interface ObservabilityContext {
  requestId?: string
  parentRequestId?: string
  principalType?: string
  principalId?: string
  teamId?: string
  routeTemplate?: string
  jobName?: string
}

const LIMITS: Record<keyof ObservabilityContext, number> = {
  requestId: 128,
  parentRequestId: 128,
  principalType: 64,
  principalId: 200,
  teamId: 128,
  routeTemplate: 300,
  jobName: 128,
}

const storage = new AsyncLocalStorage<ObservabilityContext>()

const clean = (value: unknown, max: number): string | undefined =>
  typeof value === 'string' && value.length > 0 ? value.slice(0, max) : undefined

export function observabilityContext(input: ObservabilityContext): ObservabilityContext {
  const out: ObservabilityContext = {}
  for (const key of Object.keys(LIMITS) as Array<keyof ObservabilityContext>) {
    const value = clean(input[key], LIMITS[key])
    if (value) out[key] = value
  }
  return out
}

export function currentObservabilityContext(): ObservabilityContext {
  return { ...(storage.getStore() ?? {}) }
}

export function runWithObservabilityContext<T>(input: ObservabilityContext, fn: () => T): T {
  return storage.run(observabilityContext(input), fn)
}

export function mergeObservabilityContext(input: ObservabilityContext): void {
  const current = storage.getStore()
  if (!current) return
  Object.assign(current, observabilityContext(input))
}

export const newRequestId = (): string => randomBytes(12).toString('hex')
export const newEventId = (): string => `evt_${randomBytes(12).toString('hex')}`
export const newErrorId = (): string => `err_${randomBytes(12).toString('hex')}`

export function runWithJobContext<T>(jobName: string, fn: () => T): T {
  return runWithObservabilityContext({ requestId: newRequestId(), jobName }, fn)
}

type LogLevel = 'debug' | 'info' | 'warn' | 'error'

const LOG_LIMITS = { maxDepth: 4, maxEntries: 30, maxString: 2048 }

export function logPlaneEvent(
  level: LogLevel,
  message: string,
  opts: {
    eventId?: string
    context?: ObservabilityContext
    details?: Record<string, unknown>
  } = {}
): string {
  const eventId = opts.eventId ?? newEventId()
  const context = {
    ...currentObservabilityContext(),
    ...observabilityContext(opts.context ?? {}),
  }
  const details = sanitizeJson(opts.details ?? {}, {
    ...LOG_LIMITS,
    redactString: (text) => redactText(text),
  }) as Record<string, unknown>
  const record: Record<string, unknown> = {
    at: new Date().toISOString(),
    eventId,
    level,
    message: redactText(message).slice(0, 500),
    ...context,
  }
  if (Object.keys(details).length > 0) record.details = details
  const line = JSON.stringify(record)
  if (level === 'error') console.error(line)
  else if (level === 'warn') console.warn(line)
  else if (level === 'debug') console.debug(line)
  else console.log(line)
  return eventId
}

export interface ReportedErrorShape {
  name: string
  message: string
  code?: string
  status?: number
  stack?: string
}

export interface ErrorReport extends ObservabilityContext {
  errorId: string
  eventId: string
  at: string
  level: 'warn' | 'error'
  error: ReportedErrorShape
}

export interface ErrorExportQueue {
  enqueue(report: ErrorReport): void
}

const clip = (text: string, max: number): string =>
  text.length > max ? `${text.slice(0, max)}…[truncated]` : text

function errorStatus(error: unknown): number | undefined {
  const status = (error as { status?: unknown } | null)?.status
  return typeof status === 'number' && status >= 100 && status < 600 ? status : undefined
}

function errorCode(error: unknown): string | undefined {
  const code =
    (error as { errorCode?: unknown } | null)?.errorCode ??
    (error as { code?: unknown } | null)?.code
  return typeof code === 'string' && code.length > 0 ? code.slice(0, 120) : undefined
}

export function buildErrorReport(
  error: unknown,
  opts: {
    errorId?: string
    eventId?: string
    context?: ObservabilityContext
  } = {}
): ErrorReport {
  const status = errorStatus(error)
  const serverFault = status === undefined || status >= 500
  const name = error instanceof Error ? error.name || 'Error' : 'Error'
  const rawMessage = error instanceof Error ? error.message : String(error)
  const shape: ReportedErrorShape = {
    name: clip(redactText(name), 120),
    message: clip(redactText(rawMessage), 2048),
    ...(errorCode(error) ? { code: errorCode(error) } : {}),
    ...(status === undefined ? {} : { status }),
  }
  if (serverFault && error instanceof Error && error.stack) {
    shape.stack = clip(redactText(error.stack), 4096)
  }
  const context = {
    ...currentObservabilityContext(),
    ...observabilityContext(opts.context ?? {}),
  }
  return {
    errorId: opts.errorId ?? newErrorId(),
    eventId: opts.eventId ?? newEventId(),
    at: new Date().toISOString(),
    level: serverFault ? 'error' : 'warn',
    ...context,
    error: shape,
  }
}

export function reportError(
  error: unknown,
  opts: {
    exporter?: ErrorExportQueue
    errorId?: string
    context?: ObservabilityContext
  } = {}
): ErrorReport {
  const report = buildErrorReport(error, opts)
  logPlaneEvent(report.level, 'error reported', {
    eventId: report.eventId,
    context: report,
    details: {
      errorId: report.errorId,
      errorName: report.error.name,
      errorMessage: report.error.message,
      ...(report.error.code ? { errorCode: report.error.code } : {}),
      ...(report.error.status === undefined ? {} : { errorStatus: report.error.status }),
      ...(report.error.stack ? { errorStack: report.error.stack } : {}),
    },
  })
  try {
    opts.exporter?.enqueue(report)
  } catch (enqueueError) {
    logPlaneEvent('warn', 'error exporter enqueue failed', {
      details: {
        error: enqueueError instanceof Error ? enqueueError.message : String(enqueueError),
      },
    })
  }
  return report
}

export function inboundParentRequestId(c: Context): string | undefined {
  const inbound = c.req.header('x-request-id')?.trim()
  return inbound && REQUEST_ID_SHAPE.test(inbound) ? inbound.slice(0, 128) : undefined
}

export function requestContextFromHono(c: Context): ObservabilityContext {
  const route = matchedRoutes(c).find((r) => r.method !== 'ALL')?.path
  const actor = c.get('auditActor') as { kind?: unknown; id?: unknown } | undefined
  let teamId: string | undefined
  try {
    teamId = c.req.param('teamId')
  } catch {
    // ignore: route params are absent on unmatched or non-team routes
  }
  return observabilityContext({
    requestId: c.get('requestId'),
    parentRequestId: c.get('parentRequestId'),
    principalType: typeof actor?.kind === 'string' ? actor.kind : undefined,
    principalId: typeof actor?.id === 'string' ? actor.id : undefined,
    teamId,
    routeTemplate: route,
  })
}

export function requestObservabilityMiddleware(): MiddlewareHandler {
  return async (c, next) => {
    const requestId = c.get('requestId') ?? newRequestId()
    const parentRequestId = c.get('parentRequestId') ?? inboundParentRequestId(c)
    c.set('requestId', requestId)
    if (parentRequestId) c.set('parentRequestId', parentRequestId)
    c.header('x-request-id', requestId)
    await runWithObservabilityContext({ requestId, parentRequestId }, async () => {
      await next()
      try {
        c.res.headers.set('x-request-id', requestId)
      } catch {
        // ignore: immutable/proxied response headers still have the id in logs
      }
    })
  }
}

export function errorIdentityMiddleware(
  opts: { exporter?: ErrorExportQueue } = {}
): MiddlewareHandler {
  return async (c, next) => {
    await next()
    const original = c.res
    if (!original || original.status < 400) return
    if (!(original.headers.get('content-type') ?? '').includes('application/json')) return
    let body: unknown
    try {
      body = await original.clone().json()
    } catch {
      // ignore: a non-JSON or already-consumed body cannot be decorated
      return
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return
    const object = body as Record<string, unknown>
    if (!('error' in object) || typeof object.errorId === 'string') return
    const embedded =
      object.error && typeof object.error === 'object' && !Array.isArray(object.error)
        ? (object.error as Record<string, unknown>)
        : null
    const message =
      typeof embedded?.message === 'string'
        ? embedded.message
        : typeof object.error === 'string'
          ? object.error
          : `HTTP ${original.status}`
    const synthetic = new Error(message)
    Object.assign(synthetic, {
      status: original.status,
      ...(typeof embedded?.code === 'string'
        ? { errorCode: embedded.code }
        : typeof object.error === 'string'
          ? { errorCode: object.error }
          : {}),
    })
    const report = reportError(synthetic, {
      exporter: opts.exporter,
      context: requestContextFromHono(c),
    })
    const headers = new Headers(original.headers)
    headers.delete('content-length')
    c.res = new Response(JSON.stringify({ ...object, errorId: report.errorId }), {
      status: original.status,
      statusText: original.statusText,
      headers,
    })
  }
}
