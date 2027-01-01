/** Rule presets, the built-in rule catalog and notification-recipient
 *  resolution for the alerts page. */

/** Buckets a team rule may read; the rest need a platform-wide rule. */
export const TEAM_ALERT_BUCKETS = ['container', 'tenant'] as const

export interface AlertRulePreset {
  id: string
  /** i18n key of the preset label, also used as the suggested rule name. */
  labelKey: string
  bucket: string
  metric: string
  denominatorMetric: string
  comparison: 'gt' | 'lt'
  threshold: number
  forMinutes: number
  groupBy: string
  rate: boolean
}

/** Starting points for the create form. Every metric here is one the plane
 *  records for that bucket (see the plane's metrics ingest). */
export const ALERT_RULE_PRESETS: readonly AlertRulePreset[] = [
  {
    id: 'containerMemory',
    labelKey: 'alerts.preset.containerMemory',
    bucket: 'container',
    metric: 'memory_bytes',
    denominatorMetric: 'memory_max_bytes',
    comparison: 'gt',
    threshold: 0.9,
    forMinutes: 10,
    groupBy: 'container_id,instance',
    rate: false,
  },
  {
    id: 'containerCpu',
    labelKey: 'alerts.preset.containerCpu',
    bucket: 'container',
    metric: 'cpu_seconds',
    denominatorMetric: '',
    comparison: 'gt',
    threshold: 0.9,
    forMinutes: 10,
    groupBy: 'container_id,instance',
    rate: true,
  },
  {
    id: 'tenantMemory',
    labelKey: 'alerts.preset.tenantMemory',
    bucket: 'tenant',
    metric: 'memory_rss_bytes',
    denominatorMetric: '',
    comparison: 'gt',
    threshold: 512 * 1024 * 1024,
    forMinutes: 10,
    groupBy: 'tenant_id',
    rate: false,
  },
  {
    id: 'hostCpu',
    labelKey: 'alerts.preset.hostCpu',
    bucket: 'host',
    metric: 'cpu_usage_ratio',
    denominatorMetric: '',
    comparison: 'gt',
    threshold: 0.9,
    forMinutes: 15,
    groupBy: 'cell,node',
    rate: false,
  },
  {
    id: 'workerErrors',
    labelKey: 'alerts.preset.workerErrors',
    bucket: 'worker',
    metric: 'server_errors',
    denominatorMetric: '',
    comparison: 'gt',
    threshold: 1,
    forMinutes: 5,
    groupBy: 'worker_id',
    rate: true,
  },
]

/** Presets a rule in this scope can use: team rules only read team buckets. */
export function presetsForScope(teamScope: boolean): AlertRulePreset[] {
  return ALERT_RULE_PRESETS.filter(
    (p) => !teamScope || (TEAM_ALERT_BUCKETS as readonly string[]).includes(p.bucket)
  )
}

/** A runtime setting in the plane's `alerts` settings group. */
export type AlertSettingKey =
  | 'diskRatio'
  | 'diskCriticalRatio'
  | 'diskForMs'
  | 'memRatio'
  | 'memForMs'
  | 'containerMemRatio'
  | 'containerMemForMs'
  | 'cellSilentPeriods'

export interface BuiltInAlertRule {
  id: string
  labelKey: string
  checksKey: string
  /** Notification event the rule emits; null when it only shows on this page. */
  event: string | null
  comparison: 'gt' | 'lt' | null
  ratioKey: AlertSettingKey | null
  forKey: AlertSettingKey | null
}

/** The plane's compile-time rules (metrics/alerts.ts) and the notification
 *  events they emit (notifications/evaluators.ts). All of them are
 *  platform-global, so only platform-wide channels receive their events. */
export const BUILT_IN_ALERT_RULES: readonly BuiltInAlertRule[] = [
  {
    id: 'disk_full',
    labelKey: 'metricAlerts.rule.diskFull',
    checksKey: 'alerts.builtIn.checks.diskFull',
    event: 'host.disk_full',
    comparison: 'gt',
    ratioKey: 'diskRatio',
    forKey: 'diskForMs',
  },
  {
    id: 'disk_critical',
    labelKey: 'metricAlerts.rule.diskCritical',
    checksKey: 'alerts.builtIn.checks.diskCritical',
    event: 'host.disk_full',
    comparison: 'gt',
    ratioKey: 'diskCriticalRatio',
    forKey: null,
  },
  {
    id: 'mem_low',
    labelKey: 'metricAlerts.rule.memLow',
    checksKey: 'alerts.builtIn.checks.memLow',
    event: 'host.memory_low',
    comparison: 'lt',
    ratioKey: 'memRatio',
    forKey: 'memForMs',
  },
  {
    id: 'cell_silent',
    labelKey: 'metricAlerts.rule.cellSilent',
    checksKey: 'alerts.builtIn.checks.cellSilent',
    event: 'cell.offline',
    comparison: null,
    ratioKey: null,
    forKey: null,
  },
  {
    id: 'container_mem',
    labelKey: 'metricAlerts.rule.containerMem',
    checksKey: 'alerts.builtIn.checks.containerMem',
    event: null,
    comparison: 'gt',
    ratioKey: 'containerMemRatio',
    forKey: 'containerMemForMs',
  },
]

/** The fields of a notification channel that decide whether it receives an event. */
export interface RecipientChannel {
  id: string
  name: string
  enabled: boolean
  events: string[]
}

/** Channel lists by scope: undefined while loading, null when unreadable. */
export interface ChannelLists {
  global: RecipientChannel[] | null | undefined
  teams: Record<string, RecipientChannel[] | null | undefined>
}

export interface Recipients {
  channels: RecipientChannel[]
  /** loading: a list is still in flight; partial: a list could not be read,
   *  so an empty result does not prove that nobody is notified. */
  state: 'loading' | 'known' | 'partial'
}

/** Channels that receive `event` for a rule in `teamId`'s scope, mirroring
 *  the plane's outbox routing: an enabled channel subscribed to exactly that
 *  event, either platform-wide or (for a team-scoped event) in the same team. */
export function alertRecipients(
  event: string,
  teamId: string | null,
  lists: ChannelLists
): Recipients {
  const pools = [lists.global, ...(teamId ? [lists.teams[teamId]] : [])]
  const channels = pools
    .flatMap((p) => p ?? [])
    .filter((c) => c.enabled && c.events.includes(event))
  const state = pools.some((p) => p === undefined)
    ? 'loading'
    : pools.some((p) => p === null)
      ? 'partial'
      : 'known'
  return { channels, state }
}
