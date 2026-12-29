/**
 * Console copy for labels the plane sends in English. The plane stays the
 * source of ids; the catalogs own the wording. An id the console does not know
 * yet (a newer plane) falls back to the server's English text.
 */
type Translate = (key: string) => string

const METRIC_FIELD = /^([a-z]+)_(rawHours|fiveMinDays|hourDays)$/
const TRAILING_UNIT = /\s*\(([^()]+)\)\s*$/
/** A numeric domain rather than a word, so there is nothing to translate. */
export const RATIO_UNIT = '0–1'

function lookup(t: Translate, key: string): string | undefined {
  const message = t(key)
  return message === key ? undefined : message
}

export function settingGroupTitle(t: Translate, group: { id: string; title: string }): string {
  return lookup(t, `runtimeSettings.group.${group.id}`) ?? group.title
}

export function settingFieldLabel(
  t: Translate,
  groupId: string,
  field: { key: string; label: string }
): string {
  const fallback = field.label.replace(TRAILING_UNIT, '')
  const metric = groupId === 'metrics' ? METRIC_FIELD.exec(field.key) : null
  if (metric) {
    const bucket = lookup(t, `runtimeSettings.metricBucket.${metric[1]}`)
    const precision = lookup(t, `runtimeSettings.metricPrecision.${metric[2]}`)
    return bucket && precision ? `${bucket} · ${precision}` : fallback
  }
  return lookup(t, `runtimeSettings.field.${groupId}.${field.key}`) ?? fallback
}

export function settingFieldUnit(t: Translate, field: { label: string }): string {
  const unit = TRAILING_UNIT.exec(field.label)?.[1] ?? ''
  if (!unit || unit === RATIO_UNIT) return unit
  return lookup(t, `runtimeSettings.unit.${unit}`) ?? unit
}

export function settingOptionLabel(t: Translate, option: string): string {
  return lookup(t, `runtimeSettings.option.${option}`) ?? option
}

export function notificationEventDescription(
  t: Translate,
  event: { type: string; description: string }
): string {
  return lookup(t, `notifications.event.${event.type}`) ?? event.description
}
