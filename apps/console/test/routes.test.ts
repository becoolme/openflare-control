import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { NAV_FOOTER, NAV_GROUPS, NAV_SETTINGS, NAV_SETTINGS_SECTIONS } from '~/utils/nav'

// vitest runs from the package root (pnpm -r and the package script both cd there)
const pages = join(process.cwd(), 'app/pages/')

/** Static routes the navigation links to, resolved against the page files. */
const PAGE_FOR: Record<string, string> = {
  '/': 'index.vue',
  '/security': 'security/index.vue',
  '/security/firewall': 'security/firewall.vue',
  '/security/rate-limits': 'security/rate-limits.vue',
  '/security/ip-lists': 'security/ip-lists.vue',
  '/security/events': 'security/events.vue',
  '/security/analytics': 'security/analytics.vue',
  '/workers': 'workers/index.vue',
  '/workflows': 'workflows/index.vue',
  '/apps': 'apps/index.vue',
  '/projects': 'projects/index.vue',
  '/kv': 'kv/index.vue',
  '/d1': 'd1/index.vue',
  '/r2': 'r2/index.vue',
  '/queues': 'queues/index.vue',
  '/durable-objects': 'durable-objects/index.vue',
  '/hyperdrive': 'hyperdrive/index.vue',
  '/observability/logs': 'observability/logs.vue',
  '/observability/operations': 'observability/operations.vue',
  '/observability/tail': 'observability/tail.vue',
  '/observability/metrics': 'observability/metrics.vue',
  '/observability/analytics': 'observability/analytics.vue',
  '/usage': 'usage.vue',
  '/users': 'users.vue',
  '/cells': 'cells.vue',
  '/hosts': 'hosts.vue',
  '/backups': 'backups.vue',
  '/api-keys': 'api-keys.vue',
  '/audit': 'audit.vue',
  '/notifications': 'notifications.vue',
  '/alerts': 'alerts.vue',
  '/settings': 'settings.vue',
  '/settings/features': 'features.vue',
  '/extensions': 'extensions/index.vue',
  '/binding-resources': 'binding-resources.vue',
  '/browser-run': 'browser-run.vue',
  '/storage': 'storage.vue',
  '/kit/api': 'kit/api.vue',
  '/workers/x/logs': 'workers/[name]/logs.vue',
  '/workers/x/settings': 'workers/[name]/settings.vue',
}

describe('navigation targets', () => {
  it('only links to pages that exist', () => {
    const targets = [
      ...NAV_GROUPS.flatMap((group) => group.items),
      ...NAV_FOOTER,
      ...NAV_SETTINGS_SECTIONS,
      ...NAV_SETTINGS,
    ]
      .map((item) => item.to)
      .filter((to): to is string => typeof to === 'string')
    expect(targets.length).toBeGreaterThan(0)
    for (const to of targets) {
      const path = to.split('?')[0]!.split('#')[0]!
      expect(PAGE_FOR[path], to).toBeDefined()
      expect(existsSync(pages + PAGE_FOR[path]), to).toBe(true)
    }
  })

  it('has a page for every app tab', () => {
    for (const file of [
      'index.vue',
      'deployments.vue',
      'metrics.vue',
      'logs.vue',
      'variables.vue',
      'domains.vue',
      'volumes.vue',
      'migration.vue',
      'settings.vue',
    ]) {
      expect(existsSync(`${pages}apps/[name]/${file}`), file).toBe(true)
    }
    expect(existsSync(`${pages}apps/[name].vue`)).toBe(true)
    expect(existsSync(`${pages}apps/new.vue`)).toBe(true)
    expect(existsSync(`${pages}apps/registry-credentials.vue`)).toBe(true)
  })

  it('keeps one catch-all page for the old /containers URLs', () => {
    // Everything under /containers is a redirect now (see utils/legacyRoutes.ts).
    expect(existsSync(`${pages}containers/[...path].vue`)).toBe(true)
    expect(existsSync(`${pages}containers/index.vue`)).toBe(false)
    expect(existsSync(`${pages}workers/[name]/containers.vue`)).toBe(true)
  })

  it('has a page for every worker tab the detail shell links to', () => {
    // The shell (workers/[name].vue) owns its tab list inline; keep this
    // copy in sync with it. Four tabs: overview, deployments, logs, settings.
    for (const file of ['index.vue', 'deployments.vue', 'logs.vue', 'settings.vue']) {
      expect(existsSync(`${pages}workers/[name]/${file}`), file).toBe(true)
    }
  })
})
