// Regression coverage for issue #2357: install and upgrade documentation must
// match what the bootstrap, installer and ofctl actually do. These checks fail
// on the pre-fix docs: missing sudo -E, the mislabelled verified bootstrap path,
// manual COMPOSE_PROFILES edits, a stale ofctl after a manual upgrade, missing
// reference material and incomplete installer option rows.
//
//   node --test scripts/test/install-upgrade-docs.test.mjs

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const read = (file) => readFileSync(join(root, file), 'utf8')

const bootstrapDocs = [
  'README.md',
  'README.zh-CN.md',
  'docs/operations.md',
  'docs/one-click-installation.zh-CN.md',
  'docs-site/src/content/docs/docker/one-click-install.md',
  'docs-site/src/content/docs/reference/ofctl.md',
]

function assertIncludesAll(text, needles, label) {
  for (const needle of needles) {
    assert.ok(text.includes(needle), `${label} missing ${needle}`)
  }
}

test('documented bootstrap commands run under sudo -E and document the install directory override', () => {
  for (const file of bootstrapDocs) {
    const text = read(file)
    assert.ok(text.includes('| sudo -E sh'), `${file} still pipes the bootstrap without sudo -E`)
    assert.ok(
      text.includes('OPENFLARE_VERSION=$tag sudo -E sh install'),
      `${file} still runs the verified bootstrap without sudo -E`
    )
    assert.ok(
      text.includes('OPENFLARE_OFCTL_INSTALL_DIR'),
      `${file} does not document OPENFLARE_OFCTL_INSTALL_DIR`
    )
  }
})

test('the docs-site one-click page labels the plain bootstrap as trust-on-first-use and shows the verified flow', () => {
  const text = read('docs-site/src/content/docs/docker/one-click-install.md')
  assert.match(text, /trust-on-first-use/i)
  assertIncludesAll(
    text,
    [
      'curl -fsSL https://github.com/becoolme/openflare-control/releases/latest/download/install | sudo -E sh',
      'install.sha256',
      'install.sigstore.json',
      'sha256sum -c install.sha256',
      'cosign verify-blob --bundle install.sigstore.json',
      'OPENFLARE_VERSION=$tag sudo -E sh install',
    ],
    'docs-site one-click page'
  )
  assert.ok(
    !text.includes('The verified bootstrap path'),
    'the plain curl | sh path is not the verified bootstrap path'
  )
})

test('enabling the updater uses the ofctl reconfigure path instead of a manual COMPOSE_PROFILES edit', () => {
  const upgrades = read('docs-site/src/content/docs/operations/upgrades.md')
  assertIncludesAll(
    upgrades,
    [
      'sudo ofctl upgrade --enable-updater',
      'OPENFLARE_ENABLE_UPDATER',
      'ofctl install --reconfigure --enable-updater',
    ],
    'docs-site upgrades page'
  )
  assert.doesNotMatch(
    upgrades,
    /uncomment `COMPOSE_PROFILES=update`/,
    'manual COMPOSE_PROFILES edits are reverted by the next reconfigure'
  )

  for (const file of ['docs/operations.md', 'docs/upgrades.md']) {
    const text = read(file)
    assert.ok(
      text.includes('ofctl upgrade --enable-updater'),
      `${file} still tells operators to edit COMPOSE_PROFILES by hand`
    )
    assert.doesNotMatch(
      text,
      /uncomment `?COMPOSE_PROFILES=update/,
      `${file} still tells operators to edit COMPOSE_PROFILES by hand`
    )
  }
})

test('manual upgrade and rollback replace the installed ofctl with a verified release asset', () => {
  const upgrades = read('docs-site/src/content/docs/operations/upgrades.md')
  const manualUpgrade = upgrades.slice(
    upgrades.indexOf('## Manual upgrade'),
    upgrades.indexOf('## Manual rollback')
  )
  assertIncludesAll(
    manualUpgrade,
    [
      'OPENFLARE_OFCTL_PATH',
      'ofctl.sha256',
      'ofctl.sigstore.json',
      'sha256sum -c ofctl.sha256',
      'cosign verify-blob --bundle',
      'install -m 0755',
      'sudo "$ofctl_dest" --version',
    ],
    'manual upgrade section'
  )
  const manualRollback = upgrades.slice(
    upgrades.indexOf('## Manual rollback'),
    upgrades.indexOf('## Releases, prereleases and pinning')
  )
  assertIncludesAll(
    manualRollback,
    ['stale-CLI', 'step 6 under Manual upgrade'],
    'manual rollback section'
  )
})

test('docs-site publishes and links the ofctl operator CLI reference', () => {
  const config = read('docs-site/astro.config.mjs')
  assert.ok(config.includes("slug: 'reference/ofctl'"), 'ofctl page is not in the sidebar')
  const page = read('docs-site/src/content/docs/reference/ofctl.md')
  assertIncludesAll(
    page,
    [
      'ofctl install',
      'ofctl status [--json]',
      'ofctl doctor',
      'ofctl start / stop / restart [s]',
      'ofctl logs [s] [-f] [--since T]',
      'ofctl upgrade',
      'ofctl rollback [--to TAG]',
      'ofctl repair-updater',
      'ofctl config get KEY',
      'ofctl config set KEY VALUE',
      'ofctl config keys',
      'ofctl backup [--output DIR]',
      'ofctl restore --prepare ARCHIVE --sha256 HEX',
      'ofctl restore --confirm --plan FILE',
      'ofctl uninstall [--purge-data [--confirm-purge]]',
      'OPENFLARE_OFCTL_INSTALL_DIR',
      'OPENFLARE_RELEASE_REPO',
      'OPENFLARE_COSIGN_SHA256',
      'OPENFLARE_SIGSTORE_TRUSTED_ROOT',
      'E_RELEASE_MISMATCH',
      'E_RELEASE_UPGRADE_BYPASS',
    ],
    'ofctl reference page'
  )
})

test('Chinese README covers ofctl, ports and login, Kubernetes and the security model', () => {
  const readme = read('README.zh-CN.md')
  assertIncludesAll(
    readme,
    [
      '## 开发者 CLI 与运维 CLI（ofctl）',
      '## 在 Kubernetes 上部署',
      '## 安全模型',
      '127.0.0.1:8788',
      '127.0.0.1:8787',
      'CONSOLE_AUTH_PASSWORD',
      'sudo -E sh',
      'OPENFLARE_OFCTL_INSTALL_DIR',
      'install.sha256',
      'cosign verify-blob --bundle install.sigstore.json',
      'OPENFLARE_VERSION=$tag sudo -E sh install',
      'of-k8s-check.mjs',
      'PLANE_ADMIN_TOKEN',
      'PLANE_SIGNING_SECRET',
      'PLANE_SECRETS_KEY',
      'docs/security/assurance-case.md',
    ],
    'README.zh-CN.md'
  )

  const quickstart = read('docs/quickstart.zh-CN.md')
  assertIncludesAll(
    quickstart,
    ['127.0.0.1:8788', 'CONSOLE_AUTH_PASSWORD', "grep '^CONSOLE_AUTH_PASSWORD=' .env"],
    'docs/quickstart.zh-CN.md'
  )
})

test('forwarded subcommand lists match installer_ofctl_subcommand', () => {
  const cli = read('scripts/install/lib/cli.sh')
  const match = cli.match(/installer_ofctl_subcommand\(\)\s*\{([\s\S]*?)\n\}/)
  assert.ok(match, 'installer_ofctl_subcommand not found')
  const caseBody = match[1].slice(match[1].indexOf('case ${1:-} in'), match[1].indexOf('esac'))
  const expected = [
    ...new Set(
      [...caseBody.replace(/\\\n\s*/g, '').matchAll(/^\s*([a-z|-]+)\)/gm)]
        .flatMap((branch) => branch[1].split('|').map((token) => token.trim()))
        .filter(Boolean)
    ),
  ]
  for (const command of ['install', 'config', 'backup', 'restore', 'repair-updater']) {
    assert.ok(expected.includes(command), `expected subcommand list is missing ${command}`)
  }
  assert.ok(expected.includes('doctor'), 'expected subcommand list is missing doctor')

  const readme = read('README.md')
  const readmeList = readme.slice(
    readme.indexOf('compatibility shim: it forwards'),
    readme.indexOf('to `ofctl`', readme.indexOf('compatibility shim: it forwards'))
  )
  const args = read('scripts/install/lib/args.sh')
  const argsList = args.slice(
    args.indexOf('Operator subcommands are forwarded to ofctl:'),
    args.indexOf('USAGE', args.indexOf('Operator subcommands are forwarded to ofctl:'))
  )
  const shim = read('scripts/install.sh')
  const shimHeader = shim.split('\n').slice(0, 10).join('\n')

  for (const command of expected) {
    for (const [label, text] of [
      ['README.md', readmeList],
      ['scripts/install/lib/args.sh', argsList],
      ['scripts/install.sh', shimHeader],
    ]) {
      assert.match(
        text,
        new RegExp(`(^|[^a-z-])${command}([^a-z-]|$)`),
        `${label} forwarded subcommand list is missing ${command}`
      )
    }
  }
})

test('installer options reference matches the installer environment variables', () => {
  const options = read('docs-site/src/content/docs/docker/installer-options.md')
  assertIncludesAll(
    options,
    [
      'OPENFLARE_HOST_CHANGE_BACKUP_MODE',
      'OPENFLARE_SKIP_HOST_CHANGE_BACKUP',
      '--disable-containers-with-active-workers',
      'OPENFLARE_ALLOW_DISABLE_CONTAINERS_WITH_ACTIVE_WORKERS',
      '--no-import-acme-json-dry-run',
      'OPENFLARE_IMPORT_ACME_JSON_DRY_RUN=0',
    ],
    'installer options reference'
  )
  assert.ok(
    !/optional pre-release suffix/.test(options),
    'installer assets are only shipped with stable tags'
  )
  const releaseRow = options.split('\n').find((line) => line.startsWith('| `--release-tag TAG`'))
  assert.ok(releaseRow, '--release-tag row missing')
  assert.match(releaseRow, /stable/, '--release-tag row must state the stable-tag contract')
})

test('README naming section does not confuse readers with internal codenames or legacy runtimes', () => {
  const readme = read('README.md')
  const naming = readme.slice(readme.indexOf('## Naming'), readme.indexOf('## Repository layout'))
  assert.ok(naming.includes('openflare-*'), 'Naming must describe user-facing names')
  assert.ok(!/internal codename/i.test(naming), 'Naming must not call OF an internal codename')
  assert.ok(!/\bWDL\b/.test(naming), 'Naming must not mention the legacy WDL runtime')
})
