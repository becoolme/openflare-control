import test from 'node:test'
import assert from 'node:assert/strict'
import {
  composeArgs,
  convergenceState,
  gitBuilderImageFromComposeModel,
  imagesForComposeServices,
  oneShotServicesFromComposeModel,
  parseComposePs,
  profilesForExistingServices,
  selectPullServices,
  selectUpdateServices,
} from '../lib/dockerCompose.mjs'

test('compose args carry project dir, exact external env file and compose file explicitly', () => {
  assert.deepEqual(
    composeArgs('/repo', 'docker-compose.all-in-one.yml', '/var/lib/openflare/.env'),
    [
      '--project-directory',
      '/repo',
      '--env-file',
      '/var/lib/openflare/.env',
      '-f',
      '/repo/docker-compose.all-in-one.yml',
    ]
  )
  assert.throws(() => composeArgs('/repo'), /explicit authoritative env file/)
})

test('active optional profiles are preserved', () => {
  assert.deepEqual(profilesForExistingServices(['updater', 'traefik', 'plane']), ['update', 'tls'])
  assert.deepEqual(profilesForExistingServices(['updater', 'vrt-sql-follower']), [
    'update',
    'failover',
  ])
  assert.deepEqual(profilesForExistingServices(['git-runner']), ['gitdeploy'])
})

test('update services include base and existing optional services, never updater', () => {
  const selected = selectUpdateServices({
    baseServices: ['postgres', 'plane', 'console'],
    targetServices: ['postgres', 'plane', 'console', 'updater', 'traefik', 'vrt-sql-follower'],
    existingServices: ['updater', 'traefik'],
  })
  assert.deepEqual(selected, ['postgres', 'plane', 'console', 'traefik'])
})

test('pull services are only the OpenFlare release-train services being updated', () => {
  assert.deepEqual(
    selectPullServices(['postgres', 'plane', 'console', 'vrt-host', 'redis', 'updater']),
    ['plane', 'console', 'vrt-host']
  )
})

test('compose ps parser accepts JSON-lines output', () => {
  const rows = parseComposePs(
    '{"Service":"plane","State":"running","Health":"healthy"}\n{"Service":"console","State":"running","Health":""}\n'
  )
  assert.equal(rows.length, 2)
  assert.equal(rows[0].Service, 'plane')
})

test('convergence requires running and healthy required services', () => {
  const rows = [
    { Service: 'plane', State: 'running', Health: 'healthy' },
    { Service: 'console', State: 'running', Health: '' },
  ]
  assert.equal(convergenceState(rows, ['plane', 'console']).done, true)
  assert.deepEqual(convergenceState(rows, ['plane', 'missing']).missing, ['missing'])
  assert.deepEqual(
    convergenceState([{ Service: 'plane', State: 'running', Health: 'starting' }], ['plane'])
      .pending,
    ['plane']
  )
})

test('convergence treats only zero-exit one-shot init services as complete', () => {
  const rows = [
    { Service: 'cell-init', State: 'exited', Health: '', ExitCode: 0 },
    { Service: 'vrt-host', State: 'running', Health: 'healthy' },
  ]
  const converged = convergenceState(rows, ['cell-init', 'vrt-host'], {
    oneShotServices: ['cell-init'],
  })
  assert.equal(converged.done, true)
  assert.deepEqual(converged.completed, ['cell-init'])

  for (const row of [
    { Service: 'cell-init', State: 'exited', Health: '', ExitCode: 1 },
    { Service: 'cell-init', State: 'exited', Health: '', Status: 'Exited (1)' },
  ]) {
    const state = convergenceState([row], ['cell-init'], { oneShotServices: ['cell-init'] })
    assert.deepEqual(state.failed, ['cell-init'])
    assert.equal(state.done, false)
  }

  const running = convergenceState(
    [{ Service: 'cell-init', State: 'running', Health: '', ExitCode: 0 }],
    ['cell-init'],
    { oneShotServices: ['cell-init'] }
  )
  assert.deepEqual(running.pending, ['cell-init'])
})

test('compose model helpers extract images and completion dependency one-shots', () => {
  const model = {
    services: {
      'cell-init': { image: 'example/openflare-plane:v1' },
      'vrt-host': {
        image: 'example/openflare-host:v1',
        depends_on: {
          'cell-init': { condition: 'service_completed_successfully', required: true },
        },
      },
      'vrt-sql-follower': { image: 'example/openflare-sql:v1', restart: 'no' },
    },
  }
  assert.deepEqual(imagesForComposeServices(model, ['cell-init', 'vrt-host', 'cell-init']), [
    'example/openflare-plane:v1',
    'example/openflare-host:v1',
  ])
  assert.deepEqual(
    oneShotServicesFromComposeModel(model, ['cell-init', 'vrt-host', 'vrt-sql-follower']),
    ['cell-init'],
    'restart=no alone does not make a long-running service a one-shot'
  )
  assert.throws(() => imagesForComposeServices(model, ['missing']), /does not define service/)
})

test('git builder image is pull evidence only, never a compose rollout service', () => {
  const model = {
    services: {
      'git-runner': {
        image: 'example/openflare-git-runner:v1',
        environment: { GIT_BUILDER_IMAGE: 'example/openflare-git-builder:v1' },
      },
    },
  }
  assert.equal(gitBuilderImageFromComposeModel(model), 'example/openflare-git-builder:v1')
  assert.equal(gitBuilderImageFromComposeModel({ services: {} }), null)
  assert.throws(
    () =>
      gitBuilderImageFromComposeModel({
        services: { 'git-runner': { image: 'x', environment: {} } },
      }),
    /GIT_BUILDER_IMAGE/
  )
})
