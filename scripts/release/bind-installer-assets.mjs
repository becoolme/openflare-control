#!/usr/bin/env node
// Bind the stable installer release assets to the signed digest record.
//
// The release signs image-digests.txt after this step runs, so the sha256 of
// each self-contained asset is authenticated by the same release-evidence
// bundle as the image digests. The updater's host CLI refresh consumes the
// ofctl binding to prove the replacement binary was built for the target tag
// instead of accepting any older release signed by the shared workflow
// identity.
//
//   node scripts/release/bind-installer-assets.mjs \
//     --assets dist/release-assets --digests dist/release-assets/image-digests.txt

import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const INSTALLER_ASSET_BINDINGS = Object.freeze([
  { asset: 'ofctl', binding: 'ofctl' },
  { asset: 'install', binding: 'install' },
  { asset: 'install.sh', binding: 'install-sh' },
])

function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

export function installerAssetBindingLines(assetDir) {
  const lines = []
  for (const { asset, binding } of INSTALLER_ASSET_BINDINGS) {
    const bytes = readFileSync(join(assetDir, asset))
    if (bytes.length === 0) {
      throw new Error(`installer asset ${asset} is empty; refusing to bind it`)
    }
    lines.push(`# ${binding}-sha256: ${sha256Hex(bytes)}`)
  }
  return lines
}

export function appendInstallerAssetBindings({ assetDir, digestsFile }) {
  const text = readFileSync(digestsFile, 'utf8')
  const existing = text.split(/\r?\n/)
  for (const { binding } of INSTALLER_ASSET_BINDINGS) {
    if (existing.some((line) => line.startsWith(`# ${binding}-sha256:`))) {
      throw new Error(`digest record already carries a ${binding} sha256 binding: ${digestsFile}`)
    }
  }
  const lines = installerAssetBindingLines(assetDir)
  const prefix = text.length === 0 || text.endsWith('\n') ? text : `${text}\n`
  writeFileSync(digestsFile, `${prefix}${lines.join('\n')}\n`)
  return lines
}

function parseArgs(argv) {
  const options = { assetDir: null, digestsFile: null }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const value = () => {
      i += 1
      if (i >= argv.length) throw new Error(`${arg} requires a value`)
      return argv[i]
    }
    if (arg === '--assets') options.assetDir = value()
    else if (arg.startsWith('--assets=')) options.assetDir = arg.slice('--assets='.length)
    else if (arg === '--digests') options.digestsFile = value()
    else if (arg.startsWith('--digests=')) options.digestsFile = arg.slice('--digests='.length)
    else throw new Error(`unknown argument: ${arg}`)
  }
  if (!options.assetDir) throw new Error('--assets requires a directory')
  if (!options.digestsFile) throw new Error('--digests requires a digest record path')
  return options
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  try {
    const lines = appendInstallerAssetBindings(parseArgs(process.argv.slice(2)))
    for (const line of lines) console.log(line)
  } catch (error) {
    console.error(`bind-installer-assets: FAIL — ${error instanceof Error ? error.message : error}`)
    process.exit(1)
  }
}
