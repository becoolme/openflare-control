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
  assert.match(
    resolve,
    /repos\/\$\{env\.REPOSITORY\}\/releases/,
    'must resolve from GitHub releases'
  )
  assert.doesNotMatch(resolve, /git tag|git fetch --tags/, 'git tags are not published releases')
  assert.match(resolve, /\.draft == false and \.prerelease == false/)
  assert.match(resolve, /\.name == "image-digests\.txt"/)
  assert.match(resolve, /slice\(0, 2\)/, 'must default to the two previous releases')
  assert.ok(
    (workflow.jobs.resolve.steps ?? []).every((step) => step.with?.['fetch-depth'] === undefined),
    'release resolution needs no git history'
  )
  assert.match(commands(workflow.jobs.upgrade), /scripts\/e2e-upgrade\.mjs/)
  assert.match(commands(workflow.jobs.upgrade), /--baseline/)
  assert.match(commands(workflow.jobs.upgrade), /--candidate/)
})

test('upgrade e2e runs a chained long-hop leg from the furthest baseline', () => {
  const workflow = load('.github/workflows/upgrade-e2e.yml')
  const resolve = commands(workflow.jobs.resolve)
  assert.match(resolve, /longHop: true/, 'matrix must include a chained long-hop leg')
  assert.match(
    resolve,
    /\[\.\.\.new Set\(requested\.filter\(\(tag\) => tag !== candidate\)\)\]\.sort\(compareStableDescending\)/,
    'manual baseline lists must be sorted semantically before closest/furthest legs are chosen'
  )
  assert.match(
    resolve,
    /baseline: baselines\[baselines\.length - 1\]/,
    'the chained leg starts at the furthest supported baseline'
  )
  assert.match(
    resolve,
    /via: baselines\.slice\(0, -1\)\.reverse\(\)\.join\(','\)/,
    'the chained leg passes every newer intermediate release in ascending order'
  )
  const upgrade = commands(workflow.jobs.upgrade)
  assert.match(upgrade, /LONG_HOP_VIA/)
  assert.match(upgrade, /--via "\$LONG_HOP_VIA"/)
  assert.match(
    resolve,
    /include\[include\.length - 1\]\.stateDiff = true/,
    'the longest leg diffs the upgraded install against a fresh candidate install (#2283)'
  )
  assert.match(upgrade, /args\+=\(--state-diff\)/)
  assert.match(upgrade, /scripts\/test\/upgrade-state-diff\.test\.mjs/)
  const script = readFileSync(new URL('scripts/e2e-upgrade.mjs', root), 'utf8')
  const drive = readFileSync(new URL('scripts/upgrade/updater-drive.mjs', root), 'utf8')
  const runner = readFileSync(new URL('scripts/upgrade/chain-update-runner.mjs', root), 'utf8')
  assert.match(script, /normalizeUpgradeChain/)
  assert.match(script, /runHistoricalUpdaterUpdate/)
  assert.match(script, /runUpdaterUpdate\(deployment, targetVersion, updateOptions\)/)
  assert.match(script, /for \(const targetVersion of chain\.targets\)/)
  assert.match(script, /--via is not combinable with --git-deploy/)
  assert.match(script, /--via is not combinable with --rollback/)
  assert.match(drive, /updaterApi\('GET', '\/v1\/status'\)/)
  assert.match(drive, /updaterSelfRefresh/)
  assert.match(drive, /refresh\.state !== 'verified'/)
  assert.match(drive, /updaterApi\('POST', '\/v1\/update'/)
  assert.match(drive, /'exec', '-d', '-T', 'updater'/)
  assert.match(runner, /store\.create\(targetVersion\)/)
  assert.match(runner, /performUpdate\(job, store/)
})

test('upgrade e2e runs one git-deploy leg from the closest previous release (#812)', () => {
  const workflow = load('.github/workflows/upgrade-e2e.yml')
  const resolve = commands(workflow.jobs.resolve)
  assert.match(resolve, /gitDeploy: true/, 'closest baseline must also run with git deploy')
  assert.match(resolve, /baselines\[0\]/, 'git-deploy leg uses the closest previous release')
  const upgrade = commands(workflow.jobs.upgrade)
  assert.match(upgrade, /GIT_DEPLOY/)
  assert.match(upgrade, /--git-deploy/)
  const script = readFileSync(new URL('scripts/e2e-upgrade.mjs', root), 'utf8')
  assert.match(script, /--git-deploy/)
  assert.match(script, /assertZeroRestarts/)
  assert.match(script, /probePlaneBootSecrets/)
  assert.match(script, /root-owned 0600 before upgrade/)
})

test('upgrade e2e exercises postgres_password migration and verifies backups', () => {
  const script = readFileSync(new URL('scripts/e2e-upgrade.mjs', root), 'utf8')
  const drill = readFileSync(new URL('scripts/verify-backup-drill.mjs', root), 'utf8')
  assert.match(script, /postgresPasswordSecretPath\(configRoot\)/)
  assert.match(script, /assertPostgresPasswordSecretMaterialized/)
  assert.match(script, /rmSync\(postgresPasswordSecretPath\(configRoot\), \{ force: true \}\)/)
  assert.match(script, /postgres_password secret file is absent before upgrade/)
  assert.doesNotMatch(
    script,
    /writeFileSync\(\s*join\(configRoot, 'secrets', 'postgres_password'\)/,
    'the baseline deployment must not seed the migrated secret file'
  )
  assert.match(script, /backup\.requestedAt/)
  assert.match(script, /verifyBackupDrill/)
  assert.match(drill, /BACKUP_PG_PASSWORD_FILE=\/run\/secrets\/postgres_password/)
  assert.match(drill, /docker', \['inspect', '--format', '\{\{json \.Config\.Env\}\}'/)
})

test('upgrade e2e runs a rollback leg from the closest previous release (#2062)', () => {
  const workflow = load('.github/workflows/upgrade-e2e.yml')
  const resolve = commands(workflow.jobs.resolve)
  assert.match(
    resolve,
    /include\.push\(\{ baseline: baselines\[0\], candidate, rollback: true \}\)/,
    'rollback leg uses the closest previous release'
  )
  const upgrade = commands(workflow.jobs.upgrade)
  assert.match(upgrade, /ROLLBACK_E2E/)
  assert.match(upgrade, /--rollback/)
  const script = readFileSync(new URL('scripts/e2e-upgrade.mjs', root), 'utf8')
  assert.match(script, /--rollback/)
  assert.match(script, /requesting updater rollback/)
  assert.match(script, /restored legacy config permissions/)
  assert.match(script, /ROLLBACK_REQUIRES_BACKUP/)
  assert.match(script, /assertLegacyConfigModes/)
  assert.match(script, /legacy rollback config mode/)
})

test('stable and rc release notes point manual-compose upgrades at --upgrade-env', () => {
  const workflow = load('.github/workflows/release-images.yml')
  const steps = workflow.jobs['release-assets'].steps ?? []
  for (const name of ['Publish the stable installer assets', 'Publish the rc digest asset']) {
    const step = steps.find((entry) => entry.name === name)
    assert.ok(step, `${name} step missing`)
    for (const pattern of [
      /node scripts\/all-in-one-setup\.mjs --upgrade-env/,
      /plain `docker compose up`/,
      /postgres_password/,
      /without rotating secrets/,
    ]) {
      assert.match(step.run, pattern, `${name} release notes must match ${pattern}`)
    }
  }
})

test('upgrade e2e follows successful default-branch release dispatches', () => {
  const workflow = load('.github/workflows/upgrade-e2e.yml')
  const gate = workflow.jobs.resolve.if
  assert.match(gate, /github\.event\.workflow_run\.conclusion == 'success'/)
  assert.match(
    gate,
    /github\.event\.workflow_run\.event == 'workflow_dispatch'/,
    'release images now publish from a manual dispatch, not a tag push'
  )
  assert.match(
    gate,
    /github\.event\.workflow_run\.head_branch == 'main'/,
    'only default-branch dispatches can publish a candidate release'
  )
  const resolve = commands(workflow.jobs.resolve)
  assert.doesNotMatch(
    resolve,
    /WORKFLOW_REF/,
    'the candidate must come from published releases, not the dispatch ref'
  )
  assert.match(resolve, /published\[0\]/, 'the newest published stable release is the candidate')
  assert.equal(workflow.jobs.upgrade.if, "needs.resolve.outputs.matrix != ''")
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
