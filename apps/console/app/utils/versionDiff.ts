import { translate } from '~/composables/useI18n'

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
  /** Cell-supplied reasons and tenant failure codes, shown only on request. */
  rawDetails: string[]
}

const english: VersionDiffTranslator = (key, params) => translate('en', key, params)
const translator = (t?: VersionDiffTranslator): VersionDiffTranslator => t ?? english

const FIELD_ORDER = [
  'bundleSha256',
  'bundleBytes',
  'mainModule',
  'modules',
  'compatibilityDate',
  'compatibilityFlags',
  'bindings',
  'varValues',
  'jsonVars',
  'crons',
  'quotas',
  'queueConsumers',
  'tailConsumers',
  'streamingTailConsumers',
  'tag',
  'versionMetadata',
  'observability',
  'cache',
  'assetsRouting',
  'assetsRunWorkerFirst',
  'assetsBasePath',
  'exportedClassNames',
]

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
  const tr = translator(t)
  const none = tr('versionDiff.none')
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
    return tr(value ? 'versionDiff.yes' : 'versionDiff.no')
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
  const tr = translator(t)
  return FIELD_ORDER.filter((key) => !sameVersionValue(before[key], after[key])).map((key) => ({
    key,
    label: tr(`versionDiff.field.${key}`),
    before: pretty(before[key]),
    after: pretty(after[key]),
    summary: `${summarize(key, before[key], t)} → ${summarize(key, after[key], t)}`,
  }))
}

/** Raw cell diagnostics, capped like the former inline detail but kept out of the summary. */
function publicationRawDetails(publication: {
  ackReason?: string | null
  ackTenantFailures?: { tenant: string; code: string; detail?: string }[]
}): string[] {
  const details: string[] = []
  if (publication.ackReason) details.push(publication.ackReason.slice(0, 400))
  for (const failure of publication.ackTenantFailures?.slice(0, 6) ?? []) {
    details.push(
      `${failure.tenant}: ${failure.code}${failure.detail ? ` — ${failure.detail}` : ''}`.slice(
        0,
        400
      )
    )
  }
  return details
}

/** Explain a non-applied publication while keeping cell diagnostics out of the summary. */
export function publicationFailure(
  publication: {
    ackStatus?: string
    ackReason?: string | null
    ackTenantFailures?: { tenant: string; code: string; detail?: string }[]
  },
  t?: VersionDiffTranslator
): PublicationFailure | null {
  const tr = translator(t)
  const status = publication.ackStatus ?? 'PENDING'
  if (status === 'APPLIED') return null
  const rawDetails = publicationRawDetails(publication)
  if (status === 'SUPERSEDED') {
    return {
      title: tr('deployments.rolloutFailure.superseded.title'),
      detail: tr('deployments.rolloutFailure.superseded.detail'),
      next: tr('deployments.rolloutFailure.superseded.next'),
      rawDetails,
    }
  }
  if (status === 'REJECTED') {
    return {
      title: tr('deployments.rolloutFailure.rejected.title'),
      detail: rawDetails.length
        ? tr('deployments.rolloutFailure.rejected.detail')
        : tr('deployments.rolloutFailure.noReason'),
      next: tr('deployments.rolloutFailure.rejected.next'),
      rawDetails,
    }
  }
  if (status === 'PARTIAL') {
    return {
      title: tr('deployments.rolloutFailure.partial.title'),
      detail: rawDetails.length
        ? tr('deployments.rolloutFailure.partial.detail')
        : tr('deployments.rolloutFailure.noReason'),
      next: tr('deployments.rolloutFailure.partial.next'),
      rawDetails,
    }
  }
  if (status === 'EXPIRED') {
    return {
      title: tr('deployments.rolloutFailure.expired.title'),
      detail: tr('deployments.rolloutFailure.expired.detail'),
      next: tr('deployments.rolloutFailure.expired.next'),
      rawDetails,
    }
  }
  return {
    title: tr('deployments.rolloutFailure.pending.title'),
    detail:
      status === 'PENDING'
        ? tr('deployments.rolloutFailure.pending.detail')
        : tr('deployments.rolloutFailure.notApplied'),
    next: tr('deployments.rolloutFailure.pending.next'),
    rawDetails,
  }
}
