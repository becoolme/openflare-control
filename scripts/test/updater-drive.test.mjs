import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runHistoricalUpdaterUpdate, runUpdaterUpdate } from '../upgrade/updater-drive.mjs'

async function withPlaneHealthServer(fn) {
  const server = createServer((req, res) => {
    if (req.url === '/healthz') {
      res.writeHead(200)
      res.end('ok')
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  try {
    await fn(server.address().port)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

function job(id, targetVersion) {
  return { id, targetVersion, status: 'SUCCEEDED', step: 'done', log: [] }
}

function deploymentHarness({ checkoutDir, onCompose, refreshJobId } = {}) {
  const apiCalls = []
  const composeCalls = []
  return {
    apiCalls,
    composeCalls,
    deployment: {
      checkoutDir,
      updaterApi(method, path, body) {
        apiCalls.push({ method, path, body })
        if (method === 'GET' && path === '/v1/status') {
          return {
            status: 200,
            json: {
              data: {
                updaterSelfRefresh: refreshJobId
                  ? { jobId: refreshJobId, state: 'verified' }
                  : null,
              },
            },
          }
        }
        if (method === 'POST' && path === '/v1/update') {
          return {
            status: 202,
            text: '',
            json: { data: { job: job('api-job', body.targetVersion) } },
          }
        }
        const jobMatch = /^\/v1\/jobs\/(.+)$/.exec(path)
        if (method === 'GET' && jobMatch) {
          return {
            status: 200,
            text: '',
            json: { data: { job: job(jobMatch[1], 'v1.2.0') } },
          }
        }
        return { status: 500, text: `unexpected ${method} ${path}`, json: null }
      },
      compose(args) {
        composeCalls.push(args)
        if (onCompose) onCompose(args)
        return ''
      },
      async waitHealthy() {
        return []
      },
      logsTail() {
        return 'logs'
      },
    },
  }
}

test('direct updater updates start through POST /v1/update and wait for the terminal job', async () => {
  await withPlaneHealthServer(async (planePort) => {
    const harness = deploymentHarness({ refreshJobId: 'api-job' })
    const result = await runUpdaterUpdate(harness.deployment, 'v1.2.0', {
      composeWaitSeconds: 1,
      planePort,
    })
    assert.equal(result.id, 'api-job')
    assert.deepEqual(
      harness.apiCalls.map(({ method, path }) => [method, path]),
      [
        ['GET', '/v1/status'],
        ['POST', '/v1/update'],
        ['GET', '/v1/jobs/api-job'],
        ['GET', '/v1/status'],
      ]
    )
    assert.deepEqual(harness.apiCalls[1].body, {
      targetVersion: 'v1.2.0',
      confirmTarget: 'v1.2.0',
    })
  })
})

test('historical updater updates detach the real job engine instead of POSTing a non-newest target', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'openflare-updater-drive-test-'))
  t.after(async () => rm(root, { recursive: true, force: true }))
  const checkoutDir = join(root, 'checkout')
  mkdirSync(join(checkoutDir, '.git'), { recursive: true })
  await withPlaneHealthServer(async (planePort) => {
    const harness = deploymentHarness({
      checkoutDir,
      onCompose(args) {
        writeFileSync(args[7], 'chain-job\n', 'utf8')
      },
      refreshJobId: 'chain-job',
    })
    const result = await runHistoricalUpdaterUpdate(harness.deployment, 'v1.1.0', {
      composeWaitSeconds: 1,
      planePort,
    })
    assert.equal(result.id, 'chain-job')
    assert.equal(
      harness.apiCalls.filter(({ method, path }) => method === 'POST' && path === '/v1/update')
        .length,
      0,
      'a historical intermediate target must not be POSTed to present-day admission'
    )
    assert.equal(harness.composeCalls.length, 1)
    const exec = harness.composeCalls[0]
    assert.deepEqual(exec.slice(0, 5), ['exec', '-d', '-T', 'updater', 'node'])
    assert.equal(exec[6], 'v1.1.0')
    assert.match(exec[5], /\/checkout\/\.git\/upgrade-e2e-chain-update-runner\.mjs$/)
    assert.ok(existsSync(exec[5]), 'the runner is copied into the mounted checkout git dir')
    assert.deepEqual(
      harness.apiCalls.map(({ method, path }) => [method, path]),
      [
        ['GET', '/v1/status'],
        ['GET', '/v1/jobs/chain-job'],
        ['GET', '/v1/status'],
      ]
    )
  })
})
