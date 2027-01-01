import type { OfFeatureId } from 'openflare-control/features'
import { NAV_FOOTER, NAV_GROUPS, NAV_SETTINGS, NAV_SETTINGS_SECTIONS, type NavItem } from './nav'

/** One destination the command palette and the dead-end pages can offer. */
export interface PalettePage {
  /** Stable id, also the catalog suffix for the label (`nav.<id>`). */
  id: string
  to: string
  labelKey: string
  /** Catalog key of the section heading shown beside the label. */
  sectionKey: string
  feature?: OfFeatureId
  adminOnly?: boolean
  /** Extra search words (English resource vocabulary) beyond the label. */
  keywords?: string
}

// i18n-ignore: search aliases only, never rendered
const PAGE_KEYWORDS: Record<string, string> = {
  SecurityFirewall: 'security waf firewall edge rules block',
  SecurityRateLimits: 'security rate limit throttle',
  SecurityIpLists: 'security ip allowlist denylist cidr',
  SecurityEvents: 'security firewall events blocked',
  SecurityAnalytics: 'security firewall analytics',
  D1: 'database sql',
  KV: 'key value namespace',
  R2: 'bucket object storage',
  Queues: 'message consumer',
  Hyperdrive: 'postgres database connection',
  Metrics: 'usage billing',
  Tail: 'logs stream',
  Users: 'members invite',
  API_Keys: 'token',
  Audit: 'history log',
  SettingsAccount: 'profile password two-factor 2fa passkey session',
  SettingsTeam: 'members invite',
  SettingsPlatform: 'update upgrade step-up system',
  SettingsIntegrations: 'git github gitea cloudflare',
}

export type PaletteCommandId =
  | 'deployApp'
  | 'inviteMember'
  | 'twoFactor'
  | 'apiKey'
  | 'checkUpdates'
  | 'connectGit'
  | 'enableFeature'
  | 'toggleTheme'
  | 'signOut'

/** A palette action. Navigating commands carry `to`; the rest run in place. */
export interface PaletteCommand {
  id: PaletteCommandId
  to?: string
  feature?: OfFeatureId
  adminOnly?: boolean
  /** Only offered to a signed-in principal (not legacy Basic Auth). */
  needsPrincipal?: boolean
}

function navLabelKey(item: NavItem) {
  return `nav.${item.key.replace(/\s+(\w)/g, (_match, letter: string) => letter.toUpperCase())}`
}

function pageFromNav(item: NavItem, sectionKey: string, adminOnly = false): PalettePage | null {
  if (typeof item.to !== 'string' || item.literalLabel) return null
  const keywords = PAGE_KEYWORDS[item.key.replace(/\s+/g, '_')]
  return {
    id: item.key,
    to: item.to,
    labelKey: navLabelKey(item),
    sectionKey,
    ...(keywords ? { keywords } : {}),
    ...(item.feature ? { feature: item.feature } : {}),
    ...(adminOnly ? { adminOnly } : {}),
  }
}

/** Every static console page, in side-navigation order. Built from the
 *  navigation tables so a new nav entry is searchable without a second list. */
export const PALETTE_PAGES: readonly PalettePage[] = (() => {
  const pages: PalettePage[] = []
  for (const group of NAV_GROUPS) {
    const sectionKey = group.headingKey ?? 'palette.section.general'
    for (const item of group.items) {
      const page = pageFromNav(item, sectionKey)
      if (page) pages.push(page)
    }
  }
  pages.push({
    id: 'Storage',
    to: '/storage',
    labelKey: 'topbar.pages.storage',
    sectionKey: 'nav.group.storage',
  })
  for (const item of NAV_FOOTER) {
    if (item.key === 'Settings') continue
    const page = pageFromNav(item, 'palette.section.general')
    if (page) pages.push(page)
  }
  for (const item of NAV_SETTINGS_SECTIONS) {
    const page = pageFromNav(item, 'nav.Settings')
    if (page) pages.push(page)
  }
  for (const item of NAV_SETTINGS) {
    const page = pageFromNav(item, 'nav.Settings', true)
    if (page) pages.push(page)
  }
  return pages
})()

export const PALETTE_COMMANDS: readonly PaletteCommand[] = [
  { id: 'deployApp', to: '/apps/new', feature: 'apps' },
  { id: 'inviteMember', to: '/settings?tab=team' },
  { id: 'twoFactor', to: '/settings?tab=account', needsPrincipal: true },
  { id: 'apiKey', to: '/api-keys', adminOnly: true },
  { id: 'checkUpdates', to: '/settings?tab=platform', adminOnly: true },
  { id: 'connectGit', to: '/settings?tab=integrations' },
  { id: 'enableFeature', to: '/settings/features', adminOnly: true },
  { id: 'toggleTheme' },
  { id: 'signOut', needsPrincipal: true },
]

export interface PaletteAccess {
  featureOn: (id: OfFeatureId) => boolean
  routeFeatures: (path: string) => OfFeatureId[]
  admin: boolean
  principal: boolean
}

function pathOnly(to: string) {
  const index = to.indexOf('?')
  return index === -1 ? to : to.slice(0, index)
}

function reachable(
  entry: { to?: string; feature?: OfFeatureId; adminOnly?: boolean },
  access: PaletteAccess
) {
  if (entry.adminOnly && !access.admin) return false
  if (entry.feature && !access.featureOn(entry.feature)) return false
  if (entry.to && !access.routeFeatures(pathOnly(entry.to)).every(access.featureOn)) return false
  return true
}

export function visiblePages(access: PaletteAccess): PalettePage[] {
  return PALETTE_PAGES.filter((page) => reachable(page, access))
}

export function visibleCommands(access: PaletteAccess): PaletteCommand[] {
  return PALETTE_COMMANDS.filter(
    (command) => reachable(command, access) && (!command.needsPrincipal || access.principal)
  )
}

/** Lower-cased search terms. Every term must appear in an entry's text. */
export function paletteTerms(query: string): string[] {
  return query.trim().toLowerCase().split(/\s+/).filter(Boolean)
}

/** 0 = no match, 2 = label starts with the query, 1 = every term found. */
export function paletteScore(terms: readonly string[], label: string, extra = ''): number {
  if (terms.length === 0) return 1
  const lowerLabel = label.toLowerCase()
  const haystack = `${lowerLabel} ${extra.toLowerCase()}`
  if (!terms.every((term) => haystack.includes(term))) return 0
  return lowerLabel.startsWith(terms.join(' ')) ? 2 : 1
}

/** Matches, best first, keeping the original order among equals. */
export function rankMatches<T>(
  items: readonly T[],
  terms: readonly string[],
  text: (item: T) => { label: string; extra?: string }
): T[] {
  return items
    .map((item, index) => {
      const { label, extra } = text(item)
      return { item, index, score: paletteScore(terms, label, extra) }
    })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((entry) => entry.item)
}

const DEFAULT_SUGGESTIONS = ['Workers', 'Projects', 'Storage', 'Logs']

/** Pages to offer on a dead end: those whose path or name shares a word with
 *  the address that failed, then a few common starting points. */
export function suggestedPages(
  path: string,
  pages: readonly PalettePage[],
  label: (page: PalettePage) => string,
  limit = 4
): PalettePage[] {
  const words = path
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length >= 2)
  const picked: PalettePage[] = []
  const add = (page: PalettePage | undefined) => {
    if (page && !picked.includes(page) && picked.length < limit) picked.push(page)
  }
  if (words.length) {
    for (const page of pages) {
      const target = `${pathOnly(page.to)} ${label(page)}`.toLowerCase()
      const segments = target.split(/[^a-z0-9]+/).filter((segment) => segment.length >= 2)
      if (
        words.some((word) =>
          segments.some((segment) => segment.startsWith(word) || word.startsWith(segment))
        )
      )
        add(page)
    }
  }
  for (const id of DEFAULT_SUGGESTIONS) add(pages.find((page) => page.id === id))
  for (const page of pages) add(page)
  return picked
}
