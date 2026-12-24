// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const SCRIPT = join(process.cwd(), '../../scripts/check-console-ux.mjs')
const tempRoots: string[] = []

function fixture(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), 'openflare-ux-guard-'))
  tempRoots.push(root)
  for (const [rel, content] of Object.entries(files)) {
    const path = join(root, 'apps/console/app', rel)
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, content)
  }
  return root
}

function writeBaseline(root: string, files: Record<string, Record<string, number>>) {
  const path = join(root, 'baseline.json')
  writeFileSync(path, JSON.stringify({ schemaVersion: 1, files }, null, 2))
  return path
}

function runGuard(args: string[] = []) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: process.cwd(),
    encoding: 'utf8',
  })
}

afterEach(() => {
  while (tempRoots.length) rmSync(tempRoots.pop()!, { recursive: true, force: true })
})

const badComponent = `<script setup lang="ts">
async function load() {
  try {
    await refresh()
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  }
}
const when = new Date().toLocaleString()
</script>
<template>
  <UiBadge>{{ job.status }}</UiBadge>
  <UiButton variant="primary" style="background: var(--err)">Delete</UiButton>
  <p class="mono">PLANE_EXAMPLE=on</p>
</template>
<style>
.x { background: var(--err); }
</style>
`

const cleanComponent = `<script setup lang="ts">
// ux-lint-ignore: locale-format machine-readable export stamp
const stamp = new Date().toLocaleString('en-US')
const when = new Date().toLocaleString(locale.value)
</script>
<template>
  <UiBadge>{{ statusLabel(job.status) }}</UiBadge>
  <UiButton variant="danger">{{ t('common.delete') }}</UiButton>
  <!-- ux-lint-ignore: raw-enum-text the value is a user-chosen name -->
  <span>{{ job.state }}</span>
</template>
`

describe('console UX guard', () => {
  it('passes on the repository sources at the recorded baseline', () => {
    const result = runGuard()
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain('Console UX guard passed')
  })

  it('reports each rule in components, script helpers and catalogs', () => {
    const root = fixture({
      'components/Bad.vue': badComponent,
      'utils/copy.ts': `export const title = 'Rollout partially applied here'
export const keyed = t('rollout.partial')
export const withFallback = msg('rollout.partial', 'Rollout partially applied here')
`,
      'locales/en.ts': `export default {
  'a.setup': "Set OF_SETUP_TOKEN in the server's .env",
  'a.count': '{count} file(s) uploaded',
  'a.window': 'Window (s)',
}
`,
      'locales/zh-CN.ts': `export default {
  'a.cell': '\\u5355\\u5143 {cell} cell',
  'a.ok': '\\u6b63\\u5e38',
}
`,
    })
    const result = runGuard(['--root', root, '--report'])
    expect(result.status, result.stderr).toBe(0)
    const counts = Object.fromEntries(
      [...result.stdout.matchAll(/^([a-z-]+): (\d+)$/gm)].map((m) => [m[1], Number(m[2])])
    )
    expect(counts).toEqual({
      'raw-error-text': 2,
      'locale-format': 1,
      'inline-danger-style': 1,
      'raw-enum-text': 1,
      'script-copy': 1,
      'zh-term': 1,
      'operator-hint': 3,
      'catalog-plural': 1,
    })
    expect(result.stdout).toContain('components/Bad.vue:12: {{ job.status }}')
    expect(result.stdout).toContain('utils/copy.ts:1:')
    expect(result.stdout).toContain('locales/en.ts:3: a.count: file(s)')
  })

  it('honours ux-lint-ignore and skips localized code', () => {
    const root = fixture({ 'components/Clean.vue': cleanComponent })
    const result = runGuard(['--root', root, '--baseline', writeBaseline(root, {})])
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain('Console UX guard passed')
  })

  it('fails on a finding above the baseline and names its location', () => {
    const root = fixture({ 'components/Bad.vue': badComponent })
    const baseline = writeBaseline(root, {
      'components/Bad.vue': {
        'raw-error-text': 2,
        'locale-format': 1,
        'inline-danger-style': 1,
        'operator-hint': 1,
      },
    })
    const result = runGuard(['--root', root, '--baseline', baseline])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('components/Bad.vue: raw-enum-text 1 > baseline 0')
    expect(result.stderr).toContain('apps/console/app/components/Bad.vue:12: {{ job.status }}')
  })

  it('fails on a stale baseline after a reduction and regenerates it with --write', () => {
    const root = fixture({ 'components/Clean.vue': cleanComponent })
    const baseline = writeBaseline(root, { 'components/Clean.vue': { 'raw-error-text': 1 } })
    const stale = runGuard(['--root', root, '--baseline', baseline])
    expect(stale.status).toBe(1)
    expect(stale.stderr).toContain('baseline is stale')

    const write = runGuard(['--root', root, '--baseline', baseline, '--write'])
    expect(write.status, write.stderr).toBe(0)
    expect(JSON.parse(readFileSync(baseline, 'utf8')).files).toEqual({})
    expect(runGuard(['--root', root, '--baseline', baseline]).status).toBe(0)
  })
})
