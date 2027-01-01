// PLANE_URL transport gate in enroll-node.sh. The script sends the
// full-privilege plane admin bearer token, so plaintext HTTP is acceptable
// only for an exact loopback host. Impersonating hosts, userinfo, non-canonical
// loopback spellings, and every non-loopback plaintext URL must be rejected
// before curl is ever invoked.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const root = new URL('../..', import.meta.url).pathname
const enroll = join(root, 'scripts/enroll-node.sh')
const adminToken = 'dummy-admin-token'
const cellToken = 'a'.repeat(64)

function curlFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'enroll-node-plane-url-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const log = join(dir, 'curl.log')
  const curl = join(dir, 'curl')
  const stub = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'read -r auth || true',
    "url=''",
    'for arg in "$@"; do url="$arg"; done',
    "proto='missing'",
    "proto_redir='missing'",
    'while [ "$#" -gt 0 ]; do',
    '  case "$1" in',
    '    --proto)',
    '      proto="${2:-}"',
    '      shift 2',
    '      ;;',
    '    --proto-redir)',
    '      proto_redir="${2:-}"',
    '      shift 2',
    '      ;;',
    '    *)',
    '      shift',
    '      ;;',
    '  esac',
    'done',
    'printf \'%s\\t%s\\t%s\\t%s\\n\' "$auth" "$url" "$proto" "$proto_redir" >>"$CURL_LOG"',
    'case "$url" in',
    '  */api/v1/cells)',
    '    printf \'{"data":{}}\'',
    '    ;;',
    '  */api/v1/cells/*/endpoint)',
    '    printf \'{"data":{}}\'',
    '    ;;',
    '  */api/v1/cells/*/token)',
    '    printf \'{"data":{"token":"%s"}}\' "$STUB_CELL_TOKEN"',
    '    ;;',
    '  */api/v1/enrollment-info)',
    '    printf \'{"data":{"signingKeyId":"k-1","signingPublicKey":"pubkey-test"}}\'',
    '    ;;',
    '  *)',
    '    exit 42',
    '    ;;',
    'esac',
    '',
  ].join('\n')
  writeFileSync(curl, stub)
  chmodSync(curl, 0o755)
  return { bin: dir, log }
}

function runEnroll(fixture, planeUrl) {
  const env = {
    ...process.env,
    PATH: `${fixture.bin}:${process.env.PATH ?? ''}`,
    PLANE_ADMIN_TOKEN: adminToken,
    PLANE_ADMIN_TOKEN_FILE: '',
    CURL_LOG: fixture.log,
    STUB_CELL_TOKEN: cellToken,
  }
  if (planeUrl === undefined) {
    delete env.PLANE_URL
  } else {
    env.PLANE_URL = planeUrl
  }
  return spawnSync('bash', [enroll, 'cell-fixture', '192.0.2.10:8080'], {
    env,
    encoding: 'utf8',
  })
}

function readCurlLog(log) {
  return readFileSync(log, 'utf8')
    .trim()
    .split('\n')
    .map((line) => line.split('\t'))
}

for (const [planeUrl, expectedProto] of [
  [undefined, '=http'],
  ['http://127.0.0.1:8787', '=http'],
  ['http://localhost:8787', '=http'],
  ['http://LOCALHOST:8787', '=http'],
  ['http://[::1]:8787', '=http'],
  ['https://plane.example.test', '=https'],
]) {
  test(`plane URL is accepted with a bounded curl protocol: ${planeUrl ?? 'default loopback'}`, (t) => {
    const fixture = curlFixture(t)
    const result = runEnroll(fixture, planeUrl)
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, new RegExp(`export OF_CELL_TOKEN='${cellToken}'`))

    const calls = readCurlLog(fixture.log)
    assert.equal(calls.length, 4, 'enrollment must make exactly four plane API calls')
    for (const [auth, , proto, protoRedir] of calls) {
      assert.equal(auth, `authorization: Bearer ${adminToken}`)
      assert.equal(proto, expectedProto)
      assert.equal(protoRedir, expectedProto)
    }
  })
}

for (const planeUrl of [
  'http://plane.example.test',
  'http://10.0.0.5:8787',
  'http://localhost.evil.com',
  'http://127.0.0.1.nip.io:8787',
  'http://127.0.0.1@evil.example',
  'http://localhost:secret@evil.example',
  'http://user@127.0.0.1:8787',
  'http://[::1].evil.com',
  'http://127.1:8787',
  'http://2130706433:8787',
  'http://127.0.0.1:bad',
  'http://127.0.0.1:65536',
  ' http://127.0.0.1:8787',
  'HTTP://127.0.0.1:8787',
  'ftp://127.0.0.1:8787',
]) {
  test(`non-loopback or ambiguous plaintext plane URL is refused before any API call: ${planeUrl}`, (t) => {
    const fixture = curlFixture(t)
    const result = runEnroll(fixture, planeUrl)
    assert.notEqual(result.status, 0, `unexpectedly accepted ${planeUrl}`)
    assert.match(result.stderr, /PLANE_URL must use https/)
    assert.equal(
      existsSync(fixture.log),
      false,
      'curl must not run after a plaintext URL is rejected'
    )
  })
}
