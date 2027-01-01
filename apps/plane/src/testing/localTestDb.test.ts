import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  databaseUrlForPort,
  dockerRunArgs,
  parseTestArgs,
  POSTGRES_IMAGE,
  runLocalTestDb,
  type CommandOptions,
  type CommandResult,
} from './localTestDb.js'

interface RecordedCall {
  command: string
  args: string[]
  options: CommandOptions
}

describe('plane test:db helper', () => {
  it('uses the same digest-pinned Postgres image as the CI plane job', () => {
    expect(POSTGRES_IMAGE).toMatch(/^postgres:16@sha256:[a-f0-9]{64}$/)
    const ci = readFileSync(
      new URL('../../../../.github/workflows/ci.yml', import.meta.url),
      'utf8'
    )
    const planeStart = ci.indexOf('\n  plane:')
    const imageStart = ci.indexOf('\n  image:', planeStart)
    expect(planeStart).toBeGreaterThan(-1)
    expect(imageStart).toBeGreaterThan(planeStart)
    expect(ci.slice(planeStart, imageStart)).toContain(`image: ${POSTGRES_IMAGE}`)
  })

  it('builds the disposable container arguments and connection URL', () => {
    const args = dockerRunArgs('plane-test-db', 55432)
    expect(args).toContain('--rm')
    expect(args).toContain('plane-test-db')
    expect(args).toContain('POSTGRES_USER=of')
    expect(args).toContain('POSTGRES_PASSWORD=of')
    expect(args).toContain('POSTGRES_DB=openflare_plane_test')
    expect(args).toContain('127.0.0.1:55432:5432')
    expect(args.at(-1)).toBe(POSTGRES_IMAGE)
    expect(databaseUrlForPort(55432)).toBe(
      'postgresql://of:of@127.0.0.1:55432/openflare_plane_test'
    )
  })

  it('forwards test arguments without the pnpm separator', () => {
    expect(parseTestArgs(['--', 'src/authz.e2e.test.ts'])).toEqual(['src/authz.e2e.test.ts'])
    expect(parseTestArgs(['src/authz.e2e.test.ts', '-t', 'scope'])).toEqual([
      'src/authz.e2e.test.ts',
      '-t',
      'scope',
    ])
  })

  it('waits for Postgres, runs vitest with DATABASE_URL, and cleans up on failure', async () => {
    const calls: RecordedCall[] = []
    let probes = 0
    let clock = 0
    const run = (command: string, args: string[], options: CommandOptions = {}): CommandResult => {
      calls.push({ command, args, options })
      if (command === 'docker' && args[0] === 'run') return { status: 0, stdout: 'id\n' }
      if (command === 'docker' && args[0] === 'exec') {
        probes += 1
        return { status: probes >= 2 ? 0 : 1 }
      }
      if (command === 'docker' && args[0] === 'rm') return { status: 0 }
      if (command === 'pnpm') return { status: 1 }
      throw new Error(`unexpected command: ${command} ${args.join(' ')}`)
    }

    const code = await runLocalTestDb({
      args: ['--', 'src/authz.e2e.test.ts'],
      env: { REQUIRE_DATABASE_URL: '1' },
      run,
      reservePort: async () => 55432,
      sleep: async () => {
        clock += 500
      },
      now: () => clock,
      stdout: () => {},
      stderr: () => {},
      containerName: 'plane-test-db',
      pnpm: 'pnpm',
    })

    expect(code).toBe(1)
    expect(probes).toBe(2)
    const dockerRun = calls.find((call) => call.command === 'docker' && call.args[0] === 'run')
    expect(dockerRun?.args).toEqual(dockerRunArgs('plane-test-db', 55432))
    const vitest = calls.find((call) => call.command === 'pnpm')
    expect(vitest?.args).toEqual(['exec', 'vitest', 'run', 'src/authz.e2e.test.ts'])
    expect(vitest?.options.env?.DATABASE_URL).toBe(databaseUrlForPort(55432))
    expect(vitest?.options.env?.REQUIRE_DATABASE_URL).toBe('1')
    expect(vitest?.options.cwd).toBeTypeOf('string')
    expect(calls.at(-1)?.command).toBe('docker')
    expect(calls.at(-1)?.args).toEqual(['rm', '-f', 'plane-test-db'])
  })

  it('reports Docker startup failures without running tests', async () => {
    const calls: RecordedCall[] = []
    let stderr = ''
    const code = await runLocalTestDb({
      args: [],
      env: {},
      run: (command, args, options = {}) => {
        calls.push({ command, args, options })
        if (command === 'docker' && args[0] === 'run') {
          return { status: 1, stderr: 'Cannot connect to the Docker daemon' }
        }
        return { status: 0 }
      },
      reservePort: async () => 55432,
      sleep: async () => {},
      now: () => 0,
      stdout: () => {},
      stderr: (text) => {
        stderr += text
      },
      containerName: 'plane-test-db',
      pnpm: 'pnpm',
    })
    expect(code).toBe(1)
    expect(stderr).toContain('Failed to start disposable Postgres')
    expect(stderr).toContain('Cannot connect to the Docker daemon')
    expect(calls.some((call) => call.command === 'pnpm')).toBe(false)
    expect(calls.some((call) => call.args[0] === 'rm')).toBe(false)
  })

  it('times out, prints container logs, and cleans up', async () => {
    const calls: RecordedCall[] = []
    let clock = 0
    let stderr = ''
    const code = await runLocalTestDb({
      args: [],
      env: {},
      run: (command, args, options = {}) => {
        calls.push({ command, args, options })
        if (command === 'docker' && args[0] === 'run') return { status: 0 }
        if (command === 'docker' && args[0] === 'exec') return { status: 1 }
        if (command === 'docker' && args[0] === 'logs') {
          return { status: 0, stdout: 'database system is starting up\n' }
        }
        if (command === 'docker' && args[0] === 'rm') return { status: 0 }
        throw new Error(`unexpected command: ${command} ${args.join(' ')}`)
      },
      reservePort: async () => 55432,
      sleep: async () => {
        clock += 500
      },
      now: () => clock,
      waitTimeoutMs: 1000,
      stdout: () => {},
      stderr: (text) => {
        stderr += text
      },
      containerName: 'plane-test-db',
      pnpm: 'pnpm',
    })
    expect(code).toBe(1)
    expect(stderr).toContain('Timed out after 1000ms')
    expect(stderr).toContain('database system is starting up')
    expect(calls.at(-1)?.args).toEqual(['rm', '-f', 'plane-test-db'])
  })
})
