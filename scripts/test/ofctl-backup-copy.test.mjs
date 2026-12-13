// ofctl backup-copy permission regression tests. `docker cp` applies the
// artifact's archived mode to the extracted file, so the copy is verified
// and chmodded only after the bytes land; the copy must therefore happen
// inside a private 0700 directory. A PATH double for docker records the
// parent directory it was asked to write into.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = new URL('../..', import.meta.url).pathname

test('backup artifact copy stays inside a private 0700 directory until chmodded', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ofctl-backup-copy-'))
  try {
    const bin = join(dir, 'bin')
    const output = join(dir, 'out')
    mkdirSync(bin)
    mkdirSync(output)
    const content = 'plaintext artifact carrying PLANE_SECRETS_KEY\n'
    const sha = createHash('sha256').update(content).digest('hex')
    // The double pretends to be `docker cp`: it writes the artifact bytes
    // with the loose mode a tar entry could carry and records the mode of
    // the directory it was pointed at — the exposure window the fix closes.
    // Paths are baked in: the controlled docker environment strips every
    // variable except PATH and HOME, so no out-of-band channel survives.
    writeFileSync(join(dir, 'source-artifact'), content)
    writeFileSync(
      join(bin, 'docker'),
      `#!/bin/bash
if [[ $1 == cp ]]; then
  dest=$3
  parent=$(dirname -- "$dest")
  mode=$(stat -c '%a' "$parent" 2>/dev/null || stat -f '%Lp' "$parent")
  printf '%s' "$mode" > '${dir}/parent-mode'
  cat '${dir}/source-artifact' > "$dest"
  chmod 0644 "$dest"
  exit 0
fi
exit 1
`
    )
    chmodSync(join(bin, 'docker'), 0o755)

    const script = `
      set -euo pipefail
      source '${join(root, 'scripts/install/lib/core.sh')}'
      source '${join(root, 'scripts/install/lib/cli.sh')}'
      ofctl_backup_copy_artifact plane-container openflare-backup-x.tar.gz '${sha}' '${output}' >/dev/null
    `
    const run = spawnSync('bash', ['-c', script], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      encoding: 'utf8',
    })
    assert.equal(run.status, 0, `copy failed: ${run.stderr}`)

    // The write window was contained: docker cp wrote into a 0700 directory,
    // never directly into the shared output directory.
    assert.equal(readFileSync(join(dir, 'parent-mode'), 'utf8'), '700')
    // The final artifact is private, and the private staging dir is gone.
    assert.equal(statSync(join(output, 'openflare-backup-x.tar.gz')).mode & 0o777, 0o600)
    assert.deepEqual(
      readdirSync(output).filter((n) => n.startsWith('.ofctl-copy.')),
      []
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
