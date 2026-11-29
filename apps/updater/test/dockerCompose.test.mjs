import test from 'node:test'
import assert from 'node:assert/strict'
import {
  composeArgs,
  convergenceState,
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
