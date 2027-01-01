/**
 * Mediated read-only container exec contract (plane side).
 *
 * The plane mints a bounded CONTAINER_EXEC op; the cell-controller hands it
 * to the runner; the runner executes one fixed argv template through Docker
 * without a shell. Output bytes are inline in the terminal op because they
 * are tightly capped (512 KiB stdout / 64 KiB stderr before base64).
 */
import { z } from 'zod'

export const CONTAINER_EXEC_OP_KIND = 'CONTAINER_EXEC'
export const CONTAINER_EXEC_CAPABILITY = 'containerExec'
export const CONTAINER_EXEC_MAX_STDOUT_BYTES = 512 * 1024
export const CONTAINER_EXEC_MAX_STDERR_BYTES = 64 * 1024
export const CONTAINER_EXEC_MIN_TIMEOUT_MS = 1_000
export const CONTAINER_EXEC_MAX_TIMEOUT_MS = 120_000
export const CONTAINER_EXEC_DEFAULT_TIMEOUT_MS = 30_000
/** Slack after the command timeout for controller polling/result readback. */
export const CONTAINER_EXEC_OP_SLACK_MS = 60_000
export const CONTAINER_EXEC_MAX_ACTIVE_PER_CONTAINER = 4
export const CONTAINER_EXEC_MAX_ACTIVE_PER_CELL = 32
/** A single team may not monopolize the cell's exec budget: on a shared
 * cell, 32 concurrent execs from one tenant would starve every other. */
export const CONTAINER_EXEC_MAX_ACTIVE_PER_TEAM_PER_CELL = 8

const pgName = z.string().regex(/^[A-Za-z0-9_.-]{1,63}$/)
const execPath = z.string().min(1).max(1024)

/** Broad transport shape; exact per-kind field/path semantics are enforced by
 * validateContainerExecCommand (and again controller/runner-side). */
export const containerExecCommandInput = z.discriminatedUnion('type', [
  z.object({ type: z.literal('readFile'), path: execPath }).strict(),
  z.object({ type: z.literal('listDirectory'), path: execPath }).strict(),
  z
    .object({
      type: z.literal('postgresDump'),
      database: pgName,
      user: pgName.optional(),
    })
    .strict(),
])
export type ContainerExecCommandInput = z.infer<typeof containerExecCommandInput>

export const containerExecInput = z
  .object({
    command: containerExecCommandInput,
    replica: z.number().int().min(0).max(7).optional(),
    timeoutMs: z
      .number()
      .int()
      .min(CONTAINER_EXEC_MIN_TIMEOUT_MS)
      .max(CONTAINER_EXEC_MAX_TIMEOUT_MS)
      .optional(),
  })
  .strict()
export type ContainerExecInput = z.infer<typeof containerExecInput>

function validPath(path: string, allowRoot: boolean): boolean {
  if (!path.startsWith('/') || path.length > 1024 || (path.endsWith('/') && path !== '/'))
    return false
  if (path === '/') return allowRoot
  if (
    [...path].some((char) => {
      const code = char.charCodeAt(0)
      return code < 32 || ';&|<>`$'.includes(char)
    })
  )
    return false
  const segments = path.slice(1).split('/')
  if (segments.some((part) => part === '' || part === '.' || part === '..')) return false
  return !['/proc', '/sys', '/dev', '/run/secrets'].some(
    (forbidden) => path === forbidden || path.startsWith(`${forbidden}/`)
  )
}

/** Exact read-only template validation mirrored by the runtime. Throws a
 * plain Error; route code turns it into a 400 through the zod parse boundary. */
export function validateContainerExecCommand(command: ContainerExecCommandInput): void {
  if (command.type === 'readFile' && !validPath(command.path, false))
    throw new Error('Invalid request: command.path is not an allowed absolute file path')
  if (command.type === 'listDirectory' && !validPath(command.path, true))
    throw new Error('Invalid request: command.path is not an allowed absolute directory path')
}

function base64Within(maxBytes: number) {
  return z
    .string()
    .regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/)
    .refine((value) => Buffer.from(value, 'base64').byteLength <= maxBytes)
}

/** Strict DONE result accepted on the internal ack. Non-zero exitCode is not
 * a failure: it is truthful output of a completed read-only command. */
export const containerExecDoneResult = z
  .object({
    instance: z
      .string()
      .min(1)
      .max(128)
      .regex(/^[A-Za-z0-9_.-]+$/),
    exitCode: z.number().int().min(-1).max(255),
    stdoutBase64: base64Within(CONTAINER_EXEC_MAX_STDOUT_BYTES),
    stderrBase64: base64Within(CONTAINER_EXEC_MAX_STDERR_BYTES),
    stdoutBytes: z
      .number()
      .int()
      .nonnegative()
      .max(64 * 1024 * 1024),
    stderrBytes: z
      .number()
      .int()
      .nonnegative()
      .max(64 * 1024 * 1024),
    stdoutTruncated: z.boolean(),
    stderrTruncated: z.boolean(),
    durationMs: z
      .number()
      .int()
      .nonnegative()
      .max(CONTAINER_EXEC_MAX_TIMEOUT_MS + 10_000),
  })
  .strict()
  .superRefine((value, ctx) => {
    const stdoutLen = Buffer.from(value.stdoutBase64, 'base64').byteLength
    const stderrLen = Buffer.from(value.stderrBase64, 'base64').byteLength
    if (
      value.stdoutBytes < stdoutLen ||
      value.stderrBytes < stderrLen ||
      value.stdoutTruncated !== value.stdoutBytes > stdoutLen ||
      value.stderrTruncated !== value.stderrBytes > stderrLen
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'byte counts/truncation flags must match the bounded captured output',
      })
    }
  })
export type ContainerExecDoneResult = z.infer<typeof containerExecDoneResult>

export function parseContainerExecDoneResult(value: unknown): ContainerExecDoneResult | null {
  const parsed = containerExecDoneResult.safeParse(value)
  return parsed.success ? parsed.data : null
}

/** Terminally expire undelivered/unacked exec ops and mirror that state onto
 * the team-facing rows. Called on cell polls and team reads; the generic op
 * deadline therefore remains truthful even when a cell never executes it. */
export async function expireContainerExecs(db: {
  query: (text: string, values?: unknown[]) => Promise<unknown>
}): Promise<void> {
  await db.query(
    `with expired_ops as (
       update plane_cell_ops
          set status='EXPIRED', error='container exec expired', finished_at=clock_timestamp()
        where kind='CONTAINER_EXEC' and status='PENDING' and expires_at <= now()
        returning id
     ), mirrored as (
       update plane_container_execs e
          set status='EXPIRED', error='container exec expired', finished_at=now()
         from expired_ops x
        where e.op_id=x.id and e.status in ('PENDING','RUNNING')
        returning e.id
     )
     update plane_container_execs e
        set status='EXPIRED', error=coalesce(e.error, 'container exec expired'), finished_at=coalesce(e.finished_at, now())
       from plane_cell_ops o
      where e.op_id=o.id and o.kind='CONTAINER_EXEC' and o.status='EXPIRED'
        and e.status in ('PENDING','RUNNING')`
  )
}
