/** Display helpers shared by the alerts page and the firing-alert banner. */
import type { MetricAlert } from '~/composables/useConsoleApi'
import { formatDuration } from './format'

const BUILT_IN_LABELS: Record<string, string> = {
  disk_full: 'Disk almost full',
  mem_low: 'Host memory low',
  cell_silent: 'Cell stopped reporting',
  container_mem: 'Container memory high',
}

/** Human name of the rule behind an alert: built-in label, or the user rule's
 *  name (carried in `detail.ruleName`, else looked up), never the raw id. */
export function alertRuleLabel(alert: MetricAlert, userRuleName?: string | null): string {
  if (alert.rule.startsWith('user:')) {
    const name = userRuleName ?? alert.detail.ruleName
    return typeof name === 'string' && name ? name : 'Custom rule'
  }
  return BUILT_IN_LABELS[alert.rule] ?? alert.rule
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const pct = (v: number) => `${(v * 100).toFixed(v < 0.1 ? 1 : 0)}%`
const short = (v: number) =>
  Math.abs(v) >= 1000 || Number.isInteger(v)
    ? v.toLocaleString(undefined, { maximumFractionDigits: 0 })
    : String(Number(v.toPrecision(3)))

/** Last observed value against the threshold, e.g. `97% / 95%`; '' when the
 *  alert carries no sample (cell silence, or resolved without data). */
export function alertValue(alert: MetricAlert): string {
  const d = alert.detail
  const threshold = num(d.threshold)
  if (alert.rule === 'cell_silent') {
    const silent = num(d.silentMs)
    return silent === null ? '' : `silent ${formatDuration(silent)}`
  }
  const used = num(d.memoryBytes)
  const max = num(d.memoryMaxBytes)
  const ratio = num(d.ratio) ?? (used !== null && max ? used / max : null)
  if (ratio !== null) return threshold === null ? pct(ratio) : `${pct(ratio)} / ${pct(threshold)}`
  const value = num(d.value)
  if (value === null) return ''
  const ratioRule = typeof d.denominatorMetric === 'string'
  const fmt = (v: number) => (ratioRule && v <= 1 ? pct(v) : short(v))
  return threshold === null ? fmt(value) : `${fmt(value)} / ${fmt(threshold)}`
}

/** `5 min ago`, `3 h ago`, falling back to the date past a week. */
export function sinceLabel(epochMs: number, now = Date.now()): string {
  const diff = Math.max(0, now - epochMs)
  if (diff < 60_000) return 'just now'
  if (diff > 7 * 86_400_000) return new Date(epochMs).toLocaleDateString()
  return `${formatDuration(diff).replace(/\.\d /, ' ')} ago`
}
