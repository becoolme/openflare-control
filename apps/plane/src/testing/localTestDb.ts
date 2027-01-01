import { spawnSync } from 'node:child_process'
import { createServer } from 'node:net'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Same digest-pinned Postgres 16 image the CI plane job runs against. */
export const POSTGRES_IMAGE =
  'postgres:16@sha256:ce81150802644ddfac1db4da9e63be6f2a3818aa6ee98a7a28838aeea65dc37a'
export const TEST_DB_USER = 'of'
export const TEST_DB_PASSWORD = 'of'
export const TEST_DB_NAME = 'openflare_plane_test'
export const POSTGRES_PORT = 5432
export const DEFAULT_WAIT_TIMEOUT_MS = 60_000
export const DEFAULT_POLL_INTERVAL_MS = 250

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

export interface CommandResult {
  status: number | null
  stdout?: string | null
  stderr?: string | null
  error?: Error
}

export interface CommandOptions {
  cwd?: string
  env?: NodeJS.ProcessEnv
  stdio?: 'ignore' | 'inherit' | 'pipe'
  timeout?: number
}

export type CommandRunner = (
  command: string,
  args: string[],
  options?: CommandOptions
) => CommandResult

export interface LocalTestDbDeps {
  args?: string[]
  env?: NodeJS.ProcessEnv
  run?: CommandRunner
  reservePort?: () => Promise<number>
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  stdout?: (text: string) => void
  stderr?: (text: string) => void
  pnpm?: string
  waitTimeoutMs?: number
  pollIntervalMs?: number
  containerName?: string
}

export function parseTestArgs(argv: string[]): string[] {
  return argv[0] === '--' ? argv.slice(1) : argv
}

export function databaseUrlForPort(port: number): string {
  return `postgresql://${TEST_DB_USER}:${TEST_DB_PASSWORD}@127.0.0.1:${port}/${TEST_DB_NAME}`
}

export function dockerRunArgs(
  containerName: string,
  hostPort: number,
  image: string = POSTGRES_IMAGE
): string[] {
  return [
    'run',
    '-d',
    '--rm',
    '--name',
    containerName,
    '--label',
    'openflare.plane.test-db=true',
    '-e',
    `POSTGRES_USER=${TEST_DB_USER}`,
    '-e',
    `POSTGRES_PASSWORD=${TEST_DB_PASSWORD}`,
    '-e',
    `POSTGRES_DB=${TEST_DB_NAME}`,
    '-p',
    `127.0.0.1:${hostPort}:${POSTGRES_PORT}`,
    image,
  ]
}

export function defaultReservePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer()
    server.unref()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (!address || typeof address === 'string') {
        server.close()
        reject(new Error('could not determine a free loopback port for the test database'))
        return
      }
      const { port } = address
      server.close((error) => {
        if (error) reject(error)
        else resolvePort(port)
      })
    })
  })
}

const defaultRun: CommandRunner = (command, args, options = {}) => {
  const result = spawnSync(command, args, { encoding: 'utf8', ...options })
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    error: result.error,
  }
}

function describeFailure(result: CommandResult): string {
  return [result.error?.message, result.stderr?.trim(), result.stdout?.trim()]
    .filter((part): part is string => Boolean(part))
    .join('\n')
}

export async function runLocalTestDb(deps: LocalTestDbDeps = {}): Promise<number> {
  const env = deps.env ?? process.env
  const run = deps.run ?? defaultRun
  const out = deps.stdout ?? ((text: string) => process.stdout.write(text))
  const err = deps.stderr ?? ((text: string) => process.stderr.write(text))
  const reservePort = deps.reservePort ?? defaultReservePort
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)))
  const now = deps.now ?? Date.now
  const waitTimeoutMs = deps.waitTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS
  const pollIntervalMs = deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
  const pnpm = deps.pnpm ?? (process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm')
  const args = parseTestArgs(deps.args ?? process.argv.slice(2))
  const containerName = deps.containerName ?? `openflare-plane-test-db-${process.pid}-${now()}`

  let started = false
  const cleanup = () => {
    if (!started) return
    started = false
    run('docker', ['rm', '-f', containerName], { stdio: 'ignore', timeout: 15_000 })
  }
  const onSigint = () => {
    cleanup()
    process.exit(130)
  }
  const onSigterm = () => {
    cleanup()
    process.exit(143)
  }

  try {
    const port = await reservePort()
    // Pulling the pinned image can take a while on a first run, so wait for it
    // without an arbitrary timeout; the container itself is disposable.
    const start = run('docker', dockerRunArgs(containerName, port))
    if (start.error || start.status !== 0) {
      err(
        `Failed to start disposable Postgres (${POSTGRES_IMAGE}) with Docker. Is Docker running?\n${describeFailure(start)}\n`
      )
      return 1
    }
    started = true
    process.once('SIGINT', onSigint)
    process.once('SIGTERM', onSigterm)

    const deadline = now() + waitTimeoutMs
    for (;;) {
      const probe = run(
        'docker',
        [
          'exec',
          containerName,
          'pg_isready',
          '-h',
          '127.0.0.1',
          '-p',
          String(POSTGRES_PORT),
          '-U',
          TEST_DB_USER,
          '-d',
          TEST_DB_NAME,
        ],
        { stdio: 'ignore', timeout: 5_000 }
      )
      if (probe.status === 0) break
      if (now() >= deadline) {
        const logs = run('docker', ['logs', '--tail', '20', containerName], {
          timeout: 5_000,
        })
        err(
          `Timed out after ${waitTimeoutMs}ms waiting for disposable Postgres to accept connections.\n${describeFailure(logs)}\n`
        )
        return 1
      }
      await sleep(pollIntervalMs)
    }

    const databaseUrl = databaseUrlForPort(port)
    out(`Started disposable Postgres (${containerName})\n`)
    out(`DATABASE_URL=${databaseUrl}\n`)
    const tests = run(pnpm, ['exec', 'vitest', 'run', ...args], {
      cwd: PACKAGE_ROOT,
      env: { ...env, DATABASE_URL: databaseUrl },
      stdio: 'inherit',
    })
    if (tests.error) {
      err(`Failed to run vitest via ${pnpm}: ${tests.error.message}\n`)
      return 1
    }
    return tests.status ?? 1
  } finally {
    process.removeListener('SIGINT', onSigint)
    process.removeListener('SIGTERM', onSigterm)
    cleanup()
  }
}

const isMain =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isMain) {
  process.exitCode = await runLocalTestDb()
}
