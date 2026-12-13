import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performScaleZeroSwitch, scaleZeroState } from '../lib/scaleZero.mjs'

test('scaleZeroState defaults to enabled when the env keys are absent', () => {
  assert.deepEqual(scaleZeroState(''), {
    enabled: true,
    configured: null,
    idleMs: 600000,
    source: 'default',
  })
  assert.deepEqual(
    scaleZeroState('OPENFLARE_SCALE_TO_ZERO=0\nOPENFLARE_SCALE_TO_ZERO_IDLE_MS=300000\n'),
    { enabled: false, configured: '0', idleMs: 300000, source: 'env' }
  )
})

test('scaleZeroState rejects invalid explicit values', () => {
  assert.throws(() => scaleZeroState('OPENFLARE_SCALE_TO_ZERO=true\n'), /must be 1 or 0/)
  assert.throws(() => scaleZeroState('OPENFLARE_SCALE_TO_ZERO_IDLE_MS=abc\n'), /integer/)
  assert.throws(() => scaleZeroState('OPENFLARE_SCALE_TO_ZERO_IDLE_MS=999\n'), /1000\.\.604800000/)
})

function fixtures() {
  const calls = []
  const store = {
    async appendLog(job, line) {
      job.log.push(line)
    },
    async transition(job, status, step, extra = {}) {
      job.status = status
      job.step = step
      Object.assign(job, extra)
      calls.push(`transition:${step}`)
    },
  }
  const job = { id: 'scale-job', log: [], status: 'QUEUED', step: 'queued' }
  const execTextImpl = async (cmd, args) => {
    calls.push(`exec:${cmd} ${args.join(' ')}`)
    if (cmd === 'docker' && args[0] === 'inspect') {
      return {
        stdout: JSON.stringify([{ Type: 'bind', Source: '/openflare', Destination: '/openflare' }]),
        stderr: '',
      }
    }
    return { stdout: '', stderr: '' }
  }
  return { calls, store, job, execTextImpl }
}

test('performScaleZeroSwitch persists intent, reconciles and recreates the cell runtime chain', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'openflare-scale-zero-'))
  const envFile = join(dir, '.env')
  const configRoot = join(dir, 'config')
  await writeFile(envFile, 'OPENFLARE_SCALE_TO_ZERO=1\nCOMPOSE_PROFILES=tls,update\n')
  const fx = fixtures()

  await performScaleZeroSwitch(fx.job, fx.store, {
    repoDir: '/openflare',
    composeFile: 'docker-compose.all-in-one.yml',
    envFile,
    configRoot,
    targetEnabled: false,
    execTextImpl: fx.execTextImpl,
  })

  assert.equal(fx.job.status, 'SUCCEEDED')
  assert.equal(fx.job.result.enabled, false)
  assert.match(await readFile(envFile, 'utf8'), /^OPENFLARE_SCALE_TO_ZERO=0$/m)
  const executions = fx.calls.filter((line) => line.startsWith('exec:'))
  assert.ok(executions.some((line) => line.includes('all-in-one-reconcile.mjs')))
  const initIndex = executions.findIndex((line) =>
    line.includes(' run --rm --no-deps -T cell-init')
  )
  assert.notEqual(initIndex, -1)
  const chainIndex = executions.findIndex(
    (line) =>
      line.includes('of-host') &&
      line.includes('cell-controller') &&
      line.includes('plane-loopback') &&
      line.includes('of-provider')
  )
  assert.notEqual(chainIndex, -1)
  assert.ok(initIndex < chainIndex)
  assert.equal(
    executions.some((line) => line.includes('up -d --force-recreate --no-deps cell-init')),
    false
  )
})

test('scale-to-zero failure redacts env-file secret values from the log and stored error', async () => {
  const secret = 'scale-zero-secret-value-0123456789'
  const lowercaseSecret = 'lowercase-commented-secret-value'
  const shortSecret = 'sz9k2'
  const dir = await mkdtemp(join(tmpdir(), 'openflare-scale-zero-'))
  const envFile = join(dir, '.env')
  await writeFile(
    envFile,
    'OPENFLARE_SCALE_TO_ZERO=1\n' +
      `OPENFLARE_API_TOKEN=${secret}\n` +
      // Non-canonical entries an operator may write by hand: a lowercase key
      // with an inline comment, and a short password. The values are still
      // credentials and must never reach the persisted job record.
      `openflare_backup_token = ${lowercaseSecret} # rotate quarterly\n` +
      `OF_DB_PASSWORD=${shortSecret}\n` +
      'COMPOSE_PROFILES=tls,update\n'
  )
  const fx = fixtures()
  const baseExec = fx.execTextImpl
  fx.execTextImpl = async (cmd, args, opts) => {
    if (cmd === 'node' && args.some((a) => a.endsWith('all-in-one-reconcile.mjs'))) {
      throw new Error(
        `reconcile exited 1: interpolation failed for ${secret} and ${lowercaseSecret} and ${shortSecret}`
      )
    }
    return baseExec(cmd, args, opts)
  }

  await performScaleZeroSwitch(fx.job, fx.store, {
    repoDir: '/openflare',
    composeFile: 'docker-compose.all-in-one.yml',
    envFile,
    configRoot: join(dir, 'config'),
    targetEnabled: false,
    execTextImpl: fx.execTextImpl,
  })

  assert.equal(fx.job.status, 'FAILED')
  assert.equal(fx.job.step, 'reconcile')
  for (const value of [secret, lowercaseSecret, shortSecret]) {
    assert.equal(fx.job.error.includes(value), false)
    assert.ok(fx.job.log.every((line) => !line.includes(value)))
  }
  assert.match(fx.job.error ?? '', /\[redacted\]/)
  assert.ok(fx.job.log.some((line) => /error: .*\[redacted\]/.test(line)))
})

test('performScaleZeroSwitch is a no-op when the effective state already matches', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'openflare-scale-zero-'))
  const envFile = join(dir, '.env')
  await writeFile(envFile, 'OPENFLARE_SCALE_TO_ZERO=1\n')
  const fx = fixtures()

  await performScaleZeroSwitch(fx.job, fx.store, {
    repoDir: '/openflare',
    composeFile: 'docker-compose.all-in-one.yml',
    envFile,
    configRoot: join(dir, 'config'),
    targetEnabled: true,
    execTextImpl: fx.execTextImpl,
  })

  assert.equal(fx.job.status, 'SUCCEEDED')
  assert.equal(fx.job.result.changed, false)
  assert.equal(
    fx.calls.some((line) => line.startsWith('exec:')),
    false
  )
})
