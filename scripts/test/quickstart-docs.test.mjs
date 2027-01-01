// First-run documentation smoke checks (issue #1960): the Quickstart and README
// must match the actual Compose output and console controls, and the README
// proof flow must not be interrupted by operator CLI instructions.
//   node --test scripts/test/quickstart-docs.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const read = (file) => readFileSync(join(root, file), 'utf8')

test('quickstart checks stopped one-shot services with compose ps -a', () => {
  const quickstart = read('docs-site/src/content/docs/getting-started/quickstart.md')
  const start = quickstart.indexOf('## 3. Start the stack')
  const prove = quickstart.indexOf('## 4. Prove it works')
  assert.ok(start !== -1 && prove > start, 'quickstart keeps step 3 before step 4')
  const step3 = quickstart.slice(start, prove)
  assert.match(
    step3,
    /docker compose --project-directory \. -f "\$compose_file" ps -a\b/,
    'step 3 must use ps -a so the stopped cell-init service is listed'
  )
  assert.doesNotMatch(
    step3,
    /docker compose --project-directory \. -f "\$compose_file" ps\s*$/m,
    'step 3 must not use default ps, which hides stopped services'
  )
  assert.match(step3, /cell-init.*Exited \(0\)/, 'step 3 explains the expected one-shot status')

  const zh = read('docs/quickstart.zh-CN.md')
  assert.match(zh, /docker compose --project-directory \. -f "\$compose_file" ps -a\b/)
  assert.match(zh, /cell-init.*Exited \(0\)/)
})

test('quickstart step 7 matches the actual Create worker sources', () => {
  const quickstart = read('docs-site/src/content/docs/getting-started/quickstart.md')
  const step7Start = quickstart.indexOf('## 7. Deploy your own worker')
  const stop = quickstart.indexOf('## Stop or reset')
  assert.ok(step7Start !== -1 && stop > step7Start, 'quickstart keeps step 7 before stop/reset')
  const step7 = quickstart.slice(step7Start, stop)
  assert.doesNotMatch(
    step7,
    /upload your own bundle/i,
    'Create worker has no upload-bundle control; do not promise one'
  )
  assert.match(step7, /Hello World template/, 'step 7 names the available template source')
  assert.match(step7, /GitHub repository/, 'step 7 names the available GitHub source')
  assert.match(step7, /\*\*Files\*\*/, 'step 7 points to the worker Files tab for own code')
  assert.match(step7, /\*\*Deploy\*\*/, 'step 7 points to the worker Deploy dialog for own code')
  assert.match(step7, /\/guides\/console\/#deploy-dialog/, 'step 7 links to the console guide')
  assert.match(step7, /\*\*Create team\*\*/, 'step 7 names the console first-team path')
  assert.doesNotMatch(
    step7,
    /create one through the API/i,
    'step 7 must not send first-run users back to an API-only team creation path'
  )
})

test('README proof follows the stack start before the operator CLI section', () => {
  const readme = read('README.md')
  const tryIt = readme.indexOf('## Try it:')
  const deploy = readme.indexOf('## Deploy on Kubernetes')
  assert.ok(tryIt !== -1 && deploy > tryIt, 'README keeps the Try it section')
  const section = readme.slice(tryIt, deploy)
  const up = section.indexOf('docker compose --project-directory . -f "$compose_file" up -d')
  const hello = section.indexOf('node scripts/hello-all-in-one.mjs')
  const cliHeading = section.indexOf('### Developer CLI vs operator CLI')
  const installer = section.indexOf('releases/latest/download/install')
  assert.ok(up !== -1 && hello !== -1, 'README contains both the stack start and hello proof')
  assert.ok(up < hello, 'the hello proof must appear after the compose up command')
  assert.ok(
    hello < cliHeading,
    'the hello proof must not be separated from the Try it flow by the CLI section'
  )
  const details = section.indexOf('Details:')
  assert.ok(
    cliHeading !== -1 && details !== -1 && details < cliHeading && cliHeading < installer,
    'operator CLI installation stays inside the later CLI reference section after the try-it details'
  )
  const between = section.slice(up, hello)
  assert.doesNotMatch(
    between,
    /install \| sh|ofctl/,
    'operator CLI instructions must not interrupt the Try it flow'
  )
  assert.match(
    section.slice(hello, cliHeading),
    /worker response: hello from openflare: one click works/,
    'the expected hello proof output stays next to the proof'
  )
})
