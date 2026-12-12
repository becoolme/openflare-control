import test from 'node:test'
import assert from 'node:assert/strict'
import { BUILD_LIMIT_BOUNDS, validateBuildClaim, validateBuildLimits } from '../lib/claim.mjs'
import { BUILD_ID, buildClaim, RUNNER_ID } from './helpers.mjs'

test('a complete claim validates and preserves the wire limits', () => {
  const claim = validateBuildClaim(buildClaim(), RUNNER_ID)
  assert.equal(claim.buildId, BUILD_ID)
  assert.equal(claim.limits.memoryMb, 2048)
  assert.equal(claim.limits.cpus, '2')
  assert.equal(claim.buildEnvironment[0].secret, true)
  assert.equal(claim.target, null)
  // Older payloads carry the preference in `strategy`; it is preserved.
  assert.equal(claim.strategyPreference, 'dockerfile')
  assert.deepEqual(claim.overrides, {})
})

test('limits are mandatory and cannot exceed the platform hard bounds', () => {
  for (const limits of [
    undefined,
    null,
    [],
    { ...buildClaim().limits, cpus: '3' },
    { ...buildClaim().limits, cpus: '0.5' },
    { ...buildClaim().limits, memory: '3g' },
    { ...buildClaim().limits, memory: '512' },
    { ...buildClaim().limits, pidsLimit: '512' },
    { ...buildClaim().limits, pidsLimit: BUILD_LIMIT_BOUNDS.pidsLimit.max + 1 },
    { ...buildClaim().limits, diskMb: BUILD_LIMIT_BOUNDS.diskMb.max + 1 },
    { ...buildClaim().limits, timeoutMs: BUILD_LIMIT_BOUNDS.timeoutMs.max + 1 },
    { ...buildClaim().limits, outputLimitBytes: BUILD_LIMIT_BOUNDS.outputLimitBytes.min - 1 },
    { ...buildClaim().limits, maxImageBytes: BUILD_LIMIT_BOUNDS.maxImageBytes.max + 1 },
  ]) {
    assert.throws(
      () => validateBuildLimits(limits),
      (error) => error instanceof Error && 'code' in error && error.code === 'BUILD_LIMITS_INVALID'
    )
  }
})

test('the runner refuses claims for another runner, another repository or another tag', () => {
  for (const claim of [
    buildClaim({ runnerId: 'other-runner' }),
    buildClaim({ push: { ...buildClaim().push, repository: 'team-b/api' } }),
    buildClaim({ push: { ...buildClaim().push, tag: 'latest' } }),
    buildClaim({ status: 'BUILDING' }),
    buildClaim({
      containerName: 'api,push-by-digest=true',
      push: { ...buildClaim().push, repository: 'team-a/api,push-by-digest=true' },
    }),
    buildClaim({
      containerName: 'API',
      push: { ...buildClaim().push, repository: 'team-a/API' },
    }),
  ]) {
    assert.throws(
      () => validateBuildClaim(claim, RUNNER_ID),
      (error) => error instanceof Error && 'code' in error && error.code === 'PLANE_JOB_INVALID'
    )
  }
})

test('the deployment id must carry the plane dep_ shape a real claim sends', () => {
  // Regression: the validator used to require a bare 26-char id, which no
  // real plane claim (dep_ + 20 hex) ever satisfied, so every leased build
  // was rejected as PLANE_JOB_INVALID before execution.
  assert.equal(validateBuildClaim(buildClaim(), RUNNER_ID).deploymentId, 'dep_0123456789abcdef0123')
  for (const deploymentId of [
    'dep0123456789abcdef0123456',
    'dep_0123456789abcdef012',
    'dep_0123456789abcdef01234',
    'dep_0123456789ABCDEF0123',
    'not-a-deployment',
    42,
    null,
  ]) {
    assert.throws(
      () => validateBuildClaim(buildClaim({ deploymentId }), RUNNER_ID),
      (error) => error instanceof Error && 'code' in error && error.code === 'PLANE_JOB_INVALID',
      String(deploymentId)
    )
  }
})

test('a build argument cannot collide with a secret build environment name', () => {
  assert.throws(
    () =>
      validateBuildClaim(
        buildClaim({
          buildArgs: { NPM_TOKEN: 'public-value' },
        }),
        RUNNER_ID
      ),
    (error) =>
      error instanceof Error &&
      'code' in error &&
      error.code === 'PLANE_JOB_INVALID' &&
      error.message.includes('collides')
  )
})

test('cache owner fields, policy and the protected-owner snapshot are validated', () => {
  const claim = validateBuildClaim(
    buildClaim({
      cachePolicy: { mode: 'per-project' },
      protectedOwners: [
        { teamId: 'team-a', projectId: 'prj_1', environmentId: 'env_1', containerId: 'ctr_2' },
        { teamId: 'team-a', projectId: 'prj_1', environmentId: 'env_1', containerId: 'ctr_1' },
        { teamId: 'team-a', projectId: 'prj_1', environmentId: 'env_1', containerId: 'ctr_1' },
        { teamId: 'team-a', projectId: null, environmentId: 'env_1', containerId: 'ctr_9' },
        {
          teamId: 'team-a',
          projectId: 'prj_1',
          environmentId: 'env_1',
          containerId: 'ctr_1',
          secret: 'must-not-survive',
        },
      ],
    }),
    RUNNER_ID
  )
  assert.equal(claim.projectId, 'prj_1')
  assert.equal(claim.environmentId, 'env_1')
  assert.equal(claim.containerId, 'ctr_1')
  assert.deepEqual(claim.cachePolicy, { mode: 'per-project' })
  // Sorted, deduplicated, incomplete entries dropped, extra fields gone.
  assert.deepEqual(claim.protectedOwners, [
    { teamId: 'team-a', projectId: 'prj_1', environmentId: 'env_1', containerId: 'ctr_1' },
    { teamId: 'team-a', projectId: 'prj_1', environmentId: 'env_1', containerId: 'ctr_2' },
  ])
  assert.equal(claim.protectedOwnersAvailable, true)
})

test('a claim without cache owner fields reads as cache-off and invents nothing', () => {
  const raw = /** @type {Record<string, unknown>} */ (buildClaim())
  delete raw.projectId
  delete raw.environmentId
  delete raw.containerId
  delete raw.cachePolicy
  delete raw.protectedOwners
  const claim = validateBuildClaim(raw, RUNNER_ID)
  assert.equal(claim.projectId, null)
  assert.equal(claim.environmentId, null)
  assert.equal(claim.containerId, null)
  assert.deepEqual(claim.cachePolicy, { mode: 'off' })
  assert.deepEqual(claim.protectedOwners, [])
  assert.equal(claim.protectedOwnersAvailable, false)
})

test('a malformed cache policy fails safe to off instead of failing the build', () => {
  for (const cachePolicy of [{ mode: 'shared' }, 'per-project', 42, null]) {
    const claim = validateBuildClaim(buildClaim({ cachePolicy }), RUNNER_ID)
    assert.deepEqual(claim.cachePolicy, { mode: 'off' })
  }
})

test('a malformed cache owner part is a malformed claim', () => {
  assert.throws(
    () => validateBuildClaim(buildClaim({ projectId: { nested: true } }), RUNNER_ID),
    (error) => error instanceof Error && 'code' in error && error.code === 'PLANE_JOB_INVALID'
  )
})

test('unsafe Dockerfile paths and malformed environment entries are rejected', () => {
  for (const claim of [
    buildClaim({ dockerfile: '../Dockerfile' }),
    buildClaim({ dockerfile: '/Dockerfile' }),
    buildClaim({ dockerfile: 'docker//Dockerfile' }),
    buildClaim({ buildEnvironment: [{ name: 'BAD-NAME', secret: true, value: 'secret-value' }] }),
    buildClaim({
      buildEnvironment: [
        { name: 'DUP', secret: true, value: 'a' },
        { name: 'DUP', secret: true, value: 'b' },
      ],
    }),
  ]) {
    assert.throws(
      () => validateBuildClaim(claim, RUNNER_ID),
      (error) => error instanceof Error && 'code' in error && error.code === 'PLANE_JOB_INVALID'
    )
  }
})

test('the requested strategy and validated overrides travel with the claim', () => {
  const claim = validateBuildClaim(
    buildClaim({
      strategy: 'auto',
      strategyVersion: 'auto-v1',
      strategyPreference: 'auto',
      overrides: { framework: 'nuxt', install: 'pnpm install', port: 3000, outputDir: '.output' },
    }),
    RUNNER_ID
  )
  assert.equal(claim.strategyPreference, 'auto')
  assert.deepEqual(claim.overrides, {
    framework: 'nuxt',
    install: 'pnpm install',
    port: 3000,
    outputDir: '.output',
  })
})

test('an unknown strategy preference or malformed override is refused before work starts', () => {
  for (const claim of [
    buildClaim({ strategyPreference: 'buildpacks' }),
    buildClaim({ overrides: [] }),
    buildClaim({ overrides: { framework: 3 } }),
    buildClaim({ overrides: { install: 'one\ntwo' } }),
    buildClaim({ overrides: { port: 0 } }),
    buildClaim({ overrides: { port: '3000' } }),
    buildClaim({ overrides: { outputDir: 'x'.repeat(257) } }),
  ]) {
    assert.throws(
      () => validateBuildClaim(claim, RUNNER_ID),
      (error) => error instanceof Error && 'code' in error && error.code === 'PLANE_JOB_INVALID'
    )
  }
})
