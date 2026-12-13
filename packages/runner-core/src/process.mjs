import { spawn } from 'node:child_process'

/**
 * @typedef {object} ProcessResult
 * @property {number | null} code
 * @property {string | null} signal
 * @property {string} stdout
 * @property {string} stderr
 * @property {boolean} timedOut
 * @property {boolean} aborted
 * @property {boolean} outputTruncated
 */

/**
 * @typedef {object} ProcessRunOptions
 * @property {Record<string, string | undefined>} [env]
 * @property {string} [cwd]
 * @property {string} [stdin]
 * @property {number} [timeoutMs]
 * @property {number} [maxOutputBytes]
 * @property {AbortSignal} [signal]
 */

/** Grace period between SIGTERM and SIGKILL when termination is requested
 *  (timeout, abort, or output cap). A well-behaved tool uses the TERM to
 *  clean up; the KILL escalation bounds how long a wedged process group can
 *  survive past the deadline. */
const KILL_GRACE_MS = 2000

/** Window after SIGKILL for the child's 'close' event to report its actual
 *  exit code, signal and final output. If 'close' still has not arrived —
 *  for example because a descendant that escaped the process group holds
 *  the inherited stdout/stderr pipes, or a process is stuck in an
 *  uninterruptible state — the run settles anyway and destroys stdio, so
 *  the caller is never pinned waiting for a close that may never fire. */
const CLOSE_GRACE_AFTER_KILL_MS = 250

/** Signal the child's whole process group. Children spawned for a bounded
 *  run are detached, which makes the child a process-group leader on POSIX:
 *  git/docker/buildctl helper descendants die with the direct child instead
 *  of being orphaned into the runner. Falls back to the direct child when
 *  group signalling is not available (win32, or the group already exited).
 *  Only a detached child is a group leader, so the group is signalled only
 *  when `groupLeader` is set; otherwise the signal goes to the direct child.
 *  @param {import('node:child_process').ChildProcessWithoutNullStreams} child
 *  @param {string} signal
 *  @param {boolean} groupLeader */
function signalProcessGroup(child, signal, groupLeader) {
  if (child.pid === undefined) return
  if (groupLeader && process.platform !== 'win32') {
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

/**
 * Shell-free process execution with bounded capture and timeout enforcement.
 * Injectable interface used by both git and Docker executors.
 */
export class SpawnProcessRunner {
  /**
   * @param {string} command executable
   * @param {readonly string[]} args argument vector (never shell-joined)
   * @param {ProcessRunOptions} [options]
   * @returns {Promise<ProcessResult>}
   */
  run(command, args, options = {}) {
    if (!command || command.includes('\0') || args.some((arg) => arg.includes('\0'))) {
      return Promise.reject(new Error('process command contains NUL'))
    }
    const timeoutMs = options.timeoutMs ?? 0
    const outputLimit = options.maxOutputBytes ?? 256 * 1024
    // Detached (a process-group leader on POSIX) only when a timeout or an
    // AbortSignal can terminate the run, mirroring the updater's exec
    // helpers; without a way to request termination the child keeps the
    // runner's process group. Output-cap termination without either still
    // settles via the post-SIGKILL fallback below.
    const detached = process.platform !== 'win32' && (timeoutMs > 0 || options.signal !== undefined)

    return new Promise((resolve, reject) => {
      /** @type {import('node:child_process').ChildProcessWithoutNullStreams} */
      let child
      try {
        child = spawn(command, args, {
          cwd: options.cwd,
          env: options.env,
          shell: false,
          stdio: [options.stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
          windowsHide: true,
          detached,
        })
      } catch (error) {
        reject(error)
        return
      }

      if (options.stdin !== undefined && child.stdin) {
        // A failed/aborted executable may close its input before consuming it.
        // The close handler still returns the process status and bounded output.
        child.stdin.on('error', () => {})
        child.stdin.end(options.stdin)
      }

      let settled = false
      let timedOut = false
      let aborted = false
      let outputTruncated = false
      let terminateRequested = false
      /** @type {ReturnType<typeof setTimeout> | undefined} */
      let timeout
      /** @type {ReturnType<typeof setTimeout> | undefined} */
      let settleFallback

      let capturedOutputBytes = 0
      /** @param {string} streamName @returns {{ push(chunk: Uint8Array): void, text(): string }} */
      const makeCollector = (streamName) => {
        /** @type {Buffer[]} */
        const chunks = []
        return {
          push(chunk) {
            if (capturedOutputBytes >= outputLimit) {
              if (!outputTruncated) {
                outputTruncated = true
                terminate()
              }
              return
            }
            const remaining = outputLimit - capturedOutputBytes
            const accepted = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk
            chunks.push(Buffer.from(accepted))
            capturedOutputBytes += accepted.byteLength
            if (chunk.byteLength > remaining) {
              outputTruncated = true
              terminate()
            }
          },
          text() {
            const text = Buffer.concat(chunks).toString('utf8')
            void streamName
            return text
          },
        }
      }
      const stdout = makeCollector('stdout')
      const stderr = makeCollector('stderr')
      child.stdout.on('data', (chunk) => stdout.push(chunk))
      child.stderr.on('data', (chunk) => stderr.push(chunk))

      const abortSignal = options.signal
      const clearAbortListener = () => abortSignal?.removeEventListener('abort', onAbort)

      /**
       * @param {number | null} code
       * @param {string | null} signal
       */
      function settleFromClose(code, signal) {
        if (settled) return
        settled = true
        if (timeout) clearTimeout(timeout)
        if (settleFallback) clearTimeout(settleFallback)
        // The SIGKILL escalation timer is deliberately not cleared here: if
        // the direct child exited on SIGTERM but a group descendant ignored
        // it, the escalation still fires and mops up the group. It is
        // unref'd, so it never keeps the runner alive on its own, and
        // signalling an already-gone group is a harmless no-op.
        clearAbortListener()
        resolve({
          code,
          signal,
          stdout: stdout.text(),
          stderr: stderr.text(),
          timedOut,
          aborted,
          outputTruncated,
        })
      }

      function terminate() {
        if (terminateRequested) return
        terminateRequested = true
        signalProcessGroup(child, 'SIGTERM', detached)
        const escalation = /** @type {{ unref?: () => void }} */ (
          /** @type {unknown} */ (
            setTimeout(() => {
              signalProcessGroup(child, 'SIGKILL', detached)
              if (settled) return
              settleFallback = setTimeout(() => {
                for (const stream of [child.stdin, child.stdout, child.stderr]) {
                  try {
                    stream?.destroy()
                  } catch {
                    // The stream may already be destroyed.
                  }
                }
                settleFromClose(null, 'SIGKILL')
              }, CLOSE_GRACE_AFTER_KILL_MS)
            }, KILL_GRACE_MS)
          )
        )
        // Unref'd so the escalation (which may outlive settlement to mop up
        // the group) never keeps the runner alive on its own. The shim/DOM
        // lib types setTimeout as a number; Node timers expose unref.
        escalation.unref?.()
      }

      const onAbort = () => {
        aborted = true
        terminate()
      }
      if (abortSignal?.aborted) {
        aborted = true
        terminate()
      } else {
        abortSignal?.addEventListener('abort', onAbort, { once: true })
      }

      if (timeoutMs > 0) {
        timeout = setTimeout(() => {
          timedOut = true
          terminate()
        }, timeoutMs)
      }

      child.on('error', (error) => {
        if (settled) return
        settled = true
        if (timeout) clearTimeout(timeout)
        if (settleFallback) clearTimeout(settleFallback)
        clearAbortListener()
        reject(error)
      })
      child.on('close', (code, signal) => {
        settleFromClose(code, signal)
      })
    })
  }
}
