import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
const script = new URL('../contract-matrix-metrics.mjs', import.meta.url).pathname
for (const [scenarios, expected] of [
  [[], 'metric scenarios cannot be empty'],
  [
    [{ id: 'bad', fixture: 'unregistered', actions: [{}], assertions: [{}] }],
    'unsupported metric fixture',
  ],
  [
    [{ id: 'bad', fixture: 'plain-worker', actions: [], assertions: [{}] }],
    'requires actions and assertions',
  ],
]) {
  test(`real metric runner fails before infrastructure use: ${expected}`, () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metric-plan-'))
    try {
      fs.mkdirSync(path.join(root, 'contract'))
      fs.writeFileSync(
        path.join(root, 'contract/metric-scenarios.v1.json'),
        JSON.stringify({ scenarios })
      )
      const run = spawnSync(process.execPath, [script], {
        cwd: root,
        env: { ...process.env, PLANE_ADMIN_TOKEN: 'invalid-test-only' },
        encoding: 'utf8',
      })
      assert.notEqual(run.status, 0)
      assert.ok(run.stderr.includes(expected))
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
}
