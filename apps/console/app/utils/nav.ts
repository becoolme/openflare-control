import type { RouteLocationRaw } from 'vue-router'
import type { NavIconKey } from './localIcons'

export type NavKey = NavIconKey

export interface NavItem {
  key: NavKey
  label: string
  count?: number
  /** Undefined when the design has no page for this section yet. */
  to?: RouteLocationRaw
  /** Shown only when the active cell reports this capability as enabled
   *  (an opt-in runtime feature such as containers); a list means any of them. */
  requires?: string | readonly string[]
}

export interface NavGroup {
  heading?: string
  /** Catalog key for the translated group heading. */
  headingKey?: 'nav.group.compute' | 'nav.group.storage' | 'nav.group.observability'
  items: NavItem[]
}

export interface Crumb {
  label: string
  to?: RouteLocationRaw
}

/** Side navigation. Every entry links to a real page — an entry whose
 *  page does not exist yet does not exist here either. Counts are loaded
 *  live by the SideNav component, not hardcoded here. */
export const NAV_GROUPS: readonly NavGroup[] = [
  {
    items: [
      { key: 'Projects', label: 'Projects', to: '/projects', requires: 'standaloneContainers' },
    ],
  },
  {
    heading: 'Compute',
    headingKey: 'nav.group.compute',
    items: [
      { key: 'Workers', label: 'Workers', to: '/workers' },
      { key: 'Apps', label: 'Apps', to: '/apps', requires: 'standaloneContainers' },
      { key: 'Workflows', label: 'Workflows', to: '/workflows' },
      { key: 'BrowserRun', label: 'Browser Run', to: '/browser-run', requires: 'browser' },
    ],
  },
  {
    heading: 'Observability',
    headingKey: 'nav.group.observability',
    items: [
      { key: 'Logs', label: 'Logs', to: '/observability/logs' },
      { key: 'Operations', label: 'Operations', to: '/observability/operations' },
      { key: 'Tail', label: 'Live tail', to: '/observability/tail' },
      { key: 'Metrics', label: 'Metrics', to: '/observability/metrics' },
      {
        key: 'Analytics',
        label: 'Analytics Engine',
        to: '/observability/analytics',
        requires: 'analyticsEngine',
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
      { key: 'Queues', label: 'Queues', to: '/queues' },
      { key: 'DurableObjects', label: 'Durable Objects', to: '/durable-objects' },
      { key: 'Hyperdrive', label: 'Hyperdrive', to: '/hyperdrive' },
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
export const NAV_SETTINGS: readonly NavItem[] = [
  { key: 'Users', label: 'Users', to: '/users' },
  { key: 'Cells', label: 'Cells', to: '/cells' },
  { key: 'Hosts', label: 'Hosts', to: '/hosts' },
  { key: 'Backups', label: 'Backups', to: '/backups' },
  { key: 'API Keys', label: 'API Keys', to: '/api-keys' },
  { key: 'Audit', label: 'Audit log', to: '/audit' },
]
