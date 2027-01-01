import { exactBytes, formatBytes } from './format'
import { translate } from '~/composables/useI18n'

/** A storage observation for one binding, as returned by the Plane. */
export interface BindingSizeInfo {
  bytes: number
  sampledAt: string | null
}

/** Human-readable size, or an em dash when no observation exists. */
export function bindingSizeLabel(size: BindingSizeInfo | null | undefined): string {
  return formatBytes(size?.bytes)
}

/** Tooltip with the exact byte count and, when known, the observation time.
 *  `t` localizes the "sampled" wording; English is the default. */
export function bindingSizeTitle(
  size: BindingSizeInfo | null | undefined,
  t: (key: string, params?: Record<string, string | number>) => string = (key, params) =>
    translate('en', key, params)
): string | undefined {
  if (!size) return undefined
  const exact = exactBytes(size.bytes)
  if (!size.sampledAt) return exact
  const sampled = new Date(size.sampledAt)
  if (!Number.isFinite(sampled.getTime())) return exact
  return t('worker.bindings.sampledTitle', { exact, iso: sampled.toISOString() })
}
