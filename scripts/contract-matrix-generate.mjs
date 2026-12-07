#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { generateMatrix, renderPlan, stableStringify } from '../contract/lib/matrix.mjs'

import { compileResources, loadResourceInputs } from '../contract/lib/resources.mjs'
import { requireRuntimeRoot } from './contract-runtime-root.mjs'

const root = process.cwd()
const check = process.argv.includes('--check')
const matrix = generateMatrix(root)
const surface = execFileSync(
  path.join(root, 'apps/plane/node_modules/.bin/tsx'),
  [path.join(root, 'apps/plane/src/contractMatrix/discoverSurface.ts')],
  { cwd: root, encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 }
)
const outDir = path.join(root, 'contract/generated')
const parsedSurface = JSON.parse(surface)
const resources = compileResources(
  loadResourceInputs(root, requireRuntimeRoot(root), parsedSurface, matrix)
)
if (resources.errors.length) throw new Error(resources.errors.join('\n'))
const scopedRoutes = parsedSurface.routes
  .filter((route) => route.path.includes('{teamId}'))
  .map((route) => ({
    method: route.method,
    path: route.path,
    scopes: ['cellId', 'teamId', 'name', 'key'].filter((part) => route.path.includes(`{${part}}`)),
  }))
  .sort((a, b) => `${a.method} ${a.path}`.localeCompare(`${b.method} ${b.path}`))
const workerEnvPilot = scopedRoutes.filter((route) =>
  /^\/api\/v1\/cells\/\{cellId\}\/teams\/\{teamId\}\/workers\/\{name\}\/(vars|secrets)(\/\{key\})?$/.test(
    route.path
  )
)
const securityScope = `${JSON.stringify(
  {
    schemaVersion: 1,
    source: 'contract/generated/surface.json',
    scopedTeamRouteCount: scopedRoutes.length,
    scopedRoutes,
    pilots: {
      workerEnvDualTenant: {
        description:
          'Every discovered worker vars/secrets route scoped by cell+team+worker must reject the same worker name under a second tenant and under a second cell before reading or mutating state.',
        routes: workerEnvPilot,
      },
      memberBasicCsrf: {
        description:
          'Basic member credentials are ambient console credentials; state-changing requests must require x-openflare-console-request: 1.',
        header: 'x-openflare-console-request',
        applicable: true,
      },
    },
  },
  null,
  2
)}\n`
const files = {
  'resources.json': `${JSON.stringify(resources.index, null, 2)}\n`,
  'resource-matrix.json': `${JSON.stringify(resources.cases, null, 2)}\n`,
  'security-scope.json': securityScope,
  'surface.json': surface,
  'plan.json': `${JSON.stringify(matrix, null, 2)}\n`,
  'coverage.json': `${JSON.stringify(matrix.pairwise, null, 2)}\n`,
  'matrix.stable.json': renderPlan(matrix),
  'coverage.md': renderCoverage(matrix),
}

function renderCoverage(matrix) {
  const lines = [
    '# Contract matrix coverage',
    '',
    `Plan digest: \`${matrix.planDigest}\``,
    `Definitions digest: \`${matrix.definitionsDigest}\``,
    '',
    '| model | cases | required pairs | covered pairs | required triples missing |',
    '| --- | ---: | ---: | ---: | ---: |',
  ]
  for (const item of matrix.pairwise) {
    const v = item.verification
    lines.push(
      `| ${item.modelId} | ${v.caseCount} | ${v.requiredPairs} | ${v.coveredPairs} | ${v.triplesMissing.length} |`
    )
  }
  lines.push('', 'Generated deterministically by `pnpm contract:matrix:generate`.', '')
  return lines.join('\n')
}

let failed = false
for (const [name, content] of Object.entries(files)) {
  const file = path.join(outDir, name)
  if (check) {
    if (!existsSync(file) || readFileSync(file, 'utf8') !== content) {
      console.error(`contract matrix generated file is stale: ${path.relative(root, file)}`)
      failed = true
    }
  } else {
    mkdirSync(outDir, { recursive: true })
    writeFileSync(file, content)
    console.log(`wrote ${path.relative(root, file)}`)
  }
}
if (failed) {
  console.error('run `pnpm contract:matrix:generate` and review the deterministic diff')
  process.exit(1)
}
console.log(`contract matrix digest ${matrix.planDigest} cases=${matrix.cases.length}`)
if (!matrix.pairwise.every((item) => item.verification.ok)) {
  console.error(`pairwise verification failed: ${stableStringify(matrix.pairwise)}`)
  process.exit(1)
}
