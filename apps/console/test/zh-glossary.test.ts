import { describe, expect, it } from 'vitest'
import { en } from '~/locales/en'
import { zhCN } from '~/locales/zh-CN'
import { zhTW } from '~/locales/zh-TW'

type CatalogKey = keyof typeof en

function keysWithEnglishLabel(label: string): CatalogKey[] {
  return (Object.keys(en) as CatalogKey[]).filter((key) => en[key] === label)
}

const CN_GLOSSARY: Record<string, string> = {
  'Audit log': '\u5ba1\u8ba1\u65e5\u5fd7',
  'Two-factor authentication': '\u53cc\u91cd\u9a8c\u8bc1',
  Disconnect: '\u65ad\u5f00\u8fde\u63a5',
  'Confirm disconnect': '\u786e\u8ba4\u65ad\u5f00\u8fde\u63a5',
  'Saving\u2026': '\u4fdd\u5b58\u4e2d\u2026',
  'Checking\u2026': '\u68c0\u67e5\u4e2d\u2026',
  'Deleting\u2026': '\u5220\u9664\u4e2d\u2026',
  'Creating\u2026': '\u521b\u5efa\u4e2d\u2026',
  'Deploying\u2026': '\u90e8\u7f72\u4e2d\u2026',
  'Running\u2026': '\u6b63\u5728\u8fd0\u884c\u2026',
  Hostname: '\u4e3b\u673a\u540d',
  Remove: '\u79fb\u9664',
  Secret: '\u5bc6\u94a5',
  Cron: '\u5b9a\u65f6\u4efb\u52a1',
  'Cron triggers': '\u5b9a\u65f6\u89e6\u53d1\u5668',
  Cell: '\u5355\u5143',
  Team: '\u56e2\u961f',
  Host: '\u4e3b\u673a',
  Deploy: '\u90e8\u7f72',
  'Pull request': '\u62c9\u53d6\u8bf7\u6c42',
  'Service props': '\u670d\u52a1\u5c5e\u6027',
  'Hook URL': 'Hook \u5730\u5740',
  'Class A': 'A \u7c7b',
  'Class B': 'B \u7c7b',
  fork: '\u5206\u53c9',
}

const TW_GLOSSARY: Record<string, string> = {
  'Audit log': '\u7a3d\u6838\u65e5\u8a8c',
  'Two-factor authentication': '\u96d9\u91cd\u9a57\u8b49',
  Disconnect: '\u4e2d\u65b7\u9023\u7dda',
  'Confirm disconnect': '\u78ba\u8a8d\u4e2d\u65b7\u9023\u7dda',
  'Saving\u2026': '\u5132\u5b58\u4e2d\u2026',
  'Checking\u2026': '\u6aa2\u67e5\u4e2d\u2026',
  'Deleting\u2026': '\u522a\u9664\u4e2d\u2026',
  'Creating\u2026': '\u5efa\u7acb\u4e2d\u2026',
  'Deploying\u2026': '\u90e8\u7f72\u4e2d\u2026',
  'Running\u2026': '\u6b63\u5728\u57f7\u884c\u2026',
  Hostname: '\u4e3b\u6a5f\u540d\u7a31',
  Remove: '\u79fb\u9664',
  Secret: '\u6a5f\u5bc6',
  Cron: '\u6392\u7a0b\u5de5\u4f5c',
  'Cron triggers': '\u6392\u7a0b\u89f8\u767c\u5668',
  Cell: '\u55ae\u5143',
  Team: '\u5718\u968a',
  Host: '\u4e3b\u6a5f',
  Deploy: '\u90e8\u7f72',
  'Pull request': '\u62c9\u53d6\u8acb\u6c42',
  'Service props': '\u670d\u52d9\u5c6c\u6027',
  'Hook URL': 'Hook \u7db2\u5740',
  'Class A': 'A \u985e',
  'Class B': 'B \u985e',
  fork: '\u5206\u53c9',
}

// A repeated English label normally has one translation. These keys are the
// deliberate lexical homonyms or sentence fragments documented in
// docs/console-zh-glossary.md.
const REPEATED_LABEL_EXCEPTIONS = new Map<string, string>([
  ['storageHub.desc.queues', 'counted noun fragment next to a number'],
  ['d1Transfer.targetTablePlaceholder', 'technical table-name sample'],
  ['alerts.bucket', 'alert metric bucket, not an R2 bucket'],
  ['doUsage.cost.rate', 'billing unit price, not a rate limit'],
  ['alerts.rate', 'alert counter rate, not a billing unit price'],
  ['apiKeys.key', 'API credential, not a map/object key'],
  ['appSettings.start', 'start action button, not a timestamp column'],
  ['workerTraffic.start', 'timestamp column, not the start action'],
  ['versionLabel.active', 'the version currently serving traffic, not an account state'],
  ['ops.title', 'operations console, not a list of operations'],
  ['audit.action', 'audit event verb, not a UI operation column'],
  ['runtimeSettings.field.smtp.from', 'mail sender address, not a range start'],
  ['workerLabels.valuePlaceholder', 'sample label value, not the risk level'],
])

const FRAGMENT_LABELS = new Set(['.', 'on this cell.'])

// `status.*` keys are enum state labels rendered as badges; they may differ
// from a same-spelled column header or action.
function isStatusLabel(key: string): boolean {
  return key.startsWith('status.')
}

// A template made only of `{placeholders}` and punctuation has nothing to translate.
function isPlaceholderOnly(value: string): boolean {
  return !/\p{L}/u.test(value.replace(/\{[^}]+\}/g, ''))
}

// Product names, protocol tokens, sample values and placeholder-only templates
// stay in English in both Chinese catalogs. Every other value must be localized.
const UNTRANSLATED_ALLOWED = new Set<string>([
  // Product and protocol names.
  'runtimeSettings.option.smtp',
  'runtimeSettings.option.cloudflare',
  'locale.en',
  'nav.Analytics',
  'nav.Workers',
  'palette.group.workers',
  'nav.BrowserRun',
  'nav.KV',
  'nav.D1',
  'nav.DurableObjects',
  'nav.Hyperdrive',
  'edge.ip',
  'edge.asn',
  'edge.agent',
  'hosts.cpu',
  'topbar.kind.worker',
  'runtimeSettings.metricBucket.worker',
  'users.invites.roleTeam',
  'workers.title',
  'workers.metric.workers',
  'workers.metric.cpu',
  'workers.table.worker',
  'workers.worker',
  'workers.workers',
  'workers.template.hello.title',
  'workers.template.json.title',
  'workers.template.do.title',
  'workers.template.kvd1.title',
  'workers.template.analytics.title',
  'legacyContainer.workers',
  'overview.latency',
  'settings.jobFailed',
  'd1db.sql',
  'd1db.statementSummary',
  'd1db.statementSummaryDuration',
  'doUsage.series.http',
  'doUsage.series.rpc',
  'doUsage.unit.gbSeconds',
  'd1Writer.colEpoch',
  'd1Settings.colWorker',
  'runtimeSettings.metricBucket.worker',
  'd1Settings.epoch',
  'd1Insights.sourceWorker',
  'd1Transfer.tablesPlaceholder',
  'd1Transfer.targetTablePlaceholder',
  'secretReferences.worker',
  'resourceHistory.keyboardReadout',
  'githubApp.appId',
  'adminApiKeys.cloudflareDns',
  'workerDependencies.kind.durableObject',
  'workerAssets.preview.worker',
  'workerAssets.preview.workerRule',
  'workerContainerClass.durableObject',
  'deployHook.secretLabelPlaceholder',
  'teamUsage.col.worker',
  'workspace.workerSelect',
  'ops.target.keysTruncated',
  'logsExplorer.workersAria',
  'logsExplorer.meta.ip',
  'logsExplorer.meta.asn',
  'logsExplorer.meta.cpu',
  'doList.title',
  'doPreDeploy.epochSeq',
  'hyperdrive.title',
  'registryCredentials.usedByWorker',
  'appDeployments.tlsStatus',
  'workflowDetail.workerWord',
  'workerRelatedContainers.kindWorker',
  'workerVersionSettings.field.tailConsumers',
  'workflowSettings.worker',
  'doAlarms.col.worker',
  'browserRun.attach.worker',
  'browserRun.table.worker',
  'r2Objects.viewer.etag',
  'browserRun.quick.url',
  'gitPreviews.url',
  'usagePage.col.worker',
  'appSource.strategyDockerfile',
  'appSource.dockerfile',
  'cf.token',
  'workerTraffic.cpu',
  'volumeBackups.capacityValue',
  'feature.browserRun.name',
  'feature.analytics.name',
  'feature.hyperdrive.name',
  'feature.durableObjects.name',
  'appVolumes.sizeGb',
  'workerLabels.keyPlaceholder',
  'workerLabels.valuePlaceholder',
  'logsExplorer.wherePlaceholder',
  'd1db.destructive.kind.drop',
  'd1db.destructive.kind.delete',
  'd1db.destructive.kind.truncate',
  'status.operationResource.KV',
  'status.operationResource.R2',
  'status.operationResource.D1',
  'status.notificationKind.WEBHOOK',
  'status.notificationKind.SLACK',
  'status.notificationKind.DISCORD',
  'status.notificationKind.GOTIFY',
  'status.notificationKind.TELEGRAM',
  'status.notificationKind.NTFY',
  'status.notificationKind.PUSHOVER',
  'status.notificationKind.LARK',
  'status.notificationKind.MATTERMOST',
])

describe('Chinese catalog glossary', () => {
  it('uses the glossary translation for each core label', () => {
    for (const [label, expected] of Object.entries(CN_GLOSSARY)) {
      const keys = keysWithEnglishLabel(label)
      expect(keys.length, label).toBeGreaterThan(0)
      for (const key of keys) expect(zhCN[key], `${label} (${key})`).toBe(expected)
    }
    for (const [label, expected] of Object.entries(TW_GLOSSARY)) {
      const keys = keysWithEnglishLabel(label)
      expect(keys.length, label).toBeGreaterThan(0)
      for (const key of keys) expect(zhTW[key], `${label} (${key})`).toBe(expected)
    }
  })

  it('does not use banned glossary variants', () => {
    for (const [key, value] of Object.entries(zhCN)) {
      expect(value, key).not.toContain('\u5ba1\u8ba1\u8bb0\u5f55')
      expect(value, key).not.toContain('\u53cc\u56e0\u7d20\u8ba4\u8bc1')
      expect(value, key).not.toContain('\u8d26\u53f7')
      expect(value, key).not.toContain('\u673a\u5bc6')
    }
    for (const [key, value] of Object.entries(zhTW)) {
      expect(value, key).not.toContain('\u7a3d\u6838\u8a18\u9304')
      expect(value, key).not.toContain('\u5e33\u865f')
      // Passkey is the one accepted use of \u5bc6\u9470 in Traditional Chinese.
      expect(value.replaceAll('\u901a\u884c\u5bc6\u9470', ''), key).not.toContain('\u5bc6\u9470')
    }
  })

  it('translates a repeated English label the same way in each catalog', () => {
    const labels = new Map<string, CatalogKey[]>()
    for (const key of Object.keys(en) as CatalogKey[]) {
      const label = en[key]
      if (FRAGMENT_LABELS.has(label) || isStatusLabel(key)) continue
      const keys = labels.get(label) ?? []
      keys.push(key)
      labels.set(label, keys)
    }
    for (const [label, allKeys] of labels) {
      const keys = allKeys.filter((key) => !REPEATED_LABEL_EXCEPTIONS.has(key))
      if (keys.length < 2) continue
      for (const [locale, catalog] of [
        ['zh-CN', zhCN],
        ['zh-TW', zhTW],
      ] as const) {
        const variants = new Map<string, CatalogKey[]>()
        for (const key of keys) {
          const value = catalog[key]
          const list = variants.get(value) ?? []
          list.push(key)
          variants.set(value, list)
        }
        expect(
          [...variants.values()].map((list) => list.map((key) => `${key}=${catalog[key]}`)),
          `${locale} ${JSON.stringify(label)}`
        ).toHaveLength(1)
      }
    }
  })

  it('keeps the documented homonym exceptions justified', () => {
    for (const key of REPEATED_LABEL_EXCEPTIONS.keys()) {
      expect(key in en, key).toBe(true)
      const label = en[key as CatalogKey]
      const siblings = keysWithEnglishLabel(label).filter(
        (other) => other !== key && !REPEATED_LABEL_EXCEPTIONS.has(other) && !isStatusLabel(other)
      )
      if (!siblings.length) continue
      expect(
        siblings.some((other) => zhCN[other] !== zhCN[key as CatalogKey]),
        `zh-CN ${key}`
      ).toBe(true)
      expect(
        siblings.some((other) => zhTW[other] !== zhTW[key as CatalogKey]),
        `zh-TW ${key}`
      ).toBe(true)
    }
  })

  it('leaves only product names, protocol tokens and samples in English', () => {
    for (const key of Object.keys(en) as CatalogKey[]) {
      if (UNTRANSLATED_ALLOWED.has(key) || isPlaceholderOnly(en[key])) continue
      expect(zhCN[key], `zh-CN ${key}`).not.toBe(en[key])
      expect(zhTW[key], `zh-TW ${key}`).not.toBe(en[key])
    }
  })

  it('keeps product names in English in both catalogs', () => {
    const productNameKeys: CatalogKey[] = [
      'nav.Analytics',
      'nav.BrowserRun',
      'nav.Workers',
      'nav.DurableObjects',
      'nav.Hyperdrive',
      'feature.analytics.name',
      'feature.browserRun.name',
      'feature.hyperdrive.name',
      'feature.durableObjects.name',
      'workers.template.analytics.title',
      'doList.title',
      'hyperdrive.title',
    ]
    for (const key of productNameKeys) {
      expect(zhCN[key], `zh-CN ${key}`).toBe(en[key])
      expect(zhTW[key], `zh-TW ${key}`).toBe(en[key])
    }
  })

  it('keeps relative time units spaced consistently', () => {
    for (const [keys, expectedCN, expectedTW] of [
      [['d1db.ago.s', 'doClass.time.ago.s'], '{count} \u79d2\u524d', '{count} \u79d2\u524d'],
      [
        ['d1db.ago.m', 'doClass.time.ago.m', 'worker.hostnames.tls.ageMinutes'],
        '{count} \u5206\u949f\u524d',
        '{count} \u5206\u9418\u524d',
      ],
      [
        ['d1db.ago.h', 'doClass.time.ago.h', 'worker.hostnames.tls.ageHours'],
        '{count} \u5c0f\u65f6\u524d',
        '{count} \u5c0f\u6642\u524d',
      ],
      [
        ['d1db.ago.d', 'doClass.time.ago.d', 'worker.hostnames.tls.ageDays'],
        '{count} \u5929\u524d',
        '{count} \u5929\u524d',
      ],
    ] as const) {
      for (const key of keys) {
        expect(zhCN[key as CatalogKey], `zh-CN ${key}`).toBe(expectedCN)
        expect(zhTW[key as CatalogKey], `zh-TW ${key}`).toBe(expectedTW)
      }
    }
  })

  it('uses \u4f7f\u7528\u8005 for users in Traditional Chinese', () => {
    for (const [key, value] of Object.entries(en) as [CatalogKey, string][]) {
      if (!/\busers?\b/i.test(value)) continue
      if (key === 'edge.agent') continue
      if (key === 'd1Transfer.tablesPlaceholder' || key === 'd1Transfer.targetTablePlaceholder')
        continue
      if (/user:pass|@userinfobot/.test(value)) continue
      expect(zhTW[key], key).toContain('\u4f7f\u7528\u8005')
      expect(zhTW[key], key).not.toContain('\u7528\u6236\u7aef')
    }
  })

  it('capitalizes Worker mid-sentence in English copy', () => {
    for (const [key, value] of Object.entries(en)) {
      if (key === 'audit.actionPlaceholder' || key === 'crumbs.workers') continue
      const copy = value.replace(/\{[^}]+\}/g, '')
      expect(copy, key).not.toMatch(/\bworkers?\b/)
    }
  })
})
