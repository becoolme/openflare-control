#!/usr/bin/env node
/**
 * Guard: the repository is public. No private topology, credentials or
 * product-brand references may leak into `deploy/`, and no internal-only
 * working references or verification host names may appear anywhere in the
 * public tree.
 *
 * Allowed on purpose: the k3s default pod/service CIDRs (10.42.0.0/16,
 * 10.43.0.0/16) and the `of-*` namespace names the manifests ship with.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join, relative, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'coverage', 'contract/reports'])
const BINARY_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.ico',
  '.woff',
  '.woff2',
  '.ttf',
  '.pdf',
  '.zip',
  '.gz',
  '.wasm',
])

/** @type {Array<[RegExp, string]>} */
const DEPLOY_FORBIDDEN = [
  [/\b10\.(?!42\.|43\.)\d{1,3}\.\d{1,3}\.\d{1,3}\b(?!\/)/, 'private 10/8 host address'],
  [/\b192\.168\.\d{1,3}\.\d{1,3}\b(?!\/)/, 'private 192.168 host address'],
  [/\b172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}\b(?!\/)/, 'private 172.16/12 host address'],
  [/\bvpes_[A-Za-z0-9_-]{16,}/, 'cell token'],
  [/BEGIN [A-Z ]*PRIVATE KEY/, 'private key'],
  [/\b(vibeploy|becool)\b/i, 'product-brand reference'],
]

// Split the literals so this guard file does not trip its own scan.
const INTERNAL_HOST = 'colo' + '001'
const AGENT_WORKING_DIR = 'super' + 'powers'

/** @type {Array<[RegExp, string]>} */
const PUBLIC_FORBIDDEN = [
  [new RegExp(`\\b${INTERNAL_HOST}\\b`, 'i'), 'internal verification host name'],
  [new RegExp(`\\b${AGENT_WORKING_DIR}\\b`, 'i'), 'internal agent working directory reference'],
]

function isIgnoredPath(relativePath) {
  return SKIP_DIRS.has(relativePath)
}

function collectFiles(root, dir, files) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    const rel = relative(root, path).split(sep).join('/')
    if (entry.isDirectory()) {
      if (entry.name.startsWith('.') && entry.name !== '.github') continue
      if (isIgnoredPath(rel)) continue
      collectFiles(root, path, files)
    } else if (entry.isFile()) {
      files.push({ path, relative: rel })
    }
  }
}

function listPublicFiles(root) {
  if (existsSync(join(root, '.git'))) {
    const output = execFileSync(
      'git',
      ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
      { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }
    )
    return output
      .split('\0')
      .filter((relativePath) => relativePath !== '')
      .map((relativePath) => ({ path: join(root, relativePath), relative: relativePath }))
      .filter((file) => existsSync(file.path) && statSync(file.path).isFile())
  }
  const files = []
  collectFiles(root, root, files)
  return files
}

/**
 * Scan a repository tree for forbidden public content.
 * @param {string} root
 */
export function scanRepository(root) {
  const files = listPublicFiles(root)

  const problems = []
  let scannedFiles = 0
  let deployFiles = 0
  for (const file of files) {
    // The ignore rule itself names the removed internal directory.
    if (file.relative === '.gitignore') continue
    const extension = /\.[^./]+$/.exec(file.relative)?.[0].toLowerCase() ?? ''
    if (BINARY_EXTENSIONS.has(extension)) continue
    scannedFiles += 1
    if (file.relative.startsWith('deploy/')) deployFiles += 1

    const text = readFileSync(file.path, 'utf8')
    if (file.relative.startsWith('deploy/')) {
      for (const [pattern, what] of DEPLOY_FORBIDDEN) {
        const match = pattern.exec(text)
        if (match) problems.push(`${file.relative}: ${what} (${match[0]})`)
      }
    }
    if (file.relative.split('/').some((part) => part.toLowerCase() === AGENT_WORKING_DIR)) {
      problems.push(`${file.relative}: internal agent working directory`)
    }
    for (const [pattern, what] of PUBLIC_FORBIDDEN) {
      const match = pattern.exec(text)
      if (match) problems.push(`${file.relative}: ${what} (${match[0]})`)
    }
  }
  return { files: scannedFiles, deployFiles, problems }
}

export function formatScanResult(result) {
  if (result.problems.length) return result.problems.join('\n')
  return `OK: ${result.files} public files are sanitized (${result.deployFiles} deploy files checked for private refs)`
}

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const invokedPath = process.argv[1]
if (invokedPath && import.meta.url === pathToFileURL(invokedPath).href) {
  if (!existsSync(repoRoot)) {
    console.error(`repository root not found: ${repoRoot}`)
    process.exit(1)
  }
  const result = scanRepository(repoRoot)
  if (result.problems.length) {
    console.error(formatScanResult(result))
    process.exit(1)
  }
  console.log(formatScanResult(result))
}
