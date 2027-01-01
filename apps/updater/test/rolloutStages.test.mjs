import assert from 'node:assert/strict'
import test from 'node:test'

import { rolloutStagePlan } from '../lib/update.mjs'

test('rollout replaces cell-router in its own edge stage before the runtime chain', () => {
  const model = {
    services: {
      postgres: { restart: 'unless-stopped' },
      plane: { restart: 'unless-stopped' },
      'cell-init': { restart: 'no' },
      'of-host': {
        restart: 'unless-stopped',
        depends_on: { 'cell-init': { condition: 'service_completed_successfully' } },
      },
      'cell-router': {
        restart: 'unless-stopped',
        depends_on: { 'cell-init': { condition: 'service_completed_successfully' } },
      },
      console: { restart: 'unless-stopped' },
    },
  }
  const stages = rolloutStagePlan(
    ['postgres', 'plane', 'cell-init', 'of-host', 'cell-router', 'console'],
    model
  )
  // The router restarts while the old of-host still serves (Traefik's retry
  // covers that gap); the new router then holds requests through the of-host
  // recreate in the runtime stage.
  assert.deepEqual(
    stages.map((stage) => [stage.name, stage.upServices]),
    [
      ['control', ['postgres', 'plane']],
      ['edge', ['cell-router']],
      ['runtime', ['postgres', 'cell-init', 'of-host']],
      ['console', ['console']],
    ]
  )
  const edge = stages.find((stage) => stage.name === 'edge')
  assert.deepEqual(edge.waitServices, ['cell-router'])
  assert.deepEqual(edge.oneShotServices, [])
  // Installs without the router keep the three-stage plan.
  assert.deepEqual(
    rolloutStagePlan(['postgres', 'plane', 'of-host', 'console'], model).map((stage) => stage.name),
    ['control', 'runtime', 'console']
  )
})

test('rollout replaces traefik in its own ingress stage, never with the runtime chain', () => {
  const model = {
    services: {
      postgres: { restart: 'unless-stopped' },
      plane: { restart: 'unless-stopped' },
      'cell-init': { restart: 'no' },
      'of-host': {
        restart: 'unless-stopped',
        depends_on: { 'cell-init': { condition: 'service_completed_successfully' } },
      },
      'cell-router': { restart: 'unless-stopped' },
      // Traefik depends on of-host, so inside one `compose up` it is started
      // only after the whole chain: nothing in front of it can hold requests.
      traefik: {
        restart: 'unless-stopped',
        depends_on: {
          console: { condition: 'service_started' },
          'of-host': { condition: 'service_started' },
        },
      },
      console: { restart: 'unless-stopped' },
    },
  }
  const stages = rolloutStagePlan(
    ['postgres', 'plane', 'cell-init', 'of-host', 'cell-router', 'traefik', 'console'],
    model
  )
  assert.deepEqual(
    stages.map((stage) => [stage.name, stage.upServices]),
    [
      ['control', ['postgres', 'plane']],
      ['ingress', ['traefik']],
      ['edge', ['cell-router']],
      ['runtime', ['postgres', 'cell-init', 'of-host']],
      ['console', ['console']],
    ]
  )
  const ingress = stages.find((stage) => stage.name === 'ingress')
  assert.deepEqual(ingress.waitServices, ['traefik'])
  assert.deepEqual(ingress.oneShotServices, [])
  // Installs without the tls profile have no traefik and no ingress stage.
  assert.deepEqual(
    rolloutStagePlan(['postgres', 'plane', 'of-host', 'cell-router', 'console'], model).map(
      (stage) => stage.name
    ),
    ['control', 'edge', 'runtime', 'console']
  )
})
