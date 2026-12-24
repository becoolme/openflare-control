import { describe, expect, it } from 'vitest'
import { en } from '~/locales/en'
import { zhCN } from '~/locales/zh-CN'
import { zhTW } from '~/locales/zh-TW'

type CatalogKey = keyof typeof en

function keysWithEnglishLabel(label: string): CatalogKey[] {
  return (Object.keys(en) as CatalogKey[]).filter((key) => en[key] === label)
}

const CN_GLOSSARY: Record<string, string> = {
  'Audit log': '审计日志',
  'Two-factor authentication': '双重验证',
  Disconnect: '断开连接',
  'Confirm disconnect': '确认断开连接',
  'Saving…': '保存中…',
  'Checking…': '检查中…',
  'Deleting…': '删除中…',
  'Creating…': '创建中…',
  'Deploying…': '部署中…',
  'Running…': '正在运行…',
  Hostname: '主机名',
  Remove: '移除',
  Secret: '密钥',
  Cron: '定时任务',
  'Cron triggers': '定时触发器',
  Cell: '单元',
  Team: '团队',
  Host: '主机',
  Deploy: '部署',
  'Pull request': '拉取请求',
  'Service props': '服务属性',
  'Hook URL': 'Hook 地址',
  'Class A': 'A 类',
  'Class B': 'B 类',
  fork: '分叉',
}

const TW_GLOSSARY: Record<string, string> = {
  'Audit log': '稽核日誌',
  'Two-factor authentication': '雙重驗證',
  Disconnect: '中斷連線',
  'Confirm disconnect': '確認中斷連線',
  'Saving…': '儲存中…',
  'Checking…': '檢查中…',
  'Deleting…': '刪除中…',
  'Creating…': '建立中…',
  'Deploying…': '部署中…',
  'Running…': '正在執行…',
  Hostname: '主機名稱',
  Remove: '移除',
  Secret: '機密',
  Cron: '排程工作',
  'Cron triggers': '排程觸發器',
  Cell: '單元',
  Team: '團隊',
  Host: '主機',
  Deploy: '部署',
  'Pull request': '拉取請求',
  'Service props': '服務屬性',
  'Hook URL': 'Hook 網址',
  'Class A': 'A 類',
  'Class B': 'B 類',
  fork: '分叉',
}

// A repeated English label normally has one translation. These keys are the
// deliberate lexical homonyms or sentence fragments documented in
// docs/console-zh-glossary.md.
const REPEATED_LABEL_EXCEPTIONS = new Map<string, string>([
  ['storageHub.desc.queues', 'counted noun fragment next to a number'],
  ['d1Transfer.targetTablePlaceholder', 'technical table-name sample'],
  ['settings.typeToConfirmBefore', 'verb "Type" (to confirm), not the noun'],
  ['r2Objects.delete.typeFolderBefore', 'verb "Type" (to confirm), not the noun'],
  ['r2Objects.typeBucketBefore', 'verb "Type" (to confirm), not the noun'],
  ['queueDetail.typeQueueBefore', 'verb "Type" (to confirm), not the noun'],
  ['alerts.bucket', 'alert metric bucket, not an R2 bucket'],
  ['doUsage.cost.rate', 'billing unit price, not a rate limit'],
  ['alerts.rate', 'alert counter rate, not a billing unit price'],
  ['apiKeys.key', 'API credential, not a map/object key'],
  ['appSettings.start', 'start action button, not a timestamp column'],
  ['workerTraffic.start', 'timestamp column, not the start action'],
])

const FRAGMENT_LABELS = new Set(['.', 'on this cell.'])

// Product names, protocol tokens, sample values and placeholder-only templates
// stay in English in both Chinese catalogs. Every other value must be localized.
const UNTRANSLATED_ALLOWED = new Set<string>([
  'locale.en',
  'nav.Analytics',
  'nav.Workers',
  'nav.BrowserRun',
  'nav.KV',
  'nav.D1',
  'nav.DurableObjects',
  'nav.Hyperdrive',
  'edge.ip',
  'edge.asn',
  'edge.agent',
  'topbar.kind.worker',
  'topbar.pages.workers',
  'topbar.pages.durableObjects',
  'topbar.pages.hyperdrive',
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
  'd1db.p99Before',
  'd1db.sql',
  'd1db.statementSummary',
  'd1db.statementSummaryDuration',
  'doUsage.series.http',
  'doUsage.series.rpc',
  'doUsage.unit.gbSeconds',
  'd1Writer.colEpoch',
  'd1Settings.colWorker',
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
  'apps.workersLink',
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
      expect(value, key).not.toContain('审计记录')
      expect(value, key).not.toContain('双因素认证')
      expect(value, key).not.toContain('账号')
      expect(value, key).not.toContain('机密')
    }
    for (const [key, value] of Object.entries(zhTW)) {
      expect(value, key).not.toContain('稽核記錄')
      expect(value, key).not.toContain('帳號')
      // Passkey is the one accepted use of 密鑰 in Traditional Chinese.
      expect(value.replaceAll('通行密鑰', ''), key).not.toContain('密鑰')
    }
  })

  it('translates a repeated English label the same way in each catalog', () => {
    const labels = new Map<string, CatalogKey[]>()
    for (const key of Object.keys(en) as CatalogKey[]) {
      const label = en[key]
      if (FRAGMENT_LABELS.has(label)) continue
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
    }
  })

  it('leaves only product names, protocol tokens and samples in English', () => {
    for (const key of Object.keys(en) as CatalogKey[]) {
      if (UNTRANSLATED_ALLOWED.has(key)) continue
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
      [['d1db.ago.s', 'doClass.time.ago.s'], '{count} 秒前', '{count} 秒前'],
      [
        ['d1db.ago.m', 'doClass.time.ago.m', 'worker.hostnames.tls.ageMinutes'],
        '{count} 分钟前',
        '{count} 分鐘前',
      ],
      [
        ['d1db.ago.h', 'doClass.time.ago.h', 'worker.hostnames.tls.ageHours'],
        '{count} 小时前',
        '{count} 小時前',
      ],
      [
        ['d1db.ago.d', 'doClass.time.ago.d', 'worker.hostnames.tls.ageDays'],
        '{count} 天前',
        '{count} 天前',
      ],
    ] as const) {
      for (const key of keys) {
        expect(zhCN[key as CatalogKey], `zh-CN ${key}`).toBe(expectedCN)
        expect(zhTW[key as CatalogKey], `zh-TW ${key}`).toBe(expectedTW)
      }
    }
  })

  it('uses 使用者 for users in Traditional Chinese', () => {
    for (const [key, value] of Object.entries(en) as [CatalogKey, string][]) {
      if (!/\busers?\b/i.test(value)) continue
      if (key === 'edge.agent') continue
      if (key === 'd1Transfer.tablesPlaceholder' || key === 'd1Transfer.targetTablePlaceholder')
        continue
      if (/user:pass|@userinfobot/.test(value)) continue
      expect(zhTW[key], key).toContain('使用者')
      expect(zhTW[key], key).not.toContain('用戶端')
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
