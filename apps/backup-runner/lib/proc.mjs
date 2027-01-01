import { spawn } from 'node:child_process'

/** Grace between SIGTERM and SIGKILL, then the upper bound we wait for a
 *  force-killed child to be reaped. A child stuck in uninterruptible kernel
 *  I/O cannot be reaped by user space at all; the second bound keeps even
 *  that case from blocking every later backup forever. */
export const PROCESS_KILL_GRACE_MS = 2_000
export const PROCESS_REAP_GRACE_MS = 2_000

/** Bounded child diagnostic memory: enough for a useful failure tail, never job-sized. */
export const CHILD_STDERR_TAIL_BYTES = 8 * 1024

const utf8Continuation = (byte) => (byte & 0xc0) === 0x80

const utf8SequenceLength = (byte) => {
  if (byte < 0x80) return 1
  if (byte >= 0xc2 && byte <= 0xdf) return 2
  if (byte >= 0xe0 && byte <= 0xef) return 3
  if (byte >= 0xf0 && byte <= 0xf4) return 4
  return 0
}

/**
 * Decode at most maxBytes as complete UTF-8 characters. Child stderr is
 * arbitrary bytes, not necessarily valid UTF-8; decoding and re-encoding
 * first canonicalizes invalid bytes as U+FFFD. The final slice then drops
 * partial edge characters instead of letting those replacements expand the
 * returned string beyond the advertised byte cap.
 */
const boundedUtf8String = (bytes, maxBytes) => {
  let encoded = Buffer.from(bytes.toString('utf8'), 'utf8')
  if (encoded.length > maxBytes) encoded = encoded.subarray(encoded.length - maxBytes)
  let start = 0
  while (start < encoded.length && utf8Continuation(encoded[start])) start += 1
  let end = encoded.length
  if (end > start) {
    let sequenceStart = end - 1
    while (sequenceStart > start && utf8Continuation(encoded[sequenceStart])) sequenceStart -= 1
    const sequenceLength = utf8SequenceLength(encoded[sequenceStart])
    if (sequenceLength === 0 || sequenceStart + sequenceLength > end) end = sequenceStart
  }
  return encoded.subarray(start, end).toString('utf8')
}

/**
 * Append one stderr chunk while keeping only the tail. tar can emit one
 * warning per file for a large tree; retaining the whole stream can exhaust
 * the runner before the backup itself fails, so the cap applies at capture
 * time, not when the error is formatted.
 */
export function appendStderrTail(current, chunk, maxBytes = CHILD_STDERR_TAIL_BYTES) {
  const piece = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk)
  const combined =
    piece.length >= maxBytes
      ? piece.subarray(piece.length - maxBytes)
      : Buffer.concat([Buffer.from(current, 'utf8'), piece])
  return boundedUtf8String(combined, maxBytes)
}

/** Signal the child's whole process group. Supervised children are detached
 *  on POSIX, so shell wrappers and any helper they spawn die together rather
 *  than surviving while holding the backup volume open. */
export function signalProcessGroup(child, signal) {
  if (child.pid === undefined) return
  if (process.platform !== 'win32') {
    try {
      process.kill(-child.pid, signal)
      return
    } catch {
      // The process group is already gone; fall through to the direct child.
    }
  }
  try {
    child.kill(signal)
  } catch {
    // The child exited between the cancellation decision and the signal.
  }
}

/** Spawn one supervised child with bounded tail diagnostic capture. The
 *  returned `done` promise settles on either process exit or spawn failure;
 *  `close` additionally means the stdio streams have drained. */
export function spawnProcess(
  command,
  args,
  {
    cwd,
    env,
    stdio = ['ignore', 'pipe', 'pipe'],
    stderrLimit = CHILD_STDERR_TAIL_BYTES,
    captureStderr = true,
    onStdout,
    onStderr,
  } = {}
) {
  const child = spawn(command, args, {
    cwd,
    env,
    stdio,
    shell: false,
    windowsHide: true,
    detached: process.platform !== 'win32',
  })
  const state = {
    child,
    stderr: '',
    settled: false,
    exited: false,
    exitCode: null,
    exitSignal: null,
    spawnError: null,
    done: null,
    close: null,
  }
  state.done = new Promise((resolve) => {
    const finish = (outcome) => {
      if (state.settled) return
      state.settled = true
      resolve(outcome)
    }
    child.once('exit', (code, signal) => {
      state.exited = true
      state.exitCode = code
      state.exitSignal = signal
      finish({ type: 'exit', code, signal })
    })
    child.once('error', (error) => {
      state.spawnError = error
      finish({ type: 'error', error })
    })
  })
  state.close = new Promise((resolve) => {
    child.once('close', (code, signal) => resolve({ code, signal }))
  })
  // Attaching any stdout consumer would put the stream in flowing mode and
  // defeat pipe backpressure, so stdout is only observed when a caller asks;
  // pipeline users wire child.stdout into the next stage themselves.
  if (onStdout) {
    child.stdout?.on('data', (chunk) => {
      onStdout(chunk)
    })
  }
  child.stderr?.on('data', (chunk) => {
    onStderr?.(chunk)
    if (!captureStderr) return
    state.stderr = appendStderrTail(state.stderr, chunk, stderrLimit)
  })
  return state
}

async function waitForDone(states, timeoutMs) {
  if (states.length === 0) return true
  let timer
  const expired = new Promise((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs)
    timer.unref?.()
  })
  const done = Promise.all(states.map((state) => state.done)).then(() => true)
  const result = await Promise.race([done, expired])
  clearTimeout(timer)
  return result
}

/** Terminate supervised children as one pipeline: SIGTERM first, SIGKILL for
 *  whatever survives the grace, then wait for their exit/spawn-failure
 *  notifications before the caller removes staging files. The post-SIGKILL
 *  wait is bounded because kernel-uninterruptible children cannot be reaped;
 *  the return value says whether every child was confirmed gone. */
export async function terminateProcesses(
  states,
  { killGraceMs = PROCESS_KILL_GRACE_MS, reapGraceMs = PROCESS_REAP_GRACE_MS } = {}
) {
  const targets = []
  for (const state of states) {
    if (!state || targets.includes(state)) continue
    if (!state.settled && state.child.pid !== undefined) targets.push(state)
  }
  if (targets.length === 0) return { reaped: true, forceKilled: false, unreaped: [] }

  for (const state of targets) signalProcessGroup(state.child, 'SIGTERM')
  if (await waitForDone(targets, killGraceMs)) {
    return { reaped: true, forceKilled: false, unreaped: [] }
  }

  const active = targets.filter((state) => !state.settled)
  for (const state of active) signalProcessGroup(state.child, 'SIGKILL')
  const reaped = await waitForDone(active, reapGraceMs)
  return {
    reaped,
    forceKilled: true,
    unreaped: reaped ? [] : active.filter((state) => !state.settled),
  }
}

/** The stderr tail embedded in a plane-visible failure reason. The capture
 *  cap is larger so log correlation keeps context; the report stays small. */
export const STDERR_REPORT_BYTES = 500

/** Best-effort bounded wait for stdio teardown after a pipeline settles.
 *  Pipe data written just before death can arrive a tick after 'exit'; this
 *  gives the captures one short beat without letting a descendant holding
 *  the pipes wedge the caller. */
export async function drainPipes(states, graceMs = 250) {
  let timer
  await Promise.race([
    Promise.all(states.filter(Boolean).map((state) => state.close)),
    new Promise((resolve) => {
      timer = setTimeout(resolve, graceMs)
      timer.unref?.()
    }),
  ])
  clearTimeout(timer)
}

export class ProcessTimeoutError extends Error {
  constructor(label, timeoutMs, { stderr = '', reaped = true } = {}) {
    super(
      `${label} timed out after ${timeoutMs} ms` +
        `${reaped ? '' : '; child did not exit within the SIGKILL reaping grace'}` +
        `${stderr ? `: ${stderr}` : ''}`
    )
    this.name = 'ProcessTimeoutError'
    this.code = 'BACKUP_PROCESS_TIMEOUT'
    this.timeoutMs = timeoutMs
    this.stderr = stderr
    this.childReaped = reaped
  }
}

export class ProcessCancelledError extends Error {
  constructor(label, reason, { stderr = '', reaped = true } = {}) {
    super(
      `${label} cancelled: ${reason}` +
        `${reaped ? '' : '; child did not exit within the SIGKILL reaping grace'}` +
        `${stderr ? `: ${stderr}` : ''}`
    )
    this.name = 'ProcessCancelledError'
    this.code = 'BACKUP_PROCESS_CANCELLED'
    this.stderr = stderr
    this.childReaped = reaped
  }
}

const abortReasonText = (reason) => {
  if (reason instanceof Error) return reason.message
  if (typeof reason === 'string' && reason) return reason
  return 'cancellation requested'
}

/** Cancellation errors deliberately preserve a caller-supplied typed reason
 *  (lease loss, for example). That keeps the plane-visible failure reason
 *  stable instead of wrapping it in a process-implementation message. */
export function cancellationError(label, signal, { stderr = '', reaped = true } = {}) {
  const reason = signal?.reason
  if (reason instanceof Error && typeof reason.code === 'string') {
    reason.stderr ??= stderr
    reason.processLabel ??= label
    reason.childReaped = reaped
    if (!reaped && !reason.message.includes('reaping grace')) {
      reason.message += '; child did not exit within the SIGKILL reaping grace'
    }
    return reason
  }
  return new ProcessCancelledError(label, abortReasonText(reason), { stderr, reaped })
}

/**
 * execFile-shaped helper with bounded output, an optional hard timeout and
 * external cancellation. Cancellation is not merely a promise race: the child
 * process group is terminated, escalated and awaited before this rejects.
 */
export async function runProcess(
  command,
  args,
  {
    cwd,
    env,
    input,
    label = `${command} ${args.join(' ')}`,
    timeoutMs = 0,
    signal,
    killGraceMs = PROCESS_KILL_GRACE_MS,
    reapGraceMs = PROCESS_REAP_GRACE_MS,
    stderrLimit = CHILD_STDERR_TAIL_BYTES,
    onStdout,
    onStderr,
  } = {}
) {
  if (signal?.aborted) throw cancellationError(label, signal)
  const state = spawnProcess(command, args, {
    cwd,
    env,
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    stderrLimit,
    // stdout is piped so a caller can observe it, but an unconsumed pipe is a
    // wedge of exactly the kind this machinery exists to end: a child that
    // fills the 64 KiB pipe buffer stops mid-write and only the deadline
    // would save it. Drain to the bit bucket when nobody asked for the data.
    onStdout: onStdout ?? (() => {}),
    onStderr,
  })
  if (input !== undefined) {
    state.child.stdin?.on('error', () => {})
    state.child.stdin?.end(input)
  }

  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timeout
  let removeAbortListener = () => {}
  let terminating = false
  const outcome = await new Promise((resolve) => {
    let finished = false
    const finish = (value) => {
      if (finished) return
      finished = true
      resolve(value)
    }
    const beginTermination = (cause) => {
      if (terminating || finished) return
      terminating = true
      void terminateProcesses([state], { killGraceMs, reapGraceMs }).then((result) =>
        finish({ type: 'terminated', cause, result })
      )
    }
    state.done.then((done) => {
      if (terminating || finished) return
      if (done.type === 'error') finish({ type: 'spawnError', error: done.error })
      else finish({ type: 'exit', code: done.code, signal: done.signal })
    })
    if (timeoutMs > 0) {
      timeout = setTimeout(() => beginTermination({ type: 'timeout' }), timeoutMs)
      timeout.unref?.()
    }
    if (signal) {
      const onAbort = () => beginTermination({ type: 'cancelled' })
      removeAbortListener = () => signal.removeEventListener('abort', onAbort)
      if (signal.aborted) beginTermination({ type: 'cancelled' })
      else signal.addEventListener('abort', onAbort, { once: true })
    }
  })
  if (timeout) clearTimeout(timeout)
  removeAbortListener()

  // Settling is keyed on 'exit' so a descendant holding the pipes cannot
  // wedge the caller, but pipe data written just before death can arrive a
  // tick after it. Give the streams one short bounded beat to drain so the
  // diagnostics below carry the child's actual last words.
  await drainPipes([state])

  if (outcome.type === 'terminated') {
    if (outcome.cause.type === 'timeout') {
      throw new ProcessTimeoutError(label, timeoutMs, {
        stderr: state.stderr.trim().slice(0, STDERR_REPORT_BYTES),
        reaped: outcome.result.reaped,
      })
    }
    throw cancellationError(label, signal, {
      stderr: state.stderr.trim().slice(0, STDERR_REPORT_BYTES),
      reaped: outcome.result.reaped,
    })
  }
  if (outcome.type === 'spawnError') throw outcome.error
  if (outcome.code === 0) return { stderr: state.stderr }

  const detail = state.stderr.trim().slice(0, STDERR_REPORT_BYTES) || 'no output'
  const error = new Error(
    `${label} failed (${outcome.signal ?? `exit ${outcome.code}`}): ${detail}`
  )
  error.exitCode = outcome.code
  error.exitSignal = outcome.signal
  error.stderr = state.stderr
  throw error
}
