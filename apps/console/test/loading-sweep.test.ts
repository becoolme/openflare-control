import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Component } from 'vue'
import { OF_FEATURE_DEFINITIONS } from 'openflare-control/features'
import { createHarness, showsLoading, type Harness } from './support/consoleHarness'

/**
 * Loading gate, part 1 (part 2 is `loading-guard.test.ts`).
 *
 * Every page under app/pages is mounted with a network that does not answer.
 * While a read is in flight the page must show that it is loading. Each read is
 * also tested alone: it hangs while every other read fails, so a spinner that
 * belongs to one request cannot hide that another has none. New pages are
 * picked up from the file system; there is no list to keep up to date.
 */

// Some files import the router directly instead of through Nuxt's auto-imports.
vi.mock('vue-router', () => {
  const nuxt = globalThis as unknown as Record<string, (...args: unknown[]) => unknown>
  const late =
    (name: string) =>
    (...args: unknown[]) =>
      nuxt[name]!(...args)
  return {
    useRoute: late('useRoute'),
    useRouter: late('useRouter'),
    onBeforeRouteLeave: late('onBeforeRouteLeave'),
    onBeforeRouteUpdate: late('onBeforeRouteUpdate'),
  }
})

/** Other views of a page that only its query selects; each is swept as well. */
const VIEWS: Record<string, string[]> = {
  'apps/new': ['source=image', 'source=github', 'source=compose', 'source=upload'],
  backups: ['tab=apps', 'tab=destinations'],
}

/**
 * Reads that may be in flight without an indicator, each with the reason. An entry that no longer matches anything fails.
 */
const SILENT_READS: { page: RegExp; request: RegExp; reason: string }[] = [
  {
    page: /^apps\/new$/,
    request: /./,
    reason: 'The source chooser is static; what it prefetches is shown by the ?source= views.',
  },
  {
    page: /^apps\/new\?source=(image|compose)$/,
    request: /\/image-builds\/settings$/,
    reason: 'Prefetched for uploads and Git builds: ?source=upload and ?source=github show it.',
  },
  {
    page: /^apps\/new\?source=(github|compose|upload)$/,
    request: /\/(projects|container-templates|app-catalog)$/,
    reason: 'Prefetched for the settings form, which only ?source=image renders.',
  },
  {
    page: /^backups(\?tab=apps)?$/,
    request: /\/backup-destinations$/,
    reason: 'Rendered, with its skeleton, on ?tab=destinations.',
  },
  {
    page: /^backups\?tab=(apps|destinations)$/,
    request: /\/backups$/,
    reason: 'Rendered, with its skeleton, on the default tab.',
  },
  {
    page: /^notifications$/,
    request: /\/event-types$/,
    reason: 'Only the closed "add channel" form needs it; the form shows its own loading line.',
  },
  {
    page: /(^observability|^workers\/\[name\])\/logs$/,
    request: /\/observability\/settings$/,
    reason: 'Only explains a missing request body inside the detail drawer.',
  },
]

const ROOT = '../app/pages/'
const pages = import.meta.glob<{ default: Component }>('../app/pages/**/*.vue', { eager: true })
const names = Object.keys(pages).map((path) => path.slice(ROOT.length, -'.vue'.length))
const views = names.flatMap((name) => [name, ...(VIEWS[name] ?? []).map((q) => `${name}?${q}`)])
const component = (name: string) => pages[`${ROOT}${name}.vue`]!.default

/** Nested routes render inside the page file that shares their folder's name. */
function routeChain(name: string) {
  const segments = name.split('/')
  const parents = segments.slice(1).map((_, index) => segments.slice(0, index + 1).join('/'))
  return [...parents.filter((parent) => names.includes(parent)), name]
}

// A cell that supports everything, so no page stops at "not available here".
const everyCapability = new Proxy(
  {},
  { get: (_, key) => (typeof key === 'string' && !key.startsWith('__') ? true : undefined) }
)
const worker = {
  name: 'x',
  teamId: 'team-a',
  workerId: 'w-1',
  entrypoint: 'index.ts',
  compatibilityDate: '2026-01-01',
  activeVersionId: 'v-1',
}
const version = {
  versionId: 'v-1',
  isActive: true,
  status: 'ACTIVE',
  createdAt: '2026-01-01T00:00:00Z',
  bindings: [
    { name: 'DB', type: 'D1', resourceId: 'd1-1' },
    { name: 'JOBS', type: 'QUEUE', resourceId: 'q-1' },
  ],
  crons: [{ scheduleId: 's-1', expression: '0 * * * *' }],
}
const app = {
  kind: 'standalone',
  containerId: 'c-1',
  name: 'x',
  teamId: 'team-a',
  image: 'nginx',
  status: 'running',
  hostnames: [],
}

/** Reads that only decide which cell, team, worker or app a page is about. */
const CONTEXT: [RegExp, () => unknown][] = [
  [
    /\/api\/v1\/features$/,
    () => ({ features: OF_FEATURE_DEFINITIONS.map(({ id }) => ({ id, on: true })) }),
  ],
  [
    /\/api\/v1\/cells$/,
    () => ({
      cells: [
        {
          cellId: 'cell-a',
          clusterId: 'c-1',
          revision: 1,
          status: 'ACTIVE',
          capabilities: everyCapability,
        },
      ],
    }),
  ],
  [/\/api\/v1\/teams$/, () => ({ teams: [{ teamId: 'team-a' }] })],
]
const SUBJECT: [RegExp, () => unknown][] = [
  [/\/cells\/cell-a\/workers$/, () => ({ workers: [worker] })],
  [
    /\/teams\/team-a\/workers\/x$/,
    () => ({
      worker,
      versions: [version],
      vars: [],
      jsonVars: null,
      observability: null,
      cache: null,
      secretKeys: [],
      hostnames: [],
      bindings: [],
      queueConsumers: [],
      tailConsumers: [],
    }),
  ],
  [/\/containers\?kind=standalone$/, () => ({ containers: [app] })],
  [/\/teams\/team-a\/containers\/x$/, () => ({ container: app, deployment: null })],
  [/\/teams\/team-a\/containers\/x\/vars$/, () => ({ vars: [] })],
  [/\/teams\/team-a\/containers\/x\/secrets$/, () => ({ keys: [] })],
]

/**
 * Reads that one Promise.all joins with another. A failing partner would end the
 * shared load at once, so it answers while the other one hangs.
 */
const JOINED: [RegExp, () => unknown][] = [
  [/\/observability\/logs\?/, () => ({ logs: [], nextCursor: null })],
  [/\/observability\/logs\/stats\?/, () => ({ buckets: [] })],
  [/\/cells\/cell-a\/publications\?/, () => ({ publications: [] })],
  [/\/git-deploy\/installations$/, () => ({ installations: [] })],
  [/\/git-deploy\/connections$/, () => ({ connections: [] })],
  [/\/cells\/cell-a\/d1\/databases$/, () => ({ databases: [] })],
  [/\/cells\/cell-a\/r2\/buckets$/, () => ({ buckets: [] })],
  [/\/cells\/cell-a\/queues$/, () => ({ queues: [] })],
  [/\/cells\/cell-a\/services$/, () => ({ workflows: [] })],
]

let harness: Harness | undefined

async function open(view: string, respond: (url: string) => unknown) {
  harness?.dispose()
  const [name = '', query = ''] = view.split('?')
  const params = Object.fromEntries(
    [...name.matchAll(/\[+(\.\.\.)?(\w+)\]+/g)].map((match) => [match[2]!, 'x'])
  )
  harness = createHarness({
    params,
    path: '/' + name.replace(/\/?index$/, ''),
    query: Object.fromEntries(new URLSearchParams(query)),
    respond,
  })
  const wrapper = await harness.mount(routeChain(name).map(component))
  return { loading: showsLoading(wrapper), requests: harness.requests }
}

/** Reads are told apart by path: queries hold timestamps and filters that change per load. */
const shape = (url: string) => url.split('?')[0]!

async function silentReads(name: string) {
  const silent: string[] = []
  const answers = (known: [RegExp, () => unknown][]) => (url: string) =>
    known.find(([pattern]) => pattern.test(url))?.[1]()

  // Nested pages are behind their parent until the subject is there.
  const started = new Set<string>()
  const stages = [[], CONTEXT, [...CONTEXT, ...SUBJECT]]
  let waitsForContext = false
  const reads = new Set<string>()
  for (const [stage, known] of stages.entries()) {
    const { loading, requests } = await open(name, answers(known))
    const hanging = requests.filter((url) => answers(known)(url) === undefined)
    if (stage === 0) {
      requests.forEach((url) => started.add(url))
      waitsForContext = !loading
    } else for (const url of hanging) reads.add(shape(url))
    // The layout always reads both lists; they matter to pages that read more after them.
    if (stage === 1 && waitsForContext && hanging.some((url) => !started.has(url)))
      silent.push('/api/v1/cells and /api/v1/teams')
  }
  const known = [...CONTEXT, ...SUBJECT]
  for (const read of reads) {
    const { loading, requests } = await open(name, (url) => {
      if (shape(url) === read) return undefined
      const answer = answers([...known, ...JOINED])(url)
      if (answer === undefined) throw new Error('unavailable')
      return answer
    })
    if (requests.some((url) => shape(url) === read) && !loading) silent.push(read)
  }
  return silent
}

describe('every page shows that it is loading', () => {
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  })
  afterEach(() => {
    harness?.dispose()
    harness = undefined
    vi.restoreAllMocks()
  })

  const usedExceptions = new Set<number>()

  it.each(views)('%s', async (name) => {
    const silent = (await silentReads(name)).filter((read) => {
      const exception = SILENT_READS.findIndex(
        (entry) => entry.page.test(name) && entry.request.test(read)
      )
      if (exception >= 0) usedExceptions.add(exception)
      return exception < 0
    })
    expect(
      silent,
      `pages/${name.replace(/(\?|$)/, '.vue$1')} shows nothing while these are in flight. Render UiSkeleton, UiSkeletonRows, UiSkeletonPage or a busy button`
    ).toEqual([])
  })

  it('has no stale exceptions', () => {
    expect(SILENT_READS.filter((_, index) => !usedExceptions.has(index))).toEqual([])
    expect(SILENT_READS.filter((entry) => !entry.reason.trim())).toEqual([])
  })
})
