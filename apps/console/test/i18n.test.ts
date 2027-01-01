import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import I18nText from '~/components/I18nText.vue'
import LanguageSwitcher from '~/components/shell/LanguageSwitcher.vue'
import { en } from '~/locales/en'
import { zhCN } from '~/locales/zh-CN'
import { zhTW } from '~/locales/zh-TW'
import {
  CRUMB_LABEL_KEYS,
  NAV_FOOTER,
  NAV_GROUPS,
  NAV_SETTINGS,
  NAV_SETTINGS_SECTIONS,
  crumbDisplayLabel,
  crumbLabelKey,
} from '~/utils/nav'
import {
  LOCALE_STORAGE_KEY,
  detectLocale,
  resolveLocale,
  translate,
  translatePlural,
  useI18n,
} from '~/composables/useI18n'

function translationKeyLiterals(source: string, alias: 't' | 'tr'): string[] {
  const keys: string[] = []
  for (const match of source.matchAll(new RegExp(`\\b${alias}\\(([^,)]*)`, 'g'))) {
    for (const keyMatch of match[1]!.matchAll(/'([^']+)'/g)) keys.push(keyMatch[1]!)
  }
  return keys
}

const navKey = (key: string) =>
  `nav.${key.replace(/\s+(\w)/g, (_match, letter: string) => letter.toUpperCase())}`

describe('console locale catalogs', () => {
  it('keeps en, zh-CN and zh-TW on exactly the same keys', () => {
    expect(Object.keys(zhCN).sort()).toEqual(Object.keys(en).sort())
    expect(Object.keys(zhTW).sort()).toEqual(Object.keys(en).sort())
  })

  it('keeps console glossary terms consistent across catalogs', () => {
    expect(en['edge.rate']).not.toMatch(/\bnode\b/i)
    expect(zhCN['edge.rate']).not.toContain('\u5355\u5143')
    expect(zhTW['edge.rate']).not.toContain('\u55ae\u5143')
    expect(zhCN['nav.Cells']).toBe('\u8282\u70b9')
    expect(zhTW['nav.Cells']).toBe('\u7bc0\u9ede')
    expect(zhCN['nav.Operations']).toBe('\u8fd0\u7ef4')
    expect(zhTW['nav.Operations']).toBe('\u7dad\u904b')
    expect(zhCN['nav.Tail']).toBe('\u5b9e\u65f6\u65e5\u5fd7')
    expect(zhTW['nav.Tail']).toBe('\u5373\u6642\u65e5\u8a8c')
    expect(en['signIn.login']).toBe('Login name')
    expect(zhCN['signIn.login']).toBe('\u767b\u5f55\u540d')
    expect(zhTW['signIn.login']).toBe('\u767b\u5165\u540d\u7a31')
    expect(zhCN['audit.action']).toBe('\u52a8\u4f5c')
    expect(zhTW['audit.action']).toBe('\u52d5\u4f5c')
    expect(en['hosts.node']).toBe('Host')
  })

  it('keeps composed sentences free of leading or trailing separator fragments', () => {
    const fragmented = Object.entries(en).filter(
      ([, value]) => /^\s|\s$/.test(value) || /^[·—,;:]|·$|—$/.test(value)
    )
    expect(fragmented).toEqual([])
  })

  it('composes message-order-sensitive sentences in one catalog entry', () => {
    expect(translate('zh-CN', 'gitBuild.conflictKeptEdits', { message: 'M' })).toMatch(/^M/)
    expect(translate('zh-CN', 'queueDetail.pull.leasedTimed', { timeout: '90 \u79d2' })).toContain(
      '90 \u79d2'
    )
    expect(translate('zh-CN', 'r2Objects.delete.counting', { folder: 'docs/' })).toBe(
      '\u6b63\u5728\u7edf\u8ba1 docs/ \u4e0b\u7684\u5bf9\u8c61\u2026'
    )
    expect(en['edge.loading']).toBe('Loading…')
  })

  it('has no empty messages', () => {
    for (const catalog of [en, zhCN, zhTW]) {
      for (const [key, value] of Object.entries(catalog)) {
        expect(value.trim(), key).not.toBe('')
      }
    }
  })

  it('uses the same interpolation placeholders in every locale', () => {
    const placeholders = (value: string) =>
      [...value.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort()
    for (const key of Object.keys(en) as (keyof typeof en)[]) {
      expect(placeholders(zhCN[key]), key).toEqual(placeholders(en[key]))
      expect(placeholders(zhTW[key]), key).toEqual(placeholders(en[key]))
    }
  })

  it('rewrites D1 promote and ledger copy in user terms', () => {
    for (const key of [
      'd1db.opLedger',
      'd1Settings.writerHint',
      'd1Settings.promoteHintEpoch',
      'd1Settings.promoteHintLsn',
      'd1Settings.promoteHintRefused',
    ] as const) {
      for (const catalog of [en, zhCN, zhTW]) {
        const text = catalog[key].replace(/\{\w+\}/g, '')
        expect(text, key).not.toMatch(
          /\bPROMOTE\b|\bepoch\b|\bLSN\b|op ledger|\u64cd\u4f5c\u8d26\u672c|\u64cd\u4f5c\u5e33\u672c/
        )
      }
    }
    expect(en['d1Settings.promoteHintEpoch']).toContain('{epoch}')
    expect(en['d1Settings.promoteHintLsn']).toContain('{lsn}')
  })

  it('recognizes catalog keys in multiline translation calls', () => {
    expect(
      translationKeyLiterals(
        `const label = tr(\n  'appsNew.createApp'\n)\nconst other = t(\n  condition ? 'appsNew.createApp' : 'appsNew.createdToast'\n)`,
        'tr'
      )
    ).toEqual(['appsNew.createApp'])
    expect(
      translationKeyLiterals(
        `const other = t(\n  condition ? 'appsNew.createApp' : 'appsNew.createdToast'\n)`,
        't'
      )
    ).toEqual(['appsNew.createApp', 'appsNew.createdToast'])
  })

  it('resolves every literal catalog key used in app source', () => {
    const appRoot = join(process.cwd(), 'app')
    const files: string[] = []
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name)
        if (entry.isDirectory()) walk(path)
        else if (/\.(vue|ts)$/.test(entry.name) && !path.includes(join('app', 'locales')))
          files.push(path)
      }
    }
    walk(appRoot)
    const missing = new Set<string>()
    const catalogKeys = Object.keys(en)
    for (const file of files) {
      const source = readFileSync(file, 'utf8')
      const aliases = /\bt\s*:\s*tr\b/.test(source) ? ['t', 'tr'] : ['t']
      for (const match of source.matchAll(/<I18nText\b[^>]*\bkeypath="([^"]+)"/g)) {
        const key = match[1]!
        if (!(key in en)) missing.add(`${key} (${file})`)
      }
      for (const alias of aliases) {
        for (const key of translationKeyLiterals(source, alias)) {
          // Dynamic keys are concatenated from a literal prefix ending in a dot.
          if (key.includes('.') && !key.endsWith('.') && !(key in en))
            missing.add(`${key} (${file})`)
        }
        for (const match of source.matchAll(
          new RegExp('\\b' + alias + '\\(\\s*`([^`]+?)\\$\\{', 'g')
        )) {
          const prefix = match[1]!
          if (!catalogKeys.some((key) => key.startsWith(prefix)))
            missing.add(`${prefix}* (${file})`)
        }
      }
    }
    expect([...missing]).toEqual([])
  })

  it('resolves every structured container validation code', () => {
    const source = readFileSync(join(process.cwd(), 'app/utils/standaloneContainers.ts'), 'utf8')
    const missing: string[] = []
    for (const match of source.matchAll(/validationError\(\s*'([^']+)'/g)) {
      const key = `appsNew.validation.${match[1]!}`
      if (!(key in en)) missing.push(key)
    }
    expect(missing).toEqual([])
  })

  it('keeps operational copy in catalog keys at the converted call sites', () => {
    const cases: {
      file: string
      uses: RegExp[]
      absent: RegExp[]
    }[] = [
      {
        file: 'pages/queues/index.vue',
        uses: [
          /\bt\(\s*'queues\.nameHint'/,
          /\bt\(\s*'queues\.created'/,
          /\bt\(\s*'queues\.deleted'/,
          /\bt\(\s*'queues\.open'/,
          /\bt\(\s*'queues\.filteredCount'/,
        ],
        absent: [
          /success:\s*`queue created`/,
          /success:\s*`queue deleted`/,
          /label:\s*'Open'/,
          /label:\s*'Delete'/,
          /\{\{\s*filtered\.length\s*\}\}\s+of\s+\{\{\s*items\.length\s*\}\}/,
          /createError\.value\s*=\s*'Lowercase letters, digits and dashes\.'/,
        ],
      },
      {
        file: 'pages/kv/index.vue',
        uses: [/\bt\(\s*'kv\.filteredCount'/],
        absent: [/\{\{\s*filtered\.length\s*\}\}\s+of\s+\{\{\s*items\.length\s*\}\}/],
      },
      {
        file: 'pages/kv/[namespace].vue',
        uses: [/copyText\(viewing\.base64!,\s*true\)/],
        absent: [
          /copyText\(viewing\.base64!,\s*'base64 value'\)/,
          /copyText\(viewing\.text!,\s*'value'\)/,
        ],
      },
      {
        file: 'pages/hosts.vue',
        uses: [/\bt\(\s*'hosts\.cpu'/],
        absent: [/\(\)\s*=>\s*'CPU'/, /title="CPU"/],
      },
      {
        file: 'components/SettingsPlatform.vue',
        uses: [
          /\bt\(\s*'settings\.unknownWord'/,
          /\bt\(\s*'settings\.edgeTlsModeFull'/,
          /\bt\(\s*'settings\.edgeTlsModeFullStrict'/,
        ],
        absent: [/\?\?\s*'unknown'/, /<strong>Full<\/strong>/, /<strong>Full \(strict\)<\/strong>/],
      },
      {
        file: 'pages/workers/[name].vue',
        uses: [/\bt\(\s*'workerSettings\.deploymentCanceled'/],
        absent: [/new Error\('Deployment canceled'\)/],
      },
      {
        file: 'pages/workers/[name]/index.vue',
        uses: [
          /\bt\(\s*'workerSettings\.deploymentCanceled'/,
          /\bt\(\s*'workerSettings\.cancellationRequested'/,
          /\bt\(\s*'worker\.hostnames\.copyUrlAria'/,
          /\bt\(\s*'domainStatus\.DISABLED'/,
        ],
        absent: [/`Copy \$\{h\.hostname\} URL`/, /\?\s*'DISABLED'\s*:/],
      },
      {
        file: 'pages/workers/[name]/bindings.vue',
        uses: [/\bt\(\s*'common\.unavailable'/],
        absent: [/—\s*unavailable<\//],
      },
      {
        file: 'pages/workers/[name]/cron.vue',
        uses: [/\bt\(\s*'worker\.cron\.run\.outcome\.ok'/],
        absent: [/typeof outcome === 'string' \? outcome : 'ok'/],
      },
      {
        file: 'components/observability/LogsExplorer.vue',
        uses: [/\bt\(\s*'logsExplorer\.wherePlaceholder'/],
        absent: [/placeholder="where: fields\.cacheStatus = HIT"/],
      },
    ]
    for (const item of cases) {
      const source = readFileSync(join(process.cwd(), 'app', item.file), 'utf8')
      for (const pattern of item.uses) expect(source, `${item.file}: ${pattern}`).toMatch(pattern)
      for (const pattern of item.absent)
        expect(source, `${item.file}: unexpected ${pattern}`).not.toMatch(pattern)
    }
  })

  it('resolves every static breadcrumb label while dynamic names pass through', () => {
    for (const [label, key] of Object.entries(CRUMB_LABEL_KEYS)) {
      const catalogKey = key as keyof typeof en
      expect(en[catalogKey], key).toBe(label)
      expect(zhCN[catalogKey], key).toBeTruthy()
      expect(zhTW[catalogKey], key).toBeTruthy()
    }
    expect(crumbLabelKey('alpha-main')).toBeNull()
    expect(translate('zh-CN', crumbLabelKey('durable objects')!)).toBe('Durable Objects')
    expect(translate('zh-CN', crumbLabelKey('audit log')!)).toBe('\u5ba1\u8ba1\u65e5\u5fd7')
    const zh = (key: string) => translate('zh-CN', key)
    expect(crumbDisplayLabel({ label: 'logs' }, zh)).toBe('\u65e5\u5fd7')
    expect(crumbDisplayLabel({ label: 'logs', dynamic: true }, zh)).toBe('logs')
  })

  it('resolves every navigation label and group heading', () => {
    const items = [
      ...NAV_GROUPS.flatMap((group) => group.items),
      ...NAV_FOOTER,
      ...NAV_SETTINGS_SECTIONS,
      ...NAV_SETTINGS,
    ]
    for (const locale of ['en', 'zh-CN', 'zh-TW'] as const) {
      for (const item of items) {
        expect(translate(locale, navKey(item.key)), navKey(item.key)).not.toBe(navKey(item.key))
      }
      for (const group of NAV_GROUPS) {
        if (group.headingKey)
          expect(translate(locale, group.headingKey), group.headingKey).not.toBe(group.headingKey)
      }
    }
  })
})

describe('locale resolution', () => {
  it('defaults to English and follows a Chinese browser language', () => {
    expect(resolveLocale(undefined)).toBe('en')
    expect(resolveLocale([])).toBe('en')
    expect(resolveLocale(['en-US', 'de'])).toBe('en')
    expect(resolveLocale(['zh-CN'])).toBe('zh-CN')
    expect(resolveLocale(['zh'])).toBe('zh-CN')
    expect(resolveLocale(['zh-SG'])).toBe('zh-CN')
    expect(resolveLocale(['zh-Hans-CN'])).toBe('zh-CN')
  })

  it('maps traditional Chinese browser languages to zh-TW', () => {
    expect(resolveLocale(['en-US', 'zh-Hant-TW'])).toBe('zh-TW')
    expect(resolveLocale(['zh-TW'])).toBe('zh-TW')
    expect(resolveLocale(['zh-HK'])).toBe('zh-TW')
    expect(resolveLocale(['zh-MO'])).toBe('zh-TW')
    expect(resolveLocale(['zh-Hant'])).toBe('zh-TW')
    expect(resolveLocale(['en-US', 'zh-CN', 'zh-TW'])).toBe('zh-CN')
  })

  it('prefers a saved choice over the browser language', () => {
    localStorage.setItem(LOCALE_STORAGE_KEY, 'en')
    expect(detectLocale()).toBe('en')
    localStorage.setItem(LOCALE_STORAGE_KEY, 'zh-CN')
    expect(detectLocale()).toBe('zh-CN')
    localStorage.setItem(LOCALE_STORAGE_KEY, 'zh-TW')
    expect(detectLocale()).toBe('zh-TW')
    localStorage.removeItem(LOCALE_STORAGE_KEY)
  })
})

describe('translate and useI18n', () => {
  beforeEach(() => {
    useI18n().setLocale('en')
  })

  afterEach(() => {
    useI18n().setLocale('en')
  })

  it('interpolates parameters and falls back to the key', () => {
    expect(translate('en', 'workers.emptyCell', { cell: 'cell-a', team: 'team-a' })).toBe(
      'Team team-a has no Workers on cell-a — create one above.'
    )
    expect(translate('zh-CN', 'workers.emptyCell', { cell: 'cell-a', team: 'team-a' })).toBe(
      '\u56e2\u961f team-a \u5728 cell-a \u4e0a\u8fd8\u6ca1\u6709 Worker — \u53ef\u5728\u4e0a\u65b9\u521b\u5efa\u3002'
    )
    expect(translate('en', 'missing.key')).toBe('missing.key')
  })

  it('interpolates rich slot content without losing translation order', () => {
    useI18n().setLocale('zh-CN')
    const wrapper = mount(I18nText, {
      props: {
        keypath: 'appsNew.servedAtFirstPort',
        params: { hostname: 'api.example.com' },
      },
      slots: {
        hostname: '<span class="mono" data-domain-preview>api.example.com</span>',
      },
    })
    const expected = translate('zh-CN', 'appsNew.servedAtFirstPort', {
      hostname: 'api.example.com',
    })
    expect(wrapper.element.textContent).toBe(expected)
    expect(wrapper.get('[data-domain-preview]').classes()).toContain('mono')

    const plain = mount(I18nText, {
      props: {
        keypath: 'appsNew.servedAtFirstPort',
        params: { hostname: 'api.example.com' },
      },
    })
    expect(plain.element.textContent).toBe(expected)

    const repeated = mount(I18nText, {
      props: {
        keypath: 'appsNew.imageVersionHint',
        params: { image: 'postgres:17', major: 17 },
      },
      slots: {
        image: '<span class="mono">postgres:17</span>',
        major: '17',
      },
    })
    expect(repeated.element.textContent).toBe(
      translate('zh-CN', 'appsNew.imageVersionHint', { image: 'postgres:17', major: 17 })
    )

    const reordered = mount(I18nText, {
      props: {
        keypath: 'appsNew.showMore',
        params: { count: 3, total: 9 },
      },
      slots: {
        count: '<span data-count>3</span>',
        total: '<span data-total>9</span>',
      },
    })
    expect(reordered.element.textContent).toBe(
      translate('zh-CN', 'appsNew.showMore', { count: 3, total: 9 })
    )
    expect(reordered.get('[data-total]').text()).toBe('9')
    expect(reordered.get('[data-count]').text()).toBe('3')
  })

  it('persists the choice, updates <html lang> and exposes a reactive locale', () => {
    const { locale, setLocale, t } = useI18n()
    setLocale('zh-CN')
    expect(locale.value).toBe('zh-CN')
    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('zh-CN')
    expect(document.documentElement.lang).toBe('zh-CN')
    expect(t('signIn.title')).toBe('\u767b\u5f55')
    setLocale('en')
    expect(document.documentElement.lang).toBe('en')
  })

  it('resolves the batched i18n keys in zh-CN instead of falling back to English', () => {
    const samples: (keyof typeof en)[] = [
      'alerts.deleteBody',
      'apps.discardUploadBody',
      'common.discardUnsavedTitle',
      'deployments.activateReplaces',
      'hyperdrive.createConfig',
      'hyperdrive.detail.rotateTitle',
      'notifications.addChannel',
      'notifications.deleteTitle',
      'notifications.secretTitle',
      'r2.remoteBucket',
      'r2.testAndRotate',
      'registryCredentials.deleteBody',
      'settings.channelDialogHeading',
      'settings.edgePreflight',
      'settings.scaleDialogHeadingEnable',
      'signIn.passkey.wrongOrigin',
      'worker.analytics.topPaths',
      'worker.bindings.onShownVersion',
      'worker.containers.noContainersTitle',
      'worker.cron.run.stillQueued',
      'worker.domains.attached',
      'worker.files.saveDeploy',
      'worker.hostnames.dnsLead',
      'workerSettings.redeploymentQueued',
      'teamMembers.confirmRevokeBody',
      'workflows.deleteTitle',
      'workflowDetail.inspectSection',
    ]
    for (const key of samples) {
      expect(translate('zh-CN', key, { name: 'x', target: 'y' }), key).not.toBe(
        translate('en', key, { name: 'x', target: 'y' })
      )
      expect(translate('zh-CN', key), key).not.toBe(key)
    }
  })

  it('switches locale from the shared language picker', async () => {
    const wrapper = mount(LanguageSwitcher)
    const select = wrapper.get('select')
    expect(wrapper.findAll('option').map((option) => option.text())).toEqual([
      'English',
      'Simplified Chinese',
      'Traditional Chinese',
    ])
    await select.setValue('zh-CN')
    expect(useI18n().locale.value).toBe('zh-CN')
    expect(wrapper.findAll('option').map((option) => option.text())).toEqual([
      'English',
      '\u7b80\u4f53\u4e2d\u6587',
      '\u7e41\u9ad4\u4e2d\u6587',
    ])
    await select.setValue('zh-TW')
    expect(useI18n().locale.value).toBe('zh-TW')
    expect(wrapper.findAll('option').map((option) => option.text())).toEqual([
      'English',
      '\u7c21\u9ad4\u4e2d\u6587',
      '\u7e41\u9ad4\u4e2d\u6587',
    ])
  })
})

const LOCALIZED_SOURCES = [
  'app/components/ApiKeyScopePicker.vue',
  'app/components/AppStackSharedValues.vue',
  'app/components/ExtensionCredentials.vue',
  'app/components/OneTimeSecret.vue',
  'app/components/R2S3Tokens.vue',
  'app/components/TeamsSettings.vue',
  'app/pages/hyperdrive/index.vue',
  'app/pages/hyperdrive/[name].vue',
  'app/pages/notifications.vue',
  'app/pages/r2/index.vue',
  'app/pages/settings.vue',
  'app/components/SettingsPlatform.vue',
  'app/components/SettingsIntegrations.vue',
  'app/pages/sign-in.vue',
  'app/pages/setup.vue',
  'app/pages/forgot-password.vue',
  'app/pages/invite/[token].vue',
  'app/pages/users.vue',
  'app/pages/reset-password/[token].vue',
  'app/components/account/AccountCard.vue',
  'app/utils/accountLinks.ts',
  'app/composables/useCopy.ts',
  'app/pages/workers/[name].vue',
  'app/pages/workers/[name]/analytics.vue',
  'app/pages/workers/[name]/bindings.vue',
  'app/pages/workers/[name]/containers.vue',
  'app/pages/workers/[name]/cron.vue',
  'app/pages/workers/[name]/domains.vue',
  'app/pages/workers/[name]/files.vue',
  'app/pages/workers/[name]/settings.vue',
  'app/pages/workers/[name]/variables.vue',
  'app/pages/workflows/index.vue',
  'app/pages/workflows/[name].vue',
  'app/pages/apps/new.vue',
  'app/components/WorkerHostnames.vue',
  'app/components/DomainTable.vue',
  'app/components/GitPreviews.vue',
  'app/components/AppGitPreviews.vue',
  'app/components/GitSourceBindingForm.vue',
  'app/components/GitSourceBindingSummary.vue',
  'app/components/AppSourceSettings.vue',
  'app/components/VolumeBackups.vue',
  'app/components/MetricChart.vue',
  'app/components/ResourceMetricHistory.vue',
  'app/components/observability/LogsExplorer.vue',
  'app/components/EdgeSecurity.vue',
  'app/components/SecurityApiKeys.vue',
  'app/components/SecurityProfile.vue',
  'app/components/SecurityMemberKeyPolicy.vue',
  'app/components/DeployHookCard.vue',
  'app/pages/api-keys.vue',
  'app/pages/apps/[name]/domains.vue',
  'app/components/HyperdriveConnectionDialog.vue',
  'app/utils/passkeys.ts',
  'app/utils/hostnames.ts',
  'app/utils/bindingSize.ts',
  'app/utils/browserRun.ts',
  'app/utils/queueMessage.ts',
  'app/utils/r2Object.ts',
  'app/utils/r2Delete.ts',
  'app/pages/kv/[namespace].vue',
  'app/pages/r2/[bucket]/objects/[[...path]].vue',
  'app/pages/queues/[name].vue',
  'app/pages/browser-run.vue',
  'app/components/BrowserRunQuickActions.vue',
  'app/pages/observability/tail.vue',
]

describe('localized page sources', () => {
  it('only references catalog keys that exist', () => {
    const missing: string[] = []
    for (const rel of LOCALIZED_SOURCES) {
      const source = readFileSync(join(process.cwd(), rel), 'utf8')
      for (const [, key] of source.matchAll(/\bt\(\s*'([^']+)'/g)) {
        const dynamicPrefix =
          key.endsWith('.') && Object.keys(en).some((candidate) => candidate.startsWith(key))
        if (!(key in en) && !dynamicPrefix) missing.push(`${rel}: ${key}`)
      }
      for (const [, prefix] of source.matchAll(/\bt\(\s*`([^`$]+)\$\{/g)) {
        if (!Object.keys(en).some((candidate) => candidate.startsWith(prefix)))
          missing.push(`${rel}: ${prefix}*`)
      }
    }
    expect(missing).toEqual([])
  })

  it('does not reintroduce literal toast or validation strings', () => {
    const literalPatterns = [
      /success:\s*['`][A-Z]/,
      /\.(?:ok|err)\(\s*['`][A-Za-z]/,
      /Error\.value\s*=\s*['`][A-Z]/,
      /message:\s*['`][A-Z]/,
      /(?:^|[\s<])(?:label|aria-label)="(?![`{:/][^"]*$)[A-Z][^"]*"/,
    ]
    // Capitalized multi-word sentence literals anywhere in the script
    // section, including ternary branches the patterns above cannot reach.
    const sentencePattern = /['`][A-Z][a-z]+(?: [a-z]+){2,}[^'\n]*['`]/
    const offenders: string[] = []
    for (const rel of LOCALIZED_SOURCES) {
      const source = readFileSync(join(process.cwd(), rel), 'utf8')
      for (const pattern of literalPatterns) {
        for (const match of source.matchAll(new RegExp(pattern.source, 'gm'))) {
          offenders.push(`${rel}: ${match[0].slice(0, 60)}`)
        }
      }
      const script = rel.endsWith('.vue') ? source.slice(0, source.indexOf('</script>')) : source
      for (const match of script.matchAll(new RegExp(sentencePattern.source, 'gm'))) {
        offenders.push(`${rel}: ${match[0].slice(0, 60)}`)
      }
    }
    expect(offenders).toEqual([])
  })

  it('has catalog entries for every dynamically built key family', () => {
    const families: [string, string[]][] = [
      ['worker.cron.phase', ['queued', 'done', 'failed', 'expired', 'pending']],
      [
        'workflowDetail.status',
        ['queued', 'running', 'waiting', 'paused', 'errored', 'terminated', 'complete'],
      ],
      ['worker.hostnames.tls', ['untested', 'active', 'pending', 'failed']],
      [
        'notifications.hint',
        [
          'webhook',
          'slack',
          'discord',
          'gotify',
          'telegram',
          'ntfy',
          'pushover',
          'lark',
          'mattermost',
        ],
      ],
      [
        'worker.hostnames.dcFallback',
        [
          'no_domain_connect',
          'template_not_supported',
          'no_synchronous_flow',
          'apex_not_supported',
          'unavailable',
        ],
      ],
      ['workflowDetail.verb', ['pause', 'resume', 'restart', 'terminate']],
      ['d1db.destructive.kind', ['drop', 'delete', 'truncate', 'updateWithoutWhere']],
      [
        'workflowDetail',
        [
          'pauseTitle',
          'pauseBody',
          'pauseConfirm',
          'restartTitle',
          'restartBody',
          'restartConfirm',
        ],
      ],
      ['kvDetail.count.written', ['one', 'many']],
      ['kvDetail.count.deleted', ['one', 'many']],
      ['users.roles', ['owner', 'admin', 'member']],
      ['users.teamRoles', ['viewer', 'deployer']],
      ['domainKind', ['MANAGED', 'CUSTOM']],
      ['domainStatus', ['VERIFIED', 'PENDING', 'FAILED', 'ACTIVE', 'DISABLED']],
      ['appDomains.status', ['verified', 'pending', 'failed', 'active']],
      ['appSource.status', ['ACTIVE', 'DISABLED']],
      ['gitPreviews.ttl', ['dayOne', 'dayMany', 'hourOne', 'hourMany']],
      [
        'worker.hostnames.tls.hint',
        [
          'renewalOverdue',
          'dnsPending',
          'dnsFailed',
          'connectPending',
          'connectFailed',
          'noCertPending',
          'noCertFailed',
          'certExpired',
          'certMismatch',
          'certUntrusted',
          'tlsHandshake',
          'blocked',
        ],
      ],
    ]
    for (const [prefix, suffixes] of families) {
      for (const suffix of suffixes) {
        expect(en, `${prefix}.${suffix}`).toHaveProperty(`${prefix}.${suffix}`)
        expect(zhCN, `${prefix}.${suffix}`).toHaveProperty(`${prefix}.${suffix}`)
      }
    }
    for (const key of [
      'worker.cron.scheduleOne',
      'worker.cron.scheduleMany',
      'settings.scaleSwitchingEnable',
      'settings.scaleSwitchingDisable',
      'workflows.countOne',
      'workflows.countMany',
    ] as const) {
      expect(en, key).toHaveProperty(key)
      expect(zhCN, key).toHaveProperty(key)
    }
  })
})

describe('translatePlural', () => {
  it('selects the en singular for one and the plural for other counts', () => {
    expect(translatePlural('en', 'd1db.summary.row', 1)).toBe('1 row')
    expect(translatePlural('en', 'd1db.summary.row', 2)).toBe('2 rows')
    expect(translatePlural('en', 'd1db.summary.row', 0)).toBe('0 rows')
  })

  it('zh-CN has no singular category, so even one takes the other form', () => {
    expect(translatePlural('zh-CN', 'd1db.summary.row', 1)).toBe(
      translate('zh-CN', 'd1db.summary.rowMany', { count: '1' })
    )
    expect(translatePlural('zh-CN', 'd1db.summary.row', 5)).toBe(
      translate('zh-CN', 'd1db.summary.rowMany', { count: '5' })
    )
  })

  it('resolves legacy One/Many suffixes and dotted one/other keys', () => {
    expect(translatePlural('en', 'd1Insert.inserted', 1)).toBe('1 row inserted')
    expect(translatePlural('en', 'd1Insert.inserted', 3)).toBe('3 rows inserted')
    expect(translatePlural('en', 'sessions.signedOutOthers', 1)).toBe(
      translate('en', 'sessions.signedOutOthers.one', { count: '1' })
    )
  })

  it('falls back to the bare stem when only the plural pair uses it', () => {
    // doList.footerCountOne / doList.footerCount have no shared Many key:
    // the bare stem is the plural form.
    expect(translatePlural('en', 'doList.footerCount', 2)).toBe(
      translate('en', 'doList.footerCount', { count: '2' })
    )
  })

  it('supports explicit irregular forms and locale-formatted counts', () => {
    expect(
      translatePlural('en', { one: 'ops.target.tableOne', other: 'ops.target.tables' }, 1)
    ).toBe(translate('en', 'ops.target.tableOne', { count: '1' }))
    expect(translatePlural('en', 'kvDetail.count.written', 12345)).toContain('12,345')
  })

  it('lets params override the interpolated count', () => {
    expect(translatePlural('en', 'd1db.errorsCount', 12_345, { count: '12.3K' })).toBe(
      '12.3K errors'
    )
  })
})

describe('locale sync across tabs', () => {
  afterEach(() => useI18n().setLocale('en'))

  it('follows a language change saved by another tab', () => {
    const { locale } = useI18n()
    window.dispatchEvent(
      new StorageEvent('storage', { key: LOCALE_STORAGE_KEY, newValue: 'zh-CN' })
    )
    expect(locale.value).toBe('zh-CN')
    expect(document.documentElement.lang).toBe('zh-CN')
  })

  it('ignores other keys and unknown locales', () => {
    const { locale } = useI18n()
    window.dispatchEvent(new StorageEvent('storage', { key: 'other', newValue: 'zh-CN' }))
    window.dispatchEvent(new StorageEvent('storage', { key: LOCALE_STORAGE_KEY, newValue: 'fr' }))
    expect(locale.value).toBe('en')
  })
})
