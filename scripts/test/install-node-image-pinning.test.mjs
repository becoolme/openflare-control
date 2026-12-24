// install-node.sh release image pinning: the node cell stack must never pull
// first-party images by tag alone. The installer verifies the signed release
// evidence (scripts/install/node-release-digests.sh, which reuses install.sh's
// sigstore/compose libraries) and writes the compose project with tag@digest
// references (scripts/install-node-pin-images.mjs). Pin the rewrite contract,
// the fail-closed evidence path, and the installer wiring.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { RELEASE_TRAIN_IMAGE_NAMES } from '../release/stamp-compose-digests.mjs'
import { NODE_IMAGE_NAMES, pinNodeComposeText } from '../install-node-pin-images.mjs'

const root = new URL('../..', import.meta.url).pathname
const installer = readFileSync(join(root, 'scripts/install-node.sh'), 'utf8')
const nodeCompose = readFileSync(join(root, 'deploy/docker/node/docker-compose.yml'), 'utf8')
const helper = join(root, 'scripts/install/node-release-digests.sh')
const hasBash = spawnSync('bash', ['--version']).status === 0

const composeDefaultTag = /openflare-host:\$\{OPENFLARE_IMAGE_TAG:-([^}]+)\}/.exec(nodeCompose)[1]

const digestFor = (seed) => `sha256:${createHash('sha256').update(seed).digest('hex')}`

function evidence(tag, { names = RELEASE_TRAIN_IMAGE_NAMES, extra = '' } = {}) {
  const lines = [
    `# tag: ${tag}`,
    `# commit: ${'a'.repeat(40)}`,
    '# platforms: linux/amd64,linux/arm64',
  ]
  for (const name of names) {
    for (const platform of ['linux/amd64', 'linux/arm64']) {
      lines.push(
        `# platform-digest: ${platform} ${name} manifest=${digestFor(`${tag}${name}${platform}m`)} config=${digestFor(`${tag}${name}${platform}c`)}`
      )
    }
  }
  for (const name of names) lines.push(`ghcr.io/becoolme/${name}@${digestFor(`${tag}${name}`)}`)
  return `${lines.join('\n')}\n${extra}`
}

test('pins every node cell image to its release digest, keeping the registry prefix', () => {
  const tag = composeDefaultTag
  const { text, used } = pinNodeComposeText(nodeCompose, evidence(tag), tag)
  assert.deepEqual([...used].sort(), [...NODE_IMAGE_NAMES].sort())
  for (const name of NODE_IMAGE_NAMES) {
    assert.ok(
      text.includes(
        `image: \${OPENFLARE_REGISTRY:-ghcr.io/becoolme}/${name}:${tag}@${digestFor(`${tag}${name}`)}`
      ),
      `${name} must be referenced as tag@digest`
    )
  }
  assert.ok(!text.includes('OPENFLARE_IMAGE_TAG'), 'no first-party reference may stay tag-only')
  // Third-party pins are untouched.
  assert.ok(text.includes('redis:7-alpine@sha256:'))
  assert.ok(text.includes('${S3_IMAGE:-pgsty/silo:'))
})

test('an operator-selected release tag replaces the checkout compose default', () => {
  const tag = 'v9.8.7'
  const { text } = pinNodeComposeText(nodeCompose, evidence(tag), tag)
  assert.ok(text.includes(`openflare-sql:${tag}@${digestFor(`${tag}openflare-sql`)}`))
  assert.ok(!text.includes(`:${composeDefaultTag}`))
})

test('evidence for another release is refused', () => {
  assert.throws(
    () => pinNodeComposeText(nodeCompose, evidence('v9.8.6'), 'v9.8.7'),
    /describes v9\.8\.6, not the requested v9\.8\.7/
  )
})

test('non-release tags are refused', () => {
  for (const tag of ['latest', 'main', 'v1.2', 'sha-abc']) {
    assert.throws(
      () => pinNodeComposeText(nodeCompose, evidence('v1.2.3'), tag),
      /not a release tag/
    )
  }
})

test('incomplete or malformed evidence is refused', () => {
  const tag = 'v1.2.3'
  assert.throws(
    () =>
      pinNodeComposeText(
        nodeCompose,
        evidence(tag, { names: RELEASE_TRAIN_IMAGE_NAMES.filter((n) => n !== 'openflare-sql') }),
        tag
      ),
    /incomplete; missing openflare-sql/
  )
  assert.throws(
    () => pinNodeComposeText(nodeCompose, evidence(tag, { extra: 'not-a-digest-line\n' }), tag),
    /malformed release image digest evidence line/
  )
})

test('a first-party image outside the tag pattern fails closed instead of pulling by tag', () => {
  const tag = 'v1.2.3'
  const compose = `${nodeCompose}\n  extra:\n    image: ghcr.io/becoolme/openflare-host:latest\n`
  assert.throws(
    () => pinNodeComposeText(compose, evidence(tag), tag),
    /first-party image is not digest-pinned: ghcr\.io\/becoolme\/openflare-host:latest/
  )
  const malformed = nodeCompose.replace(
    `openflare-host:\${OPENFLARE_IMAGE_TAG:-${composeDefaultTag}}`,
    `openflare-host:\${OPENFLARE_IMAGE_TAG:-${composeDefaultTag}}@sha256:bad`
  )
  assert.throws(() => pinNodeComposeText(malformed, evidence(tag), tag), /malformed digest suffix/)
})

test('install-node.sh verifies and pins before touching the node, then installs only the pinned compose', () => {
  const verify = installer.indexOf('install/node-release-digests.sh')
  const pin = installer.indexOf('install-node-pin-images.mjs')
  const layout = installer.indexOf('# ---------- layout ----------')
  const pull = installer.indexOf('pull --quiet')
  assert.ok(
    verify > 0 && pin > verify && layout > pin && pull > layout,
    'verify → pin → layout → pull'
  )
  assert.ok(
    installer.includes('cp "${NODE_WORK}/docker-compose.yml" "${CONFIG_ROOT}/docker-compose.yml"')
  )
  assert.ok(
    !installer.includes('cp "$NODE_COMPOSE"'),
    'the unpinned checkout compose must never become the project file'
  )
  assert.match(
    installer,
    /node-release-digests\.sh"[^\n]*\|\|\n\s*die /,
    'verification failure is fatal'
  )
})

function setupEvidenceServer() {
  const work = mkdtempSync(join(tmpdir(), 'node-release-digests-'))
  const assets = join(work, 'assets')
  const bin = join(work, 'bin')
  mkdirSync(assets)
  mkdirSync(bin)
  // curl double: serves release assets by basename; anything else is a 404.
  writeFileSync(
    join(bin, 'curl'),
    `#!/usr/bin/env bash
out=''
url=''
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    --connect-timeout|--max-time|--max-filesize|--cacert) shift 2 ;;
    -*) shift ;;
    *) url="$1"; shift ;;
  esac
done
case "$url" in
  https://github.com/becoolme/openflare-control/releases/download/*) ;;
  *) echo "unexpected url $url" >&2; exit 22 ;;
esac
file="${assets}/\${url##*/}"
[ -f "$file" ] || { echo "curl: (22) 404 $url" >&2; exit 22; }
cat "$file" >"$out"
`
  )
  chmodSync(join(bin, 'curl'), 0o755)
  const cosign = join(work, 'fake-cosign')
  writeFileSync(
    cosign,
    `#!/bin/sh
if [ "$1" = "version" ]; then echo "fixture cosign"; exit 0; fi
[ "$1" = "verify-blob" ] || exit 9
identity="$5"
[ "$identity" = "https://github.com/becoolme/openflare-control/.github/workflows/release-images.yml@refs/heads/main" ] || exit 9
for last; do :; done
if grep -q TAMPERED "$last"; then echo "error: invalid signature" >&2; exit 1; fi
echo "Verified OK"
`
  )
  chmodSync(cosign, 0o755)
  const cosignSha = createHash('sha256').update(readFileSync(cosign)).digest('hex')
  const run = (tag, out, env = {}) =>
    spawnSync('bash', [helper, tag, out], {
      encoding: 'utf8',
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        HOME: work,
        TMPDIR: work,
        OPENFLARE_COSIGN_BIN: cosign,
        OPENFLARE_COSIGN_SHA256: cosignSha,
        ...env,
      },
    })
  const publish = (text, { bundle = true } = {}) => {
    writeFileSync(join(assets, 'image-digests.txt'), text)
    const bundlePath = join(assets, 'image-digests.txt.sigstore.json')
    if (bundle)
      writeFileSync(bundlePath, '{"mediaType":"application/vnd.dev.sigstore.bundle.v0.3+json"}\n')
    else rmSync(bundlePath, { force: true })
  }
  return { work, run, publish, cleanup: () => rmSync(work, { recursive: true, force: true }) }
}

test(
  'node-release-digests.sh writes only signature-verified evidence for the requested release',
  { skip: !hasBash && 'bash unavailable' },
  (t) => {
    const server = setupEvidenceServer()
    t.after(server.cleanup)
    const out = join(server.work, 'verified.txt')

    server.publish(evidence('v1.2.3'))
    let result = server.run('v1.2.3', out)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(readFileSync(out, 'utf8'), evidence('v1.2.3'))
    rmSync(out)

    server.publish(evidence('v1.2.3', { extra: '# TAMPERED\n' }))
    result = server.run('v1.2.3', out)
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /E_RELEASE_SIGNATURE_CONTENT/)
    assert.ok(!existsSync(out), 'rejected evidence must never reach the output file')

    server.publish(evidence('v1.2.2'))
    result = server.run('v1.2.3', out)
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /names a different release \(v1\.2\.2\)/)
    assert.ok(!existsSync(out))

    server.publish(evidence('v1.2.3'), { bundle: false })
    result = server.run('v1.2.3', out)
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /E_RELEASE_SIGNATURE_ASSET/)
    assert.ok(!existsSync(out))

    server.publish(evidence('v1.2.3', { names: RELEASE_TRAIN_IMAGE_NAMES.slice(1) }))
    result = server.run('v1.2.3', out)
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /E_IMAGE_DIGEST/)
    assert.ok(!existsSync(out))

    result = server.run('latest', out)
    assert.equal(result.status, 65)
    assert.match(result.stderr, /not a release tag/)
  }
)

test(
  'the unsigned-assets hatch skips only the signature check, never the evidence',
  { skip: !hasBash && 'bash unavailable' },
  (t) => {
    const server = setupEvidenceServer()
    t.after(server.cleanup)
    const out = join(server.work, 'verified.txt')

    server.publish(evidence('v1.2.3'), { bundle: false })
    let result = server.run('v1.2.3', out, { OPENFLARE_ALLOW_UNSIGNED_RELEASE_ASSETS: '1' })
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stderr, /sigstore verification of release evidence is DISABLED/)
    assert.ok(existsSync(out))
    rmSync(out)

    server.publish(evidence('v1.2.2'), { bundle: false })
    result = server.run('v1.2.3', out, { OPENFLARE_ALLOW_UNSIGNED_RELEASE_ASSETS: '1' })
    assert.notEqual(result.status, 0)
    assert.ok(!existsSync(out))
  }
)
