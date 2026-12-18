// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const SCRIPT = join(process.cwd(), '../../scripts/check-console-i18n.mjs')
const tempRoots: string[] = []

function fixture(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), 'openflare-i18n-guard-'))
  tempRoots.push(root)
  for (const [rel, content] of Object.entries(files)) {
    const path = join(root, 'apps/console/app', rel)
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, content)
  }
  return root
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

describe('console template i18n guard', () => {
  it('passes on the repository sources with only the recorded allowlist', () => {
    const result = runGuard()
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain('Console i18n guard passed')
  })

  it('flags user-visible text and visible attributes in a file without useI18n', () => {
    const root = fixture({
      'components/Bad.vue': `<template>
  <section>
    <h2>Source settings</h2>
    <input placeholder="Repository" :aria-label="'Save draft'" />
    <button>{{ status === 'Active' ? 'Pause' : 'Resume' }}</button>
  </section>
</template>
<script setup lang="ts"></script>
`,
    })
    const result = runGuard(['--root', root])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('components/Bad.vue')
    expect(result.stderr).toContain('Source settings')
    expect(result.stderr).toContain('placeholder="Repository"')
    expect(result.stderr).toContain('Save draft')
    expect(result.stderr).toContain('Active')
  })

  it('allows a localized file and a file that only renders interpolations', () => {
    const root = fixture({
      'components/Good.vue': `<script setup lang="ts">
import { useI18n } from '~/composables/useI18n'
const { t } = useI18n()
</script>
<template>
  <section>
    <h2>{{ t('appSource.title') }}</h2>
    <p>{{ t('appSource.pushHint') }}</p>
  </section>
</template>
`,
      'components/Wrapper.vue': `<template>
  <section><slot /></section>
</template>
`,
    })
    const result = runGuard(['--root', root])
    expect(result.status, result.stderr).toBe(0)
  })

  it('rejects browser-native confirm, alert and prompt calls in app source', () => {
    const root = fixture({
      'pages/Bad.vue': `<script setup lang="ts">
function go() {
  window.confirm('Sure?')
}
</script>
<template>
  <div />
</template>
`,
      'components/BadTs.ts': `export function ask() {
  confirm('Sure?')
}
export function warn() {
  window.alert('Heads up')
}
export function name() {
  return prompt('Name?')
}
`,
    })
    const result = runGuard(['--root', root])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('pages/Bad.vue:3: window.confirm')
    expect(result.stderr).toContain('components/BadTs.ts:2: confirm')
    expect(result.stderr).toContain('components/BadTs.ts:5: window.alert')
    expect(result.stderr).toContain('components/BadTs.ts:8: prompt')
  })

  it('ignores browser-dialog text inside comments and unrelated identifiers', () => {
    const root = fixture({
      'components/Clean.vue': `<script setup lang="ts">
// window.confirm('not a call')
/* window.alert('still a comment') */
const confirmValue = false
const alertText = confirmValue ? 'yes' : 'no'
</script>
<template>
  <div />
</template>
`,
      'utils/clean.ts': `// confirm('not a call')
/* window.alert('still a comment') */
export const confirmValue = false
export const alertText = confirmValue ? 'yes' : 'no'
`,
    })
    const result = runGuard(['--root', root])
    expect(result.status, result.stderr).toBe(0)
  })
})
