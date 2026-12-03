import { spawn } from 'node:child_process'
import { createWriteStream } from 'node:fs'

function cappedAppend(current, chunk, limit) {
  if (current.length >= limit) return current
  return current + chunk.toString('utf8').slice(0, limit - current.length)
}

/** Grace period between SIGTERM and SIGKILL when a deadline expires. A
 *  well-behaved tool (git especially) uses the TERM to release lock files;
 *  a genuinely wedged child — the exact case the deadline exists for —
 *  must not survive the KILL. */
const KILL_GRACE_MS = 5_000

/** Rejection type for subprocess deadlines. `code` is deliberately the
 *  string 'EXEC_TIMEOUT' rather than a numeric exit code so callers can
 *  recognize a deadline expiry without matching on message text. performUpdate
 *  treats it like any other step failure, so rollback still runs. */
export class ExecTimeoutError extends Error {
  constructor(command, args, timeoutMs, { stdout = '', stderr = '' } = {}) {
    super(`${command} ${args.join(' ')} timed out after ${timeoutMs}ms`)
    this.name = 'ExecTimeoutError'
    this.code = 'EXEC_TIMEOUT'
    this.timeoutMs = timeoutMs
    this.stdout = stdout
    this.stderr = stderr
  }
}

/** Signal the child's whole process group. Timed-out children are spawned
 *  detached, which makes the child a process-group leader on POSIX: docker
 *  CLI plugins, git credential/ssh helpers and `compose exec` pipeline stages
 *  all die with the direct child instead of being orphaned into the updater
 *  container. Falls back to the direct child when group signalling is not
 *  available (win32, or the group already exited). */
function signalProcessGroup(child, signal) {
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
    // The child exited between the deadline and the signal.
  }
}

function terminateProcessGroup(child, killGraceMs) {
  signalProcessGroup(child, 'SIGTERM')
  const escalation = setTimeout(() => {
    signalProcessGroup(child, 'SIGKILL')
  }, killGraceMs)
  escalation.unref?.()
}

/** Deadline plumbing shared by both exec helpers. Returns null when no
 *  timeout was requested. The promise is rejected immediately at the deadline
 *  — never after the kill escalation — because a child in an uninterruptible
 *  state may never emit 'close', and the updater must not hang waiting for
 *  confirmation of the kill. */
function armDeadline(
  child,
  command,
  args,
  { timeoutMs, killGraceMs, captured, reject, isSettled }
) {
  if (!(timeoutMs > 0)) return null
  const timer = setTimeout(() => {
    terminateProcessGroup(child, killGraceMs)
    if (isSettled()) return
    reject(new ExecTimeoutError(command, args, timeoutMs, captured()))
  }, timeoutMs)
  timer.unref?.()
  return timer
}

function deadlineSpawnOptions(timeoutMs) {
  // detached is only needed (and only meaningful for group signalling) when a
  // deadline can fire; without a timeout the spawn options are unchanged.
  return timeoutMs > 0 && process.platform !== 'win32'
}

/** execFile-style promise with bounded captured output. Arguments are never
 *  concatenated through a shell, so release tags/paths cannot become shell
 *  syntax. Pass timeoutMs to bound execution: on expiry the whole process
 *  group is killed and the promise rejects with ExecTimeoutError. */
export function execText(
  command,
  args,
  { cwd, env, input, limit = 256 * 1024, timeoutMs, killGraceMs = KILL_GRACE_MS } = {}
) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: deadlineSpawnOptions(timeoutMs),
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    const timer = armDeadline(child, command, args, {
      timeoutMs,
      killGraceMs,
      captured: () => ({ stdout, stderr }),
      reject: (error) => settle(reject, error),
      isSettled: () => settled,
    })
    const settle = (fn, value) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      fn(value)
    }
    child.stdout.on('data', (chunk) => {
      stdout = cappedAppend(stdout, chunk, limit)
    })
    child.stderr.on('data', (chunk) => {
      stderr = cappedAppend(stderr, chunk, limit)
    })
    child.on('error', (error) => settle(reject, error))
    child.on('close', (code, signal) => {
      if (code === 0) {
        settle(resolve, { stdout, stderr })
        return
      }
      const error = new Error(
        `${command} ${args.join(' ')} failed (${signal ?? `exit ${code}`}): ${stderr || stdout}`
      )
      error.code = code
      error.signal = signal
      error.stdout = stdout
      error.stderr = stderr
      settle(reject, error)
    })
    child.stdin.on('error', () => {})
    if (input !== undefined) child.stdin.write(input)
    child.stdin.end()
  })
}

/** Run a command whose stdout must not be memory-capped (pg_dump) and write
 *  it directly to a file. Stderr remains bounded for the error message.
 *  timeoutMs has the same process-group semantics as execText; a deadline
 *  expiry leaves a partial output file, which the caller already treats as a
 *  failed step. */
export function execToFile(
  command,
  args,
  file,
  { cwd, env, limit = 64 * 1024, timeoutMs, killGraceMs = KILL_GRACE_MS } = {}
) {
  return new Promise((resolve, reject) => {
    const out = createWriteStream(file, { mode: 0o600 })
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: deadlineSpawnOptions(timeoutMs),
    })
    let stderr = ''
    let settled = false
    const timer = armDeadline(child, command, args, {
      timeoutMs,
      killGraceMs,
      captured: () => ({ stderr }),
      reject: (error) => {
        child.stdout.unpipe(out)
        out.destroy()
        settle(reject, error)
      },
      isSettled: () => settled,
    })
    const settle = (fn, value) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      fn(value)
    }
    child.stdout.pipe(out)
    child.stderr.on('data', (chunk) => {
      stderr = cappedAppend(stderr, chunk, limit)
    })
    let spawnError = null
    child.on('error', (error) => {
      spawnError = error
      out.destroy()
    })
    child.on('close', (code, signal) => {
      out.end(() => {
        if (!spawnError && code === 0) {
          settle(resolve, { stderr })
          return
        }
        const error =
          spawnError ??
          new Error(`${command} ${args.join(' ')} failed (${signal ?? `exit ${code}`}): ${stderr}`)
        error.stderr = stderr
        settle(reject, error)
      })
    })
  })
}
