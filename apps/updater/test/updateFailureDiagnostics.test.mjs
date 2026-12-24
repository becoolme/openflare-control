import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { JobStore } from '../lib/jobs.mjs'
import { performUpdate } from '../lib/update.mjs'
import {
  FAILURE_COMPOSE_STDERR_MAX_LINES,
  FAILURE_DIAGNOSTICS_MAX_LINES,
} from '../lib/failureDiagnostics.mjs'
import {
  composeActionArgs,
  fixtureDockerSocketStat,
  healthyRows,
  makeDeployment,
  makeExecMock,
  releaseDigestFixtureFetchForUrl,
  runUpdate,
  sharedFixtureCosign,
} from './updateFixture.mjs'

test('a failed stage appends redacted container logs before rollback', async () => {
  const deployment = await makeDeployment()
  const { job: finished, mock } = await runUpdate(deployment, 'v0.8.0', {
    psRows: (execCalls) =>
      healthyRows({
        failed: execCalls.some(
          (call) =>
            call.cmd === 'git' &&
            call.args.includes('checkout') &&
            call.args.at(-1) === 'refs/tags/v0.7.4'
        )
          ? []
          : ['of-host'],
      }),
    dockerLogs: {
      // Noisy successful one-shots appear before of-host in stage order and
      // would consume the whole diagnostic line budget if not deprioritised.
      'init-bundle': `${Array.from({ length: 100 }, (_, index) => `init-bundle-${index}`).join('\n')}\n`,
      'cell-init': `${Array.from({ length: 100 }, (_, index) => `cell-init-${index}`).join('\n')}\n`,
      'of-host': {
        stdout:
          'of-host booting\nof-host fatal: renderer unavailable\nPLANE_ADMIN_TOKEN=plane-admin-secret\nOF_R2_ACCESS_KEY=r2-access-key\n',
        stderr: '',
      },
    },
  })

  assert.equal(finished.status, 'FAILED')
  assert.equal(finished.step, 'runtime')
  const logText = finished.log.join('\n')
  assert.match(
    logText,
    /diagnostics: inspecting exited\/restarting containers from failed runtime stage/
  )
  assert.match(logText, /diagnostics: of-host: state exited, exit code 1/)
  assert.match(logText, /diagnostics: of-host stdout: of-host fatal: renderer unavailable/)
  assert.match(logText, /diagnostics: of-host stdout: PLANE_ADMIN_TOKEN=\[redacted\]/)
  assert.match(logText, /diagnostics: of-host stdout: OF_R2_ACCESS_KEY=\[redacted\]/)
  assert.equal(logText.includes('plane-admin-secret'), false)
  assert.equal(logText.includes('r2-access-key'), false)
  assert.equal(JSON.stringify(finished).includes('plane-admin-secret'), false)
  assert.equal(JSON.stringify(finished).includes('r2-access-key'), false)

  assert.deepEqual(
    mock.calls
      .filter((call) => call.cmd === 'docker' && call.args[0] === 'logs')
      .map((call) => call.args.at(-1)),
    ['id-of-host', 'id-init-bundle', 'id-cell-init'],
    'logs are collected for every exited container, with the failed service first'
  )
  for (const call of mock.calls.filter(
    (call) => call.cmd === 'docker' && call.args[0] === 'logs'
  )) {
    assert.ok(call.args.includes('--tail'), 'container log collection is tailed')
    assert.equal(call.timeoutMs, 30_000, 'container log collection is bounded')
  }

  const diagnosticIndex = finished.log.findIndex((line) =>
    line.includes('of-host fatal: renderer unavailable')
  )
  const rollbackIndex = finished.log.findIndex((line) => line.includes('rollback: restoring'))
  assert.notEqual(diagnosticIndex, -1)
  assert.notEqual(rollbackIndex, -1)
  assert.ok(rollbackIndex > diagnosticIndex, 'rollback starts after the failure diagnostics')
  assert.ok(
    finished.log.filter((line) => line.includes('diagnostics:')).length <=
      FAILURE_DIAGNOSTICS_MAX_LINES
  )
})

test('failed compose stderr is redacted, tail-bounded and survives the job-log cap before rollback', async () => {
  const deployment = await makeDeployment()
  const state = await mkdtemp(join(tmpdir(), 'openflare-update-state-'))
  const store = new JobStore(state)
  await store.init()
  const job = await store.create('v0.8.0')
  // Start at the edge of the durable journal cap. Preflight keeps the journal
  // full, so every rollback line appended after diagnostics exercises the
  // trimming path rather than merely fitting beneath the cap.
  job.log = Array.from({ length: 495 }, (_, index) => `seed-${index}`)
  await store.save(job)
  const mock = makeExecMock(deployment.repo, { requirements: deployment.requirements })
  const execTextImpl = async (cmd, args, options = {}) => {
    if (cmd === 'docker' && args[0] === 'compose') {
      const rest = composeActionArgs(args)
      if (rest[0] === 'up' && rest.includes('of-host')) {
        const error = new Error('docker compose up failed')
        error.code = 1
        error.stderr = `${Array.from({ length: 600 }, (_, index) => `compose-line-${index}`).join('\n')}\ncell-init exited with code 1\nPLANE_ADMIN_TOKEN=plane-admin-secret\n`
        throw error
      }
    }
    return mock.execTextImpl(cmd, args, options)
  }

  await performUpdate(job, store, {
    dockerSocketStatImpl: fixtureDockerSocketStat(),
    sigstore: await sharedFixtureCosign(),
    repoDir: deployment.repo,
    envFile: deployment.envFile,
    configRoot: deployment.configRoot,
    execTextImpl,
    execToFileImpl: mock.execToFileImpl,
    fetchImpl: releaseDigestFixtureFetchForUrl,
    hostname: 'updater-test',
    verifyTimeoutMs: 500,
    pollIntervalMs: 5,
    planeStabilityWindowMs: 10,
  })

  const finished = await store.get(job.id)
  assert.equal(finished.status, 'FAILED')
  assert.equal(finished.step, 'runtime')
  assert.equal(finished.log.length, 500, 'the job journal remains at its durable cap')
  const logText = finished.log.join('\n')
  assert.match(logText, /diagnostics: captured stderr from the failed command/)
  assert.match(logText, /diagnostics: stderr: cell-init exited with code 1/)
  assert.match(logText, /diagnostics: stderr: compose-line-599/)
  assert.doesNotMatch(logText, /diagnostics: stderr: compose-line-0(?:\D|$)/)
  assert.match(logText, /PLANE_ADMIN_TOKEN=\[redacted\]/)
  assert.equal(logText.includes('plane-admin-secret'), false)
  assert.equal(JSON.stringify(finished).includes('plane-admin-secret'), false)

  const stderrLines = finished.log.filter((line) => line.includes('diagnostics: stderr:'))
  assert.ok(stderrLines.length <= FAILURE_COMPOSE_STDERR_MAX_LINES)
  const diagnosticIndexes = finished.log.flatMap((line, index) =>
    line.includes('diagnostics:') ? [index] : []
  )
  const rollbackIndex = finished.log.findIndex((line) => line.includes('rollback: restoring'))
  assert.notEqual(rollbackIndex, -1)
  assert.ok(diagnosticIndexes.length > 0)
  assert.ok(
    rollbackIndex > Math.max(...diagnosticIndexes),
    'the rollback section remains after the complete diagnostics section at the journal cap'
  )
})
