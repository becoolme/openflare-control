/**
 * Notification event catalog. `scope` decides who may subscribe:
 *  - `team`: about one team's resources; delivered to that team's channels
 *    and to global (operator) channels;
 *  - `global`: about the installation itself; only global channels.
 * `emitted: false` marks a type that is reserved in the API but has no
 * producer yet (see docs/notifications.md) — subscribing is allowed so the
 * configuration survives the day the producer lands.
 */
export const NOTIFICATION_EVENTS = {
  'deploy.succeeded': {
    scope: 'team',
    severity: 'info',
    emitted: true,
    description: 'A git deployment finished and the new version is live.',
  },
  'deploy.failed': {
    scope: 'team',
    severity: 'error',
    emitted: true,
    description: 'A git deployment failed (build error, runner error or lease expiry).',
  },
  'container.build.failed': {
    scope: 'team',
    severity: 'error',
    emitted: true,
    description:
      'A container image build reached a terminal failure before its deployment could activate.',
  },
  'backup.failed': {
    scope: 'global',
    severity: 'error',
    emitted: true,
    description: 'A backup job finished with an error.',
  },
  'upgrade.failed': {
    scope: 'global',
    severity: 'error',
    emitted: false,
    description:
      'An installation upgrade failed. Reserved: the updater does not report to the plane yet.',
  },
  'cert.expiring': {
    scope: 'team',
    severity: 'warning',
    emitted: true,
    description: 'A custom hostname certificate expires soon.',
  },
  'cert.failed': {
    scope: 'team',
    severity: 'error',
    emitted: true,
    description: 'TLS verification of a custom hostname started failing.',
  },
  'cell.offline': {
    scope: 'global',
    severity: 'error',
    emitted: true,
    description: 'A cell stopped reporting metrics.',
  },
  'cell.recovered': {
    scope: 'global',
    severity: 'info',
    emitted: true,
    description: 'A previously silent cell is reporting again.',
  },
  'host.disk_full': {
    scope: 'global',
    severity: 'warning',
    emitted: true,
    description:
      'A host filesystem stayed above the disk_full (warning, default 85% used) or disk_critical (error, default 95% used) alert threshold for 10 minutes.',
  },
  'host.disk_recovered': {
    scope: 'global',
    severity: 'info',
    emitted: true,
    description:
      'A host filesystem that was above the disk_full or disk_critical threshold is back below it.',
  },
  'host.memory_low': {
    scope: 'global',
    severity: 'warning',
    emitted: true,
    description:
      'A host stayed below the mem_low alert threshold of available memory (default 10% for 10 minutes).',
  },
  'host.memory_recovered': {
    scope: 'global',
    severity: 'info',
    emitted: true,
    description: 'A host that was low on memory is back above the mem_low threshold.',
  },
  'quota.threshold': {
    scope: 'team',
    severity: 'warning',
    emitted: true,
    description: 'Team usage crossed 80% or 100% of a monthly quota.',
  },
  'auth.mfa.enrolled': {
    scope: 'global',
    severity: 'warning',
    emitted: true,
    description: 'A console principal enrolled an authenticator app as its second factor.',
  },
  'auth.second_factor.locked': {
    scope: 'global',
    severity: 'error',
    emitted: true,
    description:
      'A console principal hit the account-wide second-factor attempt ceiling; checks are locked on every address. Rotate its password.',
  },
  'auth.second_factor.repeated_failures': {
    scope: 'global',
    severity: 'warning',
    emitted: true,
    description:
      'Repeated second-factor checks (sign-in or step-up) failed for a console principal from one address, which is now locked for a while.',
  },
  'auth.member_api_key.created': {
    scope: 'global',
    severity: 'warning',
    emitted: true,
    description: 'A member created a personal member API key.',
  },
  'auth.mfa.removed': {
    scope: 'global',
    severity: 'warning',
    emitted: true,
    description:
      "A console principal's second factor was removed by its owner or reset by the admin.",
  },
  'auth.recovery_code.used': {
    scope: 'global',
    severity: 'warning',
    emitted: true,
    description: 'A second-factor recovery code was used.',
  },
  'auth.mfa.break_glass': {
    scope: 'global',
    severity: 'error',
    emitted: true,
    description:
      "The admin's second factor was cleared with the break-glass command inside the plane container.",
  },
  'alert.firing': {
    scope: 'team',
    severity: 'warning',
    emitted: true,
    description:
      'A user-defined metric alert rule started firing. Team rules reach the team channels; platform-global rules reach only global channels.',
  },
  'alert.resolved': {
    scope: 'team',
    severity: 'info',
    emitted: true,
    description: 'A previously firing user-defined alert rule returned within its threshold.',
  },
} as const satisfies Record<
  string,
  {
    scope: 'team' | 'global'
    severity: 'info' | 'warning' | 'error'
    emitted: boolean
    description: string
  }
>

export type NotificationEventType = keyof typeof NOTIFICATION_EVENTS
/** `test` is only produced by the "send test" endpoint and is never subscribable. */
export type DeliverableEventType = NotificationEventType | 'test'
export type Severity = 'info' | 'warning' | 'error'

export const NOTIFICATION_EVENT_TYPES = Object.keys(NOTIFICATION_EVENTS) as NotificationEventType[]

export function isNotificationEventType(value: string): value is NotificationEventType {
  return Object.hasOwn(NOTIFICATION_EVENTS, value)
}

/** Event types a channel owned by `teamId` (null = global) may subscribe to. */
export function subscribableEventTypes(teamId: string | null): NotificationEventType[] {
  return NOTIFICATION_EVENT_TYPES.filter(
    (type) => teamId === null || NOTIFICATION_EVENTS[type].scope === 'team'
  )
}

export interface NotificationEventInput {
  type: DeliverableEventType
  /** Owning team for team-scoped events; null for installation events. */
  teamId: string | null
  title: string
  summary: string
  /** Structured context. Sanitized (redacted + bounded) before it is stored. */
  data?: Record<string, unknown>
  /** Stable key: the same logical event enqueued twice is delivered once per channel. */
  dedupeKey?: string
  /** Exact secrets known to the emitter that must never appear in the payload. */
  secrets?: readonly (string | null | undefined)[]
  severity?: Severity
}

export interface NotificationPayload {
  id: string
  type: DeliverableEventType
  severity: Severity
  createdAt: string
  teamId: string | null
  title: string
  summary: string
  data: Record<string, unknown>
}
