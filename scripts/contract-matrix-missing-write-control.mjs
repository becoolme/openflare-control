#!/usr/bin/env node
/**
 * Acceptance negative control: in a temporary copy, PATCH /queues returns
 * success without writing. The independent SQL readback must catch the lie.
 * Requires DATABASE_URL and intentionally exits nonzero when the detector is
 * insensitive or the mutation cannot be applied. Never mutates the real tree.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

const root = process.cwd()
const databaseUrl = process.env.DATABASE_URL
if (!databaseUrl) throw new Error('DATABASE_URL is required')
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-missing-write-'))
try {
  fs.mkdirSync(path.join(temp, 'apps/plane'), { recursive: true })
  fs.cpSync(path.join(root, 'apps/plane/src'), path.join(temp, 'apps/plane/src'), {
    recursive: true,
  })
  fs.copyFileSync(
    path.join(root, 'apps/plane/package.json'),
    path.join(temp, 'apps/plane/package.json')
  )
  fs.copyFileSync(path.join(root, 'package.json'), path.join(temp, 'package.json'))
  if (fs.existsSync(path.join(root, 'node_modules'))) {
    fs.symlinkSync(path.join(root, 'node_modules'), path.join(temp, 'node_modules'), 'dir')
  }
  if (fs.existsSync(path.join(root, 'apps/plane/node_modules'))) {
    fs.symlinkSync(
      path.join(root, 'apps/plane/node_modules'),
      path.join(temp, 'apps/plane/node_modules'),
      'dir'
    )
  }
  const queueFile = path.join(temp, 'apps/plane/src/admin/services/queues.ts')
  const original = fs.readFileSync(queueFile, 'utf8')
  const needle =
    '`update plane_queues set delivery_delay_seconds=$3\n        where queue_id=$1 and cluster_id=$2 returning *`'
  const replacement =
    '`select *, $3::int as missing_write_ignored from plane_queues\n        where queue_id=$1 and cluster_id=$2`'
  const mutated = original.replace(needle, replacement)
  assert.notEqual(mutated, original, 'PATCH write mutation did not apply')
  fs.writeFileSync(queueFile, mutated)
  fs.writeFileSync(
    path.join(temp, 'apps/plane/run.mts'),
    `import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { Pool } from 'pg'
import { createApp } from './src/routes.js'
import { createPlaneStore } from './src/store.js'
import { resolvePlaneSigningKey } from './src/signing.js'
import { createSecretsCipher } from './src/secretsCipher.js'
import { testMetricsStore } from './src/metrics/testing.js'

const pool = new Pool({ connectionString: process.env.DATABASE_URL })
await pool.query(readFileSync(new URL('./src/schema.sql', import.meta.url), 'utf8'))
const suffix = Math.random().toString(36).slice(2, 9)
const cell = 'mw-cell-' + suffix
const team = 'mw-team-' + suffix
const token = 'missing-write-token'
const app = createApp({
  metrics: testMetricsStore(),
  store: createPlaneStore(pool),
  pool,
  bundleStore: { put: async () => ({ key: 'x', sha256: 'x' }), get: async () => null } as never,
  adminToken: token,
  secrets: createSecretsCipher('missing-write-secrets-key'),
  signing: resolvePlaneSigningKey('missing-write-signing-secret-0123456789'),
})
const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json' }
async function call(method: string, urlPath: string, body?: unknown) {
  const response = await app.request(urlPath, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return { status: response.status, body: await response.json() }
}
await pool.query('insert into plane_cells (cell_id, cluster_id) values ($1,$1) on conflict (cell_id) do nothing', [cell])
assert.equal((await call('POST', '/api/v1/teams', { teamId: team, name: 'mutation' })).status, 201)
const created = await call('POST', '/api/v1/cells/' + cell + '/queues', {
  teamId: team,
  name: 'mw-' + suffix,
  deliveryDelaySeconds: 3,
})
assert.equal(created.status, 201)
const queueId = created.body.data.queue.queue_id
const patched = await call('PATCH', '/api/v1/cells/' + cell + '/queues/' + queueId, {
  deliveryDelaySeconds: 7,
})
assert.equal(patched.status, 200, 'mutation should still return apparent success')
const independent = await pool.query('select delivery_delay_seconds from plane_queues where queue_id=$1', [queueId])
assert.notEqual(
  independent.rows[0]?.delivery_delay_seconds,
  7,
  'independent SQL readback failed to catch missing PATCH write'
)
await pool.end()
console.log('missing-write-caught-by-independent-readback: apparent PATCH success did not persist')
`
  )
  const output = execFileSync(
    path.join(root, 'apps/plane/node_modules/.bin/tsx'),
    [path.join(temp, 'apps/plane/run.mts')],
    {
      cwd: temp,
      encoding: 'utf8',
      env: { ...process.env, DATABASE_URL: databaseUrl },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  )
  process.stdout.write(output)
} finally {
  fs.rmSync(temp, { recursive: true, force: true })
}
