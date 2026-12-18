// Static consistency guard for the deploy and bindings guides plus the CLI reference pages.
// These user-visible facts drifted apart once already; the test is wired into
// CI through the existing `pnpm test:scripts` quality step.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const read = (path) => readFileSync(join(root, path), 'utf8')

const guide = read('docs-site/src/content/docs/guides/deploy-a-worker.md')
const cli = read('docs-site/src/content/docs/reference/cli.md')
const compatibility = read('docs-site/src/content/docs/reference/compatibility.md')
const bindings = read('docs-site/src/content/docs/guides/bindings.md')

const configOrder =
  'selects the first existing configuration in this order: `cloudflare.config.ts`, `cloudflare.config.js`, `wrangler.config.ts`, `wrangler.config.js`, `wrangler.json`, `wrangler.jsonc`, then `wrangler.toml`'
const provisioningRule =
  'A KV binding that omits `id`, an R2 binding that omits `bucket_name`, or a D1 binding that omits `database_id` is auto-provisioned at deploy time under a deterministic name derived from the worker and binding, and a missing queue is created under its configured name. An explicitly declared identifier that does not exist is still an error.'
const provisioningReleaseNote =
  '`of-v0.1.21` and earlier predate deploy-time resource provisioning: those releases require pre-created explicit resources.'
const wranglerReleaseNote =
  '`of-v0.1.21` and earlier predate the embedded `wrangler.config.*` loader: those releases reject `wrangler.config.*`.'
const outputRule =
  'By default, `of deploy` prints a concise human summary led by `✓ Deployed <worker>` and the version id; pass `--json` to print the machine-readable JSON summary.'

function assertIncludesAll(text, needles, label) {
  for (const needle of needles) {
    assert.ok(text.includes(needle), `${label} missing ${needle}`)
  }
}

function cliDeploySection() {
  const start = cli.indexOf('### `of deploy`')
  const end = cli.indexOf('### Hostnames', start)
  assert.ok(start >= 0 && end > start, 'CLI deploy section not found')
  return cli.slice(start, end)
}

test('config resolution and provisioning use the same contract in the guide and references', () => {
  for (const [label, text] of [
    ['deploy guide', guide],
    ['CLI reference', cli],
    ['compatibility reference', compatibility],
    ['bindings guide', bindings],
  ]) {
    assertIncludesAll(text, [provisioningRule, provisioningReleaseNote], label)
    if (label !== 'bindings guide') {
      assertIncludesAll(text, [configOrder, wranglerReleaseNote], label)
    }
    assert.ok(
      !text.includes('is rejected rather than evaluated'),
      `${label} still states the unqualified wrangler.config rejection`
    )
    assert.ok(
      !text.includes('The named resource must exist before you deploy'),
      `${label} still states the create-first-only resource rule`
    )
  }
})

test('deploy output documentation distinguishes the human default from --json', () => {
  for (const [label, text] of [
    ['deploy guide', guide],
    ['CLI deploy section', cliDeploySection()],
  ]) {
    assertIncludesAll(
      text,
      [outputRule, '`--json`', 'versionId', 'bundleDigest', 'revision'],
      label
    )
    assert.ok(
      !text.includes('Output is a JSON summary') && !text.includes('It prints a JSON summary'),
      `${label} still describes JSON as the default deploy output`
    )
  }
  assertIncludesAll(guide, ['✓ Deployed hello', 'version    of-...'], 'deploy guide example')
})

test('the guide shows both resource provisioning paths and points to the local env file', () => {
  assertIncludesAll(
    guide,
    [
      '## 2. Create or provision the resources your bindings need',
      'The example omits the KV `id`',
      'Use the explicit-resource path',
      'of kv namespace create hello-kv',
      'id = "hello-kv"',
      'generates it into `.env` in the checkout',
      '/var/lib/openflare/.env',
      'sudo sed -n',
    ],
    'deploy guide'
  )
})

test('this consistency check is exercised by the existing script-test CI lane', () => {
  const pkg = JSON.parse(read('package.json'))
  assert.match(pkg.scripts['test:scripts'], /node --test scripts\/test\/\*\.test\.mjs/)
  assertIncludesAll(
    read('.github/workflows/ci.yml'),
    ['- run: pnpm test:scripts'],
    'CI quality job'
  )
})
