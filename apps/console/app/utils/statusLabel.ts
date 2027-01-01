import { useI18n } from '~/composables/useI18n'
import type { ConsoleMessageKey } from '~/locales/en'

/** Badge tone for a status value. `muted` renders as a neutral badge. */
export type StatusTone = 'ok' | 'warn' | 'err' | 'muted'

export type StatusKind =
  | 'worker'
  | 'operation'
  | 'operationKind'
  | 'operationResource'
  | 'assetRouting'
  | 'r2Backend'
  | 'r2Probe'
  | 'app'
  | 'notificationKind'
  | 'notificationDelivery'
  | 'permission'
  | 'cell'

export type StatusTranslator = (key: string) => string

type StatusEntry = readonly [key: ConsoleMessageKey, tone: StatusTone]

const OPERATION_KINDS: Record<string, StatusEntry> = {
  KV_GET: ['status.operationKind.KV_GET', 'muted'],
  KV_PUT: ['status.operationKind.KV_PUT', 'muted'],
  KV_DELETE: ['status.operationKind.KV_DELETE', 'muted'],
  KV_LIST: ['status.operationKind.KV_LIST', 'muted'],
  KV_BULK_PUT: ['status.operationKind.KV_BULK_PUT', 'muted'],
  KV_BULK_DELETE: ['status.operationKind.KV_BULK_DELETE', 'muted'],
  R2_LIST: ['status.operationKind.R2_LIST', 'muted'],
  R2_HEAD: ['status.operationKind.R2_HEAD', 'muted'],
  R2_GET: ['status.operationKind.R2_GET', 'muted'],
  R2_PUT: ['status.operationKind.R2_PUT', 'muted'],
  R2_DELETE: ['status.operationKind.R2_DELETE', 'muted'],
  EXECUTE: ['status.operationKind.EXECUTE', 'muted'],
  MIGRATIONS_APPLY: ['status.operationKind.MIGRATIONS_APPLY', 'muted'],
  PROMOTE: ['status.operationKind.PROMOTE', 'muted'],
  TIME_TRAVEL: ['status.operationKind.TIME_TRAVEL', 'muted'],
  EXPORT: ['status.operationKind.EXPORT', 'muted'],
  IMPORT: ['status.operationKind.IMPORT', 'muted'],
  DROP: ['status.operationKind.DROP', 'muted'],
  QUEUE_SEND: ['status.operationKind.QUEUE_SEND', 'muted'],
  QUEUE_PULL: ['status.operationKind.QUEUE_PULL', 'muted'],
  QUEUE_ACK: ['status.operationKind.QUEUE_ACK', 'muted'],
  QUEUE_HTTP_CONFIG: ['status.operationKind.QUEUE_HTTP_CONFIG', 'muted'],
}

const STATUS: Record<StatusKind, Record<string, StatusEntry>> = {
  worker: {
    ACTIVE: ['status.worker.ACTIVE', 'ok'],
    PENDING_TEMPLATE: ['status.worker.PENDING_TEMPLATE', 'warn'],
    SUSPENDED: ['status.worker.SUSPENDED', 'warn'],
    DELETED: ['status.worker.DELETED', 'muted'],
    FAILED: ['status.worker.FAILED', 'err'],
  },
  operation: {
    PENDING: ['ops.status.pending', 'warn'],
    DONE: ['ops.status.done', 'ok'],
    FAILED: ['ops.status.failed', 'err'],
    EXPIRED: ['ops.status.expired', 'muted'],
  },
  operationKind: OPERATION_KINDS,
  operationResource: {
    KV: ['status.operationResource.KV', 'muted'],
    R2: ['status.operationResource.R2', 'muted'],
    D1: ['status.operationResource.D1', 'muted'],
    QUEUE: ['ops.queues', 'muted'],
  },
  assetRouting: {
    BINDING_ONLY: ['workerAssets.bindingOnly', 'muted'],
    ASSETS_FIRST: ['workerAssets.assetsFirst', 'muted'],
    WORKER_FIRST: ['workerAssets.workerFirst', 'muted'],
  },
  r2Backend: {
    PENDING: ['status.r2Backend.PENDING', 'warn'],
    READY: ['status.r2Backend.READY', 'ok'],
    FAILED: ['status.r2Backend.FAILED', 'err'],
    DETACHING: ['status.r2Backend.DETACHING', 'warn'],
  },
  r2Probe: {
    CONNECTED: ['status.r2Probe.CONNECTED', 'ok'],
    FAILED: ['status.r2Probe.FAILED', 'err'],
    PENDING: ['status.r2Probe.PENDING', 'warn'],
    'PREFIX-IN-USE': ['status.r2Probe.PREFIX-IN-USE', 'warn'],
  },
  app: {
    ACTIVE: ['status.app.ACTIVE', 'ok'],
    RUNNING: ['status.app.RUNNING', 'ok'],
    HEALTHY: ['status.app.HEALTHY', 'ok'],
    SUCCEEDED: ['status.app.SUCCEEDED', 'ok'],
    BUILDING: ['status.app.BUILDING', 'warn'],
    DEPLOYING: ['status.app.DEPLOYING', 'warn'],
    PENDING: ['status.app.PENDING', 'warn'],
    STARTING: ['status.app.STARTING', 'warn'],
    QUEUED: ['status.app.QUEUED', 'warn'],
    PREPARING: ['status.app.PREPARING', 'warn'],
    PUSHING: ['status.app.PUSHING', 'warn'],
    UPLOADING: ['status.app.UPLOADING', 'warn'],
    DEGRADED: ['status.app.DEGRADED', 'warn'],
    UNHEALTHY: ['status.app.UNHEALTHY', 'warn'],
    RESTARTING: ['status.app.RESTARTING', 'warn'],
    SUSPENDED: ['status.app.SUSPENDED', 'warn'],
    DRAINING: ['status.app.DRAINING', 'warn'],
    PAUSED: ['status.app.PAUSED', 'warn'],
    REMOVING: ['status.app.REMOVING', 'warn'],
    CANCELED: ['status.app.CANCELED', 'warn'],
    DONE: ['status.app.DONE', 'ok'],
    CREATED: ['status.app.CREATED', 'muted'],
    VERIFIED: ['status.app.VERIFIED', 'ok'],
    DISABLED: ['status.app.DISABLED', 'muted'],
    STOPPED: ['status.app.STOPPED', 'muted'],
    SUPERSEDED: ['status.app.SUPERSEDED', 'muted'],
    EXPIRED: ['status.app.EXPIRED', 'muted'],
    EXITED: ['status.app.EXITED', 'err'],
    ERROR: ['status.app.ERROR', 'err'],
    CRASHED: ['status.app.CRASHED', 'err'],
    FAILED: ['status.app.FAILED', 'err'],
    DEAD: ['status.app.DEAD', 'err'],
  },
  notificationKind: {
    WEBHOOK: ['status.notificationKind.WEBHOOK', 'muted'],
    SLACK: ['status.notificationKind.SLACK', 'muted'],
    DISCORD: ['status.notificationKind.DISCORD', 'muted'],
    GOTIFY: ['status.notificationKind.GOTIFY', 'muted'],
    TELEGRAM: ['status.notificationKind.TELEGRAM', 'muted'],
    NTFY: ['status.notificationKind.NTFY', 'muted'],
    PUSHOVER: ['status.notificationKind.PUSHOVER', 'muted'],
    LARK: ['status.notificationKind.LARK', 'muted'],
    MATTERMOST: ['status.notificationKind.MATTERMOST', 'muted'],
    EMAIL: ['status.notificationKind.EMAIL', 'muted'],
  },
  notificationDelivery: {
    PENDING: ['status.notificationDelivery.PENDING', 'warn'],
    DELIVERED: ['status.notificationDelivery.DELIVERED', 'ok'],
    FAILED: ['status.notificationDelivery.FAILED', 'err'],
  },
  permission: {
    R: ['status.permission.R', 'muted'],
    W: ['status.permission.W', 'muted'],
    RW: ['status.permission.RW', 'muted'],
    NONE: ['status.permission.NONE', 'muted'],
  },
  cell: {
    ACTIVE: ['topbar.cellActive', 'ok'],
    DRAINING: ['topbar.cellDraining', 'err'],
  },
}

function fallbackLabel(value: string): string {
  const spaced = value.replace(/[_-]+/g, ' ').trim()
  if (!spaced) return value
  return /^[A-Z0-9 ]+$/.test(spaced) ? spaced.toLowerCase() : spaced
}

/** Localized status/kind label with a tone, backed by the console catalogs. */
export function statusLabel(
  kind: StatusKind,
  value: string | null | undefined,
  t?: StatusTranslator
): { label: string; tone: StatusTone } {
  if (value == null || value === '') return { label: '—', tone: 'muted' }
  const normalized = String(value).toUpperCase()
  const entry = STATUS[kind][normalized]
  if (!entry) return { label: fallbackLabel(String(value)), tone: 'muted' }
  const translate = t ?? useI18n().t
  return { label: translate(entry[0]), tone: entry[1] }
}
