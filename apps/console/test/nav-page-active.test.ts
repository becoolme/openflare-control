import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'
import { NAV_FOOTER, NAV_GROUPS, NAV_SETTINGS, type NavItem } from '~/utils/nav'

// Every page under a side-nav entry's route must highlight that entry: the
// shell reads `definePageMeta({ nav })` to pick the active item, so a page
// that copies the wrong key lights up a sibling instead of itself.

const PAGES = join(__dirname, '../app/pages')

const walk = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? walk(join(dir, entry.name))
      : entry.name.endsWith('.vue')
        ? [join(dir, entry.name)]
        : []
  )

const routeOf = (file: string) =>
  `/${relative(PAGES, file)
    .replace(/\.vue$/, '')
    .replace(/(^|\/)index$/, '')}`.replace(/\/$/, '') || '/'

const items: NavItem[] = [
  ...NAV_GROUPS.flatMap((group) => group.items),
  ...NAV_FOOTER,
  ...NAV_SETTINGS,
]
const owners = items
  .filter((item): item is NavItem & { to: string } => typeof item.to === 'string')
  .sort((a, b) => b.to.length - a.to.length)

const ownerOf = (route: string) =>
  owners.find((item) => route === item.to || route.startsWith(`${item.to}/`))

const cases = walk(PAGES)
  .map((file) => {
    const route = routeOf(file)
    const owner = ownerOf(route)
    const nav = /definePageMeta\(\{[\s\S]*?\bnav:\s*'([^']+)'/.exec(readFileSync(file, 'utf8'))?.[1]
    return { route, owner: owner?.key, nav }
  })
  // Layout-only parents (e.g. workers/[name].vue) render a child page that sets nav.
  .filter((page) => page.owner && !(page.nav === undefined && /\[[^/]+\]$/.test(page.route)))

describe('page nav meta', () => {
  it('covers the nav-owned pages', () => {
    expect(cases.length).toBeGreaterThan(20)
  })

  it.each(cases)('$route highlights $owner', ({ owner, nav }) => {
    expect(nav).toBe(owner)
  })
})
