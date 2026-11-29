import { spawn } from 'node:child_process'
import { createWriteStream } from 'node:fs'

function cappedAppend(current, chunk, limit) {
  if (current.length >= limit) return current
  return current + chunk.toString('utf8').slice(0, limit - current.length)
}

/** execFile-style promise with bounded captured output. Arguments are never
 *  concatenated through a shell, so release tags/paths cannot become shell
 *  syntax. */
export function execText(command, args, { cwd, env, input, limit = 256 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => {
      stdout = cappedAppend(stdout, chunk, limit)
    })
    child.stderr.on('data', (chunk) => {
      stderr = cappedAppend(stderr, chunk, limit)
    })
    child.on('error', reject)
    child.on('close', (code, signal) => {
      if (code === 0) {
        resolve({ stdout, stderr })
        return
      }
      const error = new Error(
        `${command} ${args.join(' ')} failed (${signal ?? `exit ${code}`}): ${stderr || stdout}`
      )
      error.code = code
      error.signal = signal
      error.stdout = stdout
      error.stderr = stderr
      reject(error)
    })
    child.stdin.on('error', () => {})
    if (input !== undefined) child.stdin.write(input)
    child.stdin.end()
  })
}

/** Run a command whose stdout must not be memory-capped (pg_dump) and write
 *  it directly to a file. Stderr remains bounded for the error message. */
export function execToFile(command, args, file, { cwd, env, limit = 64 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const out = createWriteStream(file, { mode: 0o600 })
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let stderr = ''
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
          resolve({ stderr })
          return
        }
        const error =
          spawnError ??
          new Error(`${command} ${args.join(' ')} failed (${signal ?? `exit ${code}`}): ${stderr}`)
        error.stderr = stderr
        reject(error)
      })
    })
  })
}
