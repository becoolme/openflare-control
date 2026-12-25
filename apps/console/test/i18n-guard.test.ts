// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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

function writeBaseline(
  root: string,
  files: Record<string, { template?: number; utility?: number }>
) {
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

const localized = `<script setup lang="ts">
import { useI18n } from '~/composables/useI18n'
const { t } = useI18n()
</script>
<template>
  <section>
    <h2>{{ t('appSource.title') }}</h2>
    <p>{{ t('appSource.pushHint') }}</p>
  </section>
</template>
`

describe('console template i18n guard', { timeout: 30000 }, () => {
  it('passes on the repository sources at the recorded baseline', () => {
    const result = runGuard()
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain('Console i18n guard passed')
  })

  it('flags raw sentences in text, visible attributes and output interpolations', () => {
    const root = fixture({
      'components/Bad.vue': `<template>
  <section>
    <h2>Source settings</h2>
    <input placeholder="Repository" aria-label="Source settings" :title="'Save draft now'" />
    <button>{{ status === 'active' ? 'Pause copying' : 'Resume copying' }}</button>
  </section>
</template>
<script setup lang="ts"></script>
`,
    })
    const result = runGuard(['--root', root])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('components/Bad.vue')
    expect(result.stderr).toContain('Source settings')
    expect(result.stderr).toContain('aria-label="Source settings"')
    expect(result.stderr).toContain('Save draft now')
    expect(result.stderr).toContain('Pause copying')
    expect(result.stderr).not.toContain('placeholder="Repository"')
  })

  it('reports multiline text nodes at the line where the copy starts', () => {
    const root = fixture({
      'components/Bad.vue': `<template>
  <section>
    <h2>
      Source settings
    </h2>
  </section>
</template>
`,
    })
    const result = runGuard(['--root', root])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('components/Bad.vue:4: text "Source settings"')
    expect(result.stderr).not.toContain('components/Bad.vue:3: text "Source settings"')
  })

  it('flags literal window.confirm and window.alert copy', () => {
    const root = fixture({
      'components/Confirming.vue': `<script setup lang="ts">
function remove(name: string) {
  if (window.confirm('Delete this item?')) window.alert(\`Deleted \${name} now\`)
}
</script>
<template><button>Remove</button></template>
`,
    })
    const result = runGuard(['--root', root])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Browser-native confirm/alert/prompt calls are forbidden')
    expect(result.stderr).toContain('components/Confirming.vue:3: window.confirm')
    expect(result.stderr).toContain('components/Confirming.vue:3: window.alert')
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
export function optional() {
  return window?.confirm?.('Really?') && confirm?.('Really?')
}
export function bracketed() {
  return window['alert']('Heads up')
}
`,
    })
    const result = runGuard(['--root', root])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('pages/Bad.vue:3: window.confirm')
    expect(result.stderr).toContain('components/BadTs.ts:2: confirm')
    expect(result.stderr).toContain('components/BadTs.ts:5: window.alert')
    expect(result.stderr).toContain('components/BadTs.ts:8: prompt')
    expect(result.stderr).toContain('components/BadTs.ts:11: window?.confirm')
    expect(result.stderr).toContain('components/BadTs.ts:11: confirm?.(')
    expect(result.stderr).toContain(`components/BadTs.ts:14: window['alert']`)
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

  it('honours adjacent i18n-ignore reasons in templates', () => {
    const root = fixture({
      'components/Intentional.vue': `<template>
  <!-- i18n-ignore: protocol literal shown as documentation -->
  <code>Example protocol</code>
</template>
`,
    })
    const result = runGuard(['--root', root])
    expect(result.status, result.stderr).toBe(0)
  })

  it('allows a localized file and a file that only renders interpolations', () => {
    const root = fixture({
      'components/Good.vue': localized,
      'components/Wrapper.vue': `<template>
  <section><slot /></section>
</template>
`,
    })
    const result = runGuard(['--root', root])
    expect(result.status, result.stderr).toBe(0)
  })

  it('passes at the frozen baseline and rejects both increases and stale reductions', () => {
    const copy = `<template><section><h2>Source settings</h2></section></template>
`
    const root = fixture({ 'components/Bad.vue': copy })
    const baseline = writeBaseline(root, {
      'components/Bad.vue': { template: 1 },
    })
    expect(runGuard(['--root', root, '--baseline', baseline]).status).toBe(0)

    const increased = fixture({
      'components/Bad.vue': copy.replace('</section>', '<p>More copy</p></section>'),
    })
    const increasedResult = runGuard([
      '--root',
      increased,
      '--baseline',
      writeBaseline(increased, {
        'components/Bad.vue': { template: 1 },
      }),
    ])
    expect(increasedResult.status).toBe(1)
    expect(increasedResult.stderr).toContain('template count 2 exceeds baseline 1')

    const reduced = fixture({
      'components/Bad.vue': copy.replace('<h2>Source settings</h2>', '<h2>{{ title }}</h2>'),
    })
    const reducedResult = runGuard([
      '--root',
      reduced,
      '--baseline',
      writeBaseline(reduced, {
        'components/Bad.vue': { template: 1 },
      }),
    ])
    expect(reducedResult.status).toBe(1)
    expect(reducedResult.stderr).toContain('template count 0 is below baseline 1')
    expect(reducedResult.stderr).toContain('check-console-i18n.mjs --write')
  })

  it('checks positional files against only their own baseline entries', () => {
    const copy = `<template><section><h2>Source settings</h2></section></template>`
    const root = fixture({
      'components/Staged.vue': copy,
      'components/Unrelated.vue': `<template><section><h2>Unrelated copy</h2></section></template>`,
    })
    const baseline = writeBaseline(root, {
      'components/Staged.vue': { template: 1 },
      'components/Unrelated.vue': { template: 0 },
    })
    const result = runGuard([
      '--root',
      root,
      '--baseline',
      baseline,
      join(root, 'apps/console/app/components/Staged.vue'),
    ])
    expect(result.status, result.stderr).toBe(0)

    const increased = fixture({
      'components/Staged.vue': copy.replace('</section>', '<p>More copy</p></section>'),
    })
    const increasedResult = runGuard([
      '--root',
      increased,
      '--baseline',
      writeBaseline(increased, {
        'components/Staged.vue': { template: 1 },
      }),
      join(increased, 'apps/console/app/components/Staged.vue'),
    ])
    expect(increasedResult.status).toBe(1)
    expect(increasedResult.stderr).toContain('template count 2 exceeds baseline 1')
  })

  it('checks positional utility files against only their own baseline entries', () => {
    const copy = `export const message = 'Save draft now'
`
    const root = fixture({
      'utils/Staged.ts': copy,
      'utils/Unrelated.ts': `export const message = 'Unrelated copy'
`,
    })
    const baseline = writeBaseline(root, {
      'utils/Staged.ts': { utility: 1 },
      'utils/Unrelated.ts': { utility: 0 },
    })
    const result = runGuard([
      '--root',
      root,
      '--baseline',
      baseline,
      join(root, 'apps/console/app/utils/Staged.ts'),
    ])
    expect(result.status, result.stderr).toBe(0)

    const increased = fixture({
      'utils/Staged.ts': `${copy}export const more = 'More copy'
`,
    })
    const increasedResult = runGuard([
      '--root',
      increased,
      '--baseline',
      writeBaseline(increased, {
        'utils/Staged.ts': { utility: 1 },
      }),
      join(increased, 'apps/console/app/utils/Staged.ts'),
    ])
    expect(increasedResult.status).toBe(1)
    expect(increasedResult.stderr).toContain('utility count 2 exceeds baseline 1')
  })

  it('gives files absent from the baseline zero tolerance', () => {
    const root = fixture({
      'components/New.vue': `<template><h2>New hardcoded copy</h2></template>`,
    })
    const baseline = writeBaseline(root, {
      'components/Existing.vue': { template: 1 },
    })
    const result = runGuard(['--root', root, '--baseline', baseline])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('components/New.vue: template count 1 exceeds baseline 0')
  })

  it('flags sentence-shaped literal copy in utility TypeScript modules', () => {
    const root = fixture({
      'utils/copy.ts': `export function message() {
  return 'Save draft now'
}
`,
    })
    const result = runGuard(['--root', root])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('utils/copy.ts: utility count 1 exceeds baseline 0')
    expect(result.stderr).toContain('utils/copy.ts:2: literal "Save draft now"')
  })

  it('does not treat TypeScript syntax, computed keys or protocol payloads as utility copy', () => {
    const root = fixture({
      'utils/technical.ts': `import value from 'module-without-spaces'

type Mode = 'read only'
const lookup = {
  'source settings': 'x',
  [\`use at least \${7} characters\`]: 'short',
}
export const icon = '<path d="M4 7h10M18 7h2"/>'
export const sql = \`INSERT INTO \${'table'} DEFAULT VALUES\`
export const command = 'curl -X POST "https://example.invalid"'
export const mode: Mode = 'read-only'
export default value
`,
    })
    const result = runGuard(['--root', root])
    expect(result.status, result.stderr).toBe(0)
  })

  it('honours adjacent i18n-ignore reasons in utility modules', () => {
    const root = fixture({
      'utils/command.ts': `// i18n-ignore: copyable CLI command, not prose
export const command = 'of apps deploy'
`,
    })
    const result = runGuard(['--root', root])
    expect(result.status, result.stderr).toBe(0)
  })

  it('honours an i18n-ignore reason on a utility object declaration', () => {
    const root = fixture({
      'utils/labels.ts': `// i18n-ignore: product names stay in English
export const labels = {
  vite: 'Vite SPA',
  cra: 'Create React App',
}
`,
    })
    const result = runGuard(['--root', root])
    expect(result.status, result.stderr).toBe(0)
  })

  it('compares utility counts with the shrink-only baseline', () => {
    const copy = `export const message = 'Save draft now'
`
    const root = fixture({ 'utils/copy.ts': copy })
    const baseline = writeBaseline(root, {
      'utils/copy.ts': { utility: 1 },
    })
    expect(runGuard(['--root', root, '--baseline', baseline]).status).toBe(0)

    const increased = fixture({
      'utils/copy.ts': `${copy}export const more = 'More copy'
`,
    })
    const increasedResult = runGuard([
      '--root',
      increased,
      '--baseline',
      writeBaseline(increased, {
        'utils/copy.ts': { utility: 1 },
      }),
    ])
    expect(increasedResult.status).toBe(1)
    expect(increasedResult.stderr).toContain('utility count 2 exceeds baseline 1')

    const reduced = fixture({
      'utils/copy.ts': `export const message = t('copy.saved')
`,
    })
    const reducedResult = runGuard([
      '--root',
      reduced,
      '--baseline',
      writeBaseline(reduced, {
        'utils/copy.ts': { utility: 1 },
      }),
    ])
    expect(reducedResult.status).toBe(1)
    expect(reducedResult.stderr).toContain('utility count 0 is below baseline 1')
  })

  it('rejects banned glossary terms in Chinese catalogs', () => {
    const root = fixture({
      'locales/zh-CN.ts': `export const zhCN = {
  'bad.cell': '\u6b64 cell \u5c1a\u672a\u786e\u8ba4',
  'bad.plane': '\u91cd\u65b0\u521b\u5efa plane \u5bb9\u5668',
  'bad.node': '\u6bcf node \u8bf7\u6c42\u6570',
  'bad.drift': '\u8bf7\u5207\u6362\u5230\u5de5\u4f5c\u533a\u5e76\u68c0\u67e5\u670d\u52a1\u5668\u8282\u70b9',
  'ok.placeholder': '\u5355\u5143 {cell} \u5df2\u5c31\u7eea',
  'ok.product': 'Node.js \u7248\u672c',
}
`,
    })
    const result = runGuard(['--root', root])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('locales/zh-CN.ts:2: bad.cell: banned term "cell"')
    expect(result.stderr).toContain('locales/zh-CN.ts:3: bad.plane: banned term "plane"')
    expect(result.stderr).toContain('locales/zh-CN.ts:4: bad.node: banned term "node"')
    expect(result.stderr).toContain('bad.drift: banned term')
    expect(result.stderr).not.toContain('ok.placeholder')
    expect(result.stderr).not.toContain('ok.product')
  })

  it('accepts clean Chinese catalogs with placeholders and product names', () => {
    const root = fixture({
      'locales/zh-TW.ts': `export const zhTW = {
  'edge.rate': '\u6bcf\u55ae\u5143\u6bcf IP \u8acb\u6c42\u6578',
  'workers.empty': '\u5718\u968a {team} \u5728 {cell} \u4e0a\u9084\u6c92\u6709 Worker',
  'appSource.version': 'Node.js \u7248\u672c',
}
`,
    })
    const result = runGuard(['--root', root])
    expect(result.status, result.stderr).toBe(0)
  })

  it('stays wired into lint-staged and the CI quality lane', () => {
    const repoRoot = join(process.cwd(), '../..')
    const packageJson = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as {
      scripts?: Record<string, string>
      'lint-staged'?: Record<string, string>
    }
    expect(packageJson.scripts?.['check:console-i18n']).toBe('node scripts/check-console-i18n.mjs')
    expect(packageJson['lint-staged']?.['apps/console/app/**/*.vue']).toContain(
      'check-console-i18n.mjs'
    )
    expect(packageJson['lint-staged']?.['apps/console/app/utils/**/*.ts']).toContain(
      'check-console-i18n.mjs'
    )

    const workflow = readFileSync(join(repoRoot, '.github/workflows/ci.yml'), 'utf8')
    const quality = /^ {2}quality:\n([\s\S]*?)(?=^ {2}[A-Za-z][\w-]*:)/m.exec(workflow)?.[1] ?? ''
    expect(quality).toContain('- run: pnpm check:console-i18n')
  })
})
