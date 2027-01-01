import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { makeDeployment, runUpdate } from './updateFixture.mjs'

test('a target-plane console password rejection fails preflight before backup, checkout, or env mutation', async () => {
  const deployment = await makeDeployment()
  const weakPassword = 'openflare-console-2025'
  const originalEnv = await readFile(deployment.envFile, 'utf8')
  await writeFile(
    deployment.envFile,
    originalEnv.replace(
      'CONSOLE_AUTH_PASSWORD=console-password',
      `CONSOLE_AUTH_PASSWORD=${weakPassword}`
    ),
    { mode: 0o600 }
  )

  const { job: finished, mock } = await runUpdate(deployment, 'v0.8.0', {
    consolePasswordProbe: async (input) =>
      input === weakPassword
        ? {
            status: 'problem',
            problem:
              'is too weak: This password is too common or predictable; use a longer phrase that is hard to guess',
          }
        : { status: 'ok' },
  })

  assert.equal(finished.status, 'FAILED')
  assert.equal(finished.step, 'preflight')
  assert.match(finished.error, /CONSOLE_AUTH_PASSWORD is not accepted by the target plane v0\.8\.0/)
  assert.match(finished.error, /too common or predictable/)
  assert.match(finished.error, /openssl rand -hex 16/)
  assert.match(finished.error, /no rollback needed/)
  assert.ok(
    !finished.error.includes(weakPassword) &&
      finished.log.every((line) => !line.includes(weakPassword)),
    'the rejected password is never persisted in the job error or log'
  )
  const probeCalls = mock.calls.filter(
    (call) =>
      call.cmd === 'docker' && call.args[0] === 'run' && call.args.includes('--input-type=module')
  )
  assert.equal(probeCalls.length, 1, 'the target image validator ran once')
  assert.equal(probeCalls[0].input, weakPassword, 'the password reaches the probe only as stdin')
  assert.ok(
    probeCalls[0].args.every((arg) => !arg.includes(weakPassword)),
    'the password is not exposed in the probe process arguments'
  )
  assert.equal(
    mock.calls.filter((call) => call.cmd === 'git' && call.args.includes('checkout')).length,
    0,
    'the refusal happens before checkout'
  )
  assert.equal(
    mock.calls.filter((call) => call.outputFile?.includes('postgres.sql')).length,
    0,
    'the refusal happens before the mutating backup stage'
  )
  assert.match(await readFile(deployment.envFile, 'utf8'), /^OPENFLARE_IMAGE_TAG=v0\.7\.4$/m)
})

test('a target plane without a console-password validator fails closed before mutation', async () => {
  const deployment = await makeDeployment()
  const { job: finished, mock } = await runUpdate(deployment, 'v0.8.0', {
    consolePasswordProbe: { status: 'unavailable' },
  })

  assert.equal(finished.status, 'FAILED')
  assert.equal(finished.step, 'preflight')
  assert.match(finished.error, /does not expose its console-password boot validator/)
  assert.match(finished.error, /refusing to mutate the deployment/)
  assert.match(finished.error, /no rollback needed/)
  assert.equal(
    mock.calls.filter((call) => call.cmd === 'git' && call.args.includes('checkout')).length,
    0,
    'the fail-closed refusal happens before checkout'
  )
  assert.equal(
    mock.calls.filter((call) => call.outputFile?.includes('postgres.sql')).length,
    0,
    'the fail-closed refusal happens before backup'
  )
  assert.match(await readFile(deployment.envFile, 'utf8'), /^OPENFLARE_IMAGE_TAG=v0\.7\.4$/m)
})
