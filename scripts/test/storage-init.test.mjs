// Unit tests for the all-in-one storage-init walk: entries removed by a
// concurrent writer are skipped, other errors stay fatal, and symlinks are
// never followed when ownership or modes are changed.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import {
  JOURNALD_DROPIN_CONTENT,
  JOURNALD_DROPIN_NAME,
  ensureJournaldDropIn,
  openEntry,
  walkTree,
} from '../../deploy/docker/all-in-one/storage-init.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const script = join(root, 'deploy', 'docker', 'all-in-one', 'storage-init.mjs')
const mode = (path) => statSync(path).mode & 0o7777
const isRoot = typeof process.getuid === 'function' && process.getuid() === 0
const hasGit = spawnSync('git', ['--version'], { stdio: 'ignore' }).status === 0

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'openflare-storage-init-unit-'))
  try {
    return fn(dir)
  } finally {
    chmodSync(dir, 0o700)
    rmSync(dir, { recursive: true, force: true })
  }
}

test('importing storage-init does not run the normalizer', () => {
  // The import above would have thrown on the missing /config-root mount.
  assert.equal(typeof walkTree, 'function')
})

test('walkTree skips entries removed concurrently after the directory was listed', () => {
  withTempDir((dir) => {
    const tree = join(dir, 'tree')
    mkdirSync(join(tree, 'sub', 'deeper'), { recursive: true })
    for (const name of ['a', 'b', 'c', 'd']) {
      writeFileSync(join(tree, name), name, { mode: 0o600 })
    }
    writeFileSync(join(tree, 'sub', 'deeper', 'x'), 'x', { mode: 0o600 })
    const visited = []
    let removed = false
    const removeEverythingElse = (relativePath) => {
      if (removed) return
      removed = true
      // The first visited child deletes every other listed entry, including
      // a whole subtree, before the walk reaches them.
      for (const name of ['a', 'b', 'c', 'd', 'sub']) {
        if (name !== relativePath) rmSync(join(tree, name), { recursive: true, force: true })
      }
    }
    const walked = walkTree(tree, {
      directory: (_info, relativePath) => {
        visited.push(relativePath)
        if (relativePath !== '') removeEverythingElse(relativePath)
        return null
      },
      file: (info, relativePath) => {
        visited.push(relativePath)
        removeEverythingElse(relativePath)
        return { mode: (info.mode & 0o7777) | 0o040 }
      },
    })
    assert.equal(walked, true)
    assert.equal(visited[0], '')
    assert.equal(visited.length, 2, `only the root and the first child are visited: ${visited}`)
    const survivor = join(tree, visited[1])
    if (visited[1] !== 'sub') assert.equal(mode(survivor), 0o640)
  })
})

test('walkTree treats a root that vanished or is not a directory as nothing to do', () => {
  withTempDir((dir) => {
    const plans = {
      directory: () => assert.fail('no directory'),
      file: () => assert.fail('no file'),
    }
    assert.equal(walkTree(join(dir, 'missing'), plans), false)
    writeFileSync(join(dir, 'file'), 'x')
    assert.equal(walkTree(join(dir, 'file'), plans), false)
    assert.equal(walkTree(join(dir, 'file', 'below'), plans), false)
  })
})

test('walkTree keeps errors other than concurrent removal fatal', { skip: isRoot }, () => {
  withTempDir((dir) => {
    const tree = join(dir, 'tree')
    mkdirSync(join(tree, 'locked'), { recursive: true })
    chmodSync(join(tree, 'locked'), 0o000)
    try {
      assert.throws(
        () => walkTree(tree, { directory: () => null, file: () => null }),
        (error) => error.code === 'EACCES'
      )
    } finally {
      chmodSync(join(tree, 'locked'), 0o700)
    }
  })
})

test('openEntry never follows a symlink and checks the entry type', () => {
  withTempDir((dir) => {
    const target = join(dir, 'target')
    const targetDir = join(dir, 'target-dir')
    writeFileSync(target, 'x', { mode: 0o600 })
    mkdirSync(targetDir)
    symlinkSync(target, join(dir, 'link'))
    symlinkSync(targetDir, join(dir, 'link-dir'))
    assert.equal(openEntry(join(dir, 'link'), 'file'), null)
    assert.equal(openEntry(join(dir, 'link-dir'), 'directory'), null)
    assert.equal(openEntry(join(dir, 'missing'), 'file'), null)
    assert.equal(openEntry(target, 'directory'), null)
    assert.equal(openEntry(targetDir, 'file'), null)
    const opened = openEntry(target, 'file')
    assert.ok(opened?.info.isFile())
    closeSync(opened.fd)
  })
})

test('walkTree leaves symlink targets untouched', () => {
  withTempDir((dir) => {
    const outsideFile = join(dir, 'outside-file')
    const outsideDir = join(dir, 'outside-dir')
    writeFileSync(outsideFile, 'secret', { mode: 0o600 })
    mkdirSync(outsideDir, { mode: 0o700 })
    writeFileSync(join(outsideDir, 'inner'), 'x', { mode: 0o600 })
    chmodSync(outsideDir, 0o700)
    const tree = join(dir, 'tree')
    mkdirSync(tree)
    symlinkSync(outsideFile, join(tree, 'file-link'))
    symlinkSync(outsideDir, join(tree, 'dir-link'))
    writeFileSync(join(tree, 'real'), 'x', { mode: 0o600 })
    const plans = {
      directory: () => ({ mode: 0o777 }),
      file: () => ({ mode: 0o666 }),
    }
    assert.equal(walkTree(tree, plans), true)
    assert.equal(mode(join(tree, 'real')), 0o666)
    assert.equal(mode(outsideFile), 0o600)
    assert.equal(mode(outsideDir), 0o700)
    assert.equal(mode(join(outsideDir, 'inner')), 0o600)
    // A root that is itself a symlink is not followed either.
    assert.equal(walkTree(join(tree, 'dir-link'), plans), false)
    assert.equal(mode(outsideDir), 0o700)
  })
})

test(
  'walkTree keeps walking the opened directory when its path is swapped for a symlink',
  { skip: !existsSync('/proc/self/fd') && 'needs /proc/self/fd (Linux)' },
  () => {
    withTempDir((dir) => {
      const outside = join(dir, 'outside')
      mkdirSync(outside)
      writeFileSync(join(outside, 'victim'), 'x', { mode: 0o600 })
      const tree = join(dir, 'tree')
      mkdirSync(join(tree, 'sub'), { recursive: true })
      writeFileSync(join(tree, 'sub', 'own'), 'x', { mode: 0o600 })
      walkTree(tree, {
        directory: (_info, relativePath) => {
          if (relativePath === 'sub') {
            // After `sub` is opened, replace its path with a symlink to a
            // directory outside the tree before its entries are listed.
            renameSync(join(tree, 'sub'), join(tree, 'moved'))
            symlinkSync(outside, join(tree, 'sub'))
          }
          return null
        },
        file: () => ({ mode: 0o666 }),
      })
      assert.equal(mode(join(outside, 'victim')), 0o600)
      assert.equal(mode(join(tree, 'moved', 'own')), 0o666)
    })
  }
)

test('storage-init never modifies the target of a symlink planted in a normalized tree', () => {
  withTempDir((dir) => {
    const dirs = {}
    for (const name of ['config', 'workspace', 'state', 'backups', 'assets', 'bundles', 'edge']) {
      dirs[name] = join(dir, name)
      mkdirSync(dirs[name])
    }
    const outside = join(dir, 'outside')
    writeFileSync(outside, 'host secret', { mode: 0o600 })
    const outsideDir = join(dir, 'outside-dir')
    mkdirSync(outsideDir)
    chmodSync(outsideDir, 0o700)
    mkdirSync(join(dirs.config, 'config'))
    symlinkSync(outside, join(dirs.config, 'config', 'planted'))
    symlinkSync(outsideDir, join(dirs.config, 'planted-dir'))
    symlinkSync(outside, join(dirs.workspace, 'planted'))
    symlinkSync(outside, join(dirs.state, 'planted'))
    symlinkSync(outside, join(dirs.assets, 'planted'))
    symlinkSync(outside, join(dirs.edge, 'edge-token'))
    const before = statSync(outside)
    execFileSync(process.execPath, [script], {
      env: {
        ...process.env,
        OPENFLARE_STORAGE_INIT_CONFIG_ROOT: dirs.config,
        OPENFLARE_STORAGE_INIT_CHECKOUT: join(dir, 'no-checkout'),
        OPENFLARE_STORAGE_INIT_WORKSPACE: dirs.workspace,
        OPENFLARE_STORAGE_INIT_STATE: dirs.state,
        OPENFLARE_STORAGE_INIT_BACKUPS: dirs.backups,
        OPENFLARE_STORAGE_INIT_ASSETS: dirs.assets,
        OPENFLARE_STORAGE_INIT_BUNDLES: dirs.bundles,
        OPENFLARE_STORAGE_INIT_EDGE: dirs.edge,
      },
      stdio: 'pipe',
    })
    const after = statSync(outside)
    assert.equal(after.mode & 0o7777, 0o600)
    assert.equal(after.uid, before.uid)
    assert.equal(after.gid, before.gid)
    assert.equal(mode(outsideDir), 0o700)
    assert.equal(mode(dirs.config), 0o770, 'the real tree is still normalized')
  })
})

test(
  'updater-repair mode normalizes only config, checkout and updater state',
  { skip: !hasGit && 'git unavailable' },
  () => {
    withTempDir((dir) => {
      const configRoot = join(dir, 'config')
      const checkout = join(dir, 'checkout')
      const state = join(dir, 'state')
      const runtimeDirs = {
        backups: join(dir, 'backups'),
        workspace: join(dir, 'workspace'),
        assets: join(dir, 'assets'),
        bundles: join(dir, 'bundles'),
        edge: join(dir, 'edge'),
      }
      mkdirSync(join(configRoot, 'secrets'), { recursive: true })
      mkdirSync(join(checkout, 'scripts'), { recursive: true })
      mkdirSync(join(state, 'jobs'), { recursive: true })
      for (const runtimeDir of Object.values(runtimeDirs)) {
        mkdirSync(runtimeDir)
        chmodSync(runtimeDir, 0o777)
      }
      writeFileSync(join(configRoot, '.env'), 'X=1\n', { mode: 0o600 })
      writeFileSync(join(state, 'jobs', 'job.json'), '{}\n', { mode: 0o644 })
      writeFileSync(join(checkout, 'scripts', 'x.sh'), '#!/bin/sh\n', { mode: 0o644 })
      writeFileSync(join(checkout, 'untracked-local'), 'local secret\n', { mode: 0o600 })
      execFileSync('git', ['init', '-q', checkout])
      execFileSync('git', ['-C', checkout, 'add', 'scripts/x.sh'])
      chmodSync(state, 0o755)
      chmodSync(join(state, 'jobs'), 0o755)
      chmodSync(checkout, 0o755)

      execFileSync(process.execPath, [script, '--updater-repair'], {
        env: {
          ...process.env,
          OPENFLARE_STORAGE_INIT_CONFIG_ROOT: configRoot,
          OPENFLARE_STORAGE_INIT_CHECKOUT: checkout,
          OPENFLARE_STORAGE_INIT_STATE: state,
          OPENFLARE_STORAGE_INIT_BACKUPS: runtimeDirs.backups,
          OPENFLARE_STORAGE_INIT_WORKSPACE: runtimeDirs.workspace,
          OPENFLARE_STORAGE_INIT_ASSETS: runtimeDirs.assets,
          OPENFLARE_STORAGE_INIT_BUNDLES: runtimeDirs.bundles,
          OPENFLARE_STORAGE_INIT_EDGE: runtimeDirs.edge,
        },
        stdio: 'pipe',
      })

      assert.equal(mode(configRoot), 0o770)
      assert.equal(mode(join(configRoot, '.env')), 0o640)
      assert.equal(mode(state), 0o750)
      assert.equal(mode(join(state, 'jobs', 'job.json')), 0o640)
      assert.equal(mode(checkout), 0o775)
      assert.equal(mode(join(checkout, 'scripts', 'x.sh')), 0o664)
      assert.equal(mode(join(checkout, 'untracked-local')), 0o600)
      for (const runtimeDir of Object.values(runtimeDirs)) {
        assert.equal(
          mode(runtimeDir),
          0o777,
          'updater repair must not require or touch runtime volumes'
        )
      }
    })
  }
)

test('storage-init refuses unknown arguments before touching storage', () => {
  const result = spawnSync(process.execPath, [script, '--unexpected'], { encoding: 'utf8' })
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /unknown storage-init arguments: --unexpected/)
})

test('storage-init writes the host journald drop-in when the mount is present', () => {
  withTempDir((dir) => {
    const journald = join(dir, 'journald')
    mkdirSync(journald)
    assert.equal(ensureJournaldDropIn(journald), true)
    const path = join(journald, JOURNALD_DROPIN_NAME)
    assert.equal(readFileSync(path, 'utf8'), JOURNALD_DROPIN_CONTENT)
    assert.match(readFileSync(path, 'utf8'), /^\[Journal\]\nSystemMaxUse=1G\n$/)
    assert.equal(mode(path), 0o644)
    // Upgrades rerun storage-init; identical content is left untouched.
    assert.equal(ensureJournaldDropIn(journald), false)
    assert.equal(readFileSync(path, 'utf8'), JOURNALD_DROPIN_CONTENT)

    // The mount may be absent (fresh-parity reference, non-systemd host).
    assert.equal(ensureJournaldDropIn(join(dir, 'missing')), false)
    assert.equal(ensureJournaldDropIn(''), false)

    const linked = join(dir, 'journald-link')
    symlinkSync(journald, linked)
    assert.throws(() => ensureJournaldDropIn(linked), /not a real directory/)

    const outside = join(dir, 'outside')
    writeFileSync(outside, 'keep', { mode: 0o600 })
    rmSync(path)
    symlinkSync(outside, path)
    assert.throws(() => ensureJournaldDropIn(journald), /not a regular file/)
    assert.equal(readFileSync(outside, 'utf8'), 'keep')
  })
})
