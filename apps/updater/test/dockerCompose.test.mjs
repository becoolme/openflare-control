import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  composeArgs,
  composeOverlaysForEnv,
  ensureDaemonPathAlias,
  composeProfilesForEnv,
  composeProfilesForOverlays,
  CONTAINERS_OVERLAY,
  STANDALONE_CONTAINERS_OVERLAY,
  convergenceState,
  gitBuilderImageFromComposeModel,
  imagesForComposeServices,
  noRestartServicesFromComposeModel,
  oneShotServicesFromComposeModel,
  parseComposePs,
  profilesForExistingServices,
  selectPullServices,
  selectUpdateServices,
} from '../lib/dockerCompose.mjs'

test('daemon path aliases accept a same-path checkout bind mount and reject unrelated files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'openflare-daemon-alias-'))
  const mounted = join(dir, 'mounted-checkout')
  await mkdir(mounted)
  await ensureDaemonPathAlias(mounted, '/openflare')

  const containerPath = join(dir, 'container-checkout')
  const alias = join(dir, 'host-checkout')
  await mkdir(containerPath)
  await ensureDaemonPathAlias(alias, containerPath)
  await ensureDaemonPathAlias(alias, containerPath)

  const file = join(dir, 'occupied')
  await writeFile(file, 'x')
  await assert.rejects(ensureDaemonPathAlias(file, containerPath), /path exists/)
})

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

test('the containers overlay follows OPENFLARE_ENABLE_CONTAINERS in the env file', () => {
  assert.deepEqual(composeOverlaysForEnv(''), [])
  assert.deepEqual(composeOverlaysForEnv('OPENFLARE_ENABLE_CONTAINERS=0\n'), [])
  assert.deepEqual(composeOverlaysForEnv('OPENFLARE_ENABLE_CONTAINERS=1\n'), [CONTAINERS_OVERLAY])
  assert.deepEqual(
    composeArgs('/repo', 'docker-compose.all-in-one.yml', '/e/.env', [CONTAINERS_OVERLAY]).slice(
      -4
    ),
    ['-f', '/repo/docker-compose.all-in-one.yml', '-f', `/repo/${CONTAINERS_OVERLAY}`]
  )
})

test('the containers overlay implies the containers profile for compose validity', () => {
  assert.deepEqual(composeProfilesForOverlays([]), [])
  assert.deepEqual(composeProfilesForOverlays([CONTAINERS_OVERLAY]), ['containers'])
  assert.deepEqual(
    composeProfilesForOverlays([CONTAINERS_OVERLAY, STANDALONE_CONTAINERS_OVERLAY]),
    ['containers']
  )
})

test('env-file profiles resolve to configured profiles plus the overlay-implied profile', () => {
  assert.deepEqual(composeProfilesForEnv(''), [])
  assert.deepEqual(composeProfilesForEnv('COMPOSE_PROFILES=tls,update\n'), ['tls', 'update'])
  assert.deepEqual(
    composeProfilesForEnv('COMPOSE_PROFILES=tls,update,gitdeploy\nOPENFLARE_ENABLE_GIT_DEPLOY=1\n'),
    ['tls', 'update', 'gitdeploy'],
    'the gitdeploy profile passes through from COMPOSE_PROFILES without an overlay'
  )
  assert.deepEqual(
    composeProfilesForEnv('COMPOSE_PROFILES=tls,update\nOPENFLARE_ENABLE_CONTAINERS=1\n'),
    ['tls', 'update', 'containers']
  )
  assert.deepEqual(
    composeProfilesForEnv(
      'COMPOSE_PROFILES=tls,update\nOPENFLARE_ENABLE_CONTAINERS=1\nOPENFLARE_ENABLE_STANDALONE_CONTAINERS=1\n'
    ),
    ['tls', 'update', 'containers']
  )
  // An already-listed containers profile keeps its position and is not duplicated.
  assert.deepEqual(
    composeProfilesForEnv(
      'COMPOSE_PROFILES=tls,containers,update\nOPENFLARE_ENABLE_CONTAINERS=1\n'
    ),
    ['tls', 'containers', 'update']
  )
  // Whitespace and duplicates in the configured list collapse in order.
  assert.deepEqual(composeProfilesForEnv('COMPOSE_PROFILES=tls, update,tls\n'), ['tls', 'update'])
  // Standalone containers alone selects no overlay and implies no profile.
  assert.deepEqual(
    composeProfilesForEnv('COMPOSE_PROFILES=tls\nOPENFLARE_ENABLE_STANDALONE_CONTAINERS=1\n'),
    ['tls']
  )
})

test('active optional profiles are preserved', () => {
  assert.deepEqual(profilesForExistingServices(['updater', 'traefik', 'plane']), ['update', 'tls'])
  assert.deepEqual(profilesForExistingServices(['updater', 'of-sql-follower']), [
    'update',
    'failover',
  ])
  assert.deepEqual(profilesForExistingServices(['git-runner']), ['gitdeploy'])
  assert.deepEqual(profilesForExistingServices(['of-container-agent']), ['containers'])
  assert.deepEqual(profilesForExistingServices(['build-registry']), ['builds'])
  assert.deepEqual(profilesForExistingServices(['build-runner']), ['builds'])
  assert.deepEqual(profilesForExistingServices(['worker-tcp-ingress']), ['tcpingress'])
})

test('update services include base and existing optional services, never updater', () => {
  const selected = selectUpdateServices({
    baseServices: ['postgres', 'plane', 'console'],
    targetServices: ['postgres', 'plane', 'console', 'updater', 'traefik', 'of-sql-follower'],
    existingServices: ['updater', 'traefik'],
  })
  assert.deepEqual(selected, ['postgres', 'plane', 'console', 'traefik'])
})

test('pull services are only the OpenFlare release-train services being updated', () => {
  assert.deepEqual(
    selectPullServices(['postgres', 'plane', 'console', 'of-host', 'redis', 'updater']),
    ['plane', 'console', 'of-host']
  )
  // Builds-profile services ride the train; the third-party Distribution
  // upstream never enters the pull list.
  assert.deepEqual(
    selectPullServices(['build-registry', 'build-registry-upstream', 'build-runner']),
    ['build-registry', 'build-runner']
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
    { Service: 'of-host', State: 'running', Health: 'healthy' },
  ]
  const converged = convergenceState(rows, ['cell-init', 'of-host'], {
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

test('state-based convergence: restarting/created are pending, never instant failures', () => {
  for (const stateName of ['restarting', 'created', 'paused']) {
    const state = convergenceState(
      [{ Service: 'traefik', State: stateName, Health: '', ExitCode: 0 }],
      ['traefik']
    )
    assert.deepEqual(state.pending, ['traefik'], `${stateName} must keep polling`)
    assert.deepEqual(state.failed, [], `${stateName} must not fast-fail`)
    assert.equal(state.done, false)
  }
  // A service running without a healthcheck converges on state alone; a
  // healthchecked service must additionally report healthy.
  assert.equal(
    convergenceState([{ Service: 'traefik', State: 'running', Health: '' }], ['traefik']).done,
    true
  )
  for (const health of ['starting', 'unhealthy']) {
    const state = convergenceState(
      [{ Service: 'postgres', State: 'running', Health: health }],
      ['postgres']
    )
    assert.deepEqual(state.pending, ['postgres'])
    assert.equal(state.done, false)
  }
  // Terminal states of a restartable long-running service are failure evidence.
  for (const row of [
    { Service: 'traefik', State: 'exited', Health: '', ExitCode: 0 },
    { Service: 'traefik', State: 'exited', Health: '', ExitCode: 1 },
    { Service: 'traefik', State: 'dead', Health: '', ExitCode: 0 },
  ]) {
    const state = convergenceState([row], ['traefik'])
    assert.deepEqual(
      state.failed,
      ['traefik'],
      `restartable service in ${row.State}(${row.ExitCode}) is terminal failure`
    )
  }
})

test('no-restart services complete on clean exit but still fail on non-zero exit', () => {
  const completed = convergenceState(
    [{ Service: 'silo-init', State: 'exited', Health: '', ExitCode: 0 }],
    ['silo-init'],
    { noRestartServices: ['silo-init'] }
  )
  assert.equal(completed.done, true)
  assert.deepEqual(completed.completed, ['silo-init'])

  const crashed = convergenceState(
    [{ Service: 'silo-init', State: 'exited', Health: '', ExitCode: 1 }],
    ['silo-init'],
    { noRestartServices: ['silo-init'] }
  )
  assert.deepEqual(crashed.failed, ['silo-init'])
  assert.equal(crashed.done, false)

  // The relaxation is strictly scoped: the same clean exit is terminal
  // failure for a service Docker would have restarted.
  const restartable = convergenceState(
    [{ Service: 'silo-init', State: 'exited', Health: '', ExitCode: 0 }],
    ['silo-init']
  )
  assert.deepEqual(restartable.failed, ['silo-init'])

  // A no-restart long-running service (of-sql-follower shape) still
  // converges primarily through running.
  assert.equal(
    convergenceState(
      [{ Service: 'of-sql-follower', State: 'running', Health: '' }],
      ['of-sql-follower'],
      {
        noRestartServices: ['of-sql-follower'],
      }
    ).done,
    true
  )
})

test('no-restart classification derives from the compose restart policy', () => {
  const model = {
    services: {
      'silo-init': { image: 'example/silo:v1', restart: 'no' },
      'cell-init': { image: 'example/openflare-plane:v1', restart: 'no' },
      'legacy-no-policy': { image: 'example/x:v1' },
      traefik: { image: 'traefik:v3', restart: 'unless-stopped' },
      plane: { image: 'example/openflare-plane:v1', restart: 'always' },
    },
  }
  assert.deepEqual(
    noRestartServicesFromComposeModel(model, [
      'silo-init',
      'cell-init',
      'legacy-no-policy',
      'traefik',
      'plane',
    ]),
    ['silo-init', 'cell-init', 'legacy-no-policy'],
    'only restart=no or absent policies are never restarted by docker'
  )
})

test('compose model helpers extract images and completion dependency one-shots', () => {
  const model = {
    services: {
      'cell-init': { image: 'example/openflare-plane:v1' },
      'of-host': {
        image: 'example/openflare-host:v1',
        depends_on: {
          'cell-init': { condition: 'service_completed_successfully', required: true },
        },
      },
      'of-sql-follower': { image: 'example/openflare-sql:v1', restart: 'no' },
    },
  }
  assert.deepEqual(imagesForComposeServices(model, ['cell-init', 'of-host', 'cell-init']), [
    'example/openflare-plane:v1',
    'example/openflare-host:v1',
  ])
  assert.deepEqual(
    oneShotServicesFromComposeModel(model, ['cell-init', 'of-host', 'of-sql-follower']),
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

test('imageTagFromReference extracts tags and ignores registry ports and digest pins', async () => {
  const { imageTagFromReference } = await import('../lib/dockerCompose.mjs')
  assert.equal(imageTagFromReference('ghcr.io/becoolme/openflare-plane:v0.7.4'), 'v0.7.4')
  assert.equal(imageTagFromReference('localhost:5555/openflare-plane:v0.8.0'), 'v0.8.0')
  assert.equal(imageTagFromReference('openflare-plane:v1.0.0'), 'v1.0.0')
  assert.equal(imageTagFromReference('localhost:5555/openflare-plane'), null)
  assert.equal(imageTagFromReference('ghcr.io/becoolme/openflare-plane@sha256:abc'), null)
  assert.equal(
    imageTagFromReference('ghcr.io/becoolme/openflare-plane:v1.2.3@sha256:abc'),
    'v1.2.3',
    'the readable tag survives a release-evidence digest suffix'
  )
  assert.equal(
    imageTagFromReference('sha256:beef'),
    'beef',
    'only stability validation rejects ids'
  )
  assert.equal(imageTagFromReference(''), null)
  assert.equal(imageTagFromReference(null), null)
})

test('observeRunningVersions reports converged, mixed, unreadable and absent states honestly', async () => {
  const { observeRunningVersions } = await import('../lib/dockerCompose.mjs')
  const trainServices = ['plane', 'console', 'of-host']
  const rowsFor = (services) =>
    JSON.stringify(
      services.map((service) => ({
        ID: `id-${service}`,
        Name: `proj-${service}-1`,
        Service: service,
        State: 'running',
      }))
    )
  const harness = (services, imagesById) => {
    const compose = async () => ({ stdout: `${rowsFor(services)}\n`, stderr: '' })
    const execTextImpl = async (cmd, args) => {
      const ids = args.slice(args.indexOf('{{.Config.Image}}') + 1)
      return { stdout: `${ids.map((id) => imagesById[id]).join('\n')}\n`, stderr: '' }
    }
    return { compose, execTextImpl }
  }

  const converged = await observeRunningVersions({
    ...harness(['plane', 'console', 'of-host'], {
      'id-plane': 'ghcr.io/becoolme/openflare-plane:v0.7.4',
      'id-console': 'ghcr.io/becoolme/openflare-console:v0.7.4',
      'id-of-host': 'ghcr.io/becoolme/openflare-host:v0.7.4',
    }),
    trainServices,
    timeoutMs: 1000,
  })
  assert.equal(converged.state, 'converged')
  assert.equal(converged.version, 'v0.7.4')
  assert.equal(converged.images.plane.tag, 'v0.7.4')

  const mixed = await observeRunningVersions({
    ...harness(['plane', 'console'], {
      'id-plane': 'ghcr.io/becoolme/openflare-plane:v0.8.0',
      'id-console': 'ghcr.io/becoolme/openflare-console:v0.7.4',
    }),
    trainServices,
    timeoutMs: 1000,
  })
  assert.equal(mixed.state, 'mixed')
  assert.deepEqual(mixed.distinctTags, ['v0.7.4', 'v0.8.0'])

  const unreadable = await observeRunningVersions({
    ...harness(['plane', 'console'], {
      'id-plane': 'ghcr.io/becoolme/openflare-plane@sha256:abc',
      'id-console': 'ghcr.io/becoolme/openflare-console:v0.7.4',
    }),
    trainServices,
    timeoutMs: 1000,
  })
  assert.equal(unreadable.state, 'unreadable')
  assert.match(unreadable.unreadable[0], /plane/)

  const absent = await observeRunningVersions({
    compose: async () => ({ stdout: '', stderr: '' }),
    execTextImpl: async () => {
      throw new Error('inspect must not run when nothing is observed')
    },
    trainServices,
    timeoutMs: 1000,
  })
  assert.equal(absent.state, 'absent')

  // Non-train containers — third-party dependencies and the updater itself —
  // never participate in the observation.
  const scoped = await observeRunningVersions({
    ...harness(['plane', 'postgres'], {
      'id-plane': 'ghcr.io/becoolme/openflare-plane:v0.7.4',
    }),
    trainServices,
    timeoutMs: 1000,
  })
  assert.equal(scoped.state, 'converged')
  assert.equal(scoped.version, 'v0.7.4')
})

test('the standalone overlay layers after the containers overlay only when both flags are set', () => {
  assert.deepEqual(composeOverlaysForEnv('OPENFLARE_ENABLE_STANDALONE_CONTAINERS=1\n'), [])
  assert.deepEqual(
    composeOverlaysForEnv(
      'OPENFLARE_ENABLE_CONTAINERS=1\nOPENFLARE_ENABLE_STANDALONE_CONTAINERS=0\n'
    ),
    [CONTAINERS_OVERLAY]
  )
  const overlays = composeOverlaysForEnv(
    'OPENFLARE_ENABLE_CONTAINERS=1\nOPENFLARE_ENABLE_STANDALONE_CONTAINERS=1\n'
  )
  assert.deepEqual(overlays, [CONTAINERS_OVERLAY, STANDALONE_CONTAINERS_OVERLAY])
  assert.deepEqual(
    composeArgs('/repo', 'docker-compose.all-in-one.yml', '/e/.env', overlays).slice(-6),
    [
      '-f',
      '/repo/docker-compose.all-in-one.yml',
      '-f',
      `/repo/${CONTAINERS_OVERLAY}`,
      '-f',
      `/repo/${STANDALONE_CONTAINERS_OVERLAY}`,
    ]
  )
})
