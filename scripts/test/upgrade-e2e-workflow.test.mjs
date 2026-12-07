import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { parse } from 'yaml'

const root = new URL('../../', import.meta.url)
const load = (path) => parse(readFileSync(new URL(path, root), 'utf8'))
const commands = (job) => (job.steps ?? []).map((step) => step.run ?? '').join('\n')

test('upgrade e2e workflow is scheduled, candidate-aware and non-publishing', () => {
  const workflow = load('.github/workflows/upgrade-e2e.yml')
  assert.ok(workflow.on.schedule, 'nightly schedule required')
  assert.ok(workflow.on.workflow_run, 'release publication trigger required')
  assert.ok(workflow.on.workflow_dispatch, 'manual trigger required')
  assert.deepEqual(workflow.permissions, { contents: 'read' })
  assert.doesNotMatch(JSON.stringify(workflow), /secrets\.|secrets:|npm publish|gh release create/)
  assert.doesNotMatch(commands(workflow.jobs.upgrade), /docker (?:push|build)/)

  const resolve = commands(workflow.jobs.resolve)
  assert.match(resolve, /refs\/tags|git tag|git fetch --tags/)
  assert.match(resolve, /slice\(0, 2\)/, 'must default to the two previous releases')
  assert.match(commands(workflow.jobs.upgrade), /scripts\/e2e-upgrade\.mjs/)
  assert.match(commands(workflow.jobs.upgrade), /--baseline/)
  assert.match(commands(workflow.jobs.upgrade), /--candidate/)
})

test('release workflow publishes a frozen upgrade fixture for every digest-bearing tag', () => {
  const workflow = load('.github/workflows/release-images.yml')
  const releaseAssets = workflow.jobs['release-assets']
  const text = commands(releaseAssets)
  assert.match(text, /scripts\/upgrade\/fixture\.mjs/)
  assert.match(text, /--digests dist\/release-assets\/image-digests\.txt/)
  assert.match(text, /--out dist\/release-assets\/upgrade-fixture\.json/)
  assert.match(text, /upgrade-fixture\.json\.sigstore\.json/)
  assert.match(text, /gh release upload "[^"]+" install\.sh[^"]* upgrade-fixture\.json/)
  assert.match(text, /upgrade-fixture\.json/)
  assert.match(text, /required='[^']*upgrade-fixture\.json[^']*'/)
})
