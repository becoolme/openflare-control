#!/usr/bin/env node
// Package the self-contained installer release assets for a stable tag.
//
//   node scripts/release/package-installer.mjs --tag vX.Y.Z [--out DIR]
//       [--installer-root DIR] [--git-ref REF] [--repo-root DIR]
//
// Reads scripts/install.sh plus the module order its loader declares,
// embeds every scripts/install/lib module verbatim, substitutes the exact
// release tag into OPENFLARE_INSTALLER_RELEASE_TAG and writes:
//
//   <out>/install.sh           self-contained, mode 0755
//   <out>/install.sh.sha256    `<sha256>  install.sh` (sha256sum -c format)
//
// The build is deterministic: same inputs produce the same bytes. Installer
// code is never executed — the only validation run is `bash -n`, which
// parses without running. `--git-ref` reads the installer sources from git
// blobs (`git show <ref>:scripts/install.sh`, …) instead of the working
// tree, so verification compares the exact tagged content regardless of
// local working-tree state.
import { readFileSync, writeFileSync, mkdirSync, chmodSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  assertStableReleaseTag,
  parseEntrypoint,
  buildInstallerBundle,
  validateBundleStatics,
  bashSyntaxCheck,
  sha256Hex,
  formatSha256Asset,
  extractEmbeddedReleaseTag,
  InstallerReleaseError,
} from './lib/installer-release.mjs'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

const fail = (message) => {
  console.error(`package-installer: FAIL — ${message}`)
  process.exit(1)
}

function parseArgs(argv) {
  const options = { out: null, tag: null, installerRoot: null, gitRef: null, repoRoot }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const value = () => {
      i++
      if (i >= argv.length) fail(`${arg} requires a value`)
      return argv[i]
    }
    switch (true) {
      case arg === '--tag':
        options.tag = value()
        break
      case arg.startsWith('--tag='):
        options.tag = arg.slice('--tag='.length)
        break
      case arg === '--out':
        options.out = value()
        break
      case arg.startsWith('--out='):
        options.out = arg.slice('--out='.length)
        break
      case arg === '--installer-root':
        options.installerRoot = value()
        break
      case arg.startsWith('--installer-root='):
        options.installerRoot = arg.slice('--installer-root='.length)
        break
      case arg === '--git-ref':
        options.gitRef = value()
        break
      case arg.startsWith('--git-ref='):
        options.gitRef = arg.slice('--git-ref='.length)
        break
      case arg === '--repo-root':
        options.repoRoot = value()
        break
      case arg.startsWith('--repo-root='):
        options.repoRoot = arg.slice('--repo-root='.length)
        break
      default:
        fail(`unknown argument: ${arg}`)
    }
  }
  return options
}

// Read one installer source file, either from the working tree below
// installerRoot or from git blobs at gitRef inside repoRoot.
export function readInstallerSources({ installerRoot, gitRef = null, repoRoot: root = repoRoot }) {
  const entrypointPath = join(installerRoot, 'install.sh')
  let entrypointSource
  if (gitRef) {
    const show = (repoPath) =>
      execFileSync('git', ['-C', root, 'show', `${gitRef}:${repoPath}`], {
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
      })
    try {
      entrypointSource = show('scripts/install.sh')
    } catch {
      fail(`git show ${gitRef}:scripts/install.sh failed — is the ref available locally?`)
    }
  } else {
    entrypointSource = readFileSync(entrypointPath, 'utf8')
  }

  const { moduleNames } = parseEntrypoint(entrypointSource)
  const moduleSources = {}
  for (const name of moduleNames) {
    if (gitRef) {
      try {
        moduleSources[name] = execFileSync(
          'git',
          ['-C', root, 'show', `${gitRef}:scripts/install/lib/${name}.sh`],
          { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }
        )
      } catch {
        fail(`git show ${gitRef}:scripts/install/lib/${name}.sh failed`)
      }
    } else {
      moduleSources[name] = readFileSync(
        join(installerRoot, 'install', 'lib', `${name}.sh`),
        'utf8'
      )
    }
  }
  return { entrypointSource, moduleSources, moduleNames }
}

// Full packaging pipeline. Returns the bundle, its sha256 and the output
// paths. Writes nothing when outDir is null (validation-only callers).
export function packageInstaller({
  tag,
  outDir = null,
  installerRoot = null,
  gitRef = null,
  repoRoot: root = repoRoot,
}) {
  assertStableReleaseTag(tag)
  const { entrypointSource, moduleSources, moduleNames } = readInstallerSources({
    installerRoot: installerRoot ?? join(root, 'scripts'),
    gitRef,
    repoRoot: root,
  })
  const bundle = buildInstallerBundle({ entrypointSource, moduleSources, tag })
  validateBundleStatics(bundle, tag)
  bashSyntaxCheck(bundle)
  if (extractEmbeddedReleaseTag(bundle) !== tag) {
    throw new InstallerReleaseError(
      'E_BUNDLE',
      'embedded tag mismatch after packaging — this is a bug'
    )
  }
  const sha256 = sha256Hex(bundle)

  const result = {
    bundle,
    sha256,
    moduleCount: moduleNames.length,
    assetPath: null,
    sha256AssetPath: null,
  }
  if (outDir) {
    mkdirSync(outDir, { recursive: true })
    const assetPath = join(outDir, 'install.sh')
    const sha256AssetPath = join(outDir, 'install.sh.sha256')
    writeFileSync(assetPath, bundle)
    chmodSync(assetPath, 0o755)
    writeFileSync(sha256AssetPath, formatSha256Asset(sha256))
    result.assetPath = assetPath
    result.sha256AssetPath = sha256AssetPath
  }
  return result
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  try {
    const options = parseArgs(process.argv.slice(2))
    if (!options.tag) {
      fail(
        'usage: node scripts/release/package-installer.mjs --tag vX.Y.Z [--out DIR] [--git-ref REF]'
      )
    }
    if (options.gitRef && options.installerRoot) {
      fail('--git-ref reads canonical repo paths and cannot be combined with --installer-root')
    }
    const outDir = options.out ?? join(repoRoot, 'dist', 'installer')
    const installerRoot = options.installerRoot ?? join(repoRoot, 'scripts')
    const result = packageInstaller({
      tag: options.tag,
      outDir,
      installerRoot,
      gitRef: options.gitRef,
      repoRoot: resolve(options.repoRoot),
    })
    const source = options.gitRef ? `git ref ${options.gitRef}` : 'working tree'
    console.log(
      `package-installer: ok — bundled ${result.moduleCount} modules from ${source} for ${options.tag}`
    )
    console.log(`INSTALLER_ASSET=${result.assetPath}`)
    console.log(`INSTALLER_SHA256_ASSET=${result.sha256AssetPath}`)
    console.log(`INSTALLER_SHA256=${result.sha256}`)
  } catch (error) {
    if (error instanceof InstallerReleaseError) fail(error.message)
    throw error
  }
}
