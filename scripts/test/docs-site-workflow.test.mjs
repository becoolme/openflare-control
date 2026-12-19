// Deployment policy and executable content checks for the public docs site.
// The workflow publishes with a Cloudflare credential, so the tests pin both
// the artifact handoff and the authorization boundary, then execute the real
// in-workflow authorization block against dummy actors.
//
//   node --test scripts/test/docs-site-workflow.test.mjs

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'
import { readLimitedResponseText } from '../check-docs-site-deployment.mjs'

const root = fileURLToPath(new URL('../..', import.meta.url))
const MAIN_GUARD = "github.ref == 'refs/heads/main'"
const VERIFY_STEP = 'Verify the docs deployment actor and ref'

const loadWorkflow = () =>
  parse(readFileSync(join(root, '.github', 'workflows', 'docs-site.yml'), 'utf8'))
const loadCiWorkflow = () =>
  parse(readFileSync(join(root, '.github', 'workflows', 'ci.yml'), 'utf8'))
const stepsOf = (job) => job?.steps ?? []
const commandLines = (job) => stepsOf(job).map((step) => String(step.run ?? ''))

test('docs deployment workflow is main-only, build-gated and artifact-based', () => {
  const doc = loadWorkflow()
  assert.equal(doc.name, 'Docs site')
  assert.deepEqual(Object.keys(doc.on ?? {}).sort(), ['push', 'workflow_dispatch'])
  assert.deepEqual(doc.on.push.branches, ['main'])
  for (const path of [
    'docs-site/**',
    'scripts/check-docs-site-deployment.mjs',
    '.github/workflows/docs-site.yml',
  ]) {
    assert.ok(doc.on.push.paths.includes(path), `deployment trigger missing ${path}`)
  }
  assert.equal(doc.on.pull_request, undefined, 'deployment must never run for pull requests')
  assert.equal(doc.on.schedule, undefined, 'deployment must not run on a schedule')
  assert.deepEqual(doc.permissions, { contents: 'read' })
  assert.equal(doc.concurrency.group, 'docs-openflare-app')
  assert.equal(doc.concurrency['cancel-in-progress'], false)

  const build = doc.jobs.build
  const deploy = doc.jobs.deploy
  assert.ok(build, 'build job missing')
  assert.ok(deploy, 'deploy job missing')
  assert.equal(build.if, MAIN_GUARD, 'docs build must be main-only in the publishing workflow')
  assert.equal(deploy.if, MAIN_GUARD, 'docs deploy must be main-only')
  assert.deepEqual(deploy.needs, 'build', 'docs deploy must require the build job')
  assert.equal(deploy.environment, 'docs-production')

  const buildSteps = stepsOf(build)
  const buildCommands = commandLines(build)
  const installIndex = buildCommands.findIndex((command) =>
    command.includes('pnpm --dir docs-site install --frozen-lockfile --ignore-workspace')
  )
  const siteBuildIndex = buildCommands.findIndex((command) =>
    command.includes('DOCS_STRICT=1 pnpm --dir docs-site run build')
  )
  const localVerifyIndex = buildCommands.findIndex((command) =>
    command.includes('node scripts/check-docs-site-deployment.mjs --root docs-site/dist')
  )
  assert.ok(installIndex >= 0, 'build job must use a frozen install')
  assert.ok(siteBuildIndex > installIndex, 'site build must run after install')
  assert.ok(localVerifyIndex > siteBuildIndex, 'built output must pass the content check')
  const upload = buildSteps.find((step) => step.uses?.startsWith('actions/upload-artifact@'))
  assert.ok(upload, 'build job must upload the rendered documentation')
  assert.equal(upload.with?.name, 'docs-site-dist')
  assert.equal(upload.with?.path, 'docs-site/dist')
  assert.equal(upload.with?.['if-no-files-found'], 'error')
  assert.equal(upload.with?.['include-hidden-files'], true)
  assert.equal(upload.with?.['retention-days'], 1)

  const deploySteps = stepsOf(deploy)
  const deployCommands = commandLines(deploy)
  const verifyIndex = deploySteps.findIndex((step) => step.name === VERIFY_STEP)
  const checkoutIndex = deploySteps.findIndex((step) => step.uses?.startsWith('actions/checkout@'))
  const downloadIndex = deploySteps.findIndex((step) =>
    step.uses?.startsWith('actions/download-artifact@')
  )
  const fullInstallIndex = deployCommands.findIndex((command) =>
    command.includes('pnpm --dir docs-site/deploy install --frozen-lockfile --ignore-workspace')
  )
  const deployIndex = deploySteps.findIndex((step) => step.name === 'Deploy docs.openflare.app')
  const liveVerifyIndex = deploySteps.findIndex(
    (step) => step.name === 'Verify the live documentation'
  )
  assert.equal(verifyIndex, 0, 'actor/ref verification must run before checkout or secret use')
  assert.ok(checkoutIndex > verifyIndex, 'checkout must follow authorization')
  assert.ok(downloadIndex > checkoutIndex, 'artifact download must follow checkout')
  assert.equal(deploySteps[downloadIndex].with?.name, 'docs-site-dist')
  assert.equal(deploySteps[downloadIndex].with?.path, 'docs-site/dist')
  const artifactVerifyIndex = deploySteps.findIndex(
    (step) => step.name === 'Verify the downloaded artifact'
  )
  assert.ok(artifactVerifyIndex > downloadIndex, 'downloaded artifact must be verified')
  const setupNodeIndex = deploySteps.findIndex((step) =>
    step.uses?.startsWith('actions/setup-node@')
  )
  assert.ok(setupNodeIndex > checkoutIndex, 'pinned Node setup must follow checkout')
  assert.ok(
    artifactVerifyIndex > setupNodeIndex,
    'artifact verification must use the pinned Node version rather than a runner default'
  )
  assert.ok(
    String(deploySteps[artifactVerifyIndex].run).includes(
      'node scripts/check-docs-site-deployment.mjs --root docs-site/dist'
    ),
    'artifact verification must use the content checker'
  )
  assert.ok(
    fullInstallIndex > artifactVerifyIndex,
    'deployment install must follow artifact verification'
  )
  assert.ok(fullInstallIndex >= 0, 'deploy job must install the locked deployment package')
  assert.ok(deployIndex > fullInstallIndex, 'deployment must run after the frozen install')
  assert.ok(liveVerifyIndex > deployIndex, 'live content verification must run after deployment')
  assert.ok(
    String(deploySteps[liveVerifyIndex].run).includes(
      'node scripts/check-docs-site-deployment.mjs'
    ),
    'live verification must use the production content checker'
  )

  for (const job of [build, deploy]) {
    for (const checkout of stepsOf(job).filter((step) =>
      step.uses?.startsWith('actions/checkout@')
    )) {
      assert.equal(
        checkout.with?.['persist-credentials'],
        false,
        'checkout must not persist a token where install scripts can read it'
      )
    }
  }
  for (const step of [...buildSteps, ...deploySteps].filter((step) => step.uses)) {
    const ref = step.uses.split('@')[1] ?? ''
    assert.match(ref, /^[0-9a-f]{40}$/, `${step.uses} must be pinned to a full commit SHA`)
  }
})

test('Cloudflare credentials are step-scoped and deployment uses locked wrangler', () => {
  const doc = loadWorkflow()
  const deploy = doc.jobs.deploy
  assert.equal(deploy.env, undefined, 'deploy job-level env must not carry credentials')
  const steps = stepsOf(deploy)
  const deployStep = steps.find((step) => step.name === 'Deploy docs.openflare.app')
  assert.ok(deployStep, 'deploy step missing')
  assert.deepEqual(deployStep.env, {
    CLOUDFLARE_API_TOKEN: '${{ secrets.CLOUDFLARE_API_TOKEN }}',
    CLOUDFLARE_ACCOUNT_ID: '${{ secrets.CLOUDFLARE_ACCOUNT_ID }}',
    WRANGLER_SEND_METRICS: 'false',
  })
  assert.match(
    deployStep.run ?? '',
    /pnpm --dir docs-site\/deploy exec wrangler deploy --config \.\.\/wrangler\.jsonc/
  )
  assert.match(deployStep.run ?? '', /docs-production must define CLOUDFLARE_API_TOKEN/)
  assert.doesNotMatch(
    deployStep.run ?? '',
    /echo[^\n]*\$CLOUDFLARE_API_TOKEN/,
    'the API token must never be printed'
  )

  const serialized = JSON.stringify(doc)
  assert.equal(
    serialized.match(/secrets\.CLOUDFLARE_API_TOKEN/g)?.length,
    1,
    'CLOUDFLARE_API_TOKEN must be referenced exactly once'
  )
  assert.equal(
    serialized.match(/secrets\.CLOUDFLARE_ACCOUNT_ID/g)?.length,
    1,
    'CLOUDFLARE_ACCOUNT_ID must be referenced exactly once'
  )

  const packageJson = JSON.parse(
    readFileSync(join(root, 'docs-site', 'deploy', 'package.json'), 'utf8')
  )
  assert.match(
    packageJson.dependencies?.wrangler ?? '',
    /^\d+\.\d+\.\d+$/,
    'wrangler must be an exact locked dependency, not a range'
  )
  const deployLock = parse(
    readFileSync(join(root, 'docs-site', 'deploy', 'pnpm-lock.yaml'), 'utf8')
  )
  assert.equal(
    deployLock.importers?.['.']?.dependencies?.wrangler?.specifier,
    packageJson.dependencies.wrangler,
    'the deploy lockfile must pin the same exact wrangler version'
  )
  const sitePackageJson = JSON.parse(readFileSync(join(root, 'docs-site', 'package.json'), 'utf8'))
  assert.equal(
    sitePackageJson.devDependencies?.wrangler,
    undefined,
    'the deployment tool must stay out of the Astro package so it cannot change build peer resolution'
  )
})

test('CI docs build proves the same content checker before merge', () => {
  const ci = loadCiWorkflow()
  const docs = ci.jobs.docs
  assert.ok(docs, 'CI docs job missing')
  const commands = commandLines(docs)
  const buildIndex = commands.findIndex((command) =>
    command.includes('DOCS_STRICT=1 pnpm --dir docs-site run build')
  )
  const verifyIndex = commands.findIndex((command) =>
    command.includes('node scripts/check-docs-site-deployment.mjs --root docs-site/dist')
  )
  assert.ok(buildIndex >= 0, 'CI docs build command missing')
  assert.ok(verifyIndex > buildIndex, 'CI must validate the built docs output')
  assert.equal(
    docs.if,
    "${{ !cancelled() && needs.changes.outputs.docs_site != 'false' }}",
    'the required docs lane must fail open when the changes job cannot emit outputs'
  )
  const checkout = stepsOf(docs).find((step) => step.uses?.startsWith('actions/checkout@'))
  assert.equal(
    checkout?.with?.['persist-credentials'],
    false,
    'the docs install/build lane must not expose persisted checkout credentials'
  )
  const filterRun = String(ci.jobs.changes?.steps?.[0]?.run ?? '')
  for (const path of [
    'docs-site/*',
    'scripts/check-docs-site-deployment.mjs',
    '.github/workflows/docs-site.yml',
  ]) {
    assert.ok(filterRun.includes(path), `CI changes detection must run the docs proof for ${path}`)
  }
})

// Execute the real in-workflow verification block against dummy actors and
// refs, with `gh` stubbed to report a chosen repository role. Push events are
// authorized by the protected main ref; only manual dispatches consult the
// collaborator API.
function runVerification(script, env, role) {
  const dir = mkdtempSync(join(tmpdir(), 'docs-deploy-authorization-'))
  try {
    const stub = join(dir, 'gh')
    writeFileSync(
      stub,
      [
        '#!/bin/sh',
        'case "$*" in',
        '  *"/collaborators/"*"/permission"*) printf "%s\\n" "$STUB_ROLE" ;;',
        '  *) echo "unexpected gh invocation: $*" >&2; exit 9 ;;',
        'esac',
        '',
      ].join('\n')
    )
    chmodSync(stub, 0o755)
    const scriptPath = join(dir, 'verify.sh')
    writeFileSync(scriptPath, script)
    return spawnSync('bash', [scriptPath], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
        GH_TOKEN: 'dummy-token',
        GITHUB_REPOSITORY: 'example/example',
        STUB_ROLE: role,
        ...env,
      },
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function verificationScript() {
  const job = loadWorkflow().jobs.deploy
  const script = stepsOf(job).find((step) => step.name === VERIFY_STEP)?.run ?? ''
  assert.ok(script, 'docs deployment actor verification script missing')
  return script
}

test('docs deployment authorization accepts reviewed pushes and admin main dispatches only', () => {
  const script = verificationScript()

  const push = runVerification(
    script,
    { EVENT_NAME: 'push', REF: 'refs/heads/main', ACTOR: 'merge-actor' },
    'write'
  )
  assert.equal(push.status, 0, `reviewed main push must be accepted:\n${push.stdout}${push.stderr}`)
  assert.match(push.stdout, /reviewed push/)

  const admin = runVerification(
    script,
    { EVENT_NAME: 'workflow_dispatch', REF: 'refs/heads/main', ACTOR: 'dummy-admin' },
    'admin'
  )
  assert.equal(
    admin.status,
    0,
    `admin main dispatch must be accepted:\n${admin.stdout}${admin.stderr}`
  )

  const feature = runVerification(
    script,
    { EVENT_NAME: 'workflow_dispatch', REF: 'refs/heads/feature-work', ACTOR: 'dummy-admin' },
    'admin'
  )
  assert.notEqual(
    feature.status,
    0,
    `feature-branch dispatch must be refused:\n${feature.stdout}${feature.stderr}`
  )

  const maintain = runVerification(
    script,
    { EVENT_NAME: 'workflow_dispatch', REF: 'refs/heads/main', ACTOR: 'dummy-maintainer' },
    'maintain'
  )
  assert.equal(
    maintain.status,
    0,
    `maintain-role main dispatch must be accepted:\n${maintain.stdout}${maintain.stderr}`
  )

  const writeRole = runVerification(
    script,
    { EVENT_NAME: 'workflow_dispatch', REF: 'refs/heads/main', ACTOR: 'dummy-writer' },
    'write'
  )
  assert.notEqual(
    writeRole.status,
    0,
    `write-role manual dispatch must be refused:\n${writeRole.stdout}${writeRole.stderr}`
  )
})

test('production documentation page reads are bounded', async () => {
  await assert.rejects(
    () => readLimitedResponseText(new Response('x'.repeat(65)), 64),
    /documentation page exceeded 64 bytes/
  )
  assert.equal(await readLimitedResponseText(new Response('x'.repeat(64)), 64), 'x'.repeat(64))
})

function writePage(rootDir, pagePath, body) {
  const file = join(rootDir, pagePath.replace(/^\/+|\/+$/g, ''), 'index.html')
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `<!doctype html><html><body>${body}</body></html>`)
}

function runContentCheck(rootDir) {
  return spawnSync(
    process.execPath,
    [join(root, 'scripts', 'check-docs-site-deployment.mjs'), '--root', rootDir],
    { encoding: 'utf8' }
  )
}

test('docs content checker accepts split HTML markers from the current documentation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'docs-content-check-pass-'))
  try {
    writePage(
      dir,
      '/getting-started/quickstart/',
      '<code>git clone --depth 1 --branch</code> <code>openflare-compose.tar.gz</code> <code>image-digests.txt.sigstore.json</code> of-host sign<span>-</span>in form'
    )
    writePage(
      dir,
      '/guides/local-development/',
      '<code>.of/</code> <code>of-runtime-*</code> <code>--of-host-bin</code>'
    )
    writePage(
      dir,
      '/reference/cli/',
      '<code>wrangler.config.ts</code> <code>of upgrade</code> <code>--site</code> <code>of login</code> <code>of whoami</code> <code>of kv namespace list</code> <code>of r2 object list</code> <code>of d1 migrations apply</code> <code>of queues list</code>'
    )
    const result = runContentCheck(dir)
    assert.equal(result.status, 0, `content check must pass:\n${result.stdout}${result.stderr}`)
    assert.match(result.stdout, /documentation content verified/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('docs content checker rejects a missing --root value instead of probing production', () => {
  const result = spawnSync(
    process.execPath,
    [join(root, 'scripts', 'check-docs-site-deployment.mjs'), '--root'],
    { encoding: 'utf8' }
  )
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /--root requires a directory/)
  assert.doesNotMatch(
    result.stderr + result.stdout,
    /docs\.openflare\.app.*documentation content check failed/
  )
})

test('docs content checker rejects the retired local-development documentation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'docs-content-check-fail-'))
  try {
    writePage(
      dir,
      '/getting-started/quickstart/',
      '<code>openflare-compose.tar.gz</code> <code>image-digests.txt.sigstore.json</code> of-host sign-in form'
    )
    writePage(dir, '/guides/local-development/', '<code>.vrt/</code> <code>--vrt-host-bin</code>')
    writePage(
      dir,
      '/reference/cli/',
      '<code>of login</code> <code>of whoami</code> <code>of kv namespace list</code> <code>of r2 object list</code> <code>of d1 migrations apply</code> <code>of queues list</code>'
    )
    const result = runContentCheck(dir)
    assert.notEqual(result.status, 0, 'retired documentation markers must fail the content check')
    assert.match(result.stderr, /\/guides\/local-development\/: missing marker/)
    assert.match(result.stderr, /"\.of\/"/)
    assert.match(result.stderr, /\/reference\/cli\/: missing marker/)
    assert.match(result.stderr, /"wrangler\.config\.ts"/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
