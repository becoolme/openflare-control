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

function reportCounts(stdout: string) {
  return Object.fromEntries(
    [...stdout.matchAll(/^([a-z0-9-]+): (\d+)$/gm)]
      .filter((m) => Number(m[2]) > 0)
      .map((m) => [m[1], Number(m[2])])
  )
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
    expect(reportCounts(result.stdout)).toEqual({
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

  it('reports copy, layout, accessibility and translation rules', () => {
    const root = fixture({
      'components/Rows.vue': `<script setup lang="ts">
const label = t('job.retry') + ' (' + count + ')'
const size = bytes / 1024
const limit = 5 * 1024 * 1024
const timer = setInterval(tick, 1000)
const noun = n === 1 ? '' : 's'
function copy(text: string) {
  void navigator.clipboard.writeText(text)
}
</script>
<template>
  <span>{{ took }}ms</span>
  <span>{{ new Date(at).toISOString() }}</span>
  <span>{{ row.level }}</span>
  <div v-for="(p, i) in ports" :key="i"><input v-model="p.port" /></div>
  <li v-for="(line, i) in notes" :key="i">{{ line }}</li>
  <a href="#" @click.prevent="more">More</a>
  <div class="card" @click="open">Open</div>
  <div class="backdrop" @click="close" />
  <tr @click="open"><td><button type="button">Open</button></td></tr>
  <span style="color: #fff">x</span>
  <span style="color: var(--t1, #fff)">y</span>
</template>
<style>
.chart { --base: #3d9fd0; box-shadow: 0 2px 8px rgb(0 0 0 / 0.1); }
</style>
`,
      'locales/en.ts': `export default {
  'a.suffix': ' (default)',
  'a.loading': 'Loading...',
}
`,
      'locales/zh-CN.ts': `export default {
  'a.suffix': '\uff08\u9ed8\u8ba4\uff09',
  'a.loading': '\u52a0\u8f7dAPI\u4e2d\u2026',
}
`,
      'locales/zh-TW.ts': `export default {
  'a.suffix': '\uff08\u9ed8\u8a8d\uff09',
  'a.loading': '\u8f09\u5165\u4e2d\u2026',
}
`,
    })
    const result = runGuard(['--root', root, '--report'])
    expect(result.status, result.stderr).toBe(0)
    expect(reportCounts(result.stdout)).toEqual({
      'locale-format': 1,
      'raw-enum-text': 1,
      'catalog-plural': 1,
      'string-concat-copy': 1,
      'catalog-fragment': 1,
      'catalog-typography': 1,
      'unit-literal': 1,
      'raw-bytes-math': 1,
      'raw-clipboard': 1,
      'index-key': 1,
      'a11y-interactive': 2,
      'raw-interval': 1,
      'hardcoded-color': 2,
      'zh-spacing': 2,
      'zh-glossary': 1,
    })
    expect(result.stdout).toContain('components/Rows.vue:15: v-for="(p, i) in ports" :key="i"')
    expect(result.stdout).toContain('locales/en.ts:2: a.suffix: \u00ab (default)\u00bb')
  })

  it('prints a non-gating translation audit', () => {
    const root = fixture({
      'locales/en.ts': `export default {
  'a.one': 'Disconnect',
  'a.two': 'Disconnect',
  'a.three': 'Service props',
}
`,
      'locales/zh-CN.ts': `export default {
  'a.one': '\u65ad\u5f00',
  'a.two': '\u65ad\u5f00\u8fde\u63a5',
  'a.three': 'Service props',
}
`,
      'locales/zh-TW.ts': `export default {
  'a.one': '\u4e2d\u65b7',
  'a.two': '\u4e2d\u65b7',
  'a.three': '\u670d\u52d9\u5c6c\u6027',
}
`,
    })
    const result = runGuard(['--root', root, '--audit'])
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain('zh-CN inconsistent: 1')
    expect(result.stdout).toContain('zh-CN untranslated: 1')
    expect(result.stdout).toContain('zh-TW inconsistent: 0')
    expect(result.stdout).toContain('a.three: Service props')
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
