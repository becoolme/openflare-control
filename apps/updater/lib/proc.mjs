import { spawn } from 'node:child_process'
import { createWriteStream } from 'node:fs'
import { chmod, rename, rm } from 'node:fs/promises'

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
    // pipe() does not forward destination errors: without this listener a
    // full or unwritable output volume (ENOSPC/EIO mid-dump) is an uncaught
    // 'error' event that kills the whole updater process instead of failing
    // the backup step. Terminate the child (its output has nowhere to go)
    // and settle as an ordinary rejection.
    let streamError = null
    out.on('error', (error) => {
      if (streamError) return
      streamError = error
      try {
        child.stdout.unpipe(out)
      } catch {
        // The pipe was already torn down by the stream failure.
      }
      terminateProcessGroup(child, killGraceMs)
      out.destroy()
      streamError.stderr = stderr
      settle(reject, streamError)
    })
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
        if (!streamError && !spawnError && code === 0) {
          settle(resolve, { stderr })
          return
        }
        const error =
          streamError ??
          spawnError ??
          new Error(`${command} ${args.join(' ')} failed (${signal ?? `exit ${code}`}): ${stderr}`)
        error.stderr = stderr
        settle(reject, error)
      })
    })
  })
}

/** Run a command whose stdout is sealed with age before it touches disk:
 *  `command args | age --encrypt -r … -o <file>.partial`, then an atomic
 *  rename to `file`. No shell is involved and the plaintext only ever exists
 *  as a pipe between the two children — the updater volume never holds a
 *  plaintext dump, not even transiently. Both exit codes must be zero: a
 *  producer that dies mid-stream would otherwise leave age sealing a
 *  truncated (but well-formed) ciphertext that passes as a good backup.
 *  Resolves with the number of plaintext bytes that went through the pipe so
 *  the caller can still apply its "dump is suspiciously small" guard. The
 *  deadline covers the whole pipeline and kills both process groups. */
export function execToAgeFile(
  command,
  args,
  file,
  {
    recipients,
    ageBin = 'age',
    cwd,
    env,
    limit = 64 * 1024,
    timeoutMs,
    killGraceMs = KILL_GRACE_MS,
  } = {}
) {
  if (!Array.isArray(recipients) || recipients.length === 0) {
    return Promise.reject(new Error('execToAgeFile requires at least one age recipient'))
  }
  const partial = `${file}.partial`
  const run = new Promise((resolve, reject) => {
    const detached = deadlineSpawnOptions(timeoutMs)
    const producer = spawn(command, args, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached,
    })
    const age = spawn(
      ageBin,
      ['--encrypt', ...recipients.flatMap((r) => ['--recipient', r]), '--output', partial],
      { stdio: ['pipe', 'ignore', 'pipe'], detached }
    )
    const stderr = { producer: '', age: '' }
    let bytes = 0
    let settled = false
    const settle = (fn, value) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      fn(value)
    }
    const timer = armDeadline(producer, command, args, {
      timeoutMs,
      killGraceMs,
      captured: () => ({ stderr: stderr.producer }),
      reject: (error) => {
        terminateProcessGroup(age, killGraceMs)
        settle(reject, error)
      },
      isSettled: () => settled,
    })
    producer.stdout.on('data', (chunk) => {
      bytes += chunk.length
    })
    producer.stdout.pipe(age.stdin)
    // age dying first makes the pipe write fail; its exit code says why.
    age.stdin.on('error', () => {})
    producer.stderr.on('data', (chunk) => {
      stderr.producer = cappedAppend(stderr.producer, chunk, limit)
    })
    age.stderr.on('data', (chunk) => {
      stderr.age = cappedAppend(stderr.age, chunk, limit)
    })
    let pending = 2
    let failure = null
    const done = (name, error) => {
      if (error && !failure) failure = error
      if (error && name === 'age') signalProcessGroup(producer, 'SIGTERM')
      // A producer that failed to spawn never ends its stdout; close the pipe
      // so age exits instead of waiting on stdin forever.
      if (error && name === 'producer') age.stdin.end()
      if (--pending > 0) return
      if (failure) {
        failure.stderr = stderr.producer
        settle(reject, failure)
      } else {
        settle(resolve, { stderr: stderr.producer, bytes })
      }
    }
    for (const [name, child, label] of [
      ['producer', producer, `${command} ${args.join(' ')}`],
      ['age', age, ageBin],
    ]) {
      let finished = false
      const finish = (error) => {
        if (finished) return
        finished = true
        done(name, error)
      }
      child.on('error', (error) => finish(new Error(`${label}: ${error.message}`)))
      child.on('close', (code, signal) =>
        finish(
          code === 0
            ? null
            : new Error(
                `${label} failed (${signal ?? `exit ${code}`}): ${stderr[name].trim() || 'no output'}`
              )
        )
      )
    }
  })
  return run.then(
    async (result) => {
      await chmod(partial, 0o600)
      await rename(partial, file)
      return result
    },
    async (error) => {
      await rm(partial, { force: true }).catch(() => {})
      throw error
    }
  )
}
