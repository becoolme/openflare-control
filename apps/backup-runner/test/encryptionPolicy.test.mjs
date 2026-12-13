import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { encryptionRefusal, parseAllowPlaintext } from '../lib/encryptionPolicy.mjs'
import { loadConfig } from '../lib/config.mjs'

test('recipients configured: the runner proceeds regardless of the override', () => {
  assert.equal(encryptionRefusal({ recipients: ['age1abc'], allowPlaintext: false }), null)
  assert.equal(encryptionRefusal({ recipients: ['age1abc'], allowPlaintext: true }), null)
})

test('no recipients and no override: the runner refuses to write plaintext artifacts', () => {
  const refusal = encryptionRefusal({ recipients: [], allowPlaintext: false })
  assert.match(refusal, /not encrypted/)
  assert.match(refusal, /OPENFLARE_BACKUP_AGE_RECIPIENTS/)
  assert.match(refusal, /OPENFLARE_BACKUP_ALLOW_PLAINTEXT=1/)
})

test('no recipients with the explicit acknowledgement: proceeds, plaintext is a choice', () => {
  assert.equal(encryptionRefusal({ recipients: [], allowPlaintext: true }), null)
})

test('only the exact string 1 acknowledges plaintext', () => {
  assert.equal(parseAllowPlaintext('1'), true)
  for (const raw of ['true', 'yes', '0', '', undefined, ' 1', '1 ']) {
    assert.equal(parseAllowPlaintext(raw), false, `raw=${String(raw)}`)
  }
})

test('loadConfig surfaces the override from the environment', () => {
  const base = {
    PLANE_URL: 'http://plane:8787',
    BACKUP_TOKEN: '0123456789abcdef0123456789abcdef',
    BACKUP_DIR: '/backups',
    OPENFLARE_STATE_DIR: '/state',
    PGPASSWORD: 'pw',
  }
  assert.equal(loadConfig({ ...base }).allowPlaintext, false)
  assert.equal(loadConfig({ ...base, BACKUP_ALLOW_PLAINTEXT: '1' }).allowPlaintext, true)
})

test('server startup refuses plaintext operation before touching the network', () => {
  // Wiring-level regression: the policy is only as good as its call site.
  // The server exits during startup — before the poll loop ever reaches the
  // plane — with a message naming both remedies.
  const dir = mkdtempSync(join(tmpdir(), 'backup-runner-policy-'))
  try {
    const result = spawnSync('node', [new URL('../server.mjs', import.meta.url).pathname], {
      encoding: 'utf8',
      timeout: 20_000,
      env: {
        PLANE_URL: 'http://plane.invalid:8787',
        BACKUP_TOKEN: '0123456789abcdef0123456789abcdef',
        BACKUP_DIR: join(dir, 'backups'),
        OPENFLARE_STATE_DIR: join(dir, 'state'),
        PGPASSWORD: 'pw',
        PATH: process.env.PATH,
      },
    })
    assert.equal(result.status, 1, result.stderr)
    assert.match(result.stderr, /backup artifacts are not encrypted/)
    assert.match(result.stderr, /OPENFLARE_BACKUP_ALLOW_PLAINTEXT=1/)
    assert.equal(result.stdout.includes('polling'), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
