import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { formatScanResult, scanRepository } from '../check-sanitized.mjs'

const internalHost = ['colo', '001'].join('')
const internalAgentDir = ['super', 'powers'].join('')

function withFixture(files, body) {
  const root = mkdtempSync(join(tmpdir(), 'sanitized-guard-'))
  try {
    for (const [relative, content] of Object.entries(files)) {
      const target = join(root, relative)
      mkdirSync(join(target, '..'), { recursive: true })
      writeFileSync(target, content)
    }
    body(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

test('sanitized guard scans the public repository tree and reports success', () => {
  const root = join(import.meta.dirname, '..', '..')
  const result = scanRepository(root)
  assert.deepEqual(result.problems, [])
  assert.ok(result.deployFiles > 0)
  assert.match(formatScanResult(result), /public files are sanitized/)
})

test('sanitized guard rejects internal host names in docs and workflows', () => {
  withFixture(
    {
      'docs/install.md': `Run this on ${internalHost} before release.\n`,
      '.github/workflows/install.yml': `# verify on ${internalHost}\nname: test\n`,
    },
    (root) => {
      const result = scanRepository(root)
      assert.equal(result.problems.length, 2)
      assert.match(result.problems[0], /internal verification host name/)
      assert.match(result.problems[1], /internal verification host name/)
    }
  )
})

test('sanitized guard rejects internal agent working directories and references', () => {
  withFixture(
    {
      [`docs/${internalAgentDir}/plan.md`]: 'A clean plan body.\n',
      'tests/reference.md': `See docs/${internalAgentDir}/plan.md for details.\n`,
      '.gitignore': `docs/${internalAgentDir}/\n`,
    },
    (root) => {
      const result = scanRepository(root)
      assert.ok(
        result.problems.some(
          (problem) =>
            problem.includes(`docs/${internalAgentDir}/plan.md`) &&
            problem.includes('internal agent working directory')
        )
      )
      assert.ok(
        result.problems.some(
          (problem) =>
            problem.includes('tests/reference.md') &&
            problem.includes('internal agent working directory reference')
        )
      )
      assert.ok(
        !result.problems.some((problem) => problem.includes('.gitignore')),
        'the ignore rule may name the directory'
      )
    }
  )
})

test('sanitized guard still rejects private deploy details outside deploy', () => {
  const privateAddress = ['10', '20', '30', '40'].join('.')
  withFixture(
    {
      'deploy/k8s/leak.yaml': `value: ${privateAddress}\n`,
      'docs/example.md': `value: ${privateAddress}\n`,
    },
    (root) => {
      const result = scanRepository(root)
      assert.equal(result.problems.length, 1)
      assert.match(result.problems[0], /^deploy\/k8s\/leak\.yaml: private 10\/8 host address/)
    }
  )
})

test('sanitized guard skips git-ignored local working files', () => {
  withFixture(
    {
      '.gitignore': `docs/${internalAgentDir}/\n`,
      [`docs/${internalAgentDir}/plan.md`]: `local notes for ${internalHost}\n`,
      'docs/public.md': 'Public documentation.\n',
    },
    (root) => {
      execFileSync('git', ['init', '-q'], { cwd: root })
      const result = scanRepository(root)
      assert.deepEqual(result.problems, [])
    }
  )
})
