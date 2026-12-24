/**
 * Human-facing helpers for the worker deployments page.
 *
 * The raw diff is deliberately still available, but operators should not have
 * to read two JSON blobs to answer "what will change if I roll back?".
 */
export interface VersionLike {
  [field: string]: unknown
  versionId: string
}

export interface VersionDiffRow {
  key: string
  label: string
  before: string
  after: string
  summary: string
}

/** Optional console translator (`useI18n().t`); English copy is used without one. */
export type VersionDiffTranslator = (
  key: string,
  params?: Record<string, string | number>
) => string

export interface PublicationFailure {
  title: string
  detail: string
  next: string
}

const FIELD_LABELS: Record<string, string> = {
  bundleSha256: 'Bundle digest',
  bundleBytes: 'Bundle size',
  mainModule: 'Main module',
  modules: 'Modules',
  compatibilityDate: 'Compatibility date',
  compatibilityFlags: 'Compatibility flags',
  bindings: 'Bindings',
  varValues: 'Variables',
  jsonVars: 'JSON variables',
  crons: 'Cron triggers',
  quotas: 'Limits',
  queueConsumers: 'Queue consumers',
  tailConsumers: 'Tail consumers',
  streamingTailConsumers: 'Streaming tail consumers',
  tag: 'Version tag',
  versionMetadata: 'Version metadata',
  observability: 'Observability',
  cache: 'Cache',
  assetsRouting: 'Static assets',
  assetsRunWorkerFirst: 'Static assets: run worker first',
  assetsBasePath: 'Static assets: base path',
  exportedClassNames: 'Exported classes',
}

const FIELD_ORDER = Object.keys(FIELD_LABELS)

const canonical = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, item]) => [key, canonical(item)])
    )
  }
  return value
}

export const sameVersionValue = (a: unknown, b: unknown): boolean =>
  JSON.stringify(canonical(a)) === JSON.stringify(canonical(b))

const pretty = (value: unknown): string => {
  if (value === undefined) return '—'
  if (typeof value === 'string') return value
  return JSON.stringify(canonical(value), null, 2)
}

const names = (value: unknown, keys: string[]): string[] => {
  if (!Array.isArray(value)) return []
  return value.map((item) => {
    if (typeof item === 'string') return item
    if (item && typeof item === 'object') {
      for (const key of keys) {
        const found = (item as Record<string, unknown>)[key]
        if (typeof found === 'string' && found) return found
      }
    }
    return '—'
  })
}

const summarize = (key: string, value: unknown, t?: VersionDiffTranslator): string => {
  const none = t ? t('versionDiff.none') : 'none'
  if (value === undefined) return '—'
  if (key === 'bundleSha256' && typeof value === 'string') return `${value.slice(0, 16)}…`
  if (key === 'varValues' || key === 'jsonVars') {
    if (!value || typeof value !== 'object') return '—'
    const keys = Object.keys(value as Record<string, unknown>).sort()
    return keys.length ? keys.join(', ') : none
  }
  if (key === 'modules') {
    const list = names(value, ['name', 'type'])
    return list.length ? list.join(', ') : none
  }
  if (key === 'bindings') {
    const list = names(value, ['name', 'type'])
    return list.length ? list.join(', ') : none
  }
  if (key === 'crons' || key === 'compatibilityFlags' || key === 'exportedClassNames') {
    const list = names(value, [])
    return list.length ? list.join(', ') : none
  }
  if (key === 'queueConsumers' || key === 'tailConsumers' || key === 'streamingTailConsumers') {
    const list = names(value, ['queue', 'name', 'worker'])
    return list.length ? list.join(', ') : none
  }
  if (typeof value === 'boolean') {
    if (!t) return value ? 'yes' : 'no'
    return t(value ? 'versionDiff.yes' : 'versionDiff.no')
  }
  if (typeof value === 'string' || typeof value === 'number') return String(value)
  if (value === null) return 'null'
  return pretty(value).replaceAll('\n', ' ').slice(0, 160)
}

/** Field-by-field diff with a stable label and a one-line human summary. */
export function diffVersions(
  versions: readonly VersionLike[],
  from: string | null | undefined,
  to: string | null | undefined,
  t?: VersionDiffTranslator
): VersionDiffRow[] {
  const before = versions.find((version) => version.versionId === from)
  const after = versions.find((version) => version.versionId === to)
  if (!before || !after) return []
  return FIELD_ORDER.filter((key) => !sameVersionValue(before[key], after[key])).map((key) => ({
    key,
    label: t && FIELD_LABELS[key] ? t(`versionDiff.field.${key}`) : (FIELD_LABELS[key] ?? key),
    before: pretty(before[key]),
    after: pretty(after[key]),
    summary: `${summarize(key, before[key], t)} → ${summarize(key, after[key], t)}`,
  }))
}

/** Explain a non-applied publication without repeating a secret or raw JSON. */
export function publicationFailure(publication: {
  ackStatus?: string
  ackReason?: string | null
  ackTenantFailures?: { tenant: string; code: string; detail?: string }[]
}): PublicationFailure | null {
  const status = publication.ackStatus ?? 'PENDING'
  if (status === 'APPLIED') return null
  if (status === 'SUPERSEDED') {
    return {
      title: 'Superseded',
      detail: 'A newer publication replaced this revision before it was applied.',
      next: 'No action is needed; the newer revision is the current rollout.',
    }
  }
  const failure = publication.ackTenantFailures?.[0]
  const detail = (
    publication.ackReason ??
    (failure
      ? `${failure.tenant}: ${failure.code}${failure.detail ? ` — ${failure.detail}` : ''}`
      : status === 'PENDING'
        ? 'The cell has not pulled or acknowledged this publication yet.'
        : 'The cell reported a rollout failure without a reason.')
  ).slice(0, 400)
  if (status === 'REJECTED') {
    return {
      title: 'Rollout rejected',
      detail,
      next: 'Review the cell-reported error, then redeploy or activate the previous version.',
    }
  }
  if (status === 'PARTIAL') {
    return {
      title: 'Rollout partially applied',
      detail,
      next: 'Some tenants applied the revision and some did not. Check the failed tenant detail before retrying.',
    }
  }
  return {
    title: 'Rollout pending',
    detail,
    next: 'Wait for the cell to pull and apply the snapshot; check the cell logs if it stays pending.',
  }
}
