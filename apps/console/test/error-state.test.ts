import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import ErrorState from '~/components/ui/ErrorState.vue'
import ErrorInline from '~/components/ui/ErrorInline.vue'
import { ConsoleApiError } from '~/composables/useConsoleApi'
import { useI18n } from '~/composables/useI18n'
import {
  CONSOLE_ERROR_CODE_KEYS,
  consoleErrorDetailText,
  consoleErrorSummaryKey,
  consoleErrorUsesServerMessage,
  normalizeConsoleError,
} from '~/utils/consoleError'

enableAutoUnmount(afterEach)
vi.stubGlobal('useToasts', () => ({ ok: vi.fn(), err: vi.fn() }))

describe('console error description', () => {
  it('maps HTTP statuses to localized actionable summaries', () => {
    expect(consoleErrorSummaryKey(normalizeConsoleError(new ConsoleApiError(0, 'offline'))!)).toBe(
      'errorState.network'
    )
    expect(consoleErrorSummaryKey(normalizeConsoleError(new ConsoleApiError(401, 'no'))!)).toBe(
      'errorState.signInAgain'
    )
    expect(consoleErrorSummaryKey(normalizeConsoleError(new ConsoleApiError(403, 'no'))!)).toBe(
      'errorState.forbidden'
    )
    expect(consoleErrorSummaryKey(normalizeConsoleError(new ConsoleApiError(404, 'no'))!)).toBe(
      'errorState.notFound'
    )
    expect(consoleErrorSummaryKey(normalizeConsoleError(new ConsoleApiError(409, 'no'))!)).toBe(
      'errorState.conflict'
    )
    expect(consoleErrorSummaryKey(normalizeConsoleError(new ConsoleApiError(412, 'no'))!)).toBe(
      'errorState.conflict'
    )
    expect(consoleErrorSummaryKey(normalizeConsoleError(new ConsoleApiError(502, 'no'))!)).toBe(
      'errorState.server'
    )
  })

  it('uses the server message for unmapped validation and state errors', () => {
    const notEmpty = normalizeConsoleError(
      new ConsoleApiError(
        409,
        'project has environments; delete them first',
        'OF_PROJECT_NOT_EMPTY'
      )
    )!
    expect(consoleErrorUsesServerMessage(notEmpty)).toBe(true)
    const invalid = normalizeConsoleError(new ConsoleApiError(422, 'name must be a DNS label'))!
    expect(consoleErrorUsesServerMessage(invalid)).toBe(true)
    const badRequest = normalizeConsoleError(new ConsoleApiError(400, 'bucket name is invalid'))!
    expect(consoleErrorUsesServerMessage(badRequest)).toBe(true)
    // Mapped codes, concurrency conflicts and non-validation statuses stay localized.
    const mapped = normalizeConsoleError(
      new ConsoleApiError(409, 'Cell edge-1 is draining', 'OF_CELL_DRAINING')
    )!
    expect(consoleErrorUsesServerMessage(mapped)).toBe(false)
    const revision = normalizeConsoleError(
      new ConsoleApiError(409, 'row revision 3 does not match', 'OF_CONFLICT')
    )!
    expect(consoleErrorUsesServerMessage(revision)).toBe(false)
    expect(
      consoleErrorUsesServerMessage(normalizeConsoleError(new ConsoleApiError(412, 'etag'))!)
    ).toBe(false)
    expect(
      consoleErrorUsesServerMessage(normalizeConsoleError(new ConsoleApiError(500, 'boom'))!)
    ).toBe(false)
    expect(
      consoleErrorUsesServerMessage(normalizeConsoleError(new ConsoleApiError(409, ''))!)
    ).toBe(false)
  })

  it('prefers a known server error code over the status fallback', () => {
    const failure = new ConsoleApiError(409, 'Cell edge-1 is draining', 'OF_CELL_DRAINING')
    const info = normalizeConsoleError(failure)!
    expect(info.rawMessage).toBe('Cell edge-1 is draining')
    expect(consoleErrorSummaryKey(info)).toBe('errorState.code.cellDraining')
  })

  it('resolves every mapped code key in all locale catalogs', () => {
    const { setLocale, t } = useI18n()
    for (const locale of ['en', 'zh-CN', 'zh-TW'] as const) {
      setLocale(locale)
      for (const [code, key] of Object.entries(CONSOLE_ERROR_CODE_KEYS)) {
        expect(t(key), `${locale} ${code}`).not.toBe(key)
      }
    }
    setLocale('en')
  })

  it('keeps raw message, errorId and code in the copyable detail text', () => {
    const failure = new ConsoleApiError(
      500,
      'database connection refused',
      'OF_CONFLICT',
      'err_123'
    )
    const text = consoleErrorDetailText(normalizeConsoleError(failure)!)
    expect(text).toContain('database connection refused')
    expect(text).toContain('errorId: err_123')
    expect(text).toContain('code: OF_CONFLICT')
    expect(text).toContain('status: 500')
    expect(text).not.toContain('(errorId:')
  })

  it('omits the server message from the detail text only when asked', () => {
    const info = normalizeConsoleError(
      new ConsoleApiError(409, 'backups are serialized', 'OF_BACKUP_BUSY', 'err_7')
    )!
    const shown = consoleErrorDetailText(info, { omitMessage: true })
    expect(shown).not.toContain('backups are serialized')
    expect(shown).toContain('code: OF_BACKUP_BUSY')
    expect(shown).toContain('errorId: err_7')
    expect(consoleErrorDetailText(info)).toContain('backups are serialized')
  })

  it('maps CLI login and backup directory codes to actionable copy', () => {
    const unknown = normalizeConsoleError(
      new ConsoleApiError(404, 'This login request is unknown.', 'OF_CLI_AUTH_UNKNOWN')
    )!
    expect(consoleErrorSummaryKey(unknown)).toBe('errorState.code.cliAuthUnknown')
    const expired = normalizeConsoleError(
      new ConsoleApiError(410, 'expired', 'OF_CLI_AUTH_EXPIRED')
    )!
    expect(consoleErrorSummaryKey(expired)).toBe('errorState.code.cliAuthExpired')
    const used = normalizeConsoleError(new ConsoleApiError(409, 'used', 'OF_CLI_AUTH_USED'))!
    expect(consoleErrorSummaryKey(used)).toBe('errorState.code.cliAuthUsed')
    expect(consoleErrorUsesServerMessage(used)).toBe(false)
    const backupDir = normalizeConsoleError(
      new ConsoleApiError(503, 'no backup dir', 'OF_BACKUP_DIR_UNAVAILABLE')
    )!
    expect(consoleErrorSummaryKey(backupDir)).toBe('errorState.code.backupDirUnavailable')
  })

  it('recovers a stable error code embedded in a string message', () => {
    const info = normalizeConsoleError('D1 query: OF_D1_WRITER_FENCED: database is fenced')!
    expect(info.code).toBe('OF_D1_WRITER_FENCED')
    expect(consoleErrorSummaryKey(info)).toBe('errorState.code.d1WriterFenced')
    expect(consoleErrorDetailText(info)).toContain('database is fenced')
  })

  it('accepts ActionErrorInfo-shaped objects and plain strings', () => {
    const info = normalizeConsoleError({
      message: 'Worker already exists',
      status: 409,
      code: 'OF_WORKER_CONFLICT',
      errorId: 'err_9',
    })!
    expect(consoleErrorSummaryKey(info)).toBe('errorState.code.workerConflict')
    expect(consoleErrorDetailText(info)).toContain('errorId: err_9')
    expect(normalizeConsoleError('plain failure')?.rawMessage).toBe('plain failure')
  })
})

describe('UiErrorState', () => {
  const writeText = vi.fn()

  beforeEach(() => {
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    })
    writeText.mockReset()
    writeText.mockResolvedValue(undefined)
    useI18n().setLocale('en')
  })

  afterEach(() => {
    useI18n().setLocale('en')
  })

  it('shows a localized summary with Details and calls retry', async () => {
    const retry = vi.fn()
    const wrapper = mount(ErrorState, {
      props: {
        error: new ConsoleApiError(409, 'row revision 3 does not match', 'OF_CONFLICT', 'err_1'),
        retry,
      },
    })
    expect(wrapper.text()).toContain('Someone else changed this. Reload')
    const details = wrapper.get('details')
    expect(details.find('summary').text()).toBe('Details')
    expect(details.get('pre').text()).toContain('row revision 3 does not match')
    expect(details.get('pre').text()).toContain('errorId: err_1')

    await wrapper
      .findAll('button')
      .find((b) => b.text() === 'Retry')!
      .trigger('click')
    expect(retry).toHaveBeenCalledTimes(1)
  })

  it('localizes the summary and copies the raw details from the disclosure', async () => {
    useI18n().setLocale('zh-CN')
    const wrapper = mount(ErrorState, {
      props: {
        error: new ConsoleApiError(
          409,
          '\u7248\u672c\u51b2\u7a81',
          'OF_FEATURE_CONFLICT',
          'err_cn'
        ),
      },
    })
    expect(wrapper.text()).toContain('\u529f\u80fd\u72b6\u6001\u5df2\u5728\u522b\u5904\u66f4\u6539')
    await wrapper.get('[data-error-copy]').trigger('click')
    await flushPromises()
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining('\u7248\u672c\u51b2\u7a81'))
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining('errorId: err_cn'))
    expect(wrapper.get('[data-error-copy]').text()).toBe('\u5df2\u590d\u5236')
  })

  it('shows an unmapped conflict message as the summary and keeps Details', () => {
    const wrapper = mount(ErrorState, {
      props: {
        error: new ConsoleApiError(
          409,
          'environment still has workers; delete them first',
          'OF_ENVIRONMENT_NOT_EMPTY',
          'err_2'
        ),
      },
    })
    expect(wrapper.get('.error-state-summary').text()).toBe(
      'environment still has workers; delete them first'
    )
    expect(wrapper.text()).not.toContain('Someone else changed this')
    expect(wrapper.get('details pre').text()).toContain('code: OF_ENVIRONMENT_NOT_EMPTY')
  })

  it('does not repeat a summary shown verbatim inside Details but still copies it', async () => {
    const message = 'An exec session is already running in this container'
    const wrapper = mount(ErrorState, {
      props: { error: new ConsoleApiError(409, message, 'OF_CONTAINER_EXEC_BUSY', 'err_3') },
    })
    expect(wrapper.get('.error-state-summary').text()).toBe(message)
    const pre = wrapper.get('details pre').text()
    expect(pre).not.toContain(message)
    expect(pre).toContain('code: OF_CONTAINER_EXEC_BUSY')
    expect(pre).toContain('errorId: err_3')
    await wrapper.get('[data-error-copy]').trigger('click')
    await flushPromises()
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining(message))
  })

  it('localizes a mapped busy code and keeps the server message in Details', () => {
    const message = 'A backup job is already pending or running — backups are serialized'
    const wrapper = mount(ErrorState, {
      props: { error: new ConsoleApiError(409, message, 'OF_BACKUP_BUSY', 'err_4') },
    })
    expect(wrapper.get('.error-state-summary').text()).toBe(
      'A backup job is already pending or running. Backups run one at a time.'
    )
    expect(wrapper.get('details pre').text()).toContain(message)
  })

  it('keeps a server message in Details when the localized summary differs', () => {
    const wrapper = mount(ErrorState, {
      props: { error: new ConsoleApiError(503, 'stats temporarily unavailable') },
    })
    expect(wrapper.get('.error-state-summary').text()).toBe(
      'The server had a problem. Try again shortly.'
    )
    expect(wrapper.get('details pre').text()).toContain('stats temporarily unavailable')
  })

  it('shows the section title above a generic summary', () => {
    const wrapper = mount(ErrorState, {
      props: {
        error: new ConsoleApiError(503, 'workflow instances unavailable'),
        title: 'Could not load instances',
      },
    })
    expect(wrapper.get('.error-state-title').text()).toBe('Could not load instances')
    expect(wrapper.get('.error-state-summary').text()).toBe(
      'The server had a problem. Try again shortly.'
    )
    expect(
      mount(ErrorState, { props: { error: 'x' } })
        .find('.error-state-title')
        .exists()
    ).toBe(false)
  })

  it('passes the section title through the inline variant', () => {
    const wrapper = mount(ErrorInline, {
      props: { error: 'schema query failed', title: 'Could not load schema' },
    })
    expect(wrapper.get('.error-state-title').text()).toBe('Could not load schema')
    expect(wrapper.get('.error-state-summary').text()).toBe('schema query failed')
  })

  it('shows a plain message directly instead of hiding it behind Details', () => {
    const wrapper = mount(ErrorState, { props: { error: 'Name is required.' } })
    expect(wrapper.text()).toContain('Name is required.')
    expect(wrapper.find('details').exists()).toBe(false)
  })

  it('renders the inline variant without a banner and retries', async () => {
    const retry = vi.fn()
    const wrapper = mount(ErrorInline, {
      props: { error: new ConsoleApiError(403, 'nope'), retry },
    })
    expect(wrapper.classes()).toContain('error-state-inline')
    expect(wrapper.classes()).not.toContain('bn')
    expect(wrapper.text()).toContain('You do not have permission')
    await wrapper
      .findAll('button')
      .find((b) => b.text() === 'Retry')!
      .trigger('click')
    await nextTick()
    expect(retry).toHaveBeenCalledTimes(1)
  })
})
