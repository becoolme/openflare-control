// Static validation of the plane-only docker-compose.yml: the development /
// smoke-test stack must not ship a fixed postgres password, and the plane URL
// must be derived from the same required credential the postgres service reads.
//
//   node --test scripts/test/plane-compose.test.mjs

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml } from 'yaml'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const composeFile = join(root, 'docker-compose.yml')
const passwordInterpolation = '${POSTGRES_PASSWORD:?set POSTGRES_PASSWORD}'

test('plane-only compose requires POSTGRES_PASSWORD instead of a fixed value', () => {
  const source = readFileSync(composeFile, 'utf8')
  assert.equal(source.includes('postgresql://of:of@'), false)

  const compose = parseYaml(source)
  const postgres = compose.services.postgres.environment
  assert.equal(postgres.POSTGRES_PASSWORD, passwordInterpolation)
  assert.notEqual(postgres.POSTGRES_PASSWORD, 'of', 'postgres must not ship a known password')

  const plane = compose.services.plane.environment
  assert.equal(
    plane.DATABASE_URL,
    `postgresql://of:${passwordInterpolation}@postgres:5432/of_plane`,
    'the plane URL must derive from the same required POSTGRES_PASSWORD'
  )
})

test('plane-only compose is explicitly a development and smoke-test stack', () => {
  const source = readFileSync(composeFile, 'utf8')
  assert.match(source, /# Plane-only smoke test: no cell executes snapshots/)
  assert.match(source, /development and smoke testing/)
})
