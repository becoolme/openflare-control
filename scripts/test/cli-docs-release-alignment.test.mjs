// The public docs install the latest numbered `of` binary. CLI behavior that
// has only merged on OpenFlare main must be visibly marked as unreleased so a
// new user does not follow main-only instructions with the released binary.
//
//   node --test scripts/test/cli-docs-release-alignment.test.mjs

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const read = (file) => readFileSync(join(root, file), 'utf8')

const cli = read('docs-site/src/content/docs/reference/cli.md')
const compatibility = read('docs-site/src/content/docs/reference/compatibility.md')
const bindings = read('docs-site/src/content/docs/guides/bindings.md')
const deployGuide = read('docs-site/src/content/docs/guides/deploy-a-worker.md')

test('the CLI reference separates released behavior from unreleased main behavior', () => {
  const intro = cli.split('\n\n')[1]
  assert.ok(intro.includes('`wrangler.toml`'), 'intro lost the released config formats')
  assert.ok(
    !intro.includes('`wrangler.config.ts`'),
    'intro claims unreleased wrangler.config support'
  )
  assert.ok(!intro.includes('created automatically'), 'intro claims unreleased auto-provisioning')

  assert.match(cli, /Features not yet in a numbered CLI release/)
  assert.match(cli, /absent from numbered release `of-v0\.1\.21`/)
  assert.match(cli, /rejects `wrangler\.config\.ts`\/`\.js`/)
  assert.match(cli, /requires every KV\/R2\/D1 binding to name an existing resource/)
  assert.match(cli, /does not create missing queues/)
  assert.match(cli, /only `of k2 list\|create\|get\|delete`/)
})

test('every K2 consumption CLI row is marked as unreleased', () => {
  for (const command of [
    'subscribe\\|subscriptions\\|unsubscribe',
    'consume',
    'ack\\|nack\\|extend',
    'config\\|configure',
  ]) {
    const row = cli
      .split('\n')
      .find((line) => line.includes(`of k2 ${command}`) && line.startsWith('|'))
    assert.ok(row, `missing CLI table row for k2 ${command}`)
    assert.match(row, /\*\*Unreleased CLI\.\*\*/, `k2 ${command} is not marked unreleased`)
  }
})

test('compatibility and binding guides qualify wrangler-config and auto-provisioning claims', () => {
  assert.match(compatibility, /The released `of-v0\.1\.21` CLI reads/)
  assert.match(
    compatibility,
    /\*\*Unreleased CLI:\*\* builds from OpenFlare main additionally evaluate `wrangler\.config\.ts`\/`\.js`/
  )
  assert.match(
    compatibility,
    /In `of-v0\.1\.21`, every KV\/R2\/D1 binding must name an existing resource/
  )
  assert.match(compatibility, /\*\*Unreleased CLI:\*\* builds from OpenFlare main auto-provision/)

  assert.match(bindings, /Create resources first\. \*\*Unreleased CLI:\*\*/)
  assert.match(bindings, /auto-provisioning is not in `of-v0\.1\.21`/)
  assert.match(
    bindings,
    /Consumption is subscription-based through the management API\. \*\*Unreleased CLI:\*\*/
  )
  assert.match(
    bindings,
    /Until those commands appear in a numbered `of` release, use the equivalent/
  )
})

test('the deploy guide does not describe main-only config behavior as released', () => {
  assert.match(deployGuide, /The released `of-v0\.1\.21` CLI looks for/)
  assert.match(deployGuide, /`wrangler\.config\.ts`\/`\.js` is rejected rather than evaluated/)
  assert.match(deployGuide, /\*\*Unreleased CLI:\*\* builds from OpenFlare main can evaluate/)
})
