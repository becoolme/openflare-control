import type { OfFeatureId } from 'openflare-control/features'
import type { RouteLocationRaw } from 'vue-router'
import type { NavIconKey } from './localIcons'

export type NavKey = NavIconKey | `Extension:${string}`

export interface NavItem {
  key: NavKey
  label: string
  /** Dynamic entries carry a display string rather than a locale key. */
  literalLabel?: boolean
  /** Dynamic entries use a fixed icon independent of their unique key. */
  icon?: NavIconKey
  count?: number
  /** Undefined when the design has no page for this section yet. */
  to?: RouteLocationRaw
  /** Hard browser navigation instead of client-side routing. Required for
   *  destinations the console server proxies outside the SPA (extension UIs):
   *  a client-side route would never reach the proxy. */
  hardNav?: boolean
  /** Optional installation feature owning this entry. Absent means core
   *  navigation; capability prerequisites stay in the feature registry. */
  feature?: OfFeatureId
}

export interface NavGroup {
  heading?: string
  /** Catalog key for the translated group heading. */
  headingKey?:
    'nav.group.compute' | 'nav.group.storage' | 'nav.group.observability' | 'nav.group.extensions'
  items: NavItem[]
}

export interface Crumb {
  label: string
  to?: RouteLocationRaw
  dynamic?: boolean
}

/**
 * Static breadcrumb slugs emitted by page metadata. Resource names and other
 * dynamic labels are intentionally absent: they pass through unchanged.
 */
export const CRUMB_LABEL_KEYS: Record<string, string> = {
  security: 'crumbs.security',
  Services: 'apps.catalog.stack.servicesTitle',
  alarms: 'crumbs.alarms',
  alerts: 'crumbs.alerts',
  analytics: 'crumbs.analytics',
  'analytics engine': 'crumbs.analyticsEngine',
  'api coverage': 'crumbs.apiCoverage',
  'api keys': 'crumbs.apiKeys',
  apps: 'crumbs.apps',
  'audit log': 'crumbs.auditLog',
  backups: 'crumbs.backups',
  'binding resources': 'crumbs.bindingResources',
  bindings: 'crumbs.bindings',
  'browser run': 'crumbs.browserRun',
  cells: 'crumbs.cells',
  'cli login': 'crumbs.cliLogin',
  containers: 'crumbs.containers',
  cron: 'crumbs.cron',
  d1: 'crumbs.d1',
  deployments: 'crumbs.deployments',
  domains: 'crumbs.domains',
  'durable objects': 'crumbs.durableObjects',
  features: 'crumbs.features',
  files: 'crumbs.files',
  hosts: 'crumbs.hosts',
  'host metrics': 'crumbs.hostMetrics',
  hyperdrive: 'crumbs.hyperdrive',
  kit: 'crumbs.kit',
  kv: 'crumbs.kv',
  'live tail': 'crumbs.liveTail',
  logs: 'crumbs.logs',
  metrics: 'crumbs.metrics',
  migration: 'crumbs.migration',
  new: 'crumbs.new',
  notifications: 'crumbs.notifications',
  observability: 'crumbs.observability',
  operations: 'crumbs.operations',
  'resource operations': 'crumbs.resourceOperations',
  projects: 'crumbs.projects',
  queues: 'crumbs.queues',
  r2: 'crumbs.r2',
  'registry credentials': 'crumbs.registryCredentials',
  settings: 'crumbs.settings',
  storage: 'crumbs.storage',
  usage: 'crumbs.usage',
  users: 'crumbs.users',
  variables: 'crumbs.variables',
  volumes: 'crumbs.volumes',
  workers: 'crumbs.workers',
  workflows: 'crumbs.workflows',
  writer: 'crumbs.writer',
}

export function crumbLabelKey(label: string): string | null {
  return CRUMB_LABEL_KEYS[label] ?? null
}

export function crumbDisplayLabel(crumb: Crumb, translate: (key: string) => string): string {
  if (crumb.dynamic) return crumb.label
  const key = crumbLabelKey(crumb.label)
  return key ? translate(key) : crumb.label
}

/** Side navigation. Every entry links to a real page — an entry whose
 *  page does not exist yet does not exist here either. Counts are loaded
 *  live by the SideNav component, not hardcoded here. */
// i18n-ignore: stable metadata only; navigation rendering uses nav.* catalog keys
export const NAV_GROUPS: readonly NavGroup[] = [
  {
    items: [
      { key: 'Security', label: 'Security', to: '/security' },
      { key: 'Projects', label: 'Projects', to: '/projects', feature: 'apps' },
    ],
  },
  {
    heading: 'Compute',
    headingKey: 'nav.group.compute',
    items: [
      { key: 'Workers', label: 'Workers', to: '/workers' },
      { key: 'Apps', label: 'Apps', to: '/apps', feature: 'apps' },
      { key: 'Workflows', label: 'Workflows', to: '/workflows', feature: 'workflows' },
      { key: 'BrowserRun', label: 'Browser Run', to: '/browser-run', feature: 'browserRun' },
    ],
  },
  {
    heading: 'Observability',
    headingKey: 'nav.group.observability',
    items: [
      { key: 'Logs', label: 'Logs', to: '/observability/logs' },
      { key: 'Operations', label: 'Resource operations', to: '/observability/operations' },
      { key: 'Tail', label: 'Live tail', to: '/observability/tail' },
      { key: 'Metrics', label: 'Usage & metering', to: '/observability/metrics' },
      {
        key: 'Analytics',
        label: 'Analytics Engine',
        to: '/observability/analytics',
        feature: 'analytics',
      },
    ],
  },
  {
    heading: 'Storage & Databases',
    headingKey: 'nav.group.storage',
    items: [
      { key: 'KV', label: 'KV', to: '/kv' },
      { key: 'D1', label: 'D1 SQL', to: '/d1' },
      { key: 'R2', label: 'R2 Object Storage', to: '/r2' },
      { key: 'Queues', label: 'Queues', to: '/queues', feature: 'queues' },
      {
        key: 'DurableObjects',
        label: 'Durable Objects',
        to: '/durable-objects',
        feature: 'durableObjects',
      },
      { key: 'Hyperdrive', label: 'Hyperdrive', to: '/hyperdrive', feature: 'hyperdrive' },
      { key: 'Resources', label: 'Binding resources', to: '/binding-resources' },
    ],
  },
]

/** Side navigation pinned to the bottom. */
export const NAV_FOOTER: readonly NavItem[] = [
  { key: 'Notifications', label: 'Notifications', to: '/notifications' },
  { key: 'Alerts', label: 'Alerts', to: '/alerts' },
  { key: 'Settings', label: 'Settings', to: '/settings' },
]

/** Second level under Settings: listed beneath it while Settings or one of
 *  these pages is open, folded away otherwise. */
// i18n-ignore: stable metadata only; navigation rendering uses nav.* catalog keys
export const NAV_SETTINGS: readonly NavItem[] = [
  { key: 'Users', label: 'Users', to: '/users' },
  { key: 'Cells', label: 'Cells', to: '/cells' },
  { key: 'Hosts', label: 'Host metrics', to: '/hosts' },
  { key: 'Backups', label: 'Backups', to: '/backups' },
  { key: 'Features', label: 'Features', to: '/settings/features' },
  { key: 'API Keys', label: 'API Keys', to: '/api-keys' },
  { key: 'Audit', label: 'Audit log', to: '/audit' },
]
