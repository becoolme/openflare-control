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
