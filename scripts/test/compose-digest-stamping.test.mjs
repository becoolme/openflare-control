// Release compose stamping: the git tag is fixed before release images exist,
// so first-party digest pins are applied to the release-time compose bundle
// whose hash is pinned by the same image-digests.txt evidence the installer verifies.
//
//   node --test scripts/test/compose-digest-stamping.test.mjs

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  RELEASE_TRAIN_IMAGE_NAMES,
  parseReleaseImageDigests,
  stampComposeText,
  stampComposeTree,
} from '../release/stamp-compose-digests.mjs'

const hex = (seed) => createHash('sha256').update(seed).digest('hex')
const digest = (name) => `sha256:${hex(name)}`

function digestRecord(tag = 'v1.2.3') {
  return [
    '# openflare release-train image digests',
    `# tag: ${tag}`,
    ...RELEASE_TRAIN_IMAGE_NAMES.map((name) => `ghcr.io/becoolme/${name}@${digest(name)}`),
    '',
  ].join('\n')
}

function releaseReference(name, tag = 'v1.2.3') {
  return `\${OPENFLARE_REGISTRY:-ghcr.io/becoolme}/${name}:\${OPENFLARE_IMAGE_TAG:-${tag}}`
}

test('digest evidence parsing requires the tag and complete train', () => {
  const parsed = parseReleaseImageDigests(digestRecord())
  assert.equal(parsed.tag, 'v1.2.3')
  assert.equal(parsed.entries.size, RELEASE_TRAIN_IMAGE_NAMES.length)
  assert.equal(parsed.entries.get('openflare-plane'), digest('openflare-plane'))

  assert.throws(
    () => parseReleaseImageDigests(digestRecord().replace('openflare-plane@', 'openflare-plane:')),
    /malformed release image digest evidence line/
  )
  assert.throws(
    () =>
      parseReleaseImageDigests(
        digestRecord().replace(
          `ghcr.io/becoolme/openflare-plane@${digest('openflare-plane')}\n`,
          ''
        )
      ),
    /incomplete; missing openflare-plane/
  )
  assert.throws(
    () => parseReleaseImageDigests(digestRecord().replace('# tag: v1.2.3\n', '')),
    /no # tag header/
  )
  assert.throws(
    () =>
      parseReleaseImageDigests(
        digestRecord().replace(
          'ghcr.io/becoolme/openflare-host@',
          ' ghcr.io/becoolme/openflare-host@'
        )
      ),
    /malformed release image digest evidence line/
  )
  assert.throws(
    () => parseReleaseImageDigests(digestRecord().replace('# tag: v1.2.3', '# tag: v1.2.3}${evil')),
    /malformed release tag/
  )
})

test('compose stamping writes tag plus digest inside direct and nested defaults', () => {
  const source = [
    'services:',
    `  plane: { image: ${releaseReference('openflare-plane')} }`,
    '  cell-controller:',
    '    image: ${OPENFLARE_CELL_CONTROLLER_IMAGE:-${OPENFLARE_REGISTRY:-ghcr.io/becoolme}/openflare-cell-controller:${OPENFLARE_IMAGE_TAG:-v1.2.3}}',
    '',
  ].join('\n')
  const evidence = parseReleaseImageDigests(digestRecord())
  const result = stampComposeText(source, evidence, 'compose.yml')
  assert.equal(result.count, 2)
  assert.ok(
    result.text.includes(
      `openflare-plane:\${OPENFLARE_IMAGE_TAG:-v1.2.3}@${digest('openflare-plane')}`
    )
  )
  assert.ok(
    result.text.includes(
      `openflare-cell-controller:\${OPENFLARE_IMAGE_TAG:-v1.2.3}@${digest('openflare-cell-controller')}}`
    ),
    'nested image override default must keep the digest inside its closing brace'
  )
  assert.doesNotMatch(result.text, /openflare-plane:\$\{OPENFLARE_IMAGE_TAG:-v1\.2\.3\}(\s|$)/)
})

test('quickstart documentation verifies the signed record before extracting the bundle', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
  for (const file of [
    'README.md',
    'README.zh-CN.md',
    'docs/quickstart.zh-CN.md',
    'docs-site/src/content/docs/getting-started/quickstart.md',
  ]) {
    const text = readFileSync(join(root, file), 'utf8')
    const verify = text.indexOf('cosign verify-blob --bundle image-digests.txt.sigstore.json')
    const commit = text.indexOf('rev-parse HEAD')
    const composeHash = text.indexOf('compose_sha256=$(sed')
    const compare = text.indexOf('"$actual" = "$compose_sha256"')
    const extract = text.indexOf('tar -xzf openflare-compose.tar.gz -C compose')
    const projectDir = text.indexOf('docker compose --project-directory .')
    assert.ok(verify !== -1, `${file} does not verify the signed digest record`)
    assert.ok(
      verify < commit && commit < composeHash && composeHash < compare && compare < extract,
      `${file} must verify the commit binding and compose hash before extraction`
    )
    assert.ok(
      extract !== -1 && extract < projectDir,
      `${file} must extract the bundle beside the checkout before running Compose with the checkout as project directory`
    )
    assert.match(
      text,
      /compose_file=\$release_dir\/compose\/docker-compose\.all-in-one\.yml/,
      `${file} does not name the extracted compose file`
    )
    assert.doesNotMatch(
      text,
      /docker compose -f docker-compose\.all-in-one\.yml up -d/,
      `${file} must not start mutable tag-only release defaults`
    )
    assert.match(
      text,
      /certificate-identity https:\/\/github\.com\/becoolme\/openflare-control\/\.github\/workflows\/release-images\.yml@refs\/heads\/main/
    )
  }
})

test('other direct-compose guides point at the verified compose bundle', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
  for (const file of [
    'deploy/docker/all-in-one/README.md',
    'docs-site/src/content/docs/docker/manual-compose.md',
  ]) {
    const text = readFileSync(join(root, file), 'utf8')
    assert.doesNotMatch(
      text,
      /docker compose -f docker-compose\.all-in-one\.yml up -d/,
      `${file} must not start mutable tag-only release defaults`
    )
    assert.match(
      text,
      /docker compose --project-directory \. -f "\$compose_file" up -d/,
      `${file} must use the verified compose file with the checkout as project directory`
    )
  }
})

test('compose stamping rejects malformed pre-existing digest suffixes', () => {
  const evidence = parseReleaseImageDigests(digestRecord())
  const reference = releaseReference('openflare-plane')
  assert.throws(
    () =>
      stampComposeText(
        `image: ${reference}@sha256:abc
`,
        evidence,
        'compose.yml'
      ),
    /malformed digest suffix/
  )
  assert.throws(
    () =>
      stampComposeText(
        `image: ${reference}@${digest('openflare-plane')}@${digest('openflare-plane')}
`,
        evidence,
        'compose.yml'
      ),
    /malformed digest suffix/
  )
  assert.throws(
    () =>
      stampComposeText(
        `image: "${reference}@sha256:abc"
`,
        evidence,
        'compose.yml'
      ),
    /malformed digest suffix/
  )
  assert.throws(
    () =>
      stampComposeText(
        `image: ${reference}@${digest('openflare-plane')}f
`,
        evidence,
        'compose.yml'
      ),
    /malformed digest suffix/
  )
})

test('tree stamping covers every compose release reference and the complete train', () => {
  const dir = mkdtempSync(join(tmpdir(), 'compose-stamp-test-'))
  try {
    const checkout = join(dir, 'checkout')
    const out = join(dir, 'out')
    mkdirSync(join(checkout, 'deploy', 'docker', 'node'), { recursive: true })
    const serviceLines = RELEASE_TRAIN_IMAGE_NAMES.map(
      (name, index) => `  service-${index}: { image: ${releaseReference(name)} }`
    ).join('\n')
    writeFileSync(join(checkout, 'docker-compose.all-in-one.yml'), `services:\n${serviceLines}\n`)
    writeFileSync(
      join(checkout, 'deploy', 'docker', 'node', 'docker-compose.yml'),
      `services:\n  node-host: { image: ${releaseReference('openflare-host')} }\n`
    )
    writeFileSync(
      join(checkout, 'docker-compose.all-in-one.dev.yml'),
      'services:\n  plane: { image: openflare-plane:local }\n'
    )
    const digestsFile = join(dir, 'image-digests.txt')
    writeFileSync(digestsFile, digestRecord())

    const result = stampComposeTree({ checkout, digestsFile, outDir: out })
    assert.equal(result.tag, 'v1.2.3')
    assert.equal(result.referenceCount, RELEASE_TRAIN_IMAGE_NAMES.length + 1)
    assert.deepEqual(result.stampedFiles, [
      'deploy/docker/node/docker-compose.yml',
      'docker-compose.all-in-one.yml',
    ])
    const stamped = readFileSync(join(out, 'docker-compose.all-in-one.yml'), 'utf8')
    for (const name of RELEASE_TRAIN_IMAGE_NAMES) {
      assert.ok(
        stamped.includes(`${name}:\${OPENFLARE_IMAGE_TAG:-v1.2.3}@${digest(name)}`),
        `missing stamped reference for ${name}`
      )
    }
    assert.ok(
      readFileSync(join(out, 'deploy', 'docker', 'node', 'docker-compose.yml'), 'utf8').includes(
        `openflare-host:\${OPENFLARE_IMAGE_TAG:-v1.2.3}@${digest('openflare-host')}`
      )
    )

    const stampedCompose = join(checkout, 'docker-compose.all-in-one.yml')
    writeFileSync(
      stampedCompose,
      readFileSync(stampedCompose, 'utf8').replace(':-v1.2.3}', ':-v9.9.9}')
    )
    assert.throws(
      () => stampComposeTree({ checkout, digestsFile, outDir: join(dir, 'stale-tag-out') }),
      /not release tag v1\.2\.3/
    )
    writeFileSync(
      stampedCompose,
      readFileSync(stampedCompose, 'utf8').replace(':-v9.9.9}', ':-v1.2.3}')
    )

    mkdirSync(join(dir, 'occupied-out'))
    writeFileSync(join(dir, 'occupied-out', 'stale.yml'), 'stale\n')
    assert.throws(
      () => stampComposeTree({ checkout, digestsFile, outDir: join(dir, 'occupied-out') }),
      /output directory must be empty/
    )

    writeFileSync(
      digestsFile,
      digestRecord().replace('openflare-build-runner@', 'openflare-build-runner:')
    )
    assert.throws(
      () => stampComposeTree({ checkout, digestsFile, outDir: join(dir, 'bad-out') }),
      /malformed release image digest evidence line/
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
