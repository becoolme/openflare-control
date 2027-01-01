import { z } from 'zod'
import { invalidSettings, type SettingsGroup } from './runtimeSettings.js'
import type { RetentionConfig } from './retention.js'
import type { LogStore } from './logstore/store.js'
import type { LogStoreConfig } from './logstore/config.js'
import type { AlertConfig } from './metrics/alerts.js'
import type { NotificationsConfig } from './notifications/outbox.js'
import { EMAIL_PROVIDERS, isEmailAddress, parseSender } from './notifications/email.js'
import { MAX_BUILD_IMAGE_KEEP, MAX_BUILD_RETENTION_DAYS } from './imageBuildGc.js'

type Fields = SettingsGroup['fields']
const number = (label: string, max: number, min = 0, step = 1): Fields[string] => ({
  label,
  kind: 'number',
  min,
  max,
  step,
  schema: (step === 1 ? z.int() : z.number()).min(min).max(max),
})
const toggle = (label: string): Fields[string] => ({ label, kind: 'checkbox', schema: z.boolean() })
const select = (label: string, options: string[]): Fields[string] => ({
  label,
  kind: 'select',
  options,
  schema: z.enum(options),
})
const text = (label: string): Fields[string] => ({
  label,
  kind: 'text',
  schema: z
    .string()
    .trim()
    .max(512)
    .regex(/^[^\r\n\0]*$/),
})
const ratio = (label: string) => number(label + ' (0–1)', 1, 0.001, 0.001)
const duration = (label: string) => number(label + ' (ms)', 86400000, 60000)

function smtpGroup(notifications: NotificationsConfig): SettingsGroup {
  const mail = notifications.smtp
  const smtp = mail?.provider === 'cloudflare' ? undefined : mail
  const cloudflare = mail?.provider === 'cloudflare' ? mail : undefined
  return {
    title: 'Outgoing mail',
    defaults: {
      enabled: !!mail,
      provider: mail?.provider ?? 'smtp',
      from: mail?.from ?? '',
      host: smtp?.host ?? '',
      port: smtp?.port ?? 587,
      user: smtp?.user ?? '',
      pass: smtp?.pass ?? '',
      secure: smtp?.secure ?? false,
      requireTls: smtp?.requireTls ?? true,
      accountId: cloudflare?.accountId ?? '',
      apiToken: cloudflare?.apiToken ?? '',
    },
    fields: {
      enabled: toggle('Enable outgoing mail'),
      provider: select('Sending method', [...EMAIL_PROVIDERS]),
      from: text('From'),
      host: text('Host'),
      port: number('Port', 65535, 1),
      user: text('Username'),
      pass: { label: 'Password', kind: 'password', schema: z.string().max(4096) },
      secure: toggle('TLS on connect'),
      requireTls: toggle('Require STARTTLS without implicit TLS'),
      accountId: {
        label: 'Cloudflare account ID',
        kind: 'text',
        schema: z
          .string()
          .trim()
          .regex(/^(?:[0-9a-f]{32})?$/i),
      },
      apiToken: { label: 'Cloudflare API token', kind: 'password', schema: z.string().max(4096) },
    },
    validate(next, previous, changes) {
      if (next.enabled) {
        if (next.provider === 'cloudflare') {
          if (!next.accountId || !next.apiToken || !next.from)
            throw invalidSettings('Account ID, API token and sender are required')
          if (!isEmailAddress(parseSender(String(next.from)).address))
            throw invalidSettings('Sender must be an email address')
        } else if (!next.host || !next.from) {
          throw invalidSettings('Host and sender are required')
        }
      }
      if (next.pass && !next.user) throw invalidSettings('SMTP password requires a username')
      if (
        previous.pass &&
        changes.pass === undefined &&
        ['host', 'port', 'user', 'secure', 'requireTls'].some((k) => previous[k] !== next[k])
      )
        throw invalidSettings('Re-enter or clear the password for the new SMTP connection')
      if (
        previous.apiToken &&
        changes.apiToken === undefined &&
        previous.accountId !== next.accountId
      )
        throw invalidSettings('Re-enter or clear the API token for the new Cloudflare account')
    },
    apply(v) {
      if (!v.enabled) {
        notifications.smtp = null
      } else if (v.provider === 'cloudflare') {
        notifications.smtp = {
          provider: 'cloudflare',
          accountId: String(v.accountId),
          apiToken: String(v.apiToken),
          from: String(v.from),
        }
      } else {
        notifications.smtp = {
          host: String(v.host),
          port: Number(v.port),
          from: String(v.from),
          user: String(v.user) || undefined,
          pass: String(v.pass) || undefined,
          secure: !!v.secure,
          requireTls: !!v.requireTls,
        }
      }
    },
  }
}

function metricRetention(metrics: import('./metrics/store.js').MetricsStore): SettingsGroup {
  const fields: Fields = {}
  const defaults: SettingsGroup['defaults'] = {}
  const buckets = metrics.bucketNames()
  for (const name of buckets) {
    const current = metrics.bucketHandle(name).opts.retention
    for (const [key, label] of [
      ['rawHours', 'raw (hours)'],
      ['fiveMinDays', '5 min (days)'],
      ['hourDays', 'hourly (days)'],
    ] as const) {
      const id = name + '_' + key
      fields[id] = number(name + ' · ' + label, key === 'rawHours' ? 87600 : 3650, 1)
      defaults[id] = current[key]
    }
  }
  return {
    title: 'Metric retention',
    fields,
    defaults,
    apply(values) {
      for (const name of buckets) {
        metrics.bucketHandle(name).opts.retention = {
          rawHours: Number(values[name + '_rawHours']),
          fiveMinDays: Number(values[name + '_fiveMinDays']),
          hourDays: Number(values[name + '_hourDays']),
        }
      }
    },
  }
}

export function settingGroups(target: {
  metrics: import('./metrics/store.js').MetricsStore
  logs: LogStore
  logDefaults: LogStoreConfig
  retention: RetentionConfig
  alerts: AlertConfig & { certExpiryWarnDays: number }
  sessions: { idleTtlMs: number; absoluteTtlMs: number }
  notifications: NotificationsConfig
}): Record<string, SettingsGroup> {
  const { logs, logDefaults, retention, alerts, sessions, notifications } = target
  const retentionFields = {
    logRetentionDays: number('Logs (days)', 365),
    opsRetentionDays: number('Operations (days)', 3650),
    assetRetentionDays: number('Unused assets (days)', 3650),
    keepPerCell: number('Publications per cell', 10000),
    versionKeep: number('Versions per worker', 10000),
    bundleRetentionDays: number('Unused bundles (days)', 3650),
    gitDeploymentKeep: number('Terminal Git deployments per worker/app', 10000),
    gitDeploymentRetentionDays: number('Git deployments (days)', 3650),
    gitWebhookRetentionDays: number('Webhooks (days)', 3650),
    gitWebhookIgnoredRetentionDays: number('Ignored webhooks (days)', 3650),
    buildImageKeep: number('Images per container', MAX_BUILD_IMAGE_KEEP),
    buildRetentionDays: number('Builds (days)', MAX_BUILD_RETENTION_DAYS),
    auditRetentionDays: number('Audit events (days)', 3650),
    trafficMinuteHours: number('Minute traffic (hours)', 720),
    trafficDayDays: number('Daily traffic (days)', 3650),
  } satisfies Partial<Record<keyof RetentionConfig, Fields[string]>>
  return {
    privacy: {
      title: 'Log privacy',
      defaults: {
        clientIpMode: logDefaults.clientIpMode,
        requestBodyMode: logDefaults.requestBodyMode,
      },
      fields: {
        clientIpMode: select('Client IP', ['full', 'truncate', 'off']),
        requestBodyMode: select('Request body', ['allow', 'off']),
      },
      apply(v) {
        logs.updatePolicy({
          clientIpMode: z.enum(['full', 'truncate', 'off']).parse(v.clientIpMode),
          requestBodyMode: z.enum(['allow', 'off']).parse(v.requestBodyMode),
        })
      },
    },
    alerts: {
      title: 'Alert thresholds',
      defaults: { ...alerts },
      fields: {
        diskRatio: ratio('Disk usage'),
        diskCriticalRatio: ratio('Critical disk usage'),
        diskForMs: duration('Disk duration'),
        memRatio: ratio('Memory usage'),
        memForMs: duration('Memory duration'),
        containerMemRatio: ratio('Container memory'),
        containerMemForMs: duration('Container duration'),
        cellSilentPeriods: number('Missed cell reports', 1000, 1),
        certExpiryWarnDays: number('Certificate warning (days)', 90, 1),
      },
      apply(v) {
        Object.assign(alerts, v)
      },
    },
    retention: {
      title: 'Data retention',
      fields: retentionFields,
      defaults: Object.fromEntries(
        Object.keys(retentionFields).map((k) => [k, retention[k as keyof RetentionConfig]!])
      ),
      apply(v) {
        Object.assign(retention, v)
        logs.updatePolicy({ retentionDays: retention.logRetentionDays })
      },
    },
    metrics: metricRetention(target.metrics),
    smtp: smtpGroup(notifications),
    sessions: {
      title: 'Console sessions',
      fields: {
        idle: number('Idle timeout (seconds)', 2592000, 300),
        absolute: number('Maximum lifetime (seconds)', 7776000, 300),
      },
      defaults: { idle: sessions.idleTtlMs / 1000, absolute: sessions.absoluteTtlMs / 1000 },
      apply(v) {
        sessions.idleTtlMs = Number(v.idle) * 1000
        sessions.absoluteTtlMs = Number(v.absolute) * 1000
      },
    },
  }
}
