// Static wiring guard for the single-host compose test overlays. The two
// multi-cell lanes are easy to confuse when their file names differ only by a
// hyphen, so the descriptive names and every reference to them are held together here.

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml } from 'yaml'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const read = (path) => readFileSync(join(root, path), 'utf8')

const multiCell = 'docker-compose.test.multi-cell.yml'
const multiCellDev = 'docker-compose.test.multi-cell.dev.yml'
const nodeEnrollment = 'docker-compose.test.node-enrollment.yml'

// Keep the retired names split so this regression guard does not itself
// satisfy a repository-wide search for them.
const retiredOverlayPrefix = 'docker-compose.all-in-one.multi'
const retiredOverlayNames = [
  `${retiredOverlayPrefix}-node.yml`,
  `${retiredOverlayPrefix}-node.dev.yml`,
  `${retiredOverlayPrefix}node.yml`,
]
const retiredOverlayNeedles = retiredOverlayNames.flatMap((name) => [
  name,
  name.replaceAll('.', '\\.'),
])

test('descriptive compose test overlay files exist', () => {
  for (const file of [multiCell, multiCellDev, nodeEnrollment]) {
    assert.ok(existsSync(join(root, file)), `${file} is missing`)
  }
})

test('no tracked file references the retired ambiguous overlay names', () => {
  const trackedFiles = execFileSync('git', ['ls-files', '-z'], {
    cwd: root,
    encoding: 'utf8',
  })
    .split('\0')
    .filter(Boolean)
  const offenders = []
  for (const file of trackedFiles) {
    const text = read(file)
    for (const retiredName of retiredOverlayNeedles) {
      if (text.includes(retiredName)) offenders.push(`${file}: ${retiredName}`)
    }
  }
  assert.deepEqual(offenders, [])
})

test('the e2e multi-node workflow composes existing files in dependency order', () => {
  const workflow = parseYaml(read('.github/workflows/ci.yml'))
  const composeFile = workflow.jobs?.['e2e-multi-node']?.env?.COMPOSE_FILE
  assert.equal(typeof composeFile, 'string', 'e2e-multi-node COMPOSE_FILE is missing')
  const files = composeFile.split(':').filter(Boolean)
  for (const file of files) {
    assert.ok(existsSync(join(root, file)), `COMPOSE_FILE references missing ${file}`)
  }
  assert.ok(
    files.indexOf(multiCell) >= 0 && files.indexOf(multiCell) < files.indexOf(multiCellDev),
    'the multi-cell source-build companion must follow the multi-cell overlay'
  )
})

test('the multi-cell dev companion only overrides services from its overlay', () => {
  const overlay = parseYaml(read(multiCell))
  const dev = parseYaml(read(multiCellDev))
  for (const service of Object.keys(dev.services ?? {})) {
    assert.ok(
      overlay.services?.[service],
      `${multiCellDev} overrides ${service}, which ${multiCell} does not define`
    )
  }
})

test('multi-node scripts reference the descriptive overlays', () => {
  assert.ok(
    read('scripts/e2e-multi-node.mjs').includes(`'docker-compose.all-in-one.yml:${multiCell}'`),
    'e2e-multi-node does not default to the multi-cell overlay'
  )
  assert.ok(
    read('scripts/verify-multi-node.mjs').includes(`'${nodeEnrollment}'`),
    'verify-multi-node does not append the node-enrollment overlay'
  )
})
