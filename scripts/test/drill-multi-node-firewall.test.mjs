import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { access, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'

const run = promisify(execFile)
const scriptPath = new URL('../drill-multi-node.sh', import.meta.url)
const script = await readFile(scriptPath, 'utf8')

function firewallClearFunction() {
  const start = script.indexOf('firewall_clear() {')
  const end = script.indexOf('\n}\n', start)
  assert.ok(start >= 0 && end > start, 'firewall_clear function found')
  return script.slice(start, end + 2)
}

test('firewall_clear parses iptables -S lines without evaluating them', async () => {
  const fn = firewallClearFunction()
  assert.doesNotMatch(fn, /\beval\b/)

  const dir = await mkdtemp(join(tmpdir(), 'of-drill-firewall-'))
  try {
    const bin = join(dir, 'bin')
    const callLog = join(dir, 'calls.log')
    const marker = join(dir, 'injected-marker')
    await mkdir(bin, { recursive: true })
    const fakeIptables = [
      '#!/usr/bin/env bash',
      'if [ "$1" = "-S" ]; then',
      '  cat <<RULES',
      `-A DOCKER-USER -s 10.0.0.1/32 -m comment --comment "of-drill \\$(touch ${marker})" -j ACCEPT`,
      '-A DOCKER-USER -i lxdbr0 -m comment --comment of-drill -j ACCEPT',
      '-A DOCKER-USER -s 10.0.0.2/32 -m comment --comment "other-rule" -j ACCEPT',
      '-P DOCKER-USER ACCEPT',
      'RULES',
      '  exit 0',
      'fi',
      '{',
      "  printf 'CALL'",
      '  for arg in "$@"; do printf \'\\037%s\' "$arg"; done',
      "  printf '\\n'",
      '} >> "$IPTABLES_CALL_LOG"',
      '',
    ].join('\n')
    const fakePath = join(bin, 'iptables')
    await writeFile(fakePath, fakeIptables)
    await chmod(fakePath, 0o755)
    const fnPath = join(dir, 'firewall-clear.sh')
    await writeFile(fnPath, `${fn}\n`)
    await run('bash', ['-c', `set -euo pipefail\nsource "${fnPath}"\nfirewall_clear of-drill\n`], {
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH ?? ''}`,
        IPTABLES_CALL_LOG: callLog,
      },
    })
    let injected = true
    try {
      await access(marker)
    } catch {
      injected = false
    }
    assert.equal(injected, false, 'comment text must never be shell-evaluated')
    const calls = (await readFile(callLog, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => line.replace(/^CALL/, '').split('\x1f').slice(1))
    assert.deepEqual(calls, [
      [
        '-D',
        'DOCKER-USER',
        '-s',
        '10.0.0.1/32',
        '-m',
        'comment',
        '--comment',
        `of-drill $(touch ${marker})`,
        '-j',
        'ACCEPT',
      ],
      [
        '-D',
        'DOCKER-USER',
        '-i',
        'lxdbr0',
        '-m',
        'comment',
        '--comment',
        'of-drill',
        '-j',
        'ACCEPT',
      ],
    ])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
