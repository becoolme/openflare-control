#!/usr/bin/env node
// Smoke-install container templates on the current architecture. Each template
// version is started with the image and environment the control plane would
// use, Docker's own health check gates readiness, the declared check runs
// inside the container, and the container is always removed afterwards.
//
//   node scripts/templates/smoke-install.mjs
//   node scripts/templates/smoke-install.mjs --template postgres --arch arm64
//
// The weekly GitHub workflow runs this on amd64 and arm64 runners.
import { execFileSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { loadTemplates } from './lib.mjs'

const ARCH_ALIASES = {
  amd64: ['amd64', 'x86_64', 'x86-64'],
  arm64: ['arm64', 'aarch64'],
}

export function smokePlan(template, version, { suffix = randomUUID(), password = undefined } = {}) {
  const database = template.inputs.database?.default ?? 'app'
  const values = {
    database: String(database),
    password: password ?? randomBytes(24).toString('base64url'),
  }
  const render = (text) => text.replaceAll(/\$\{(database|password)\}/g, (_, name) => values[name])
  const env = { [template.password.env]: values.password }
  if (template.inputs.database?.env) env[template.inputs.database.env] = values.database
  for (const entry of template.env ?? []) {
    if (entry.value !== undefined) env[entry.name] = entry.value
    if (entry.input === 'database') env[entry.name] = values.database
  }
  return {
    templateId: template.id,
    major: version.major,
    image: version.image,
    name: `of-template-smoke-${template.id}-${suffix}`.slice(0, 63).toLowerCase(),
    env,
    port: template.port.containerPort,
    // The plane passes the persistent command variant; mirror it so Redis and
    // future templates are tested with the same process arguments.
    command: template.command?.persistent ? [...template.command.persistent] : undefined,
    health: render(template.smoke.health),
    check: render(template.smoke.check),
    timeoutSecs: template.smoke.timeoutSecs ?? 180,
  }
}

function docker(command, args, options = {}) {
  return execFileSync(command, args, { encoding: 'utf8', ...options })
}

export function dockerRunArgs(plan) {
  const args = ['run', '-d', '--name', plan.name]
  for (const [name, value] of Object.entries(plan.env)) args.push('-e', `${name}=${value}`)
  args.push(
    '-p',
    `127.0.0.1::${plan.port}`,
    '--health-cmd',
    plan.health,
    '--health-interval',
    '2s',
    '--health-timeout',
    '3s',
    '--health-retries',
    String(Math.ceil(plan.timeoutSecs / 3)),
    plan.image
  )
  if (plan.command) args.push(...plan.command)
  return args
}

async function waitUntilHealthy(plan, exec, waitMs) {
  const deadline = Date.now() + plan.timeoutSecs * 1000
  while (Date.now() < deadline) {
    try {
      const status = exec('docker', ['inspect', '-f', '{{.State.Health.Status}}', plan.name]).trim()
      if (status === 'healthy') return
      if (status === 'unhealthy') throw new Error('container reported unhealthy')
    } catch (error) {
      if (error instanceof Error && error.message === 'container reported unhealthy') throw error
      // "No such object" while Docker creates the container is transient.
    }
    await new Promise((resolve) => setTimeout(resolve, waitMs))
  }
  throw new Error(`not healthy within ${plan.timeoutSecs}s`)
}

/**
 * Run one smoke plan. `exec` is injectable so tests can assert the exact
 * Docker command sequence without a daemon.
 */
export async function runSmoke(plan, { exec = docker, waitMs = 1000, log = console.log } = {}) {
  let started = false
  try {
    exec('docker', dockerRunArgs(plan))
    started = true
    await waitUntilHealthy(plan, exec, waitMs)
    const output = exec('docker', ['exec', plan.name, 'sh', '-c', plan.check]).trim()
    log(`${plan.templateId} ${plan.major} (${plan.image}): ok${output ? ` — ${output}` : ''}`)
    return { ok: true, output }
  } finally {
    if (started)
      try {
        exec('docker', ['rm', '-f', plan.name])
      } catch {
        // Best effort: the container may have been removed with the daemon.
      }
  }
}

/** Return the Docker architecture and fail when it is not the expected one. */
export function verifyArchitecture(expected, exec = docker) {
  const actual = exec('docker', ['info', '--format', '{{.Architecture}}']).trim().toLowerCase()
  const accepted = ARCH_ALIASES[expected]
  if (!accepted) throw new Error(`unknown architecture '${expected}' (expected amd64 or arm64)`)
  if (!accepted.includes(actual))
    throw new Error(`expected ${expected} (${accepted.join('/')}) but Docker reports ${actual}`)
  return actual
}

function parseArgs(argv) {
  const options = { templates: [], versions: [], arch: null }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--template') options.templates.push(argv[++i])
    else if (arg === '--version') options.versions.push(argv[++i])
    else if (arg === '--arch') options.arch = argv[++i]
    else if (arg.startsWith('--template=')) options.templates.push(arg.slice('--template='.length))
    else if (arg.startsWith('--version=')) options.versions.push(arg.slice('--version='.length))
    else if (arg.startsWith('--arch=')) options.arch = arg.slice('--arch='.length)
    else throw new Error(`unknown argument '${arg}'`)
  }
  return options
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.arch) verifyArchitecture(options.arch)
  const all = loadTemplates()
  const selected = all.filter(
    (template) => options.templates.length === 0 || options.templates.includes(template.id)
  )
  if (selected.length === 0) throw new Error('no matching template')
  let failed = false
  for (const template of selected) {
    const versions = template.versions.filter((version) =>
      options.versions.length === 0
        ? version.default === true
        : options.versions.includes(version.major)
    )
    if (versions.length === 0) {
      console.error(`${template.id}: no matching version`)
      failed = true
      continue
    }
    for (const version of versions) {
      try {
        await runSmoke(smokePlan(template, version))
      } catch (error) {
        failed = true
        console.error(
          `${template.id} ${version.major} (${version.image}): FAILED — ${
            error instanceof Error ? error.message : String(error)
          }`
        )
      }
    }
  }
  if (failed) process.exit(1)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main()
