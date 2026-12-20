// Installer release packaging and verification primitives.
//
// Contract (docs/one-click-installation.zh-CN.md §11.1/§17): every stable
// release publishes a self-contained `install.sh` plus `install.sh.sha256`.
// `scripts/install.sh` in the repository is only an entrypoint — it resolves
// and sources scripts/install/lib/*.sh at runtime, which a curl-downloaded
// single file cannot do. The bundle built here embeds every module verbatim
// so the published asset is one self-contained bash script, with
// OPENFLARE_INSTALLER_RELEASE_TAG set to exactly the release tag.
//
// Honesty boundaries, deliberately enforced here:
//   - bundling is pure text assembly: installer code is never executed;
//   - the only execution is `bash -n`, which parses without running;
//   - sha256 is a transport/TOFU check (corruption, asset mismatch), never
//     a supply-chain signature;
//   - if scripts/install.sh stops matching the structural shape this parser
//     understands, packaging fails loudly instead of guessing.

import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'

export class InstallerReleaseError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

const fail = (code, message) => {
  throw new InstallerReleaseError(code, message)
}

// Same strictness as the updater's release train: vMAJOR.MINOR.PATCH, no
// prerelease/build suffix, no leading zeroes. Because the tag is embedded
// into a single-quoted shell assignment, this strict shape is also what makes
// the substitution injection-proof by construction.
const STABLE_TAG_RE = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/

export function isStableReleaseTag(tag) {
  return typeof tag === 'string' && STABLE_TAG_RE.test(tag)
}

export function assertStableReleaseTag(tag) {
  if (!isStableReleaseTag(tag)) {
    fail(
      'E_TAG',
      `${JSON.stringify(tag)} is not a strict stable release tag (vX.Y.Z, no prerelease/build, no leading zeroes)`
    )
  }
  return tag
}

// --------------------------------------------------------------------------
// Entrypoint structural parsing
// --------------------------------------------------------------------------

const DEV_MARKER_LINE = "OPENFLARE_INSTALLER_RELEASE_TAG='dev'"
const MACHINERY_START_LINE = 'installer_script_dir() {'
const FINALE_LINE = 'installer_main "$@"'
const OFCTL_FINALE_LINE = 'ofctl_main "$@"'
export { FINALE_LINE, OFCTL_FINALE_LINE }
const MODULE_LOOP_RE = /^for installer_module in ([a-z0-9_ ]+); do$/

// The loader machinery between the prelude and the finale is stripped from
// the bundle (a self-contained file must not resolve external modules). The
// bundler only strips what it can account for line by line: comments, blank
// lines, control-flow keywords, the known loader variables, the module
// sourcing loop and its package-error diagnostics. Anything else means
// scripts/install.sh grew behavior the bundle would silently lose — packaging
// must fail and this inventory must be reviewed, never widened blindly.
const LOADER_VARIABLES = new Set([
  'INSTALLER_SCRIPT_DIR',
  'INSTALLER_LIB_DIR',
  'source_path',
  'dir',
  'link',
  'installer_module_file',
])
const MACHINERY_LINE_RE = [
  /^installer_script_dir\(\) \{$/,
  /^}$/,
  /^local\s+[a-z_][a-z0-9_ ]*(=[^\s]*)?$/i,
  /^(if|elif|while|until) .+; (then|do)$/,
  /^(else|fi|done|do)$/,
  /^cd -- .+$/,
  /^printf 'error\[E_INSTALLER_PACKAGE\].*$/,
  /^exit 69$/,
  /^\. "\$installer_module_file"$/,
  /^unset installer_module installer_module_file$/,
  /^return [01]$/,
  /^\|\| return [01]$/,
]

function isMachineryLine(line) {
  const trimmed = line.trim()
  if (trimmed === '' || trimmed.startsWith('#')) return true
  if (MODULE_LOOP_RE.test(trimmed)) return true
  if (MACHINERY_LINE_RE.some((re) => re.test(trimmed))) return true
  // assignments to known loader variables, optionally with a || return guard
  const assign = trimmed.match(/^([A-Za-z_][A-Za-z0-9_]*)=.*/)
  if (assign && LOADER_VARIABLES.has(assign[1])) return true
  // lines that only continue a loader-variable assignment with a fallback,
  // e.g. `dir=$(cd ...) || return 1` is covered above; `|| return 1` alone
  // is covered by the regex list.
  return false
}

// Parse scripts/install.sh into { prelude, moduleNames, finale }.
//   prelude     — everything before the loader machinery, kept verbatim
//                 except the dev-marker substitution;
//   moduleNames — the sourcing order, extracted from the loader's own
//                 for-loop so packaging follows the entrypoint rather than
//                 duplicating the order;
//   finale      — the trailing `installer_main "$@"` invocation.
export function parseEntrypoint(source, { finale = FINALE_LINE } = {}) {
  if (typeof source !== 'string' || source.length === 0) {
    fail('E_ENTRYPOINT', 'install.sh entrypoint is empty')
  }
  if (source.includes('\r')) {
    fail('E_ENTRYPOINT', 'install.sh contains CR characters — the bundle must stay LF-only')
  }
  const lines = source.split('\n')

  const machineryStart = lines.indexOf(MACHINERY_START_LINE)
  if (machineryStart === -1) {
    fail(
      'E_ENTRYPOINT_SHAPE',
      `install.sh no longer contains the loader anchor ${JSON.stringify(MACHINERY_START_LINE)} — review the bundler contract`
    )
  }

  // The finale must be exactly the last non-empty line.
  let finaleIndex = -1
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].trim() !== '') {
      finaleIndex = i
      break
    }
  }
  if (finaleIndex === -1 || lines[finaleIndex] !== finale) {
    fail(
      'E_ENTRYPOINT_SHAPE',
      `install.sh must end with exactly ${JSON.stringify(finale)} as its last non-empty line`
    )
  }
  if (lines.indexOf(finale) !== finaleIndex) {
    fail('E_ENTRYPOINT_SHAPE', `${JSON.stringify(finale)} appears more than once in install.sh`)
  }

  const machineryLines = lines.slice(machineryStart, finaleIndex)
  const loopLine = machineryLines.find((line) => MODULE_LOOP_RE.test(line.trim()))
  if (!loopLine) {
    fail(
      'E_ENTRYPOINT_SHAPE',
      'install.sh loader no longer declares its module order in a `for installer_module in …` loop'
    )
  }
  const moduleNames = MODULE_LOOP_RE.exec(loopLine.trim())[1].split(/\s+/).filter(Boolean)
  if (moduleNames.length === 0 || moduleNames.some((name) => !/^[a-z][a-z0-9_]*$/.test(name))) {
    fail('E_ENTRYPOINT_SHAPE', `unexpected module list in install.sh loader: ${moduleNames}`)
  }

  const unrecognized = machineryLines.filter((line) => !isMachineryLine(line))
  if (unrecognized.length > 0) {
    fail(
      'E_ENTRYPOINT_SHAPE',
      'install.sh loader region contains line(s) the bundler cannot account for as module loading; ' +
        'the bundle would silently drop them. Review scripts/release/lib/installer-release.mjs:\n' +
        unrecognized.map((line) => `  ${line.trim()}`).join('\n')
    )
  }

  const prelude = lines.slice(0, machineryStart).join('\n')
  const devMarkerCount = prelude.split(DEV_MARKER_LINE).length - 1
  if (devMarkerCount !== 1) {
    fail(
      'E_ENTRYPOINT_SHAPE',
      `install.sh prelude must contain exactly one ${JSON.stringify(DEV_MARKER_LINE)} dev marker, found ${devMarkerCount}`
    )
  }

  return { prelude, moduleNames, finale }
}

// --------------------------------------------------------------------------
// Bundle assembly
// --------------------------------------------------------------------------

// Build the self-contained installer bundle. Pure text assembly — nothing
// here executes installer code. `moduleSources` maps module name → content
// for every name in the entrypoint's own sourcing order.
export function buildInstallerBundle({
  entrypointSource,
  moduleSources,
  tag,
  finale = FINALE_LINE,
}) {
  assertStableReleaseTag(tag)
  const { prelude, moduleNames } = parseEntrypoint(entrypointSource, { finale })

  for (const name of moduleNames) {
    const content = moduleSources?.[name]
    if (typeof content !== 'string' || content.length === 0) {
      fail('E_MODULE', `installer module is missing or empty: install/lib/${name}.sh`)
    }
    if (content.includes('\r')) {
      fail(
        'E_MODULE',
        `install/lib/${name}.sh contains CR characters — the bundle must stay LF-only`
      )
    }
    if (!content.endsWith('\n')) {
      fail('E_MODULE', `install/lib/${name}.sh must end with exactly one newline`)
    }
  }

  const taggedPrelude = prelude.replace(DEV_MARKER_LINE, `OPENFLARE_INSTALLER_RELEASE_TAG='${tag}'`)
  if (taggedPrelude === prelude) {
    fail('E_ENTRYPOINT_SHAPE', 'dev marker substitution did not apply — this is a bug')
  }

  const parts = [
    taggedPrelude,
    '\n# --------------------------------------------------------------------------',
    `# Self-contained installer bundle for OpenFlare ${tag}.`,
    "# Every install/lib module is embedded verbatim below in the entrypoint's",
    '# own sourcing order; this file never reads scripts/install/lib at runtime.',
    '# Regenerate with scripts/release/package-installer.mjs — do not edit.',
    '',
  ]
  for (const name of moduleNames) {
    parts.push(`# ---- begin bundled module: install/lib/${name}.sh ----`)
    parts.push(moduleSources[name].replace(/\n$/, ''))
    parts.push(`# ---- end bundled module: install/lib/${name}.sh ----`)
    parts.push('')
  }
  parts.push(finale)
  parts.push('')
  return parts.join('\n')
}

// Static invariants the bundle must satisfy. These complement (never
// replace) `bash -n` and behavioral smoke tests.
export function validateBundleStatics(bundle, tag, { finale = FINALE_LINE } = {}) {
  const problems = []
  const tagLine = `OPENFLARE_INSTALLER_RELEASE_TAG='${tag}'`
  const tagCount = bundle.split(tagLine).length - 1
  if (tagCount !== 1) problems.push(`expected exactly one ${tagLine}, found ${tagCount}`)
  if (bundle.includes(DEV_MARKER_LINE)) problems.push('dev marker survived packaging')
  for (const remnant of ['INSTALLER_LIB_DIR', 'installer_module_file', 'E_INSTALLER_PACKAGE']) {
    if (bundle.includes(remnant)) {
      problems.push(`loader machinery remnant survived stripping: ${remnant}`)
    }
  }
  if (!bundle.startsWith('#!/usr/bin/env bash\n')) problems.push('bundle lost the bash shebang')
  if (!bundle.endsWith(`${finale}\n`)) problems.push(`bundle lost the ${finale} finale`)
  if (problems.length > 0) {
    fail(
      'E_BUNDLE',
      `bundle invariant violation(s):\n${problems.map((p) => `  - ${p}`).join('\n')}`
    )
  }
  return true
}

// `bash -n` parses without executing — the strongest check we may run here,
// because executing the bundle is deliberately out of bounds for packaging.
export function bashSyntaxCheck(bundle, { spawnImpl = spawnSync } = {}) {
  // bash reads commands from stdin when no script argument is given; passing
  // /dev/stdin explicitly breaks on Linux runners where fd 0 cannot be
  // reopened through /proc (CI pipes), so keep the invocation minimal.
  const result = spawnImpl('bash', ['-n'], {
    input: bundle,
    encoding: 'utf8',
  })
  if (result.error) {
    fail('E_BASH', `unable to run bash -n: ${result.error.message}`)
  }
  if (result.status !== 0) {
    fail('E_BASH', `bash -n rejected the bundle:\n${result.stderr}`)
  }
  return true
}

export function extractEmbeddedReleaseTag(bundle) {
  const matches = [...bundle.matchAll(/^OPENFLARE_INSTALLER_RELEASE_TAG='([^']*)'$/gm)]
  if (matches.length !== 1) {
    fail(
      'E_BUNDLE',
      `expected exactly one embedded OPENFLARE_INSTALLER_RELEASE_TAG assignment, found ${matches.length}`
    )
  }
  return matches[0][1]
}

// --------------------------------------------------------------------------
// sha256 asset format — transport/TOFU verification only, never a
// supply-chain signature. The format is coreutils-compatible so users can
// verify with `sha256sum -c install.sh.sha256` in the download directory.
// --------------------------------------------------------------------------

export function sha256Hex(content) {
  return createHash('sha256').update(content).digest('hex')
}

export function formatSha256Asset(hash, filename = 'install.sh') {
  if (!/^[0-9a-f]{64}$/.test(hash)) fail('E_SHA256', `invalid sha256 hex: ${hash}`)
  return `${hash}  ${filename}\n`
}

export function parseSha256Asset(text) {
  const trimmed = typeof text === 'string' ? text.trim() : ''
  const match = /^([0-9a-f]{64}) [ *](\S+)$/.exec(trimmed)
  if (!match) {
    fail('E_SHA256', 'install.sh.sha256 is not in `<sha256>  install.sh` format')
  }
  return { hash: match[1], filename: match[2] }
}

// Verify a downloaded asset against its published sha256 asset. Pure — the
// caller supplies the bytes. `filename` is the exact asset name the checksum
// must list; a checksum that names another file is rejected rather than being
// used to verify whatever it points at.
export function verifyAssetSha256Pair({ asset, sha256Asset, filename }) {
  const errors = []

  let parsed = null
  try {
    parsed = parseSha256Asset(sha256Asset)
  } catch (error) {
    errors.push(error.message)
  }
  if (parsed && parsed.filename !== filename) {
    errors.push(`${filename}.sha256 references ${parsed.filename}, not ${filename}`)
  }

  const actualHash = sha256Hex(asset)
  if (parsed && parsed.hash !== actualHash) {
    errors.push(
      `published ${filename} does not match its published sha256 (asset ${parsed.hash}, actual ${actualHash})`
    )
  }

  return { ok: errors.length === 0, errors, sha256: actualHash }
}

// Verify a downloaded asset pair against the release contract. Pure — the
// caller supplies the bytes. Returns a report; throws InstallerReleaseError
// on hard misalignment. `expectedBundle` is the locally repackaged bundle
// when available: the build is deterministic, so any byte difference means
// the published asset is not what this tag produces.
export function verifyInstallerAssetPair({ installSh, sha256Asset, tag, expectedBundle = null }) {
  assertStableReleaseTag(tag)
  const warnings = []
  const pair = verifyAssetSha256Pair({
    asset: installSh,
    sha256Asset,
    filename: 'install.sh',
  })
  const errors = [...pair.errors]

  let embedded = null
  try {
    embedded = extractEmbeddedReleaseTag(installSh)
  } catch (error) {
    errors.push(error.message)
  }
  if (embedded && embedded !== tag) {
    errors.push(
      `installer embeds release tag ${embedded}, not ${tag} — installer/release misalignment`
    )
  }

  if (expectedBundle !== null) {
    if (expectedBundle === installSh) {
      // byte-identical reproduction from the release tag's own content
    } else {
      errors.push(
        'published install.sh is not byte-identical to a local repackaging of the same tag — ' +
          'either the deterministic build is broken or the asset was replaced after publication'
      )
    }
  } else {
    warnings.push('no local repackaging supplied — byte reproducibility not verified')
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    sha256: pair.sha256,
    embeddedTag: embedded,
  }
}

// --------------------------------------------------------------------------
// GitHub release asset retrieval — plain downloads, no API rate-limit
// surface. fetchImpl is injectable so tests never touch the network.
// --------------------------------------------------------------------------

export function releaseAssetUrl({ owner, repo, tag, asset }) {
  return `https://github.com/${owner}/${repo}/releases/download/${tag}/${asset}`
}

export function parseGitHubRemote(remoteUrl) {
  const url = String(remoteUrl ?? '').trim()
  const ssh = /^git@github\.com:([^/]+)\/([^/]+?)(?:\.git)?$/.exec(url)
  if (ssh) return { owner: ssh[1], repo: ssh[2] }
  const https = /^https:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?$/.exec(url)
  if (https) return { owner: https[1], repo: https[2] }
  return null
}

export const RELEASE_ASSET_DOWNLOAD_TIMEOUT_MS = 120_000
export const RELEASE_ASSET_MAX_BYTES = 8 * 1024 * 1024

function downloadError(asset, message) {
  return new InstallerReleaseError('E_DOWNLOAD', `${asset}: ${message}`)
}

async function discardResponseBody(response) {
  await response?.body?.cancel?.().catch(() => {})
}

async function readBoundedAssetBytes(response, asset, maxBytes) {
  const declared = Number(response.headers?.get?.('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) {
    await discardResponseBody(response)
    throw downloadError(
      asset,
      `response declares ${declared} bytes, exceeding the ${maxBytes} byte release asset limit`
    )
  }
  if (!response.body || typeof response.body.getReader !== 'function') {
    throw downloadError(asset, 'response body is not readable as a byte stream')
  }

  const reader = response.body.getReader()
  const chunks = []
  let total = 0
  let tooLarge = false
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        tooLarge = true
        await reader.cancel().catch(() => {})
        break
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  if (tooLarge) {
    throw downloadError(asset, `response exceeded the ${maxBytes} byte release asset limit`)
  }
  return Buffer.concat(chunks)
}

export async function downloadAsset({ owner, repo, tag, asset, fetchImpl, timeoutMs, maxBytes }) {
  const url = releaseAssetUrl({ owner, repo, tag, asset })
  let response
  try {
    response = await fetchImpl(url, {
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    throw downloadError(
      asset,
      `download failed from ${url}: ${error instanceof Error ? error.message : String(error)}`
    )
  }
  if (response?.status === 404) {
    await discardResponseBody(response)
    return { missing: true, url }
  }
  if (!response?.ok) {
    await discardResponseBody(response)
    throw new InstallerReleaseError(
      'E_DOWNLOAD',
      `${asset}: unexpected HTTP ${response?.status ?? 'no response'} from ${url}`
    )
  }

  let bytes
  try {
    bytes = await readBoundedAssetBytes(response, asset, maxBytes)
  } catch (error) {
    if (error instanceof InstallerReleaseError) throw error
    throw downloadError(
      asset,
      `unable to read response from ${url}: ${error instanceof Error ? error.message : String(error)}`
    )
  }
  return { missing: false, url, text: bytes.toString('utf8'), bytes }
}

// Verify the installer asset contract of a published GitHub release.
// Hard failures: missing install.sh / install.sh.sha256 / sigstore bundles,
// sha256 mismatch, embedded-tag mismatch, byte-reproducibility mismatch.
// The sigstore bundle assets are mandatory supply-chain evidence: since the
// v2 evidence gate the installer and updater refuse releases whose evidence
// is unsigned, so a release missing its bundles is a broken release.
export async function verifyReleaseInstallerAssets({
  owner,
  repo,
  tag,
  fetchImpl = fetch,
  expectedBundle = null,
  downloadTimeoutMs = RELEASE_ASSET_DOWNLOAD_TIMEOUT_MS,
  maxAssetBytes = RELEASE_ASSET_MAX_BYTES,
}) {
  assertStableReleaseTag(tag)
  if (!Number.isSafeInteger(downloadTimeoutMs) || downloadTimeoutMs < 1) {
    fail('E_DOWNLOAD', 'release asset download timeout must be a positive integer')
  }
  if (!Number.isSafeInteger(maxAssetBytes) || maxAssetBytes < 1) {
    fail('E_DOWNLOAD', 'release asset byte limit must be a positive integer')
  }
  const errors = []
  const warnings = []
  const download = (asset) =>
    downloadAsset({
      owner,
      repo,
      tag,
      asset,
      fetchImpl,
      timeoutMs: downloadTimeoutMs,
      maxBytes: maxAssetBytes,
    })

  const installSh = await download('install.sh')
  const sha256Asset = await download('install.sh.sha256')
  const installShBundle = await download('install.sh.sigstore.json')
  const digestsBundle = await download('image-digests.txt.sigstore.json')
  const composeArchive = await download('openflare-compose.tar.gz')
  for (const result of [installSh, sha256Asset, installShBundle, digestsBundle, composeArchive]) {
    if (result.missing) {
      errors.push(
        `release ${tag} is missing ${result.url.split('/').pop()} — the installer asset contract is not published`
      )
    }
  }
  // Bundle shape: both sigstore bundles must parse as bundle-json with the
  // sigstore media type. Cryptographic verification happens in the installer
  // and updater at install/update time; here the release-side contract check
  // proves the assets exist and are well-formed before the release ships.
  /** @type {Array<[string, Awaited<ReturnType<typeof download>>]>} */
  const sigstoreBundles = [
    ['install.sh.sigstore.json', installShBundle],
    ['image-digests.txt.sigstore.json', digestsBundle],
  ]
  for (const [name, result] of sigstoreBundles) {
    if (result.missing) continue
    try {
      const parsed = JSON.parse(result.text)
      if (parsed?.mediaType !== 'application/vnd.dev.sigstore.bundle.v0.3+json') {
        errors.push(`${name} has unexpected media type ${parsed?.mediaType ?? '<none>'}`)
      }
    } catch {
      errors.push(`${name} is not parseable JSON`)
    }
  }

  if (!composeArchive.missing && composeArchive.text.length === 0) {
    errors.push('openflare-compose.tar.gz is empty')
  }

  let pairReport = null
  if (!installSh.missing && !sha256Asset.missing) {
    pairReport = verifyInstallerAssetPair({
      installSh: installSh.text,
      sha256Asset: sha256Asset.text,
      tag,
      expectedBundle,
    })
    errors.push(...pairReport.errors)
    warnings.push(...pairReport.warnings)
  }

  // The bootstrap and the operator CLI are first-class release assets too:
  // `install` downloads and runs `ofctl`, and both must match their published
  // checksums before users rely on them. Verify each extra pair with the same
  // filename-anchored rule as install.sh.
  const assetResults = { 'install.sh': installSh }
  for (const assetName of ['ofctl', 'install']) {
    const asset = await download(assetName)
    assetResults[assetName] = asset
    const checksum = await download(`${assetName}.sha256`)
    for (const result of [asset, checksum]) {
      if (result.missing) {
        errors.push(
          `release ${tag} is missing ${result.url.split('/').pop()} — the installer asset contract is not published`
        )
      }
    }
    if (!asset.missing && !checksum.missing) {
      const extraReport = verifyAssetSha256Pair({
        asset: asset.text,
        sha256Asset: checksum.text,
        filename: assetName,
      })
      errors.push(...extraReport.errors)
    }
  }

  const digests = await download('image-digests.txt')
  let digestCount = 0
  if (digests.missing) {
    errors.push('release carries no image-digests.txt — build-time digests were not recorded')
  } else {
    digestCount = digests.text.split('\n').filter((line) => line.includes('@sha256:')).length
    if (digestCount === 0) {
      errors.push('image-digests.txt records no image digests')
    } else if (digestCount !== 13) {
      errors.push(
        `image-digests.txt records ${digestCount} image digests — expected the complete thirteen-image release train`
      )
    }
    // Shape validation: every digest line must carry a full sha256 hex digest.
    // A truncated or malformed record must fail verification rather than pass
    // as informational noise.
    const malformed = digests.text
      .split('\n')
      .filter((line) => line.includes('@sha256:'))
      .filter((line) => !/@sha256:[0-9a-f]{64}(\s|$)/.test(line))
    if (malformed.length > 0) {
      errors.push(
        `image-digests.txt has ${malformed.length} malformed digest line(s) — expected sha256:<64 lowercase hex>`
      )
    }
    // The signed commit binding is part of the evidence contract: exactly one
    // well-formed `# commit: <40 hex>` line ties the record to the release
    // commit so a moved tag cannot pair genuine evidence with different
    // checkout content.
    const bindings = digests.text.split('\n').filter((line) => line.startsWith('# commit: '))
    if (bindings.length !== 1) {
      errors.push(
        `image-digests.txt carries ${bindings.length} commit binding lines — exactly one is required`
      )
    } else if (!/^# commit: [0-9a-f]{40}$/.test(bindings[0])) {
      errors.push(`image-digests.txt commit binding is malformed: ${bindings[0]}`)
    }
    // The direct-compose tarball carries no signature of its own. Its exact
    // bytes are pinned by this signed digest record, which keeps the
    // quickstart on the same authentication artifact as the installer and
    // updater. Exactly one well-formed binding is required; when the archive
    // is present, verify the uploaded bytes bit-for-bit.
    const composeBindings = digests.text
      .split('\n')
      .filter((line) => line.startsWith('# compose-sha256: '))
    if (composeBindings.length !== 1) {
      errors.push(
        `image-digests.txt carries ${composeBindings.length} compose bundle hash lines — exactly one is required`
      )
    } else if (!/^# compose-sha256: [0-9a-f]{64}$/.test(composeBindings[0])) {
      errors.push(`image-digests.txt compose bundle hash is malformed: ${composeBindings[0]}`)
    } else if (!composeArchive.missing) {
      const expectedComposeSha256 = composeBindings[0].slice('# compose-sha256: '.length)
      const actualComposeSha256 = createHash('sha256')
        .update(composeArchive.bytes ?? Buffer.from(composeArchive.text, 'utf8'))
        .digest('hex')
      if (actualComposeSha256 !== expectedComposeSha256) {
        errors.push(
          `openflare-compose.tar.gz sha256 mismatch — image-digests.txt pins ${expectedComposeSha256.slice(0, 12)}… but the asset hashes to ${actualComposeSha256.slice(0, 12)}…`
        )
      }
    }
    // Stable installer assets are bound into the same signed digest record so
    // clients that only authenticate that record can still prove which exact
    // ofctl/install/install.sh bytes belong to this tag.
    for (const [bindingName, assetName] of [
      ['ofctl', 'ofctl'],
      ['install', 'install'],
      ['install-sh', 'install.sh'],
    ]) {
      const bindingLines = digests.text
        .split('\n')
        .filter((line) => line.startsWith(`# ${bindingName}-sha256: `))
      if (bindingLines.length !== 1) {
        errors.push(
          `image-digests.txt carries ${bindingLines.length} ${bindingName} sha256 bindings — exactly one is required`
        )
        continue
      }
      if (!new RegExp(`^# ${bindingName}-sha256: [0-9a-f]{64}$`).test(bindingLines[0])) {
        errors.push(
          `image-digests.txt ${bindingName} sha256 binding is malformed: ${bindingLines[0]}`
        )
        continue
      }
      const asset = assetResults[assetName]
      if (asset?.missing) continue
      const expectedSha256 = bindingLines[0].slice(`# ${bindingName}-sha256: `.length)
      const actualSha256 = createHash('sha256')
        .update(asset.bytes ?? Buffer.from(asset.text, 'utf8'))
        .digest('hex')
      if (actualSha256 !== expectedSha256) {
        errors.push(
          `${assetName} sha256 mismatch — image-digests.txt pins ${expectedSha256.slice(0, 12)}… but the asset hashes to ${actualSha256.slice(0, 12)}…`
        )
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    sha256: pairReport?.sha256 ?? null,
    digestCount,
  }
}
