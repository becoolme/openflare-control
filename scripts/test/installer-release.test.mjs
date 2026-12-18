// Focused tests for the release/installer alignment slice:
//   - scripts/release/package-installer.mjs (deterministic bundling, exact
//     tag embedding, bash -n validation, sha256 asset contract)
//   - scripts/release/lib/installer-release.mjs (parsing, verification)
//   - the release-images.yml asset publication wiring (static contract)
//
// Everything runs against fixture release tags and fixture remotes — no
// network, no Docker, no root. Bash is required for the syntax/smoke tests
// (the installer targets bash); those tests skip when it is absent.
//
//   node --test scripts/test/installer-release.test.mjs

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync, execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  cpSync,
  statSync,
  rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml } from 'yaml'
import {
  parseEntrypoint,
  buildInstallerBundle,
  validateBundleStatics,
  extractEmbeddedReleaseTag,
  sha256Hex,
  formatSha256Asset,
  parseSha256Asset,
  verifyAssetSha256Pair,
  verifyInstallerAssetPair,
  verifyReleaseInstallerAssets,
  parseGitHubRemote,
  releaseAssetUrl,
  InstallerReleaseError,
  FINALE_LINE,
  OFCTL_FINALE_LINE,
} from '../release/lib/installer-release.mjs'
import { packageInstaller, readInstallerSources } from '../release/package-installer.mjs'
import { appendInstallerAssetBindings } from '../release/bind-installer-assets.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const installerRoot = join(root, 'scripts')
const cliPath = join(root, 'scripts', 'release', 'package-installer.mjs')

const FIXTURE_TAG = 'v9.9.9'
const hasBash = spawnSync('bash', ['--version'], { encoding: 'utf8' }).status === 0
const hasGit = spawnSync('git', ['--version'], { encoding: 'utf8' }).status === 0

function readRealInstaller() {
  const entrypointSource = readFileSync(join(installerRoot, 'install.sh'), 'utf8')
  const { moduleNames } = parseEntrypoint(entrypointSource)
  const moduleSources = {}
  for (const name of moduleNames) {
    moduleSources[name] = readFileSync(join(installerRoot, 'install', 'lib', `${name}.sh`), 'utf8')
  }
  return { entrypointSource, moduleSources, moduleNames }
}

function copyRealInstallerTree() {
  const dir = mkdtempSync(join(tmpdir(), 'openflare-installer-fixture-'))
  cpSync(join(installerRoot, 'install.sh'), join(dir, 'install.sh'))
  cpSync(join(installerRoot, 'ofctl'), join(dir, 'ofctl'))
  cpSync(join(installerRoot, 'install-bootstrap.sh'), join(dir, 'install-bootstrap.sh'))
  cpSync(join(installerRoot, 'install'), join(dir, 'install'), { recursive: true })
  return dir
}

function makeBundle(tag = FIXTURE_TAG) {
  const { entrypointSource, moduleSources } = readRealInstaller()
  return buildInstallerBundle({ entrypointSource, moduleSources, tag })
}

function makeOfctlBundle(tag = FIXTURE_TAG) {
  const { entrypointSource, moduleSources } = readInstallerSources({
    installerRoot,
    entrypoint: 'ofctl',
    finale: OFCTL_FINALE_LINE,
  })
  return buildInstallerBundle({
    entrypointSource,
    moduleSources,
    tag,
    finale: OFCTL_FINALE_LINE,
  })
}

// ---------------------------------------------------------------- bundle

test('the bundle embeds the exact release tag exactly once and drops the dev marker', () => {
  const bundle = makeBundle()
  assert.equal(extractEmbeddedReleaseTag(bundle), FIXTURE_TAG)
  assert.equal(bundle.split(`OPENFLARE_INSTALLER_RELEASE_TAG='${FIXTURE_TAG}'`).length - 1, 1)
  assert.ok(!bundle.includes("OPENFLARE_INSTALLER_RELEASE_TAG='dev'"), 'dev marker survived')
  validateBundleStatics(bundle, FIXTURE_TAG)
})

test('modules are embedded in the entrypoint sourcing order, verbatim', () => {
  const { moduleNames, moduleSources } = readRealInstaller()
  const bundle = makeBundle()
  let position = -1
  for (const name of moduleNames) {
    const begin = bundle.indexOf(`# ---- begin bundled module: install/lib/${name}.sh ----`)
    assert.ok(begin > position, `module ${name} missing or out of order`)
    position = begin
    const body = moduleSources[name].replace(/\n$/, '')
    assert.ok(bundle.includes(body), `module ${name} content is not embedded verbatim`)
  }
  assert.deepEqual(
    moduleNames,
    'core args validation preflight network cloudflare release sigstore config renderer compose doctor installation hostbackup flow restorearchive cli'.split(
      ' '
    ),
    'the entrypoint module order changed — confirm the bundle still assembles correctly'
  )
})

test('the bundle carries no loader machinery or external-file references', () => {
  const bundle = makeBundle()
  for (const remnant of [
    'INSTALLER_LIB_DIR',
    'installer_module_file',
    'E_INSTALLER_PACKAGE',
    'installer_script_dir',
  ]) {
    assert.ok(!bundle.includes(remnant), `loader remnant in bundle: ${remnant}`)
  }
  assert.ok(bundle.startsWith('#!/usr/bin/env bash\n'), 'shebang lost')
  assert.ok(bundle.endsWith('installer_main "$@"\n'), 'finale lost')
})

test('the ofctl bundle is self-contained with the ofctl finale', () => {
  const bundle = makeOfctlBundle()
  assert.equal(extractEmbeddedReleaseTag(bundle), FIXTURE_TAG)
  validateBundleStatics(bundle, FIXTURE_TAG, { finale: OFCTL_FINALE_LINE })
  assert.ok(bundle.endsWith(`${OFCTL_FINALE_LINE}\n`))
  assert.ok(!bundle.endsWith(`${FINALE_LINE}\n`))
  assert.ok(!bundle.includes('INSTALLER_LIB_DIR'))
})

test('bash -n accepts the ofctl bundle', { skip: !hasBash && 'bash unavailable' }, () => {
  const result = spawnSync('bash', ['-n'], { input: makeOfctlBundle(), encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
})

test('embedded modules round-trip byte-identically out of the bundle', () => {
  const { moduleNames, moduleSources } = readRealInstaller()
  const bundle = makeBundle()
  for (const name of moduleNames) {
    const beginMarker = `# ---- begin bundled module: install/lib/${name}.sh ----\n`
    const endMarker = `\n# ---- end bundled module: install/lib/${name}.sh ----`
    const begin = bundle.indexOf(beginMarker)
    const end = bundle.indexOf(endMarker)
    assert.ok(
      begin !== -1 && end !== -1 && end > begin,
      `markers for ${name} missing or misordered`
    )
    const extracted = `${bundle.slice(begin + beginMarker.length, end)}\n`
    assert.equal(
      extracted,
      moduleSources[name],
      `module ${name} does not round-trip byte-identically`
    )
  }
})

test(
  'the bundle is self-contained: it runs standalone in an empty directory',
  {
    skip: !hasBash && 'bash unavailable',
  },
  () => {
    // Premise: the unbundled entrypoint alone in an empty directory cannot run
    // — it resolves scripts/install/lib relative to its own path and exits 69.
    const premiseDir = mkdtempSync(join(tmpdir(), 'openflare-entrypoint-alone-'))
    cpSync(join(installerRoot, 'install.sh'), join(premiseDir, 'install.sh'))
    const unbundled = spawnSync('bash', ['./install.sh', '--help'], {
      encoding: 'utf8',
      cwd: premiseDir,
    })
    assert.notEqual(
      unbundled.status,
      0,
      'test premise broken: unbundled entrypoint did not need lib/'
    )
    assert.match(unbundled.stderr, /E_INSTALLER_PACKAGE/)

    const dir = mkdtempSync(join(tmpdir(), 'openflare-bundle-standalone-'))
    writeFileSync(join(dir, 'install.sh'), makeBundle())
    const version = spawnSync('bash', ['./install.sh', '--installer-version'], {
      encoding: 'utf8',
      cwd: dir,
    })
    assert.equal(version.status, 0, version.stderr)
    assert.match(version.stdout, /\S+/)
    assert.ok(!version.stderr.includes('E_INSTALLER_PACKAGE'), 'bundle looked for external modules')

    const help = spawnSync('bash', ['./install.sh', '--help'], { encoding: 'utf8', cwd: dir })
    assert.equal(help.status, 0, help.stderr)

    // behavioral equivalence with the unbundled installer on static paths
    const reference = spawnSync('bash', [join(installerRoot, 'install.sh'), '--help'], {
      encoding: 'utf8',
      cwd: installerRoot,
    })
    assert.equal(help.stdout, reference.stdout, '--help output drifted between bundle and source')
  }
)

// ---------------------------------------------------------------- packaging CLI pipeline

test('packageInstaller writes both assets with a sha256sum-compatible checksum file', () => {
  const out = mkdtempSync(join(tmpdir(), 'openflare-package-test-'))
  const result = packageInstaller({ tag: FIXTURE_TAG, outDir: out })
  const asset = readFileSync(result.assetPath, 'utf8')
  const shaAsset = readFileSync(result.sha256AssetPath, 'utf8')
  assert.match(shaAsset, /^[0-9a-f]{64} {2}install\.sh\n$/)
  assert.equal(parseSha256Asset(shaAsset).hash, sha256Hex(asset))
  assert.equal(result.sha256, sha256Hex(asset))
  // executable by the owner: the asset is meant to be run, not sourced
  assert.ok(statSync(result.assetPath).mode & 0o100, 'install.sh is not executable')

  const ofctl = readFileSync(result.ofctlAssetPath, 'utf8')
  const ofctlSha = readFileSync(result.ofctlSha256AssetPath, 'utf8')
  assert.match(ofctlSha, /^[0-9a-f]{64} {2}ofctl\n$/)
  assert.equal(parseSha256Asset(ofctlSha).hash, sha256Hex(ofctl))
  assert.equal(result.ofctlSha256, sha256Hex(ofctl))
  assert.ok(statSync(result.ofctlAssetPath).mode & 0o100, 'ofctl is not executable')
  assert.ok(ofctl.endsWith(`${OFCTL_FINALE_LINE}\n`))

  const bootstrap = readFileSync(result.bootstrapAssetPath, 'utf8')
  const bootstrapSha = readFileSync(result.bootstrapSha256AssetPath, 'utf8')
  assert.match(bootstrapSha, /^[0-9a-f]{64} {2}install\n$/)
  assert.equal(parseSha256Asset(bootstrapSha).hash, sha256Hex(bootstrap))
  assert.equal(result.bootstrapSha256, sha256Hex(bootstrap))
  assert.ok(statSync(result.bootstrapAssetPath).mode & 0o100, 'bootstrap is not executable')
})

test('packaging is deterministic across runs', () => {
  const a = packageInstaller({ tag: FIXTURE_TAG })
  const b = packageInstaller({ tag: FIXTURE_TAG })
  assert.equal(a.sha256, b.sha256)
  assert.equal(a.bundle, b.bundle)
})

test('different release tags produce different bundles differing only in the tag line', () => {
  const a = packageInstaller({ tag: 'v9.9.9' })
  const b = packageInstaller({ tag: 'v9.9.10' })
  assert.notEqual(a.sha256, b.sha256)
  const normalize = (bundle) =>
    bundle
      .replace(/OPENFLARE_INSTALLER_RELEASE_TAG='[^']*'/, "OPENFLARE_INSTALLER_RELEASE_TAG='X'")
      .replace(
        /Self-contained installer bundle for OpenFlare v[^\s]+\./,
        'Self-contained installer bundle for OpenFlare X.'
      )
  assert.equal(normalize(a.bundle), normalize(b.bundle))
})

test('non-stable and injection-shaped tags are refused', () => {
  for (const bad of [
    'v1.2',
    '1.2.3',
    'v1.2.3-rc.1',
    'v01.2.3',
    'v1.2.3+build',
    "v1.2.3';exit 1;'",
  ]) {
    assert.throws(() => packageInstaller({ tag: bad }), InstallerReleaseError, `accepted ${bad}`)
  }
})

test('a missing module file fails packaging loudly', () => {
  const fixture = copyRealInstallerTree()
  const { moduleNames } = parseEntrypoint(readFileSync(join(fixture, 'install.sh'), 'utf8'))
  const victim = moduleNames[moduleNames.length - 1]
  writeFileSync(join(fixture, 'install', 'lib', `${victim}.sh`), '')
  assert.throws(
    () => packageInstaller({ tag: FIXTURE_TAG, installerRoot: fixture }),
    (error) => {
      assert.match(error.message, new RegExp(`install/lib/${victim}.sh`))
      return true
    }
  )
})

test('foreign behavior in the loader region fails packaging instead of being dropped', () => {
  const fixture = copyRealInstallerTree()
  const installSh = join(fixture, 'install.sh')
  const original = readFileSync(installSh, 'utf8')
  const poisoned = original.replace(
    'unset installer_module installer_module_file',
    'IMPORTANT_RUNTIME_SETTING=1\nunset installer_module installer_module_file'
  )
  assert.notEqual(poisoned, original, 'fixture mutation did not apply')
  writeFileSync(installSh, poisoned)
  assert.throws(
    () => packageInstaller({ tag: FIXTURE_TAG, installerRoot: fixture }),
    (error) => {
      assert.match(error.message, /cannot account for as module loading/)
      return true
    },
    'packaging silently dropped foreign loader behavior'
  )
})

test('an entrypoint without the installer_main finale fails packaging', () => {
  const fixture = copyRealInstallerTree()
  const installSh = join(fixture, 'install.sh')
  const original = readFileSync(installSh, 'utf8')
  writeFileSync(installSh, original.replace('installer_main "$@"\n', ''))
  assert.throws(
    () => packageInstaller({ tag: FIXTURE_TAG, installerRoot: fixture }),
    /installer_main/
  )
})

test('an entrypoint without the dev marker fails packaging', () => {
  const fixture = copyRealInstallerTree()
  const installSh = join(fixture, 'install.sh')
  const original = readFileSync(installSh, 'utf8')
  writeFileSync(installSh, original.replace("OPENFLARE_INSTALLER_RELEASE_TAG='dev'", ''))
  assert.throws(() => packageInstaller({ tag: FIXTURE_TAG, installerRoot: fixture }), /dev marker/)
})

// ---------------------------------------------------------------- git-ref mode

test(
  '--git-ref reads tagged blobs, not working-tree drift',
  {
    skip: !hasGit && 'git unavailable',
  },
  () => {
    // Fixture repo: commit the real installer, then drift the working tree.
    const repo = mkdtempSync(join(tmpdir(), 'openflare-gitref-fixture-'))
    mkdirSync(join(repo, 'scripts'), { recursive: true })
    cpSync(join(installerRoot, 'install.sh'), join(repo, 'scripts', 'install.sh'))
    cpSync(join(installerRoot, 'ofctl'), join(repo, 'scripts', 'ofctl'))
    cpSync(
      join(installerRoot, 'install-bootstrap.sh'),
      join(repo, 'scripts', 'install-bootstrap.sh')
    )
    cpSync(join(installerRoot, 'install'), join(repo, 'scripts', 'install'), { recursive: true })
    const git = (args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' })
    git(['init', '-q'])
    git(['add', 'scripts'])
    git(['-c', 'user.email=test@example.com', '-c', 'user.name=test', 'commit', '-qm', 'fixture'])
    git(['tag', 'v1.0.0'])

    const drifted = 'config.sh'
    const victimPath = join(repo, 'scripts', 'install', 'lib', drifted)
    const committed = readFileSync(victimPath, 'utf8')
    writeFileSync(victimPath, `${committed}\n# working-tree drift marker\n`)

    const fromRef = packageInstaller({ tag: FIXTURE_TAG, gitRef: 'v1.0.0', repoRoot: repo })
    assert.ok(
      !fromRef.bundle.includes('working-tree drift marker'),
      '--git-ref picked up dirty working-tree content'
    )
    const installerFixtureRoot = join(repo, 'scripts')
    const fromTree = packageInstaller({ tag: FIXTURE_TAG, installerRoot: installerFixtureRoot })
    assert.ok(
      fromTree.bundle.includes('working-tree drift marker'),
      'working-tree mode ignored working-tree content'
    )
    assert.notEqual(fromRef.sha256, fromTree.sha256)
  }
)

// ---------------------------------------------------------------- asset verification

test('verifyInstallerAssetPair accepts the honest asset pair', () => {
  const { bundle, sha256 } = packageInstaller({ tag: FIXTURE_TAG })
  const report = verifyInstallerAssetPair({
    installSh: bundle,
    sha256Asset: formatSha256Asset(sha256),
    tag: FIXTURE_TAG,
    expectedBundle: bundle,
  })
  assert.equal(report.ok, true, report.errors.join('; '))
  assert.equal(report.embeddedTag, FIXTURE_TAG)
})

test('verifyInstallerAssetPair fails sha256 mismatch, tag mismatch and tampered bytes', () => {
  const { bundle, sha256 } = packageInstaller({ tag: FIXTURE_TAG })
  const sha256Asset = formatSha256Asset(sha256)

  const corrupted = verifyInstallerAssetPair({
    installSh: `${bundle}\n# tampered\n`,
    sha256Asset,
    tag: FIXTURE_TAG,
  })
  assert.equal(corrupted.ok, false)
  assert.ok(corrupted.errors.some((e) => e.includes('does not match its published sha256')))

  const otherTag = packageInstaller({ tag: 'v9.9.10' })
  const misaligned = verifyInstallerAssetPair({
    installSh: otherTag.bundle,
    sha256Asset: formatSha256Asset(otherTag.sha256),
    tag: FIXTURE_TAG,
  })
  assert.equal(misaligned.ok, false)
  assert.ok(misaligned.errors.some((e) => e.includes('misalignment')))

  const repackagedOther = verifyInstallerAssetPair({
    installSh: bundle,
    sha256Asset,
    tag: FIXTURE_TAG,
    expectedBundle: `${bundle}\n# different local build\n`,
  })
  assert.equal(repackagedOther.ok, false)
  assert.ok(repackagedOther.errors.some((e) => e.includes('byte-identical')))
})

// ---------------------------------------------------------------- remote verification (fixture fetch)

function fixtureFetch(assets) {
  return async (url) => {
    for (const [name, content] of Object.entries(assets)) {
      if (url.endsWith(`/${name}`)) {
        return new Response(content, { status: 200 })
      }
    }
    return new Response('not found', { status: 404 })
  }
}

const remoteArgs = () => {
  const { bundle, sha256 } = packageInstaller({ tag: FIXTURE_TAG })
  const ofctl = 'fixture-ofctl-binary\n'
  const install = 'fixture-install-bootstrap\n'
  const composeArchive = 'fixture-compressed-compose\n'
  return {
    bundle,
    ofctl,
    install,
    assets: {
      'install.sh': bundle,
      'install.sh.sha256': formatSha256Asset(sha256),
      ofctl,
      'ofctl.sha256': formatSha256Asset(sha256Hex(ofctl), 'ofctl'),
      install,
      'install.sha256': formatSha256Asset(sha256Hex(install), 'install'),
      'install.sh.sigstore.json':
        '{"mediaType":"application/vnd.dev.sigstore.bundle.v0.3+json","verificationMaterial":{},"dsseEnvelope":{}}',
      'image-digests.txt.sigstore.json':
        '{"mediaType":"application/vnd.dev.sigstore.bundle.v0.3+json","verificationMaterial":{},"dsseEnvelope":{}}',
      'openflare-compose.tar.gz': composeArchive,
      'image-digests.txt':
        '# fixture\n# tag: ' +
        FIXTURE_TAG +
        '\n# commit: ' +
        'b'.repeat(40) +
        '\n# compose-sha256: ' +
        sha256Hex(composeArchive) +
        '\n# ofctl-sha256: ' +
        sha256Hex(ofctl) +
        '\n# install-sha256: ' +
        sha256Hex(install) +
        '\n# install-sh-sha256: ' +
        sha256 +
        '\n' +
        [
          'host',
          'provider',
          'sql',
          'cell-controller',
          'container-agent',
          'plane',
          'console',
          'updater',
          'git-builder',
          'git-runner',
          'cell-router',
          'backup-runner',
          'build-runner',
        ]
          .map((name) => `ghcr.io/fixture/openflare-${name}@sha256:${'a'.repeat(64)}`)
          .join('\n') +
        '\n',
    },
  }
}

test('verifyReleaseInstallerAssets passes a complete fixture release', async () => {
  const { bundle, assets } = remoteArgs()
  const report = await verifyReleaseInstallerAssets({
    owner: 'fixture',
    repo: 'fixture',
    tag: FIXTURE_TAG,
    fetchImpl: fixtureFetch(assets),
    expectedBundle: bundle,
  })
  assert.equal(report.ok, true, report.errors.join('; '))
  assert.equal(report.digestCount, 13)
})

test('verifyReleaseInstallerAssets enforces the compose bundle hash binding in signed evidence', async () => {
  const { bundle, assets } = remoteArgs()
  const verify = async (fixture) =>
    verifyReleaseInstallerAssets({
      owner: 'fixture',
      repo: 'fixture',
      tag: FIXTURE_TAG,
      fetchImpl: fixtureFetch(fixture),
      expectedBundle: bundle,
    })

  const missingBinding = {
    ...assets,
    'image-digests.txt': assets['image-digests.txt'].replace(
      /# compose-sha256: [0-9a-f]{64}\n/,
      ''
    ),
  }
  const missing = await verify(missingBinding)
  assert.equal(missing.ok, false)
  assert.ok(missing.errors.some((e) => e.includes('compose bundle hash lines')))

  const malformedBinding = {
    ...assets,
    'image-digests.txt': assets['image-digests.txt'].replace(
      /# compose-sha256: [0-9a-f]{64}/,
      '# compose-sha256: not-a-sha256'
    ),
  }
  const malformed = await verify(malformedBinding)
  assert.equal(malformed.ok, false)
  assert.ok(malformed.errors.some((e) => e.includes('compose bundle hash is malformed')))

  const mismatch = await verify({
    ...assets,
    'openflare-compose.tar.gz': `${assets['openflare-compose.tar.gz']}tampered`,
  })
  assert.equal(mismatch.ok, false)
  assert.ok(mismatch.errors.some((e) => e.includes('openflare-compose.tar.gz sha256 mismatch')))
})

test('verifyReleaseInstallerAssets enforces installer asset hash bindings in signed evidence', async () => {
  const { bundle, assets } = remoteArgs()
  const verify = async (fixture) =>
    verifyReleaseInstallerAssets({
      owner: 'fixture',
      repo: 'fixture',
      tag: FIXTURE_TAG,
      fetchImpl: fixtureFetch(fixture),
      expectedBundle: bundle,
    })

  const missingOfctl = {
    ...assets,
    'image-digests.txt': assets['image-digests.txt'].replace(/^# ofctl-sha256: .*\n/m, ''),
  }
  const missing = await verify(missingOfctl)
  assert.equal(missing.ok, false)
  assert.ok(missing.errors.some((e) => e.includes('0 ofctl sha256 bindings')))

  const missingInstall = {
    ...assets,
    'image-digests.txt': assets['image-digests.txt'].replace(/^# install-sha256: .*\n/m, ''),
  }
  const missingBootstrap = await verify(missingInstall)
  assert.equal(missingBootstrap.ok, false)
  assert.ok(missingBootstrap.errors.some((e) => e.includes('0 install sha256 bindings')))

  const malformed = {
    ...assets,
    'image-digests.txt': assets['image-digests.txt'].replace(
      /^# ofctl-sha256: [0-9a-f]{64}$/m,
      '# ofctl-sha256: not-a-sha256'
    ),
  }
  const malformedReport = await verify(malformed)
  assert.equal(malformedReport.ok, false)
  assert.ok(malformedReport.errors.some((e) => e.includes('ofctl sha256 binding is malformed')))

  const mismatch = {
    ...assets,
    'image-digests.txt': assets['image-digests.txt'].replace(
      /^# ofctl-sha256: [0-9a-f]{64}$/m,
      `# ofctl-sha256: ${'0'.repeat(64)}`
    ),
  }
  const mismatchReport = await verify(mismatch)
  assert.equal(mismatchReport.ok, false)
  assert.ok(mismatchReport.errors.some((e) => e.includes('ofctl sha256 mismatch')))
})

test('verifyReleaseInstallerAssets hashes compose archive bytes instead of decoded text', async () => {
  const { bundle, assets } = remoteArgs()
  const binary = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0xff, 0xfe, 0x80, 0x00, 0x7f])
  const binaryHash = sha256Hex(binary)
  const decodedHash = sha256Hex(binary.toString('utf8'))
  assert.notEqual(decodedHash, binaryHash, 'fixture must distinguish bytes from decoded text')

  const withHash = (hash) => ({
    ...assets,
    'openflare-compose.tar.gz': binary,
    'image-digests.txt': assets['image-digests.txt'].replace(
      /# compose-sha256: [0-9a-f]{64}/,
      `# compose-sha256: ${hash}`
    ),
  })
  const verify = async (fixture) =>
    verifyReleaseInstallerAssets({
      owner: 'fixture',
      repo: 'fixture',
      tag: FIXTURE_TAG,
      fetchImpl: fixtureFetch(fixture),
      expectedBundle: bundle,
    })

  const bytesReport = await verify(withHash(binaryHash))
  assert.equal(bytesReport.ok, true, bytesReport.errors.join('; '))

  const decodedReport = await verify(withHash(decodedHash))
  assert.equal(decodedReport.ok, false)
  assert.ok(
    decodedReport.errors.some((e) => e.includes('openflare-compose.tar.gz sha256 mismatch'))
  )
})

test('release asset downloads abort at the configured timeout', async () => {
  const { assets } = remoteArgs()
  const slowFetch = (url, init) => {
    if (!url.endsWith('/install.sh')) return fixtureFetch(assets)(url)
    return new Promise((_, reject) => {
      const fallback = setTimeout(() => reject(new Error('fixture fetch was not aborted')), 100)
      init?.signal?.addEventListener('abort', () => {
        clearTimeout(fallback)
        const timeout = new Error('The operation was aborted due to timeout')
        timeout.name = 'TimeoutError'
        reject(timeout)
      })
    })
  }

  const started = Date.now()
  await assert.rejects(
    verifyReleaseInstallerAssets({
      owner: 'fixture',
      repo: 'fixture',
      tag: FIXTURE_TAG,
      fetchImpl: slowFetch,
      downloadTimeoutMs: 10,
    }),
    (error) => {
      assert.ok(error instanceof InstallerReleaseError)
      assert.equal(error.code, 'E_DOWNLOAD')
      assert.match(error.message, /aborted due to timeout/i)
      return true
    }
  )
  assert.ok(Date.now() - started < 1000, 'timeout fixture did not settle promptly')
})

test('native fetch release downloads abort slow-drip response bodies', async () => {
  const server = createServer((_, response) => {
    response.writeHead(200, { 'content-type': 'text/plain' })
    response.write('partial')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const { assets } = remoteArgs()
    const port = server.address().port
    const nativeSlowFetch = (url, init) => {
      if (url.endsWith('/install.sh')) return fetch(`http://127.0.0.1:${port}/install.sh`, init)
      return fixtureFetch(assets)(url)
    }
    const verification = verifyReleaseInstallerAssets({
      owner: 'fixture',
      repo: 'fixture',
      tag: FIXTURE_TAG,
      fetchImpl: nativeSlowFetch,
      downloadTimeoutMs: 40,
    })
    const outcome = await Promise.race([
      verification.then(
        () => ({ rejected: false }),
        (error) => ({ rejected: true, error })
      ),
      new Promise((resolve) => setTimeout(() => resolve({ watchdog: true }), 1000)),
    ])

    assert.equal(outcome.watchdog, undefined, 'slow-drip download was not aborted')
    assert.equal(outcome.rejected, true)
    assert.ok(outcome.error instanceof InstallerReleaseError)
    assert.equal(outcome.error.code, 'E_DOWNLOAD')
    assert.match(outcome.error.message, /timeout|aborted/i)
  } finally {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  }
})

test('release asset downloads cap streamed bodies before buffering', async () => {
  const { assets } = remoteArgs()
  let canceled = false
  const infinite = new ReadableStream({
    pull(controller) {
      controller.enqueue(new Uint8Array(8))
    },
    cancel() {
      canceled = true
    },
  })
  const streamingFetch = (url) => {
    if (url.endsWith('/install.sh')) return new Response(infinite, { status: 200 })
    return fixtureFetch(assets)(url)
  }

  await assert.rejects(
    verifyReleaseInstallerAssets({
      owner: 'fixture',
      repo: 'fixture',
      tag: FIXTURE_TAG,
      fetchImpl: streamingFetch,
      maxAssetBytes: 16,
    }),
    (error) => {
      assert.ok(error instanceof InstallerReleaseError)
      assert.equal(error.code, 'E_DOWNLOAD')
      assert.match(error.message, /exceeded the 16 byte release asset limit/)
      return true
    }
  )
  assert.equal(canceled, true, 'oversized stream was not cancelled')
})

test('release asset downloads reject declared oversized bodies before reading them', async () => {
  const { assets } = remoteArgs()
  let pulls = 0
  let canceled = false
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(8))
    },
    pull(controller) {
      pulls += 1
      controller.enqueue(new Uint8Array(8))
    },
    cancel() {
      canceled = true
    },
  })
  const declaredOversizeFetch = (url) => {
    if (url.endsWith('/install.sh')) {
      return {
        ok: true,
        status: 200,
        headers: { get: (name) => (name.toLowerCase() === 'content-length' ? '32' : null) },
        body,
      }
    }
    return fixtureFetch(assets)(url)
  }

  await assert.rejects(
    verifyReleaseInstallerAssets({
      owner: 'fixture',
      repo: 'fixture',
      tag: FIXTURE_TAG,
      fetchImpl: declaredOversizeFetch,
      maxAssetBytes: 16,
    }),
    (error) => {
      assert.ok(error instanceof InstallerReleaseError)
      assert.equal(error.code, 'E_DOWNLOAD')
      assert.match(error.message, /declares 32 bytes, exceeding the 16 byte release asset limit/)
      return true
    }
  )
  assert.equal(pulls, 0, 'oversized declared body was read before rejection')
  assert.equal(canceled, true, 'oversized declared body was not cancelled')
})

test('verifyReleaseInstallerAssets fails when any installer asset pair is missing', async () => {
  const { bundle, assets } = remoteArgs()
  for (const drop of [
    'install.sh',
    'install.sh.sha256',
    'ofctl',
    'ofctl.sha256',
    'install',
    'install.sha256',
    'openflare-compose.tar.gz',
  ]) {
    const incomplete = { ...assets }
    delete incomplete[drop]
    const report = await verifyReleaseInstallerAssets({
      owner: 'fixture',
      repo: 'fixture',
      tag: FIXTURE_TAG,
      fetchImpl: fixtureFetch(incomplete),
      expectedBundle: bundle,
    })
    assert.equal(report.ok, false)
    assert.ok(
      report.errors.some((e) => e.includes(drop)),
      `missing ${drop} was not reported: ${report.errors.join('; ')}`
    )
  }
})

test('verifyReleaseInstallerAssets verifies the ofctl and install checksum pairs', async () => {
  const { assets } = remoteArgs()

  const tamperedOfctl = { ...assets, ofctl: `${assets.ofctl}tampered` }
  const tampered = await verifyReleaseInstallerAssets({
    owner: 'fixture',
    repo: 'fixture',
    tag: FIXTURE_TAG,
    fetchImpl: fixtureFetch(tamperedOfctl),
    expectedBundle: assets['install.sh'],
  })
  assert.equal(tampered.ok, false)
  assert.ok(
    tampered.errors.some((e) => e.includes('published ofctl does not match its published sha256')),
    tampered.errors.join('; ')
  )

  const renamedChecksum = {
    ...assets,
    'install.sha256': formatSha256Asset(sha256Hex(assets.install), 'other-installer'),
  }
  const renamed = await verifyReleaseInstallerAssets({
    owner: 'fixture',
    repo: 'fixture',
    tag: FIXTURE_TAG,
    fetchImpl: fixtureFetch(renamedChecksum),
    expectedBundle: assets['install.sh'],
  })
  assert.equal(renamed.ok, false)
  assert.ok(
    renamed.errors.some((e) => e.includes('install.sha256 references other-installer')),
    renamed.errors.join('; ')
  )
})

test('verifyAssetSha256Pair anchors the checksum to the exact filename', () => {
  const content = 'fixture asset\n'
  const good = verifyAssetSha256Pair({
    asset: content,
    sha256Asset: formatSha256Asset(sha256Hex(content), 'ofctl'),
    filename: 'ofctl',
  })
  assert.equal(good.ok, true, good.errors.join('; '))

  const renamed = verifyAssetSha256Pair({
    asset: content,
    sha256Asset: formatSha256Asset(sha256Hex(content), 'malicious'),
    filename: 'ofctl',
  })
  assert.equal(renamed.ok, false)
  assert.ok(renamed.errors.some((e) => e.includes('references malicious')))

  const malformed = verifyAssetSha256Pair({
    asset: content,
    sha256Asset: 'not-a-checksum\n',
    filename: 'ofctl',
  })
  assert.equal(malformed.ok, false)
})

test('verifyReleaseInstallerAssets fails on byte divergence and missing digests', async () => {
  const { assets } = remoteArgs()
  const noDigests = { ...assets }
  delete noDigests['image-digests.txt']
  const report = await verifyReleaseInstallerAssets({
    owner: 'fixture',
    repo: 'fixture',
    tag: FIXTURE_TAG,
    fetchImpl: fixtureFetch(noDigests),
    expectedBundle: `${assets['install.sh']}# drift\n`,
  })
  assert.equal(report.ok, false)
  assert.ok(report.errors.some((e) => e.includes('byte-identical')))
  assert.ok(report.errors.some((e) => e.includes('image-digests.txt')))
})

test('release asset URLs and github remote parsing cover the repo shapes', () => {
  assert.equal(
    releaseAssetUrl({
      owner: 'becoolme',
      repo: 'openflare-control',
      tag: 'v1.2.3',
      asset: 'install.sh',
    }),
    'https://github.com/becoolme/openflare-control/releases/download/v1.2.3/install.sh'
  )
  assert.deepEqual(parseGitHubRemote('git@github.com:becoolme/openflare-control.git'), {
    owner: 'becoolme',
    repo: 'openflare-control',
  })
  assert.deepEqual(parseGitHubRemote('https://github.com/becoolme/openflare-control.git'), {
    owner: 'becoolme',
    repo: 'openflare-control',
  })
  assert.deepEqual(parseGitHubRemote('https://github.com/becoolme/openflare-control'), {
    owner: 'becoolme',
    repo: 'openflare-control',
  })
  assert.equal(parseGitHubRemote('https://git.example.com/becoolme/openflare-control.git'), null)
})

// ---------------------------------------------------------------- CLI end-to-end

test('the packaging CLI emits both assets and machine-readable output', () => {
  const out = mkdtempSync(join(tmpdir(), 'openflare-cli-test-'))
  const result = spawnSync(process.execPath, [cliPath, '--tag', FIXTURE_TAG, '--out', out], {
    encoding: 'utf8',
  })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /INSTALLER_SHA256=[0-9a-f]{64}/)
  assert.match(result.stdout, /OFCTL_SHA256=[0-9a-f]{64}/)
  assert.match(result.stdout, /BOOTSTRAP_SHA256=[0-9a-f]{64}/)
  const shaAsset = readFileSync(join(out, 'install.sh.sha256'), 'utf8')
  assert.match(shaAsset, /^[0-9a-f]{64} {2}install\.sh\n$/)
  assert.ok(statSync(join(out, 'ofctl')).mode & 0o100)
  assert.ok(statSync(join(out, 'install')).mode & 0o100)
})

test('the packaging CLI refuses a non-stable tag with a nonzero exit', () => {
  const result = spawnSync(process.execPath, [cliPath, '--tag', 'v1.2', '--out', '/tmp/unused'], {
    encoding: 'utf8',
  })
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /not a strict stable release tag/)
})

// ---------------------------------------------------------------- workflow contract

test('every image leg uploads the per-leg artifacts the downstream jobs download', () => {
  const doc = parseYaml(
    readFileSync(join(root, '.github', 'workflows', 'release-images.yml'), 'utf8')
  )
  const uploads = doc.jobs.images.steps
    .filter((step) => String(step.uses ?? '').startsWith('actions/upload-artifact@'))
    .map((step) => step.with?.name)
  // Each leg/platform uploads its own digest and SBOM evidence. The manifests
  // job assembles the manifest list from `digests-<leg>-*`, the digest record
  // is built from `manifests-*`, and the asset job collects `sboms-*`. A leg
  // that stops uploading any of them breaks the release after every image was
  // already pushed, and a name without the architecture would collide.
  assert.ok(
    uploads.includes('digests-${{ matrix.leg }}-${{ matrix.arch }}'),
    'image legs must upload digests-<leg>-<arch>'
  )
  assert.ok(
    uploads.includes('sboms-${{ matrix.leg }}-${{ matrix.arch }}'),
    'image legs must upload sboms-<leg>-<arch>'
  )
  const downloads = Object.values(doc.jobs)
    .flatMap((job) => job.steps ?? [])
    .filter((step) => String(step.uses ?? '').startsWith('actions/download-artifact@'))
    .map((step) => step.with?.pattern)
  assert.ok(
    downloads.includes('digests-${{ matrix.leg }}-*'),
    'manifest assembly must download digests-<leg>-*'
  )
  assert.ok(downloads.includes('manifests-*'), 'digest record assembly must download manifests-*')
  assert.ok(downloads.includes('sboms-*'), 'release assets must download sboms-*')
})

test('release images build cells from the pinned runtime revision', () => {
  const doc = parseYaml(
    readFileSync(join(root, '.github', 'workflows', 'release-images.yml'), 'utf8')
  )
  const pin = readFileSync(join(root, 'OPENFLARE_CONTRACT_REV'), 'utf8').trim()
  assert.match(pin, /^[0-9a-f]{40}$/, 'the runtime pin must be an exact immutable commit')

  assert.equal(
    doc.jobs.prepare.outputs.contract_rev,
    '${{ steps.contract.outputs.rev }}',
    'prepare must expose the exact runtime revision read from the pin file'
  )
  const contractStep = doc.jobs.prepare.steps.find((step) => step.id === 'contract')
  assert.ok(contractStep, 'prepare must read the pinned runtime revision')
  assert.match(
    contractStep.run,
    /cat OPENFLARE_CONTRACT_REV/,
    'the runtime revision must come from OPENFLARE_CONTRACT_REV'
  )

  const images = doc.jobs.images
  assert.equal(
    images.env.CONTRACT_REV,
    '${{ needs.prepare.outputs.contract_rev }}',
    'image legs must receive the prepared runtime revision'
  )
  const runtimeCheckout = images.steps.find(
    (step) =>
      String(step.uses ?? '').startsWith('actions/checkout@') && step.if === "matrix.leg == 'cells'"
  )
  assert.ok(runtimeCheckout, 'cell legs must check out the runtime source')
  assert.equal(runtimeCheckout.with.repository, 'becoolme/openflare')
  assert.equal(runtimeCheckout.with.path, 'openflare')
  assert.equal(
    runtimeCheckout.with.ref,
    '${{ needs.prepare.outputs.contract_rev }}',
    'cell legs must check out the exact pinned runtime revision, not a moving branch'
  )

  const workerdFetch = images.steps.find(
    (step) =>
      step.if === "matrix.leg == 'cells'" && String(step.run ?? '').includes('of-fetch-workerd.mjs')
  )
  assert.ok(workerdFetch, 'cell legs must fetch the workerd binary pinned by the runtime checkout')
  assert.equal(
    workerdFetch.env?.OPENFLARE_DIR,
    'openflare',
    'the workerd fetch must read the lock in the pinned runtime checkout'
  )
  assert.match(
    workerdFetch.run,
    /of-fetch-workerd\.mjs --arch/,
    'the workerd fetch must select the architecture for the image platform'
  )

  const cellBuild = images.steps.find(
    (step) =>
      step.if === "matrix.leg == 'cells'" &&
      String(step.run ?? '').includes('./scripts/of-build-images.sh')
  )
  assert.ok(cellBuild, 'cell image build step missing')
  assert.equal(
    cellBuild.env?.OPENFLARE_DIR,
    'openflare',
    'the cell image bake must use the pinned runtime checkout as its build context'
  )
  assert.match(
    cellBuild.run,
    /of-build-images\.sh/,
    'cell images must build through the bake script'
  )

  const bake = readFileSync(join(root, 'scripts', 'of-build-images.sh'), 'utf8')
  for (const expected of [
    'CTX="${OPENFLARE_DIR:-../openflare}"',
    'git -C "$CTX" rev-parse HEAD',
    '[ "$SOURCE_SHA" != "$CONTRACT_REV" ]',
    'context: ctx',
    "'openflare.contract_rev': sha,",
  ]) {
    assert.ok(
      bake.includes(expected),
      `the cell image bake must consume and record the pinned runtime checkout: ${expected}`
    )
  }
})

test('release-images.yml publishes the installer asset contract after the images', () => {
  const source = readFileSync(join(root, '.github', 'workflows', 'release-images.yml'), 'utf8')
  const doc = parseYaml(source)

  const assets = doc.jobs['release-assets']
  assert.ok(assets, 'release-assets job missing')
  // matrix structure: images build in parallel legs, the digests job assembles
  // the thirteen-image record, and assets publish strictly after both.
  assert.deepEqual(
    [...assets.needs].sort(),
    ['digests', 'prepare', 'verify-multiplatform'],
    'assets must publish strictly after coordinate resolution, digest assembly and multi-platform pull verification'
  )
  assert.match(
    assets.if,
    /github\.ref == 'refs\/heads\/main'/,
    'assets must be limited to default-branch dispatches naming a validated tag'
  )
  assert.match(assets.if, /linux\/amd64/, 'arm64 auxiliary builds must not republish assets')
  assert.match(
    assets.if,
    /needs\.prepare\.outputs\.tag != ''/,
    'assets must require the validated release tag from authorization'
  )
  assert.doesNotMatch(
    assets.if,
    /ref_type == 'tag'/,
    'assets must not key on a tag ref carried by the release commit'
  )
  assert.match(
    assets.if,
    /registry == 'ghcr\.io\/becoolme'/,
    'custom-registry builds must not clobber the canonical release assets'
  )
  assert.equal(assets.permissions?.contents, 'write')
  assert.ok(!assets.permissions?.packages, 'the release-asset job has no business writing packages')

  const runSteps = assets.steps.map((step) => step.run ?? '').join('\n')
  assert.match(runSteps, /scripts\/release\/package-installer\.mjs/, 'packaging step missing')
  assert.match(runSteps, /--git-ref/, 'the bundle must build from the tagged git blobs')
  assert.match(runSteps, /gh release upload/, 'asset upload missing')
  for (const asset of [
    'install.sh',
    'install.sh.sha256',
    'ofctl',
    'ofctl.sha256',
    'install',
    'image-digests.txt',
    'openflare-compose.tar.gz',
  ]) {
    assert.ok(runSteps.includes(asset), `${asset} is not part of the upload`)
  }

  const stablePublish = assets.steps.find(
    (step) => step.name === 'Publish the stable installer assets'
  )
  const rcPublish = assets.steps.find((step) => step.name === 'Publish the rc digest asset')
  const collectDigests = assets.steps.find(
    (step) => step.name === 'Collect the build digest record'
  )
  assert.ok(stablePublish, 'stable installer asset publication step missing')
  assert.ok(rcPublish, 'rc digest publication step missing')
  assert.ok(collectDigests, 'digest collection step missing')
  assert.equal(collectDigests.if, "steps.gate.outputs.digests == 'true'")
  assert.match(
    rcPublish.if,
    /steps\.gate\.outputs\.digests == 'true'/,
    'rc releases must publish the updater digest evidence asset'
  )
  assert.match(
    rcPublish.run,
    /gh release upload "\$TAG" image-digests\.txt image-digests\.txt\.sigstore\.json upgrade-fixture\.json upgrade-fixture\.json\.sigstore\.json openflare-compose\.tar\.gz sboms\/\*\.spdx\.json sboms\/\*\.spdx\.json\.sigstore\.json sboms\/sboms\.manifest\.txt sboms\/sboms\.manifest\.txt\.sigstore\.json --clobber/,
    'rc digest evidence must upload the record, its sigstore bundle, the upgrade fixture and the SBOMs'
  )
  assert.doesNotMatch(
    rcPublish.run,
    /install\.sh/,
    'rc channels must not publish a self-contained stable installer contract'
  )
  assert.match(
    stablePublish.run,
    /install\.sh\.sha256 install\.sh\.sigstore\.json ofctl ofctl\.sha256 ofctl\.sigstore\.json install install\.sha256 install\.sigstore\.json image-digests\.txt/,
    'stable installer assets must include the sigstore bundles'
  )
  const gate = assets.steps.find(
    (step) => step.name === 'Gate on the release asset channel contract'
  )
  assert.ok(gate, 'release asset channel gate missing')
  assert.ok(gate.run.includes('-rc\\.('), 'strict rc tag recognition missing')
  assert.match(gate.run, /installer assets remain stable-channel-only/)

  // The sigstore signature contract: both evidence assets are keyless-signed
  // with the release workflow's GitHub Actions OIDC identity before
  // publication, and the bundles are mandatory release assets. The installer
  // and updater verify exact identity + issuer + content fail-closed; this
  // workflow is the only legitimate signer.
  assert.equal(
    doc.jobs['release-assets'].permissions?.['id-token'],
    'write',
    'keyless signing requires the OIDC token permission on the release-assets job'
  )
  const assetSteps = assets.steps.map((step) => step.run ?? '').join('\n')
  assert.match(assetSteps, /install-cosign\.sh/, 'pinned cosign installation missing')
  assert.match(
    assetSteps,
    /stamp-compose-digests\.mjs/,
    'release-time compose digest stamping step missing'
  )
  assert.match(
    assetSteps,
    /tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner/,
    'compose bundle archiving must be deterministic because its hash is signed evidence'
  )
  assert.match(
    assetSteps,
    /# compose-sha256: %s\\n/,
    'compose bundle sha256 binding missing from the signed digest record'
  )
  const stampAt = assetSteps.indexOf('stamp-compose-digests.mjs')
  const composeBindingAt = assetSteps.indexOf('# compose-sha256: %s')
  const signAt = assetSteps.indexOf(
    'sign-blob --yes \\\n  --bundle image-digests.txt.sigstore.json'
  )
  assert.ok(
    stampAt !== -1 && stampAt < composeBindingAt && composeBindingAt < signAt,
    'the compose bundle hash must be appended to the digest record before that record is signed'
  )
  assert.match(
    assetSteps,
    /already carries a compose bundle hash binding/,
    'duplicate compose bundle hash bindings must fail before signing'
  )
  assert.match(
    assetSteps,
    /sign-blob --yes \\\n\s+--bundle image-digests\.txt\.sigstore\.json/,
    'digest evidence sign-blob step missing'
  )
  assert.match(assetSteps, /install\.sh\.sigstore\.json/, 'installer bundle asset missing')
  assert.match(
    stablePublish.run,
    /gh release upload "\$TAG" install\.sh install\.sh\.sha256 install\.sh\.sigstore\.json ofctl ofctl\.sha256 ofctl\.sigstore\.json install install\.sha256 install\.sigstore\.json image-digests\.txt image-digests\.txt\.sigstore\.json upgrade-fixture\.json upgrade-fixture\.json\.sigstore\.json openflare-compose\.tar\.gz sboms\/\*\.spdx\.json sboms\/\*\.spdx\.json\.sigstore\.json sboms\/sboms\.manifest\.txt sboms\/sboms\.manifest\.txt\.sigstore\.json --clobber/,
    'stable upload must include both sigstore bundles alongside their evidence assets and SBOMs'
  )
  assert.match(rcPublish.run, /image-digests\.txt\.sigstore\.json/)
  assert.match(
    assetSteps,
    /required='install\.sh install\.sh\.sha256 install\.sh\.sigstore\.json ofctl ofctl\.sha256 ofctl\.sigstore\.json install install\.sha256 install\.sigstore\.json image-digests\.txt image-digests\.txt\.sigstore\.json upgrade-fixture\.json upgrade-fixture\.json\.sigstore\.json openflare-compose\.tar\.gz sboms\.manifest\.txt sboms\.manifest\.txt\.sigstore\.json'/,
    'post-upload asset assertion must require the sigstore bundle and SBOM manifest'
  )
  assert.match(assetSteps, /sboms\/\*\.spdx\.json/, 'SBOM signing loop missing')
  assert.match(
    assetSteps,
    /sboms\.manifest\.txt\.sigstore\.json/,
    'SBOM manifest signature missing'
  )
  assert.match(
    assetSteps,
    /dist\/release-assets\/sboms\/sboms\.manifest\.txt/,
    'SBOM asset assertion loop missing'
  )

  const assetAssertion = assets.steps.find(
    (step) => step.name === 'Assert the asset contract is published'
  )
  const quickstartSmoke = assets.steps.find(
    (step) => step.name === 'Smoke the published quickstart contract'
  )
  assert.ok(assetAssertion, 'post-upload asset contract assertion missing')
  assert.ok(quickstartSmoke, 'post-publish quickstart smoke step missing')
  assert.equal(quickstartSmoke.if, "steps.gate.outputs.digests == 'true'")
  assert.match(
    quickstartSmoke.run,
    /scripts\/release\/smoke-published-release\.mjs/,
    'quickstart smoke must execute the published-release verifier'
  )
  for (const requiredArg of [
    '--tag "$TAG"',
    '--commit "$RELEASE_SHA"',
    '--checkout .',
    '--cosign /tmp/cosign',
  ]) {
    assert.ok(
      quickstartSmoke.run.includes(requiredArg),
      `quickstart smoke is missing ${requiredArg}`
    )
  }
  assert.ok(
    assets.steps.indexOf(assetAssertion) < assets.steps.indexOf(quickstartSmoke),
    'the quickstart smoke must run after the post-upload asset assertion'
  )

  // image verification behavior is preserved: the build still refuses
  // mutable-tag digest re-resolution. In the matrix layout each parallel leg
  // records its own digest evidence as an artifact, and the digests job
  // assembles the thirteen-image record in canonical order.
  const imageSteps = doc.jobs.images.steps.map((step) => step.run ?? '').join('\n')
  assert.match(imageSteps, /metadata-file/, 'buildx metadata capture regressed')
  assert.match(imageSteps, /release-digests\//, 'per-leg digest recording missing')
  // the matrix builds images as openflare-${{ matrix.leg }} — coverage of
  // every train member is asserted through the legs list below, not literals
  assert.match(
    imageSteps,
    /openflare-\$\{\{ matrix\.leg \}\}/,
    'matrix-interpolated image naming missing'
  )
  assert.match(
    imageSteps,
    /OPENFLARE_CLI_COMMIT/,
    'image builds must receive the exact pinned CLI commit'
  )
  // parallel legs fan out: one leg per image family instead of a serial chain
  const legs = (doc.jobs.images.strategy?.matrix?.include ?? []).map((l) => l.leg)
  for (const required of [
    'cells',
    'plane',
    'console',
    'updater',
    'git-builder',
    'git-runner',
    'cell-router',
    'backup-runner',
    'build-runner',
  ]) {
    assert.ok(legs.includes(required), `matrix leg ${required} missing`)
  }
  assert.equal(
    doc.jobs.images.strategy['fail-fast'],
    false,
    'legs must be independent — one flaky leg must not cancel the rest'
  )
  // registry-backed layer cache on every leg, mode=max so the rust dependency
  // compile survives across releases
  assert.match(imageSteps, /cache-from "type=registry/, 'buildx registry cache import missing')
  assert.match(imageSteps, /cache-to "type=registry/, 'buildx registry cache export missing')
  assert.match(imageSteps, /mode=max/, 'cache export must include intermediate layers')
  assert.doesNotMatch(
    imageSteps,
    /--cache-to "type=registry[^"]*latest/,
    'cache refs must be scoped per leg, never latest'
  )

  const prepareSteps = doc.jobs.prepare.steps.map((step) => step.run ?? '').join('\n')
  assert.match(
    prepareSteps,
    /resolve-openflare-cli-pin\.mjs --require-fetchable/,
    'exact CLI pin gate missing'
  )

  const digestSteps = doc.jobs.digests.steps.map((step) => step.run ?? '').join('\n')
  assert.match(
    digestSteps,
    /expected 13 recorded image digests/,
    'digest count must cover the thirteen-image train'
  )
  // image signing is defense-in-depth per pushed digest
  assert.match(imageSteps, /cosign sign --yes/, 'per-image keyless signing missing')
  assert.equal(
    doc.jobs.images.permissions?.['id-token'],
    'write',
    'image signing requires the OIDC token permission on the images job'
  )
  // BuildKit provenance/SBOM attestations plus standalone SPDX files.
  assert.match(imageSteps, /--provenance=mode=max/, 'image provenance attestation missing')
  assert.match(imageSteps, /--sbom=true/, 'image SBOM attestation missing')
  assert.match(imageSteps, /syft "\$reference"/, 'SPDX SBOM generation missing')
  assert.match(
    JSON.stringify(doc.jobs.images),
    /sboms-\$\{\{ matrix\.leg \}\}/,
    'per-leg SBOM artifact upload missing'
  )
  const buildImages = readFileSync(join(root, 'scripts', 'of-build-images.sh'), 'utf8')
  assert.match(
    buildImages,
    /--provenance=mode=max --sbom=true/,
    'cell bake invocation must attach provenance and SBOM attestations'
  )
  assert.equal(
    assets.permissions?.['attestations'],
    'write',
    'build provenance requires the attestations permission on the release-assets job'
  )
  assert.match(
    JSON.stringify(assets.steps),
    /actions\/attest-build-provenance@[0-9a-f]{40}/,
    'release evidence must carry a GitHub build-provenance attestation'
  )

  // Scorecard is part of the repository supply-chain evidence, with pinned
  // actions and the permissions the publish path needs.
  const scorecard = parseYaml(
    readFileSync(join(root, '.github', 'workflows', 'scorecard.yml'), 'utf8')
  )
  assert.ok(scorecard.jobs?.analysis, 'scorecard analysis job missing')
  assert.equal(scorecard.jobs.analysis.permissions?.['security-events'], 'write')
  const scorecardSteps = scorecard.jobs.analysis.steps.map((step) => step.uses ?? '').join('\n')
  assert.match(scorecardSteps, /ossf\/scorecard-action@[0-9a-f]{40}/)
  assert.match(scorecardSteps, /github\/codeql-action\/upload-sarif@[0-9a-f]{40}/)
  // the digest record carries the signed commit binding anti-clobber line
  assert.match(digestSteps, /# commit: \$\{RELEASE_SHA\}/, 'signed commit binding line missing')
  assert.equal(
    doc.jobs.digests.needs.includes('images'),
    true,
    'digest assembly must wait for every image leg'
  )
  assert.doesNotMatch(
    imageSteps + prepareSteps + digestSteps,
    /latest/,
    'workflow must not use a latest CLI/image fallback'
  )
})

test('release workflow binds installer asset hashes into image-digests.txt before signing', () => {
  const doc = parseYaml(
    readFileSync(join(root, '.github', 'workflows', 'release-images.yml'), 'utf8')
  )
  const assets = doc.jobs['release-assets']
  const steps = assets.steps
  const bindStep = steps.find((step) =>
    (step.run ?? '').includes('scripts/release/bind-installer-assets.mjs')
  )
  assert.ok(bindStep, 'installer asset hash binding step missing')
  assert.equal(bindStep.if, "steps.gate.outputs.stable == 'true'")
  assert.match(bindStep.run, /--assets dist\/release-assets/)
  assert.match(bindStep.run, /--digests dist\/release-assets\/image-digests\.txt/)

  const assetSteps = steps.map((step) => step.run ?? '').join('\n')
  const packageAt = assetSteps.indexOf('scripts/release/package-installer.mjs')
  const bindAt = assetSteps.indexOf('scripts/release/bind-installer-assets.mjs')
  const signAt = assetSteps.indexOf(
    'sign-blob --yes \\\n  --bundle image-digests.txt.sigstore.json'
  )
  assert.ok(
    packageAt !== -1 && packageAt < bindAt && bindAt < signAt,
    'installer asset hashes must be bound after packaging and before the digest record is signed'
  )

  const dir = mkdtempSync(join(tmpdir(), 'openflare-bind-assets-'))
  try {
    const assetDir = join(dir, 'assets')
    mkdirSync(assetDir)
    const assetTexts = {
      ofctl: '#!/bin/sh\necho ofctl\n',
      install: '#!/bin/sh\n',
      'install.sh': '#!/usr/bin/env bash\n',
    }
    for (const [name, content] of Object.entries(assetTexts)) {
      writeFileSync(join(assetDir, name), content)
    }
    const digestsFile = join(assetDir, 'image-digests.txt')
    const initial = `# tag: ${FIXTURE_TAG}\n`
    writeFileSync(digestsFile, initial)
    appendInstallerAssetBindings({ assetDir, digestsFile })
    const record = readFileSync(digestsFile, 'utf8')
    assert.ok(record.startsWith(initial))
    assert.match(
      record,
      new RegExp(`^# ofctl-sha256: ${sha256Hex(assetTexts.ofctl)}$`, 'm'),
      'image-digests.txt must contain the ofctl sha256 entry'
    )
    assert.match(record, new RegExp(`^# install-sha256: ${sha256Hex(assetTexts.install)}$`, 'm'))
    assert.match(
      record,
      new RegExp(`^# install-sh-sha256: ${sha256Hex(assetTexts['install.sh'])}$`, 'm')
    )
    assert.throws(
      () => appendInstallerAssetBindings({ assetDir, digestsFile }),
      /already carries a ofctl sha256 binding/
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('release publication is blocked by release-quality checks and green main CI', () => {
  const security = parseYaml(
    readFileSync(join(root, '.github', 'workflows', 'release-security.yml'), 'utf8')
  )
  const quality = security.jobs.quality
  assert.ok(quality, 'release security workflow must include the quality gate')
  const qualitySteps = quality.steps.map((step) => step.run ?? '').join('\n')
  for (const command of [
    'pnpm lint',
    'pnpm format:check',
    'pnpm check:version',
    'pnpm run typecheck',
    'pnpm run check:package',
    'pnpm run check:sanitized',
  ]) {
    assert.ok(qualitySteps.includes(command), `release quality gate is missing ${command}`)
  }
  const installer = security.jobs.installer
  assert.ok(installer, 'release security workflow must run the installer harness')
  const shards = installer.strategy?.matrix?.shard ?? []
  const harness = installer.steps.find(
    (step) => step.run === 'bash scripts/install/test/run-tests.sh'
  )
  assert.ok(harness, 'release installer gate must run scripts/install/test/run-tests.sh')
  const shardSpec = harness.env?.INSTALLER_TEST_SHARD
  assert.equal(shardSpec, `\${{ matrix.shard }}/${shards.length}`)
  assert.deepEqual(
    shards,
    Array.from({ length: shards.length }, (_, i) => i + 1),
    'every installer shard must run before a release publishes'
  )
  assert.notEqual(installer['continue-on-error'], true)
  assert.equal(installer.if, undefined, 'the release installer gate must not be skippable')

  const images = parseYaml(
    readFileSync(join(root, '.github', 'workflows', 'release-images.yml'), 'utf8')
  )
  assert.equal(images.jobs.security.uses, './.github/workflows/release-security.yml')
  assert.deepEqual(
    [...images.jobs.prepare.needs].sort(),
    ['release-authorization', 'security'],
    'release coordinate resolution must wait for authorization and quality/security'
  )
  assert.equal(
    images.jobs.security.with?.source_sha,
    '${{ needs.release-authorization.outputs.release_sha }}',
    'the security gate must run against the validated release commit'
  )

  const cutRelease = readFileSync(join(root, 'scripts', 'cut-release.mjs'), 'utf8')
  assert.match(
    cutRelease,
    /'workflow', 'run', 'release-images\.yml', '--ref', 'main', '-f', `tag=\$\{tag\}`/,
    'cut-release must dispatch the image release from main with the tag input (a tag push alone publishes nothing)'
  )
  assert.match(cutRelease, /--workflow[\s\S]*ci\.yml/, 'cut-release must query the CI workflow')
  assert.match(
    cutRelease,
    /completed successful CI push run/,
    'cut-release must refuse to tag before the exact main commit is CI-green'
  )
  assert.match(
    cutRelease,
    /for \(const image of COMPOSE_RELEASE_TRAIN_IMAGE_NAMES\)/,
    'cut-release verification must loop over the complete compose release train, not only the updater runtime inventory'
  )
})

test('ci still runs the script test suite that includes this file', () => {
  const ci = readFileSync(join(root, '.github', 'workflows', 'ci.yml'), 'utf8')
  assert.match(ci, /node --test scripts\/test\/\*\.test\.mjs/)
})
