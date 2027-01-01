import { mount } from '@vue/test-utils'
import { computed, defineComponent, h, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import ContainerSpecForm from '~/components/ContainerSpecForm.vue'
import { translate, useI18n, type InterpolationParams } from '~/composables/useI18n'
import { en } from '~/locales/en'
import { zhCN } from '~/locales/zh-CN'
import { zhTW } from '~/locales/zh-TW'
import { appFrameworkLabel } from '~/utils/appBuildDetection'
import { buildContextOversizeMessage } from '~/utils/appUpload'
import { containerMigrationTimeline, migrationStateLabel } from '~/utils/containerMigration'
import {
  blobBytes,
  fieldsFromPastedRows,
  insertGuardReason,
  parsePastedRows,
  validateInsertRow,
  type D1Column,
} from '~/utils/d1Insert'
import { formatLocalMs } from '~/utils/d1TimeTravel'
import { validateGitConnectionDraftFields, type GitConnectionDraft } from '~/utils/gitDeploy'
import {
  hyperdriveParamIssueText,
  parseHyperdriveOrigin,
  userinfoEncodingProblem,
} from '~/utils/hyperdriveOrigin'
import {
  cidrError,
  containerValidationMessage,
  createErrors,
  emptyCreateDraft,
  emptySpecDraft,
  specErrors,
} from '~/utils/standaloneContainers'
import { specFieldErrors } from '~/utils/containerSpecFieldErrors'

const zh = (key: string, params?: InterpolationParams) => translate('zh-CN', key, params)
const tw = (key: string, params?: InterpolationParams) => translate('zh-TW', key, params)

const column = (name: string, type: string, notnull = 0): D1Column => ({
  cid: 0,
  name,
  type,
  notnull,
  dflt_value: null,
  pk: 0,
})

describe('container helpers', () => {
  it('localizes per-field spec errors and keeps English without a translator', () => {
    const draft = emptySpecDraft()
    draft.image = ''
    draft.ports = []
    draft.replicas = 2
    expect(specFieldErrors(draft, 1).image).toBe('Image is required.')
    const zhErrors = specFieldErrors(draft, 1, zh)
    expect(zhErrors.image).toBe(translate('zh-CN', 'appsNew.validation.imageRequired'))
    expect(zhErrors.ports).toBe(translate('zh-CN', 'appsNew.validation.portsRequired'))
    expect(zhErrors.replicas).toBe(translate('zh-CN', 'appsNew.validation.volumeOneReplica'))
    expect(zhErrors.image).not.toMatch(/[A-Za-z]{3}/)
  })

  it('localizes spec and create error lists through the validation codes', () => {
    const draft = emptySpecDraft()
    draft.image = ''
    expect(specErrors(draft, 0)).toContain('Image is required.')
    expect(specErrors(draft, 0, zh)).toContain(
      translate('zh-CN', 'appsNew.validation.imageRequired')
    )
  })

  it('localizes CIDR errors', () => {
    expect(cidrError('nope')).toBe('"nope" is not an IP address or CIDR.')
    expect(cidrError('nope', zh)).toBe(zh('containerCidr.notAddress', { cidr: 'nope' }))
    expect(cidrError('10.0.0.0/40', tw)).toBe(
      tw('containerCidr.invalidPrefix', { cidr: '10.0.0.0/40' })
    )
    expect(cidrError('10.0.0.0/8', zh)).toBeNull()
  })

  it('passes the translator through create-form validation', () => {
    const draft = emptyCreateDraft()
    draft.name = 'web'
    draft.image = ''
    expect(createErrors(draft)).toContain('Image is required.')
    expect(createErrors(draft, zh)).toContain(
      translate('zh-CN', 'appsNew.validation.imageRequired')
    )
  })

  it('keeps a missing validation key visible instead of falling back to inline copy', () => {
    const error = { code: 'keyThatDoesNotExist', message: 'Inline English fallback' }
    expect(containerValidationMessage(error)).toBe('appsNew.validation.keyThatDoesNotExist')
    expect(containerValidationMessage(error, zh)).toBe('appsNew.validation.keyThatDoesNotExist')
  })
})

describe('D1 insert helpers', () => {
  it('localizes guard reasons', () => {
    expect(insertGuardReason({ tableType: 'view' })).toBe(
      'Views are read-only and cannot take inserts.'
    )
    expect(insertGuardReason({ tableType: 'view' }, zh)).toBe(zh('d1Insert.guard.view'))
    expect(insertGuardReason({ canWrite: false }, tw)).toBe(tw('d1Insert.guard.noWrite'))
  })

  it('localizes field validation and byte parsing errors', () => {
    const columns = [column('n', 'INTEGER'), column('req', 'TEXT', 1)]
    const fields = [
      { column: 'n', mode: 'value' as const, value: 'x' },
      { column: 'req', mode: 'default' as const, value: '' },
    ]
    expect(validateInsertRow(columns, fields)).toEqual({
      n: 'not an integer',
      req: 'NOT NULL column has no default; enter a value',
    })
    expect(validateInsertRow(columns, fields, zh)).toEqual({
      n: zh('d1Insert.field.notInteger'),
      req: zh('d1Insert.field.notNullNoDefault'),
    })
    expect(() => blobBytes('0xzz', zh)).toThrow(zh('d1Insert.field.invalidHex'))
  })

  it('localizes paste errors', () => {
    expect(() => parsePastedRows('', zh)).toThrow(zh('d1Insert.paste.empty'))
    expect(() => parsePastedRows('a,a\n1,2', tw)).toThrow(tw('d1Insert.paste.csvDuplicateHeader'))
    expect(() => parsePastedRows('a\n1,2')).toThrow('CSV row 1 has 2 fields but the header has 1')
    const pasted = parsePastedRows('[{"missing": 1}]')
    expect(() => fieldsFromPastedRows([column('n', 'INTEGER')], pasted, zh)).toThrow(
      zh('d1Insert.paste.unknownColumn', { name: 'missing' })
    )
  })
})

describe('other helpers', () => {
  it('formats local instants in the requested locale', () => {
    const ms = Date.UTC(2026, 0, 15, 12, 0, 0)
    expect(formatLocalMs(ms)).toMatch(/Jan/)
    expect(formatLocalMs(ms, 'zh-CN')).toMatch(/2026/)
    expect(formatLocalMs(ms, 'zh-CN')).not.toMatch(/Jan/)
  })

  it('localizes git connection validation', () => {
    const draft: GitConnectionDraft = {
      provider: 'gitlab',
      displayName: '',
      baseUrl: 'not a url',
      accessToken: 'short',
      tokenUsername: '',
      status: 'ACTIVE',
    } as GitConnectionDraft
    expect(validateGitConnectionDraftFields(draft, 'create').displayName).toBe(
      'Invalid display name.'
    )
    const errors = validateGitConnectionDraftFields(draft, 'create', zh)
    expect(errors.displayName).toBe(zh('gitConnectionValidation.invalidDisplayName'))
    expect(errors.baseUrl).toBe(zh('gitConnectionValidation.invalidBaseUrl'))
    expect(errors.accessToken).toBe(zh('gitConnectionValidation.invalidAccessToken'))
  })

  it('localizes hyperdrive origin problems', () => {
    const parsed = parseHyperdriveOrigin('postgres://h/db?foo=1')!
    expect(parsed.paramIssues[0]).toBe(
      '"foo" is not supported — the runtime applies sslmode and sslrootcert only'
    )
    expect(hyperdriveParamIssueText(parsed.paramIssueDetails[0]!, zh)).toBe(
      translate('zh-CN', 'hyperdriveConnection.paramIssue.unsupported', { key: 'foo' })
    )
    expect(userinfoEncodingProblem('postgres://u:p#w@h/db', zh)).toBe(
      translate('zh-CN', 'hyperdriveConnection.error.userinfoEncoding', {
        chars: '#',
        fixes: '# → %23',
      })
    )
  })

  it('localizes framework labels but keeps product names', () => {
    expect(appFrameworkLabel(null)).toBe('Unknown framework')
    expect(appFrameworkLabel(null, zh)).toBe(zh('appBuildDetection.framework.unknown'))
    expect(appFrameworkLabel('static', tw)).toBe(tw('appBuildDetection.framework.static'))
    expect(appFrameworkLabel('nuxt', zh)).toBe('Nuxt')
  })

  it('localizes the oversize refusal and migration states', () => {
    expect(buildContextOversizeMessage(2048, 1024, 'of apps deploy', zh)).toBe(
      translate('zh-CN', 'appUpload.oversize', {
        size: '2.0 KiB',
        limit: '1.0 KiB',
        command: 'of apps deploy',
      })
    )
    expect(migrationStateLabel('done')).toBe('Done')
    expect(migrationStateLabel('done', zh)).toBe(
      translate('zh-CN', 'containerMigration.state.done')
    )
    expect(containerMigrationTimeline('planned', null, zh)[0]!.label).toBe(
      translate('zh-CN', 'containerMigration.state.planned')
    )
  })
})

describe('localized rendering', () => {
  afterEach(() => {
    useI18n().setLocale('en')
    vi.unstubAllGlobals()
    document.body.innerHTML = ''
  })

  it('renders container spec field errors in Simplified Chinese', () => {
    for (const [name, value] of Object.entries({
      computed,
      ref,
      watch,
      reactive,
      onMounted,
      onBeforeUnmount,
    }))
      vi.stubGlobal(name, value)
    useI18n().setLocale('zh-CN')
    const spec = ref({ ...emptySpecDraft(), image: '', stopTimeoutSecs: 99999 })
    const Host = defineComponent({
      setup: () => () =>
        h(ContainerSpecForm, { modelValue: spec.value, teamId: null, showErrors: true }),
    })
    const text = mount(Host).text()
    expect(text).toContain(translate('zh-CN', 'appsNew.validation.imageRequired'))
    expect(text).toContain(translate('zh-CN', 'containerSpecField.stopTimeoutRange'))
    expect(text).not.toContain('Image is required.')
  })

  it('translates every helper key in both Chinese catalogs', () => {
    const prefixes = [
      'containerSpecField.',
      'containerCidr.',
      'gitConnectionValidation.',
      'd1Insert.field.',
      'd1Insert.paste.',
      'd1Insert.guard.',
      'appBuildDetection.framework.',
      'consoleApi.',
    ]
    const keys = Object.keys(en).filter((key) => prefixes.some((p) => key.startsWith(p)))
    expect(keys.length).toBeGreaterThan(50)
    for (const key of keys) {
      const source = (en as Record<string, string>)[key]
      expect((zhCN as Record<string, string>)[key], key).toBeTruthy()
      expect((zhTW as Record<string, string>)[key], key).toBeTruthy()
      expect((zhCN as Record<string, string>)[key], key).not.toBe(source)
    }
  })
})
