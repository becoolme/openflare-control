// Tenant-downtime guard for the updater rollout, checked against the real
// all-in-one Compose file on every PR.
//
// The public request path is traefik -> cell-router -> of-host. Only
// cell-router can hold a request while of-host is being replaced; nothing in
// front of traefik can. So a release upgrade keeps tenant traffic flowing only
// if:
//   - traefik is recreated alone, while everything behind it is still up
//     (its outage is then just its own stop + start), and never in the same
//     `compose up` as a service it depends on (compose would start it after
//     that whole chain — v0.20.0 on prod: ~40 s of 521s);
//   - cell-router is recreated alone, before the runtime chain, so the new
//     router is already holding requests when of-host goes down;
//   - the default hold outlasts a runtime-chain recreate.
//
//   node --test scripts/test/updater-ingress-downtime.test.mjs

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml, parseAllDocuments } from 'yaml'
import { parse as parseToml } from 'smol-toml'
import { rolloutStagePlan } from '../../apps/updater/lib/rollout.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const model = parseYaml(readFileSync(join(root, 'docker-compose.all-in-one.yml'), 'utf8'))
const services = Object.keys(model.services)
const plan = rolloutStagePlan(services, model)

function dependsOn(service) {
  const deps = model.services[service]?.depends_on ?? []
  return Array.isArray(deps) ? deps : Object.keys(deps)
}

function stageOf(service) {
  return plan.filter((stage) => stage.upServices.includes(service)).map((stage) => stage.name)
}

test('the all-in-one compose file still has the tenant ingress chain this guard assumes', () => {
  for (const service of ['traefik', 'cell-router', 'of-host']) {
    assert.ok(services.includes(service), `${service} missing from docker-compose.all-in-one.yml`)
  }
})

test('traefik is recreated alone, before the edge router and the runtime chain', () => {
  assert.deepEqual(stageOf('traefik'), ['ingress'])
  const names = plan.map((stage) => stage.name)
  const ingress = plan.find((stage) => stage.name === 'ingress')
  assert.deepEqual(ingress.upServices, ['traefik'])
  assert.ok(names.indexOf('ingress') < names.indexOf('edge'))
  assert.ok(names.indexOf('ingress') < names.indexOf('runtime'))
})

test('no stage recreates traefik together with a service it depends on', () => {
  for (const stage of plan) {
    if (!stage.upServices.includes('traefik')) continue
    const together = dependsOn('traefik').filter((dep) => stage.upServices.includes(dep))
    assert.deepEqual(together, [], `stage ${stage.name} would start traefik after ${together}`)
  }
})

test('cell-router is recreated alone, before of-host', () => {
  assert.deepEqual(stageOf('cell-router'), ['edge'])
  const edge = plan.find((stage) => stage.name === 'edge')
  assert.deepEqual(edge.upServices, ['cell-router'])
  const names = plan.map((stage) => stage.name)
  for (const stageName of stageOf('of-host')) {
    assert.ok(names.indexOf('edge') < names.indexOf(stageName))
  }
})

test('every compose service is recreated by exactly one stage (postgres is re-gated by design)', () => {
  for (const service of services) {
    const stages = stageOf(service)
    if (service === 'postgres') {
      assert.deepEqual(stages, ['control', 'runtime'])
      continue
    }
    assert.equal(stages.length, 1, `${service} is in stages ${JSON.stringify(stages)}`)
  }
})

test('the default edge hold outlasts a runtime-chain recreate', () => {
  const raw = String(model.services['cell-router'].environment?.EDGE_UPSTREAM_HOLD_MS ?? '')
  const match = /^\$\{OPENFLARE_EDGE_UPSTREAM_HOLD_MS:-(\d+)\}$/.exec(raw)
  assert.ok(match, `unexpected EDGE_UPSTREAM_HOLD_MS wiring: ${raw}`)
  // The v0.20.0 prod runtime stage took ~40 s, ~30 s of it a Docker network
  // attach; the hold must cover that with margin.
  assert.ok(Number(match[1]) >= 45_000, `default hold ${match[1]} ms is too short`)
})

test('draining cell services size stop grace above their shutdown budgets', () => {
  // Keep Docker aligned with the Kubernetes termination budgets in
  // deploy/k8s/base: the same processes receive the same SIGTERM in both
  // deployment shapes, and Docker's 10 s default otherwise SIGKILLs them
  // long before their graceful drain/lease-release work can finish.
  const firstYamlDoc = (file) => parseAllDocuments(readFileSync(join(root, file), 'utf8'))[0].toJS()
  const hostK8s = firstYamlDoc('deploy/k8s/base/of-host.yaml')
  const sqlK8s = firstYamlDoc('deploy/k8s/base/of-sql.yaml')
  assert.equal(hostK8s.spec.template.spec.terminationGracePeriodSeconds, 80)
  assert.equal(sqlK8s.spec.template.spec.terminationGracePeriodSeconds, 50)
  assert.equal(model.services['of-host'].stop_grace_period, '80s')
  assert.equal(model.services['of-sql'].stop_grace_period, '50s')

  // of-provider has no separate Kubernetes pod budget because it shares the
  // of-host pod there. Its own drainTimeoutMs is the budget that matters in
  // the compose split-container shape; the grace must exceed it with margin
  // for listener teardown and process exit.
  const providerDrainMs = parseToml(
    readFileSync(join(root, 'deploy/docker/all-in-one/config/of-provider.toml'), 'utf8')
  ).drainTimeoutMs
  assert.equal(providerDrainMs, 30000)
  assert.equal(model.services['of-provider'].stop_grace_period, '45s')
})
