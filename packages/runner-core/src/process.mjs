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

/** Signal the child's whole process group, falling back to the direct child
 *  when group signalling is unavailable (win32, non-detached spawn, or the
 *  group already exited).
 *  @param {import('node:child_process').ChildProcessWithoutNullStreams} child
 *  @param {string} signal */
function signalProcessGroup(child, signal) {
  if (child.pid === undefined) return
  if (process.platform !== 'win32') {
    try {
      process.kill(-child.pid, signal)
      return
    } catch {
      // The process group is already gone; signal the direct child instead.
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

    return new Promise((resolve, reject) => {
      /** @type {import('node:child_process').ChildProcessWithoutNullStreams} */
      let child
      try {
        // Detached makes the child a process-group leader on POSIX, so a
        // timed-out or aborted run can signal the whole group: docker CLI
        // plugins, git credential/ssh helpers and shell pipelines die with
        // the direct child instead of being orphaned while still holding
        // the stdio pipes open (#983). Windows has no process-group
        // signalling; the direct-child fallback below is the best available.
        const canTerminate = timeoutMs > 0 || options.signal !== undefined
        child = spawn(command, args, {
          cwd: options.cwd,
          env: options.env,
          shell: false,
          stdio: [options.stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
          windowsHide: true,
          detached: canTerminate && process.platform !== 'win32',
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
      /** @type {ReturnType<typeof setTimeout> | undefined} */
      let forceKill
      let terminateRequested = false

      const terminate = () => {
        if (!terminateRequested) {
          terminateRequested = true
          signalProcessGroup(child, 'SIGTERM')
        }
        if (forceKill) return
        forceKill = setTimeout(() => {
          signalProcessGroup(child, 'SIGKILL')
          // 'close' waits for stdio teardown, and a surviving grandchild can
          // pin the pipes open after the direct child is gone — before group
          // signalling this hung the runner forever. Destroying our ends lets
          // close fire; the extra timer settles unconditionally in case even
          // that is not enough, because a force-killed run is already terminal.
          child.stdout.destroy()
          child.stderr.destroy()
          child.stdin?.destroy()
          setTimeout(() => {
            if (settled) return
            settled = true
            if (timeout) clearTimeout(timeout)
            clearAbortListener()
            resolve({
              code: null,
              signal: 'SIGKILL',
              stdout: stdout.text(),
              stderr: stderr.text(),
              timedOut,
              aborted,
              outputTruncated,
            })
          }, 1000)
        }, 2000)
      }

      const abortSignal = options.signal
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
      const clearAbortListener = () => abortSignal?.removeEventListener('abort', onAbort)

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

      /** @type {ReturnType<typeof setTimeout> | undefined} */
      let timeout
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
        if (forceKill) clearTimeout(forceKill)
        clearAbortListener()
        reject(error)
      })
      child.on('close', (code, signal) => {
        if (settled) return
        settled = true
        if (timeout) clearTimeout(timeout)
        if (forceKill) clearTimeout(forceKill)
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
      })
    })
  }
}
