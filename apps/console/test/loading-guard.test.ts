import { existsSync, globSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { findReaders, readsIn } from './support/apiReaders'

/**
 * Loading gate, part 2 (part 1 is `loading-sweep.test.ts`).
 *
 * The sweep mounts pages, so it cannot see a panel that only opens on a click.
 * This reads the source of every component and page instead:
 *
 * 1. `useAsyncData` / `useLazyAsyncData` must have its `pending` (or `status`) used.
 * 2. A file that reads the API by hand must show a loading state somewhere. Helpers
 *    and composables in `.ts` files count: `support/apiReaders.ts` follows the calls.
 *    A tab may leave this to its parent page when both use the same composable.
 *
 * It proves that a loading state exists, not that it covers every read.
 */

/** Files that may read without a loading state. An unneeded entry fails the test. */
const EXEMPT: Record<string, string> = {
  'app/components/LegacyAuthBanner.vue':
    'A warning that appears only when it applies; a placeholder would announce a problem.',
  'app/components/MetricAlertBanner.vue':
    'A warning that appears only when an alert fires; a placeholder would announce a problem.',
  'app/components/shell/SideNav.vue':
    'Feature entries join the menu once installation state resolves; the rest of it works meanwhile.',
  'app/components/shell/WayForward.vue':
    'Suggested pages follow installation state as it resolves; the search button works meanwhile.',
  'app/components/R2PublicAccessDialog.vue':
    'Re-reads the bucket after a change; the dialog already shows it and is disabled while busy.',
  'app/components/WorkerObservabilitySettings.vue':
    'Optional hint: the form works without the instance settings and has generic wording.',
}

const root = resolve(import.meta.dirname, '..')
const files = globSync('app/**/*.vue', { cwd: root }).sort()

const LOADING_UI = /<UiSkeleton|:loading="|:busy="|aria-busy|common\.loading/

const readers = findReaders(
  globSync('app/**/*.ts', { cwd: root }).map((file) => readFileSync(resolve(root, file), 'utf8'))
)

const scriptOf = (source: string) =>
  [...source.matchAll(/^<script[^>]*>([\s\S]*?)^<\/script>/gm)].map((match) => match[1]).join('\n')

/** Composables the parent page already waits for before it renders this one. */
function coveredByParent(file: string): string[] {
  const parent = resolve(root, `${dirname(file)}.vue`)
  if (!file.startsWith('app/pages/') || !existsSync(parent)) return []
  const source = readFileSync(parent, 'utf8')
  if (!source.includes('<NuxtPage') || !LOADING_UI.test(source)) return []
  return readsIn(scriptOf(source), readers).filter((name) => name.startsWith('use'))
}

function loadingProblems(source: string, covered: string[] = []): string[] {
  const at = source.search(/^<template>/m)
  const script = (at < 0 ? source : source.slice(0, at))
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')
  const template = at < 0 ? '' : source.slice(at)
  const problems: string[] = []

  const declared = [
    ...script.matchAll(
      /(?:const|let)\s+(\{[^}]*\}|\w+)\s*=\s*(?:await\s+)?(?:useLazyAsyncData|useAsyncData)\b/g
    ),
  ]
  const calls = [
    ...script.matchAll(
      /(?<!import\s*\{[^}]*)\b(?:useLazyAsyncData|useAsyncData)\s*(?:<[^()]*>)?\(/g
    ),
  ]
  if (calls.length > declared.length) problems.push('drops the result of useAsyncData')
  for (const [, target = ''] of declared) {
    if (!target.startsWith('{')) {
      if (!new RegExp(`\\b${target}\\.(pending|status)\\b`).test(source))
        problems.push(`never uses ${target}.pending`)
      continue
    }
    const state = /\b(?:pending|status)\b(?:\s*:\s*(\w+))?/.exec(target)
    if (!state) {
      problems.push(`does not take "pending" from ${target.replace(/\s+/g, ' ')}`)
      continue
    }
    const name = state[1] ?? state[0]
    const rest = source.replace(target, '')
    if (!new RegExp(`(?<![.\\w])${name}\\b`).test(rest)) problems.push(`never uses "${name}"`)
  }

  const reads = readsIn(scriptOf(source), readers).filter((name) => !covered.includes(name))
  if (reads.length && !LOADING_UI.test(template))
    problems.push(`reads the API (${reads.join(', ')}) but its template has no loading state`)
  return problems
}

describe('every component that reads data has a loading state', () => {
  it('finds the components', () => {
    expect(files.length).toBeGreaterThan(100)
  })

  it.each(files)('%s', (file) => {
    const problems = loadingProblems(
      readFileSync(resolve(root, file), 'utf8'),
      coveredByParent(file)
    )
    if (file in EXEMPT) {
      expect(problems, `${file} no longer needs its EXEMPT entry; remove it`).not.toEqual([])
      return
    }
    expect(
      problems,
      `${file}: show <UiSkeleton>, <UiSkeletonRows> or <UiButton :loading> while the read is in flight`
    ).toEqual([])
  })

  it('exempts only files that exist, each with a reason', () => {
    for (const [file, reason] of Object.entries(EXEMPT)) {
      expect(files).toContain(file)
      expect(reason.length).toBeGreaterThan(20)
    }
  })
})

describe('the guard itself', () => {
  const sfc = (script: string, template = '<p>x</p>') =>
    `<script setup lang="ts">\n${script}\n</script>\n\n<template>\n${template}\n</template>\n`

  it('catches async data whose pending state is not taken or not used', () => {
    expect(
      loadingProblems(sfc(`const { data } = useLazyAsyncData('k', () => load())`))
    ).toHaveLength(1)
    expect(
      loadingProblems(sfc(`const { data, pending } = useLazyAsyncData('k', () => load())`))
    ).toHaveLength(1)
    expect(loadingProblems(sfc(`const list = useAsyncData('k', () => load())`))).toHaveLength(1)
    expect(loadingProblems(sfc(`useAsyncData('k', () => load())`))).toHaveLength(1)
  })

  it('catches a read by hand with no loading state, and leaves writes alone', () => {
    expect(loadingProblems(sfc(`const r = await consoleApi<{ a: string }>('/x')`))).toHaveLength(1)
    expect(loadingProblems(sfc(`await consoleApi('/x', { method: 'DELETE' })`))).toEqual([])
  })

  it('accepts a skeleton bound to the pending state', () => {
    expect(
      loadingProblems(
        sfc(
          `const { data, pending: busy } = useLazyAsyncData('k', () => consoleApi('/x'))`,
          '<UiSkeleton v-if="busy" />'
        )
      )
    ).toEqual([])
  })

  it('follows reads through helpers and composables in .ts files', () => {
    const found = findReaders([
      `export const load = () => consoleApi('/x')
       export function save() { return consoleApi('/x', { method: 'POST' }) }
       function hidden() { return fetch('/y') }
       export async function viaHidden() { await hidden() }`,
      `export function useThing() { async function refresh() { await load() } return { refresh } }
       export const post = (body: string) => accountCall('/z', body)
       export const peek = () => accountCall('/z')`,
    ])
    expect([...found].sort()).toEqual(['load', 'peek', 'useThing', 'viaHidden'])
  })

  it('knows the helpers the console has today', () => {
    for (const name of ['apiGitConnections', 'apiListDeployHooks', 'useStandaloneContainer'])
      expect(readers).toContain(name)
    for (const name of ['apiCreateWorker', 'apiDeleteD1']) expect(readers).not.toContain(name)
  })

  it('catches a component that reads through a helper, unless its parent page waits for it', () => {
    expect(loadingProblems(sfc(`const r = await apiGitConnections()`))).toHaveLength(1)
    const tab = sfc(`const { detail } = useStandaloneContainer(name)`)
    expect(loadingProblems(tab)).toHaveLength(1)
    expect(loadingProblems(tab, ['useStandaloneContainer'])).toEqual([])
  })

  it('ignores a component that takes only the selected cell or team', () => {
    expect(loadingProblems(sfc(`const { activeCell } = useCellSelection()`))).toEqual([])
    expect(loadingProblems(sfc(`const { cells } = useCellSelection()`))).toHaveLength(1)
  })
})
