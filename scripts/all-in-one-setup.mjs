#!/usr/bin/env node
// One-shot operator setup for docker-compose.all-in-one.yml: generates the
// required secrets into `.env` (compose reads it for interpolation and for
// the `environment:`-sourced secrets). Idempotent — refuses to overwrite an
// existing .env unless --force is passed, because rotating
// PLANE_SIGNING_SECRET/PLANE_SECRETS_KEY underneath a live plane breaks
// snapshot verification and at-rest secret decryption.
//
//   node scripts/all-in-one-setup.mjs [--force|--upgrade-env]

import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  statSync,
  chownSync,
} from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const target = join(root, '.env')
const force = process.argv.includes('--force')
const upgradeEnv = process.argv.includes('--upgrade-env')
// The example tag in the generated .env must point at a release this compose
// file supports (the file-secret plane mechanism), so derive it from the
// current release instead of carrying a stale historical example.
const releaseTag = `v${JSON.parse(readFileSync(join(root, 'packages', 'control', 'package.json'), 'utf8')).version}`

// The plane's database URL and backup-runner's pg_dump password are
// file-backed compose secrets derived from the same POSTGRES_PASSWORD the
// postgres service uses. The config root lives inside the checkout for this
// dev path (the installer uses /var/lib/openflare instead) and must be pinned
// in .env so compose secret sources resolve.
const configRoot = join(root, '.aio-config')
const writePostgresSecret = (name, content) => {
  const path = join(configRoot, 'secrets', name)
  mkdirSync(join(configRoot, 'secrets'), { recursive: true, mode: 0o700 })
  // The mode option applies only at creation: a pre-existing permissive file
  // would keep its group/other bits otherwise, and the file carries a
  // credential. Tighten before writing so the new secret never lands in a
  // group/other-readable file, and again after writing so the result does not
  // depend on the creation-time mode.
  if (existsSync(path)) chmodSync(path, 0o600)
  writeFileSync(path, content, { mode: 0o600 })
  chmodSync(path, 0o600)
  // The plane container reads database_url as uid 1000. Dev setups are either
  // on macOS (ownership transparently mapped) or on Linux where the first
  // user is uid 1000 already; enforce the contract when root.
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    chownSync(path, 1000, 1000)
  }
  return path
}
const writePostgresSecrets = (postgresPassword) => {
  const databaseUrlPath = writePostgresSecret(
    'database_url',
    `postgresql://of:${postgresPassword}@postgres:5432/of_plane`
  )
  const postgresPasswordPath = writePostgresSecret('postgres_password', postgresPassword)
  console.log(`wrote ${databaseUrlPath} (mode 0600)`)
  console.log(`wrote ${postgresPasswordPath} (mode 0600)`)
}

if (existsSync(target) && !force) {
  if (!upgradeEnv) {
    const age = Math.round((Date.now() - statSync(target).mtimeMs) / 1000)
    console.error(`.env already exists (${age}s old) — refusing to overwrite.`)
    console.error('Rotating secrets under a live deployment breaks verification;')
    console.error('pass --force only when you know why you are doing it.')
    console.error('to add only newly introduced non-rotating keys, pass --upgrade-env.')
    process.exit(1)
  }

  const before = readFileSync(target, 'utf8')
  const additions = []
  const hasActive = (key) => new RegExp(`^[\\t ]*${key}=`, 'm').test(before)
  if (!hasActive('OPENFLARE_UPDATER_TOKEN')) {
    additions.push('', '# Added by --upgrade-env for the optional in-panel updater.')
    additions.push(`OPENFLARE_UPDATER_TOKEN=${randomBytes(32).toString('hex')}`)
  }
  if (!hasActive('PLANE_BACKUP_TOKEN')) {
    additions.push('', '# Added by --upgrade-env for the backup-runner service credential.')
    additions.push(`PLANE_BACKUP_TOKEN=${randomBytes(32).toString('hex')}`)
  }
  if (!hasActive('COMPOSE_PROFILES')) {
    if (!additions.length)
      additions.push('', '# Added by --upgrade-env for the optional in-panel updater.')
    additions.push('# Uncomment to opt into the privileged updater sidecar:')
    additions.push('# COMPOSE_PROFILES=update')
  }
  // Compose used to fall back to publicly-known default credentials when
  // these keys were unset; it now fails closed, so existing env files must
  // be backfilled with fresh random values (never rotating anything already
  // present).
  for (const key of [
    'OF_CACHE_PURGE_TOKEN',
    'OF_R2_ACCESS_KEY',
    'OF_R2_SECRET_KEY',
    'OF_R2_BINDING_ACCESS_KEY',
    'OF_R2_BINDING_SECRET_KEY',
  ]) {
    if (!hasActive(key)) {
      additions.push(`${key}=${randomBytes(key.endsWith('ACCESS_KEY') ? 16 : 32).toString('hex')}`)
    }
  }
  if (!hasActive('OF_TRAFFIC_ANALYTICS_TOKEN')) {
    additions.push('', '# Added by --upgrade-env for the traffic analytics collector.')
    additions.push(`OF_TRAFFIC_ANALYTICS_TOKEN=${randomBytes(32).toString('hex')}`)
  }
  if (!hasActive('OPENFLARE_CONFIG_ROOT')) {
    additions.push('', '# Added by --upgrade-env for the file-backed database secrets.')
    additions.push(`OPENFLARE_CONFIG_ROOT=${configRoot}`)
  }
  if (!hasActive('OPENFLARE_INSTALL_DIR')) {
    additions.push(`OPENFLARE_INSTALL_DIR=${root}`)
  }
  // The database_url and postgres_password secret files are required
  // regardless of whether any env keys were missing: derive both from the
  // existing persisted password — never rotate, just materialize what the
  // compose secret mounts need.
  const passwordMatch = /^[\t ]*POSTGRES_PASSWORD=([^\n]+)$/m.exec(before)
  if (!passwordMatch) {
    console.error(
      'POSTGRES_PASSWORD missing from existing .env — cannot derive the postgres secret files.'
    )
    process.exit(1)
  }
  writePostgresSecrets(passwordMatch[1].trim())
  if (!additions.length) {
    console.log('.env already has the updater keys; no changes made.')
    process.exit(0)
  }
  // Additions include freshly generated credentials, so a group/other
  // readable .env must not stay readable once it carries them: strip the
  // group/other bits exactly like reconcile demands, preserve the owner
  // bits as they are, and say so when the mode actually changes.
  const inherited = statSync(target).mode & 0o777
  const mode = inherited & ~0o077
  const tmp = `${target}.setup-${process.pid}.tmp`
  // A leftover temp file from an earlier run would keep its mode on
  // rewrite (and tightening it first could even drop the owner-write bit
  // the write needs), so start from a fresh temp file at the tightened
  // mode instead of inheriting whatever a previous run left behind.
  rmSync(tmp, { force: true })
  writeFileSync(tmp, `${before.replace(/\n?$/, '\n')}${additions.join('\n')}\n`, { mode })
  chmodSync(tmp, mode)
  renameSync(tmp, target)
  chmodSync(target, mode)
  console.log(`updated ${target} without rotating existing secrets`)
  if (mode !== inherited)
    console.log(
      `tightened ${target} permissions from ${inherited.toString(8)} to ${mode.toString(8)} — the file now carries generated credentials`
    )
  process.exit(0)
}

const hex = (n) => randomBytes(n).toString('hex')
const postgresPassword = hex(16)
const lines = [
  '# Generated by scripts/all-in-one-setup.mjs — never commit this file.',
  `# ${new Date().toISOString()}`,
  '',
  '# --- required secrets (compose fails closed without them) ---',
  `PLANE_ADMIN_TOKEN=${hex(32)}`,
  `PLANE_SIGNING_SECRET=${hex(32)}`,
  `PLANE_SECRETS_KEY=${hex(32)}`,
  `CONSOLE_AUTH_PASSWORD=${hex(16)}`,
  `POSTGRES_PASSWORD=${postgresPassword}`,
  `REDIS_PASSWORD=${hex(16)}`,
  `OPENFLARE_UPDATER_TOKEN=${hex(32)}`,
  `PLANE_BACKUP_TOKEN=${hex(32)}`,
  `OF_CACHE_PURGE_TOKEN=${hex(32)}`,
  `OF_TRAFFIC_ANALYTICS_TOKEN=${hex(32)}`,
  `OF_R2_ACCESS_KEY=${hex(16)}`,
  `OF_R2_SECRET_KEY=${hex(32)}`,
  `OF_R2_BINDING_ACCESS_KEY=${hex(16)}`,
  `OF_R2_BINDING_SECRET_KEY=${hex(32)}`,
  '',
  '# --- file-backed secret location (dev path keeps it inside the checkout) ---',
  `OPENFLARE_CONFIG_ROOT=${join(root, '.aio-config')}`,
  `OPENFLARE_INSTALL_DIR=${root}`,
  '',
  '# --- in-panel updater (uncomment to opt into the privileged sidecar) ---',
  '# COMPOSE_PROFILES=update',
  '',
  '# --- image set (pin a release tag; see release-images workflow) ---',
  '# OPENFLARE_REGISTRY=ghcr.io/becoolme',
  `# OPENFLARE_IMAGE_TAG=${releaseTag}`,
  '',
  '# --- optional ingress/TLS overrides ---',
  '# OF_BIND=127.0.0.1        # tenant ingress bind (port 8080)',
  '# CONSOLE_HOST=localhost    # TLS-profile console hostname',
  '# OF_TLS_EMAIL=you@example.com',
  '',
]
// The mode option applies only at creation: a --force rewrite of a
// pre-existing .env would keep that file's mode while replacing every
// secret in it. Tighten an existing file before writing the generated
// secrets, and enforce 0600 afterwards so a fresh file does not rely on
// the creation-time mode either.
if (existsSync(target)) chmodSync(target, 0o600)
writeFileSync(target, lines.join('\n'), { mode: 0o600 })
chmodSync(target, 0o600)
console.log(`wrote ${target} (mode 0600)`)
writePostgresSecrets(postgresPassword)
console.log('')
console.log('next:')
console.log('  docker compose -f docker-compose.all-in-one.yml up -d')
console.log('  node scripts/hello-all-in-one.mjs   # prove it works; no DNS setup needed')
console.log('')
console.log('optional, only for testing workers in a browser by hostname:')
console.log(
  '  node scripts/all-in-one-local-dns.mjs   # one-time, sudo: wildcard *.workers.local in browsers'
)
console.log('browser hostname URLs need that resolver or equivalent local DNS. Without either:')
console.log('  curl -H "Host: <worker-hostname>" http://127.0.0.1:8080/')
