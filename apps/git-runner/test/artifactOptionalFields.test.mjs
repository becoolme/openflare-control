import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GitArtifactPipeline } from '../lib/artifactPipeline.mjs'
import { testDeploymentId, testJob } from './helpers.mjs'
import { writeArtifactFixture } from './artifactFixture.mjs'

/** @param {Record<string, unknown>} [resolution] */
function planePipelineMock(resolution) {
  /** @type {Record<string, unknown>[]} */
  const calls = []
  return {
    calls,
    /**
     * @param {string} jobId
     * @param {string} runnerId
     * @param {Record<string, unknown>} logical
     * @param {AbortSignal} [signal]
     */
    async resolveJobResources(jobId, runnerId, logical, signal) {
      calls.push({ type: 'resolve', jobId, runnerId, logical, signal })
      return (
        resolution ?? {
          jobId: testDeploymentId,
          bindings: [{ name: 'CACHE', type: 'KV', resourceId: 'kvabcdef0123456789abcdef' }],
          queueConsumers: [],
          tailConsumers: [],
          streamingTailConsumers: [],
          resources: { created: [], existing: [] },
        }
      )
    },
    /**
     * @param {string} jobId
     * @param {string} runnerId
     * @param {string} kind
     * @param {string} digest
     * @param {Uint8Array} bytes
     * @param {AbortSignal} [signal]
     */
    async uploadArtifactObject(jobId, runnerId, kind, digest, bytes, signal) {
      calls.push({
        type: 'upload',
        jobId,
        runnerId,
        kind,
        digest,
        bytes: Buffer.from(bytes),
        signal,
      })
      return { digest }
    },
    /**
     * @param {string} jobId
     * @param {Record<string, unknown>} body
     * @param {AbortSignal} [signal]
     */
    async deployJobArtifact(jobId, body, signal) {
      calls.push({ type: 'deploy', jobId, body, signal })
      return {
        versionId: /** @type {Record<string, unknown>} */ (body.version).versionId,
        artifactDigest: body.artifactDigest,
        planeRevision: 7,
        created: true,
      }
    },
  }
}

/** @param {Record<string, unknown>} summary */
function processRunnerMock(summary) {
  return {
    async run() {
      return {
        code: 0,
        signal: null,
        stdout: `${JSON.stringify(summary)}\n`,
        stderr: '',
        timedOut: false,
        aborted: false,
        outputTruncated: false,
      }
    },
  }
}

async function executableStat() {
  return { isFile: () => true, mode: 0o755 }
}

async function makeDirs() {
  const root = await mkdtemp(join(tmpdir(), 'ofpipe-extras-test-'))
  const artifactDir = join(root, 'artifact')
  const homeDir = join(root, 'home')
  await mkdir(artifactDir, { recursive: true })
  await mkdir(homeDir, { recursive: true })
  return {
    artifactDir,
    homeDir,
    async cleanup() {
      await rm(root, { recursive: true, force: true })
    },
  }
}

/** @param {Record<string, unknown>} manifest */
function customizeDeployment(manifest) {
  const deployment = /** @type {Record<string, unknown>} */ (manifest.deployment)
  deployment.hostnames = {
    hostnames: ['app.example.com'],
    routeHostnames: [],
    customDomains: [],
  }
  deployment.durableObjectBindings = [{ name: 'COUNTER', className: 'Counter' }]
  deployment.durableObjectMigrations = [{ tag: 'v1', newSqliteClasses: ['Counter'] }]
  deployment.workflows = [{ name: 'order-flow', binding: 'ORDER_FLOW', className: 'OrderFlow' }]
  deployment.flagshipApps = [
    { appId: 'checkout', config: JSON.stringify({ appId: 'checkout', flags: {} }) },
  ]
}

/**
 * @param {Record<string, any>} plane
 * @param {Record<string, any>} fixture
 */
function pipelineFor(plane, fixture) {
  return new GitArtifactPipeline({
    planeClient: /** @type {never} */ (plane),
    runnerId: 'runner-test',
    ofBinary: '/usr/local/bin/of',
    processRunner: /** @type {never} */ (processRunnerMock(fixture.summary)),
    statFile: /** @type {never} */ (executableStat),
  })
}

test('uploadArtifact passes optional deployment declarations to the plane only when present', async () => {
  const dirs = await makeDirs()
  try {
    const fixture = await writeArtifactFixture(dirs.artifactDir, {
      customize: customizeDeployment,
    })
    const plane = planePipelineMock()
    const pipeline = pipelineFor(plane, fixture)
    const validated = await pipeline.validateArtifact({
      job: /** @type {never} */ (testJob()),
      artifactDir: dirs.artifactDir,
      homeDir: dirs.homeDir,
    })
    await pipeline.uploadArtifact({
      job: /** @type {never} */ (testJob()),
      artifactDir: dirs.artifactDir,
      validated,
    })
    const resolve = /** @type {Record<string, any>} */ (plane.calls[0])
    assert.deepEqual(resolve.logical.hostnames, {
      hostnames: ['app.example.com'],
      routeHostnames: [],
      customDomains: [],
    })
    assert.deepEqual(resolve.logical.durableObjectBindings, [
      { name: 'COUNTER', className: 'Counter' },
    ])
    assert.deepEqual(resolve.logical.durableObjectMigrations, [
      { tag: 'v1', newSqliteClasses: ['Counter'] },
    ])
    assert.deepEqual(resolve.logical.workflows, [
      { name: 'order-flow', binding: 'ORDER_FLOW', className: 'OrderFlow' },
    ])
    assert.deepEqual(resolve.logical.flagshipApps, [
      { appId: 'checkout', config: JSON.stringify({ appId: 'checkout', flags: {} }) },
    ])
  } finally {
    await dirs.cleanup()
  }
})

test('deployArtifact sends optional resolved declarations in the strict deploy body', async () => {
  const dirs = await makeDirs()
  try {
    const fixture = await writeArtifactFixture(dirs.artifactDir, {
      customize: customizeDeployment,
    })
    const plane = planePipelineMock({
      jobId: testDeploymentId,
      bindings: [
        { name: 'CACHE', type: 'KV', resourceId: 'kvabcdef0123456789abcdef' },
        {
          name: 'COUNTER',
          type: 'DO',
          resourceId: 'team:demo-worker:Counter',
          permissionRead: true,
          permissionWrite: true,
        },
      ],
      queueConsumers: [],
      tailConsumers: [],
      streamingTailConsumers: [],
      workflows: [{ name: 'order-flow', binding: 'ORDER_FLOW', className: 'OrderFlow' }],
      durableObjectClasses: [{ className: 'Counter', enableSql: true }],
      hostnames: { hostnames: ['app.example.com'], routeHostnames: [], customDomains: [] },
      flagshipApps: [
        { appId: 'checkout', config: JSON.stringify({ appId: 'checkout', flags: {} }) },
      ],
      resources: { created: [], existing: [] },
    })
    const pipeline = pipelineFor(plane, fixture)
    const validated = await pipeline.validateArtifact({
      job: /** @type {never} */ (testJob()),
      artifactDir: dirs.artifactDir,
      homeDir: dirs.homeDir,
    })
    const uploaded = await pipeline.uploadArtifact({
      job: /** @type {never} */ (testJob()),
      artifactDir: dirs.artifactDir,
      validated,
    })
    await pipeline.deployArtifact({ job: /** @type {never} */ (testJob()), uploaded })
    const deployCall = plane.calls.find((call) => call.type === 'deploy')
    const body = /** @type {Record<string, any>} */ (deployCall?.body)
    assert.deepEqual(body.workflows, [
      { name: 'order-flow', binding: 'ORDER_FLOW', className: 'OrderFlow' },
    ])
    assert.deepEqual(body.hostnames, {
      hostnames: ['app.example.com'],
      routeHostnames: [],
      customDomains: [],
    })
    assert.deepEqual(body.flagshipApps, [
      { appId: 'checkout', config: JSON.stringify({ appId: 'checkout', flags: {} }) },
    ])
    const version = /** @type {Record<string, any>} */ (body.version)
    assert.deepEqual(version.durableObjectClasses, [{ className: 'Counter', enableSql: true }])
  } finally {
    await dirs.cleanup()
  }
})
