import { parseComposePs } from './dockerCompose.mjs'

/** Durable failure diagnostics must be useful without ever overwhelming the
 *  500-line job journal. The byte budget applies to the diagnostic payload
 *  before JobStore adds its per-line timestamps; the line budget is deliberately
 *  far below 500 so rollback lines appended afterwards cannot evict it. */
export const FAILURE_DIAGNOSTICS_MAX_BYTES = 64 * 1024
export const FAILURE_DIAGNOSTICS_MAX_LINES = 120
export const FAILURE_DIAGNOSTIC_LINE_MAX_BYTES = 1024
export const FAILURE_COMPOSE_STDERR_MAX_LINES = 40
export const FAILURE_COMPOSE_STDERR_MAX_BYTES = 16 * 1024
export const FAILURE_DOCKER_LOG_TAIL_LINES = 50

const TRUNCATED_NOTICE =
  'diagnostics: truncated: output exceeded the diagnostic byte or line budget'

function byteLength(text) {
  return Buffer.byteLength(text, 'utf8')
}

function truncateUtf8(text, maxBytes) {
  if (maxBytes <= 0) return ''
  const buffer = Buffer.from(text, 'utf8')
  if (buffer.length <= maxBytes) return text
  // A byte cut can split a multi-byte character; decoding replaces it with
  // U+FFFD, which would otherwise grow the line past its byte budget.
  return buffer
    .subarray(0, maxBytes)
    .toString('utf8')
    .replace(/\uFFFD+$/, '')
}

function normalizedLines(text) {
  return String(text)
    .replaceAll('\r\n', '\n')
    .replaceAll('\r', '\n')
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line, index, lines) => line.length > 0 || index < lines.length - 1)
}

/** Keep the end of a noisy child-process stream. Compose writes progress
 *  before the failure, so the head is usually the least useful part. */
export function tailDiagnosticText(text, { maxLines, maxBytes }) {
  const tailed = normalizedLines(text).slice(-maxLines).join('\n')
  const bytes = Buffer.from(tailed, 'utf8')
  if (bytes.length <= maxBytes) return tailed
  let output = bytes.subarray(bytes.length - maxBytes).toString('utf8')
  // If the byte cut landed in the middle of a line, drop that partial line.
  // A single very long line has no newline to drop and remains byte-bounded.
  const firstNewline = output.indexOf('\n')
  if (firstNewline !== -1) output = output.slice(firstNewline + 1)
  return output
}

function truncateDiagnosticLine(line) {
  if (byteLength(line) <= FAILURE_DIAGNOSTIC_LINE_MAX_BYTES) return line
  const suffix = ' [line truncated]'
  return `${truncateUtf8(line, FAILURE_DIAGNOSTIC_LINE_MAX_BYTES - byteLength(suffix))}${suffix}`
}

/** Apply the outer byte and line budgets while reserving room for an explicit
 *  truncation notice. Lines are job-log entries, so keeping this below 500 is
 *  what prevents later rollback entries from evicting the diagnostics. */
export function boundDiagnosticLines(
  diagnosticLines,
  { maxBytes = FAILURE_DIAGNOSTICS_MAX_BYTES, maxLines = FAILURE_DIAGNOSTICS_MAX_LINES } = {}
) {
  const noticeBytes = byteLength(TRUNCATED_NOTICE)
  const byteBudget = Math.max(0, maxBytes - noticeBytes)
  const lineBudget = Math.max(1, maxLines - 1)
  const output = []
  let bytes = 0
  let truncated = false

  for (const original of diagnosticLines) {
    if (output.length >= lineBudget) {
      truncated = true
      break
    }
    const line = truncateDiagnosticLine(String(original))
    const lineBytes = byteLength(line)
    if (bytes + lineBytes > byteBudget) {
      const remaining = byteBudget - bytes
      const partial = truncateUtf8(line, remaining)
      if (partial) {
        output.push(partial)
        bytes += byteLength(partial)
      }
      truncated = true
      break
    }
    output.push(line)
    bytes += lineBytes
  }

  if (!truncated && output.length < diagnosticLines.length) truncated = true
  if (truncated) output.push(TRUNCATED_NOTICE)
  return output
}

/** Walk ordinary Error causes as well as the updater's UpdateFailed cause
 *  chain and return the first non-empty captured stderr. */
export function capturedStderrFromError(error) {
  const seen = new Set()
  let current = error
  while ((typeof current === 'object' && current !== null) || typeof current === 'function') {
    if (seen.has(current)) return ''
    seen.add(current)
    if (typeof current.stderr === 'string' && current.stderr.trim()) return current.stderr
    current = current.cause
  }
  return ''
}

/** Annotate a rollout error with the services whose containers explain the
 *  stage. The properties are non-enumerable: they are in-memory diagnostics
 *  context, not part of the durable job schema. */
export function annotateFailureStage(error, { name, services }) {
  if ((typeof error !== 'object' || error === null) && typeof error !== 'function') return
  try {
    if (!Array.isArray(error.updaterFailedStageServices)) {
      Object.defineProperty(error, 'updaterFailedStageServices', {
        value: [...new Set(services)],
        configurable: true,
      })
    }
    if (typeof error.updaterFailedStageName !== 'string') {
      Object.defineProperty(error, 'updaterFailedStageName', {
        value: name,
        configurable: true,
      })
    }
  } catch {
    // A frozen foreign error must not obscure the real rollout failure.
  }
}

export function failureStageFromError(error) {
  const seen = new Set()
  let current = error
  while ((typeof current === 'object' && current !== null) || typeof current === 'function') {
    if (seen.has(current)) return null
    seen.add(current)
    if (Array.isArray(current.updaterFailedStageServices)) {
      return {
        name:
          typeof current.updaterFailedStageName === 'string'
            ? current.updaterFailedStageName
            : 'unknown',
        services: current.updaterFailedStageServices,
      }
    }
    current = current.cause
  }
  return null
}

function appendTextLines(lines, text, prefix) {
  for (const line of normalizedLines(text)) {
    lines.push(`${prefix}${line}`)
  }
}

function compactErrorMessage(error, redact) {
  const message = error instanceof Error ? error.message : String(error)
  return redact(message).replaceAll('\n', ' / ')
}

function containerHandle(row) {
  if (typeof row.ID === 'string' && row.ID) return row.ID
  if (typeof row.Name === 'string' && row.Name) return row.Name
  return null
}

function containerExitCode(row) {
  if (typeof row.ExitCode === 'number') return row.ExitCode
  if (typeof row.ExitCode === 'string' && /^-?\d+$/.test(row.ExitCode)) {
    return Number(row.ExitCode)
  }
  const match = /^exited \((-?\d+)\)/i.exec(String(row.Status ?? ''))
  return match ? Number(match[1]) : null
}

function isFailedContainer(row, state) {
  if (state === 'restarting') return true
  const exitCode = containerExitCode(row)
  // Unknown exit evidence on an exited container is treated as failure: the
  // diagnostic budget should favour the service most likely to explain it.
  return exitCode === null || exitCode !== 0
}

/** Collect bounded, redacted diagnostics for a failed update. The function is
 *  deliberately injection-friendly for tests: compose and docker are passed as
 *  the same narrow executors the updater uses, so no real daemon is required. */
export async function collectFailureDiagnostics({
  error,
  compose = null,
  composeEnv,
  execTextImpl,
  redact = (text) => text,
  timeoutMs,
  tailLines = FAILURE_DOCKER_LOG_TAIL_LINES,
  maxBytes = FAILURE_DIAGNOSTICS_MAX_BYTES,
  maxLines = FAILURE_DIAGNOSTICS_MAX_LINES,
}) {
  const lines = []
  const stderr = capturedStderrFromError(error)
  if (stderr) {
    lines.push('diagnostics: captured stderr from the failed command (redacted tail)')
    appendTextLines(
      lines,
      tailDiagnosticText(redact(stderr), {
        maxLines: FAILURE_COMPOSE_STDERR_MAX_LINES,
        maxBytes: FAILURE_COMPOSE_STDERR_MAX_BYTES,
      }),
      'diagnostics: stderr: '
    )
  } else {
    lines.push('diagnostics: no captured stderr was attached to the failure')
  }

  const stage = failureStageFromError(error)
  if (!compose || !stage || stage.services.length === 0) {
    return boundDiagnosticLines(lines, { maxBytes, maxLines })
  }

  const services = [...new Set(stage.services)]
  lines.push(
    `diagnostics: inspecting exited/restarting containers from failed ${stage.name} stage: ${services.join(', ')}`
  )

  let rows
  try {
    const ps = await compose(['ps', '--all', '--format', 'json'], { timeoutMs })
    rows = parseComposePs(ps.stdout)
  } catch (psError) {
    lines.push(`diagnostics: container state unavailable: ${compactErrorMessage(psError, redact)}`)
    return boundDiagnosticLines(lines, { maxBytes, maxLines })
  }

  const rowsByService = new Map(rows.map((row) => [row.Service, row]))
  const candidates = []
  for (const [order, service] of services.entries()) {
    const row = rowsByService.get(service)
    if (!row) continue
    const state = String(row.State ?? '').toLowerCase()
    if (state === 'exited' || state === 'restarting') {
      candidates.push({ service, row, state, order, failed: isFailedContainer(row, state) })
    }
  }
  // Failed/restarting containers explain the stage; cleanly completed
  // one-shots are useful context but must not consume the bounded budget
  // before the actual failure evidence is appended.
  candidates.sort((left, right) => {
    if (left.failed !== right.failed) return left.failed ? -1 : 1
    return left.order - right.order
  })

  if (!candidates.length) {
    lines.push('diagnostics: no exited or restarting containers found in the failed stage')
    return boundDiagnosticLines(lines, { maxBytes, maxLines })
  }

  for (const { service, row, state } of candidates) {
    const exit = containerExitCode(row)
    const exitLabel = exit === null ? 'unknown' : String(exit)
    lines.push(
      `diagnostics: ${service}: state ${state}, exit code ${exitLabel}; last container logs`
    )
    const handle = containerHandle(row)
    if (!handle) {
      lines.push(`diagnostics: ${service}: compose ps did not identify a container`)
      continue
    }
    try {
      const logs = await execTextImpl('docker', ['logs', '--tail', String(tailLines), handle], {
        env: composeEnv,
        timeoutMs,
      })
      const stdout = redact(logs.stdout ?? '')
      const stderrOutput = redact(logs.stderr ?? '')
      if (!stdout.trim() && !stderrOutput.trim()) {
        lines.push(`diagnostics: ${service}: no container log output`)
      }
      appendTextLines(lines, stdout, `diagnostics: ${service} stdout: `)
      appendTextLines(lines, stderrOutput, `diagnostics: ${service} stderr: `)
    } catch (logsError) {
      lines.push(
        `diagnostics: ${service}: docker logs unavailable: ${compactErrorMessage(logsError, redact)}`
      )
    }
  }

  return boundDiagnosticLines(lines, { maxBytes, maxLines })
}
