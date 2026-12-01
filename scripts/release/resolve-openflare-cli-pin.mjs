#!/usr/bin/env node
// Resolve and validate the exact artifact-capable `of` CLI source pin.
// The lock file uses shell-style assignments for readability, but this parser
// never evaluates it as shell code.
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const OPENFLARE_CLI_LOCK_PATH = 'scripts/release/openflare-cli-lock.env'

const assignmentRe = /^([A-Z][A-Z0-9_]*)='([^']*)'$/
const keys = [
  'OPENFLARE_CLI_REPOSITORY',
  'OPENFLARE_CLI_REF',
  'OPENFLARE_CLI_COMMIT',
  'OPENFLARE_CLI_AVAILABILITY',
]

function fail(source, message) {
  throw new Error(`${source}: ${message}`)
}

/** Parse the strict lock subset. Duplicate keys, executable syntax, expansions
 *  and unknown assignments are all invalid so the file remains data-only. */
export function parseOpenflareCliPin(text, source = OPENFLARE_CLI_LOCK_PATH) {
  const values = new Map()
  const lines = String(text).split(/\r?\n/)
  for (const [index, rawLine] of lines.entries()) {
    const lineNumber = index + 1
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const match = assignmentRe.exec(line)
    if (!match) {
      fail(source, `line ${lineNumber} is not a simple KEY='value' assignment`)
    }
    const [, key, value] = match
    if (!keys.includes(key)) fail(source, `line ${lineNumber} has unknown key ${key}`)
    if (values.has(key)) fail(source, `duplicate ${key}`)
    values.set(key, value)
  }
  for (const key of keys) {
    if (!values.has(key)) fail(source, `missing ${key}`)
  }

  const pin = Object.fromEntries(values)
  if (pin.OPENFLARE_CLI_REPOSITORY !== 'https://github.com/becoolme/openflare.git') {
    fail(
      source,
      'OPENFLARE_CLI_REPOSITORY must be exactly https://github.com/becoolme/openflare.git; mirror/repository overrides are not a release input'
    )
  }
  if (
    !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/.test(pin.OPENFLARE_CLI_REF) ||
    pin.OPENFLARE_CLI_REF.includes('..')
  ) {
    fail(source, 'OPENFLARE_CLI_REF has an invalid ref shape')
  }
  if (!/^[0-9a-f]{40}$/.test(pin.OPENFLARE_CLI_COMMIT)) {
    fail(source, 'OPENFLARE_CLI_COMMIT must be a lowercase 40-character commit SHA')
  }
  if (!['pending-upstream-merge', 'upstream-fetchable'].includes(pin.OPENFLARE_CLI_AVAILABILITY)) {
    fail(source, 'OPENFLARE_CLI_AVAILABILITY must be pending-upstream-merge or upstream-fetchable')
  }
  return pin
}

export function readOpenflareCliPin(repoRoot) {
  const path = join(repoRoot, OPENFLARE_CLI_LOCK_PATH)
  return parseOpenflareCliPin(readFileSync(path, 'utf8'), OPENFLARE_CLI_LOCK_PATH)
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
  const requireFetchable = process.argv.slice(2).includes('--require-fetchable')
  const unknown = process.argv.slice(2).filter((arg) => arg !== '--require-fetchable')
  if (unknown.length) {
    console.error(`resolve-openflare-cli-pin: unknown argument(s): ${unknown.join(', ')}`)
    process.exit(64)
  }
  try {
    const pin = readOpenflareCliPin(repoRoot)
    if (requireFetchable && pin.OPENFLARE_CLI_AVAILABILITY !== 'upstream-fetchable') {
      console.error(
        `resolve-openflare-cli-pin: FAIL — artifact-capable of CLI pin ${pin.OPENFLARE_CLI_COMMIT} (${pin.OPENFLARE_CLI_REF}) is marked ${pin.OPENFLARE_CLI_AVAILABILITY}; it is not publicly fetchable yet. Land the upstream openflare branch, verify the exact commit, then switch the lock to upstream-fetchable. No unversioned/latest CLI fallback is permitted.`
      )
      process.exit(2)
    }
    for (const key of keys) console.log(`${key}=${pin[key]}`)
  } catch (error) {
    console.error(
      `resolve-openflare-cli-pin: FAIL — ${error instanceof Error ? error.message : String(error)}`
    )
    process.exit(2)
  }
}
