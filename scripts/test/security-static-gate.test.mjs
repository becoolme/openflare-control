import assert from 'node:assert/strict'
import test from 'node:test'
import {
  forbiddenFindings,
  missingRequiredTokens,
  dependencyFloorProblems,
  scanReleaseSecurity,
  sqlTemplateInterpolationFindings,
  zodMemoryGateProblems,
} from '../release/security-static-gate.mjs'

test('required-token detector is sensitive to a removed invariant', () => {
  assert.deepEqual(missingRequiredTokens('alpha beta', ['alpha', 'gamma']), ['gamma'])
  assert.deepEqual(
    missingRequiredTokens('alpha beta alpha', [
      { token: 'alpha', min: 2 },
      { token: 'beta', min: 2 },
    ]),
    ['beta']
  )
})

test('forbidden-pattern detector catches shell execution and unbounded Hono body parsing', () => {
  assert.ok(
    forbiddenFindings(
      'apps/plane/src/example.ts',
      'const body = await c.req.json()\nimport { exec } from "node:child_process"\nexec("ls", { shell: true })'
    ).length >= 3
  )
  assert.equal(
    forbiddenFindings(
      'apps/git-runner/lib/example.mjs',
      'import { execFile } from "node:child_process"\nspawn(cmd, args, { shell: false })'
    ).length,
    0
  )
})

test('SQL query templates reject bare interpolation and accept the audited fragment boundary', () => {
  const file = 'apps/plane/src/admin/example.ts'
  const approvedImport = "import { sqlFragment } from '../sqlFragment.js'\n"
  assert.equal(
    sqlTemplateInterpolationFindings(
      file,
      'await client.query(`select ${table} where id=$1`, [id])'
    ).length,
    1
  )
  assert.ok(
    forbiddenFindings(file, 'await client.query(`select ${table} where id=$1`, [id])').some(
      (finding) => finding.includes('outside sqlFragment')
    )
  )
  assert.equal(
    sqlTemplateInterpolationFindings(
      file,
      `${approvedImport}await client.query(\`select \${sqlFragment(table)} where id=$1\`, [id])`
    ).length,
    0
  )
  assert.equal(
    sqlTemplateInterpolationFindings(
      file,
      'await client.query(`select 1 from plane_examples where id=$1`, [id])'
    ).length,
    0
  )
  assert.equal(
    sqlTemplateInterpolationFindings(file, 'await c.req.query(`key${suffix}`)').length,
    0
  )
  assert.equal(
    sqlTemplateInterpolationFindings(file, 'await database.query(`select ${table}`)').length,
    1
  )
  assert.equal(
    sqlTemplateInterpolationFindings(file, 'await req.query(`select ${table}`)').length,
    1
  )
  assert.equal(
    sqlTemplateInterpolationFindings(
      file,
      "import { sqlFragment } from './not-sql-fragment.js'\n" +
        'await client.query(`select ${sqlFragment(table)}`)'
    ).length,
    1
  )
  assert.equal(
    sqlTemplateInterpolationFindings(
      file,
      "import type { sqlFragment } from '../sqlFragment.js'\n" +
        'await client.query(`select ${sqlFragment(table)}`)'
    ).length,
    1
  )
  assert.equal(
    sqlTemplateInterpolationFindings(
      file,
      "import { sqlFragment as auditedSql } from '../sqlFragment.js'\n" +
        'await client.query(`select ${auditedSql(table)}`)'
    ).length,
    0
  )
})

test('SQL query template gate follows pool receivers, wrappers, and every interpolation', () => {
  const file = 'apps/plane/src/example.ts'
  const approvedImport = "import { sqlFragment } from './sqlFragment.js'\n"
  assert.equal(
    sqlTemplateInterpolationFindings(
      file,
      `${approvedImport}await deps.pool.query(\`select \${sqlFragment(columns)} where kind=\${kind}\`)`
    ).length,
    1
  )
  assert.equal(
    sqlTemplateInterpolationFindings(file, 'await pool.query((`select ${columns}`) as string)')
      .length,
    1
  )
  assert.equal(
    sqlTemplateInterpolationFindings(file, 'await db.query(tag`select ${columns}`)').length,
    1
  )
  assert.equal(
    sqlTemplateInterpolationFindings(
      file,
      `${approvedImport}await db.query(\`select \${sqlFragment(columns)}\`)`
    ).length,
    0
  )
  assert.equal(
    sqlTemplateInterpolationFindings(file, 'await db.query({ text: `select ${columns}` })').length,
    1
  )
  assert.equal(
    sqlTemplateInterpolationFindings(
      file,
      `${approvedImport}await db.query({ text: \`select \${sqlFragment(columns)}\` })`
    ).length,
    0
  )
  assert.equal(
    sqlTemplateInterpolationFindings(file, 'await logstore.query({ filter: `x${suffix}` })').length,
    0
  )
  assert.equal(
    sqlTemplateInterpolationFindings(file, 'await runner.query<Row>(`select ${columns}`)').length,
    1
  )
  assert.equal(
    sqlTemplateInterpolationFindings(
      file,
      `${approvedImport}await lock.query<Row>(\`select \${sqlFragment(columns)}\`)`
    ).length,
    0
  )
})

test('zod floor rejects the memory-exhaustion advisory range and accepts the fixed floor', () => {
  assert.equal(
    zodMemoryGateProblems('x/package.json', '{"dependencies":{"zod":"^3.25.76"}}').length,
    1
  )
  assert.equal(
    zodMemoryGateProblems('x/package.json', '{"dependencies":{"zod":"^4.6.6"}}').length,
    0
  )
  assert.equal(
    dependencyFloorProblems(
      'x/package.json',
      '{"dependencies":{"zod":"<4.6.6 || >=4.6.6"}}',
      'zod',
      [4, 6, 6],
      'test'
    ).length,
    1
  )
})

test('the real tree currently satisfies the release security static gate', () => {
  assert.deepEqual(scanReleaseSecurity(), [])
})

test('pull request preview invariants fail the gate when fork gating or secret isolation is removed', async () => {
  const { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const root = mkdtempSync(join(tmpdir(), 'preview-gate-'))
  try {
    mkdirSync(join(root, 'apps/plane/src/gitProviders'), { recursive: true })
    mkdirSync(join(root, 'apps/git-runner/lib'), { recursive: true })
    mkdirSync(join(root, 'packages/control/src'), { recursive: true })
    const real = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8')
    writeFileSync(
      join(root, 'apps/plane/src/gitPreviews.ts'),
      real('apps/plane/src/gitPreviews.ts')
        .replace('pr.isFork && approvedSha !== pr.headSha', 'false')
        .replace('buildEnvironment: null', 'buildEnvironment: binding.build_environment')
    )
    writeFileSync(
      join(root, 'apps/plane/src/gitProviders/shared.ts'),
      real('apps/plane/src/gitProviders/shared.ts').replace(
        'isFork: input.isFork ?? true',
        'isFork: input.isFork ?? false'
      )
    )
    writeFileSync(
      join(root, 'apps/git-runner/lib/gitClone.mjs'),
      real('apps/git-runner/lib/gitClone.mjs').replace('isPreviewFetchRef(input.fetchRef)', 'true')
    )
    const problems = scanReleaseSecurity(root).join('\n')
    for (const token of [
      'pr.isFork && approvedSha !== pr.headSha',
      'buildEnvironment: null',
      'isFork: input.isFork ?? true',
      'isPreviewFetchRef(input.fetchRef)',
    ]) {
      assert.ok(problems.includes(`missing invariant ${JSON.stringify(token)}`), token)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
