import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createNodeUpdater } from '../lib/nodeUpdater.mjs'
import { NodeUpgradeFailed } from '../lib/nodeUpgrade.mjs'

const TOKEN = 'a'.repeat(64)

async function fixture({ bridgeHit = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'openflare-node-updater-test-'))
  const stateDir = join(root, 'updater-state')
  await writeFile(
    join(root, '.env'),
    'OPENFLARE_IMAGE_TAG=v1.6.0\nOPENFLARE_NODE_ROOT=/fixture\n',
    { mode: 0o600 }
  )
  await writeFile(
    join(root, 'docker-compose.yml'),
    'services:\n  of-host:\n    image: ${OPENFLARE_REGISTRY:-ghcr.io/becoolme}/openflare-host:${OPENFLARE_IMAGE_TAG:-v1.6.0}\n'
  )
  const settings = {
    nodeRoot: root,
    stateDir,
    cellId: 'cell-east',
    planeUrl: 'https://plane.example.test',
    token: TOKEN,
    pollMs: 1000,
  }
  return { root, stateDir, settings, bridgeHit }
}

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  }
}

test('cycle reports the train version, pulls NODE_UPGRADE and acks DONE', async () => {
  const fx = await fixture()
  const calls = []
  const logs = []
  let ops = [
    {
      id: 'op-1',
      seq: 4,
      kind: 'NODE_UPGRADE',
      payload: { version: 'v2.0.0' },
    },
  ]
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? 'GET', body: init.body })
    if (String(url).endsWith('/of/node-updater/capabilities')) {
      return jsonResponse({ data: { cellId: 'cell-east', trainVersion: 'v1.6.0' } })
    }
    if (String(url).includes('/of/cell-ops?') && (init.method ?? 'GET') === 'GET') {
      return jsonResponse({ data: { ops } })
    }
    if (String(url).endsWith('/of/cell-ops/ack')) {
      return jsonResponse({ data: { acked: 1, malformed: 0 } })
    }
    return jsonResponse({}, 404)
  }
  let upgradeCalls = 0
  const updater = createNodeUpdater({
    settings: fx.settings,
    fetchImpl,
    log: async (line) => logs.push(line),
    performUpgradeImpl: async ({ version }) => {
      upgradeCalls++
      return { version, trainVersion: version, previousVersion: 'v1.6.0' }
    },
  })
  try {
    const outcome = await updater.cycle()
    assert.deepEqual(outcome, { opId: 'op-1', status: 'DONE', replayed: false })
    assert.equal(upgradeCalls, 1)
    const report = calls.find((call) => call.url.endsWith('/of/node-updater/capabilities'))
    assert.equal(report.method, 'POST')
    assert.deepEqual(JSON.parse(report.body), { trainVersion: 'v1.6.0' })
    assert.equal(
      report.url,
      'https://plane.example.test/api/internal/clusters/cell-east/of/node-updater/capabilities'
    )
    const pull = calls.find((call) => call.url.includes('/of/cell-ops?'))
    assert.match(pull.url, /kind=NODE_UPGRADE/)
    assert.match(pull.url, /limit=10/)
    const ack = calls.find((call) => call.url.endsWith('/of/cell-ops/ack'))
    assert.deepEqual(JSON.parse(ack.body), {
      acks: [
        {
          seq: 4,
          status: 'DONE',
          result: { version: 'v2.0.0', trainVersion: 'v2.0.0' },
        },
      ],
    })
    assert.ok(logs.some((line) => line.includes('succeeded')))
    const state = JSON.parse(
      await readFile(join(fx.settings.stateDir, 'last-node-upgrade.json'), 'utf8')
    )
    assert.equal(state.id, 'op-1')
    assert.equal(state.status, 'DONE')
  } finally {
    await rm(fx.root, { recursive: true, force: true })
  }
})

test('failed upgrade acks FAILED with its step and rollback result, then reports the restored version', async () => {
  const fx = await fixture()
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? 'GET', body: init.body })
    if (String(url).includes('/of/cell-ops?')) {
      return jsonResponse({
        data: {
          ops: [{ id: 'op-2', seq: 5, kind: 'NODE_UPGRADE', payload: { version: 'v2.0.0' } }],
        },
      })
    }
    if (String(url).endsWith('/of/cell-ops/ack')) {
      return jsonResponse({ data: { acked: 1, malformed: 0 } })
    }
    return jsonResponse({ data: {} })
  }
  const updater = createNodeUpdater({
    settings: fx.settings,
    fetchImpl,
    performUpgradeImpl: async () => {
      throw new NodeUpgradeFailed('recreate', 'of-host crashed on boot', {
        rolledBack: true,
      })
    },
  })
  try {
    const outcome = await updater.cycle()
    assert.equal(outcome.status, 'FAILED')
    const ack = calls.find((call) => call.url.endsWith('/of/cell-ops/ack'))
    const ackBody = JSON.parse(ack.body)
    assert.equal(ackBody.acks[0].status, 'FAILED')
    assert.deepEqual(ackBody.acks[0].result, { step: 'recreate', rolledBack: true })
    assert.match(ackBody.acks[0].error, /^recreate: of-host crashed on boot/)
  } finally {
    await rm(fx.root, { recursive: true, force: true })
  }
})

test('a failed ACK is replayed from durable state without repeating the upgrade', async () => {
  const fx = await fixture()
  let ackAttempts = 0
  const fetchImpl = async (url, init = {}) => {
    if (String(url).includes('/of/cell-ops?') && (init.method ?? 'GET') === 'GET') {
      return jsonResponse({
        data: {
          ops: [{ id: 'op-3', seq: 6, kind: 'NODE_UPGRADE', payload: { version: 'v2.0.0' } }],
        },
      })
    }
    if (String(url).endsWith('/of/cell-ops/ack')) {
      ackAttempts++
      if (ackAttempts === 1) return jsonResponse({ error: 'unavailable' }, 503)
      return jsonResponse({ data: { acked: 1, malformed: 0 } })
    }
    return jsonResponse({ data: {} })
  }
  let upgrades = 0
  const updater = createNodeUpdater({
    settings: fx.settings,
    fetchImpl,
    performUpgradeImpl: async ({ version }) => {
      upgrades++
      return { version, trainVersion: version, previousVersion: 'v1.6.0' }
    },
  })
  try {
    await assert.rejects(() => updater.cycle(), /rejected node upgrade ack/)
    assert.equal(upgrades, 1)
    const replayed = await updater.cycle()
    assert.deepEqual(replayed, { opId: 'op-3', status: 'DONE', replayed: true })
    assert.equal(upgrades, 1)
    assert.equal(ackAttempts, 2)
  } finally {
    await rm(fx.root, { recursive: true, force: true })
  }
})

test('malformed NODE_UPGRADE payload fails at preflight without running an upgrade', async () => {
  const fx = await fixture()
  const acks = []
  const fetchImpl = async (url, init = {}) => {
    if (String(url).includes('/of/cell-ops?')) {
      return jsonResponse({
        data: { ops: [{ id: 'op-4', seq: 7, kind: 'NODE_UPGRADE', payload: {} }] },
      })
    }
    if (String(url).endsWith('/of/cell-ops/ack')) {
      acks.push(JSON.parse(init.body))
      return jsonResponse({ data: { acked: 1, malformed: 0 } })
    }
    return jsonResponse({ data: {} })
  }
  const updater = createNodeUpdater({
    settings: fx.settings,
    fetchImpl,
    performUpgradeImpl: async () => {
      throw new Error('must not run')
    },
  })
  try {
    await updater.cycle()
    assert.equal(acks.length, 1)
    assert.equal(acks[0].acks[0].status, 'FAILED')
    assert.equal(acks[0].acks[0].result.step, 'preflight')
    assert.match(acks[0].acks[0].error, /missing version/)
  } finally {
    await rm(fx.root, { recursive: true, force: true })
  }
})

test('an interrupted upgrade cannot advertise its desired train before recovery', async (t) => {
  const fx = await fixture()
  t.after(() => rm(fx.root, { recursive: true, force: true }))
  await mkdir(fx.stateDir)
  const snapshot = join(fx.stateDir, 'node-upgrade-rollback.json')
  await writeFile(snapshot, JSON.stringify({ previousVersion: 'v1.6.0', version: 'v2.0.0' }))
  await writeFile(join(fx.root, '.env'), 'OPENFLARE_IMAGE_TAG=v2.0.0\n')
  const reports = []
  let ops = [{ id: 'interrupted', seq: 4, kind: 'NODE_UPGRADE', payload: { version: 'v2.0.0' } }]
  const fetchImpl = async (url, init = {}) => {
    if (url.endsWith('/capabilities')) reports.push(JSON.parse(init.body))
    if (url.includes('cell-ops?')) return jsonResponse({ data: { ops } })
    return jsonResponse({ data: { acked: 1, malformed: 0 } })
  }
  const updater = createNodeUpdater({
    settings: fx.settings,
    fetchImpl,
    performUpgradeImpl: async () => {
      reports.push('resume')
      throw new Error('cannot restore images')
    },
  })
  assert.equal((await updater.cycle()).status, 'FAILED')
  assert.deepEqual(reports.slice(0, 2), [{ trainVersionVerified: false }, 'resume'])
  ops = []
  await writeFile(snapshot, '{')
  await updater.cycle()
  assert.ok(reports.filter((r) => r !== 'resume').every((r) => r.trainVersionVerified === false))
  await rm(snapshot)
  await updater.cycle()
  assert.deepEqual(reports.at(-1), { trainVersion: 'v2.0.0' })
})
