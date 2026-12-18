/**
 * One-shot CLI for importing an existing Traefik `acme.json` on the plane
 * host. The installer runs this inside the plane container after the service
 * is healthy, so the source file never has to be copied into the image:
 *
 *   node dist/importAcmeJson.js - --hostname console.example.com
 *   node dist/importAcmeJson.js /path/to/acme.json --dry-run
 *
 * It uses the plane's own database and at-rest cipher, so the result is
 * identical to the management API. The document is read-only input.
 */
import { readFileSync } from 'node:fs'
import { Pool } from 'pg'
import { importAcmeJson, MAX_ACME_JSON_BYTES } from './certificateStore.js'
import { requireEnvSecret } from './envSecret.js'
import { createSecretsCipher } from './secretsCipher.js'

interface CliOptions {
  path: string
  dryRun: boolean
  hostnames: string[]
  json: boolean
}

function usage(message?: string): never {
  if (message) console.error(`import-acme-json: ${message}`)
  console.error(
    'usage: importAcmeJson.js <acme.json|-> [--dry-run] [--hostname HOST]... [--hostnames CSV] [--json]'
  )
  process.exit(2)
}

function parseArgs(argv: string[]): CliOptions {
  let path: string | undefined
  let dryRun = false
  let json = false
  const hostnames: string[] = []
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!
    if (arg === '--dry-run') {
      dryRun = true
      continue
    }
    if (arg === '--json') {
      json = true
      continue
    }
    if (arg === '--hostname' || arg === '--hostnames') {
      const value = argv[++index]
      if (!value) usage(`${arg} requires a value`)
      hostnames.push(...value.split(','))
      continue
    }
    if (arg.startsWith('--hostname=') || arg.startsWith('--hostnames=')) {
      hostnames.push(...arg.slice(arg.indexOf('=') + 1).split(','))
      continue
    }
    if (arg.startsWith('--')) usage(`unknown option ${arg}`)
    if (path !== undefined) usage(`unexpected argument ${arg}`)
    path = arg
  }
  return {
    path: path ?? '-',
    dryRun,
    hostnames: hostnames.map((value) => value.trim()).filter(Boolean),
    json,
  }
}

function readDocument(path: string): string {
  const raw = path === '-' ? readFileSync(0) : readFileSync(path)
  if (raw.byteLength > MAX_ACME_JSON_BYTES) {
    console.error(`import-acme-json: input exceeds the ${MAX_ACME_JSON_BYTES} byte acme.json limit`)
    process.exit(1)
  }
  return raw.toString('utf8')
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2))
  const pool = new Pool({ connectionString: requireEnvSecret('DATABASE_URL') })
  const secretsKey = requireEnvSecret('PLANE_SECRETS_KEY')
  if (secretsKey.length < 32) {
    throw new Error('PLANE_SECRETS_KEY must be at least 32 characters')
  }
  try {
    const report = await importAcmeJson(
      { pool, secrets: createSecretsCipher(secretsKey) },
      {
        acmeJson: readDocument(options.path),
        hostnames: options.hostnames,
        dryRun: options.dryRun,
      }
    )
    if (options.json) {
      console.log(JSON.stringify(report, null, 2))
      return
    }
    const verb = report.dryRun ? 'would import' : 'imported'
    console.log(
      `acme import: ${verb}=${report.imported.length} skipped=${report.skipped.length} ` +
        `invalid=${report.invalid.length} configured=${report.configuredHostnames.length} ` +
        `takeoverDays=${report.renewalTakeoverDays} dryRun=${report.dryRun}`
    )
    for (const entry of report.imported) {
      console.log(
        `IMPORT ${entry.hostnames.join(',')} resolver=${entry.resolver} ` +
          `notAfter=${entry.notAfter}`
      )
    }
    for (const issue of report.skipped) {
      console.log(
        `SKIP ${issue.resolver ?? 'unknown'} ${issue.code} [${issue.declaredHostnames.join(',')}] ${issue.message}`
      )
    }
    for (const issue of report.invalid) {
      console.log(
        `INVALID ${issue.resolver ?? 'unknown'} ${issue.code} [${issue.declaredHostnames.join(',')}] ${issue.message}`
      )
    }
  } finally {
    await pool.end()
  }
}

void main().catch((error: unknown) => {
  console.error(
    'import-acme-json failed:',
    error instanceof Error ? error.message : 'unexpected error'
  )
  process.exit(1)
})
