import { ConsoleApiError } from './useConsoleApi'
import { useI18n } from './useI18n'
import { CONSOLE_ERROR_CODE_KEYS } from '~/utils/consoleError'

export interface ActionErrorInfo {
  message: string
  code?: string
  status?: number
  errorId?: string
  missing?: readonly string[]
  cellId?: string
}

/**
 * Mutation runner: wraps a consoleApi call with pending state and toast
 * feedback. Every button that changes server state goes through this so
 * errors surface uniformly instead of dying in a promise.
 */
export function useAction() {
  const pending = ref(false)
  /** Message of the last failed run — lets forms echo the real server error
   *  inline (the toast alone is easy to miss while a dialog is open). Kept as
   *  a string for existing consumers; `errorDetail` preserves the typed plane
   *  code/status for consumers that need stable handling or display. */
  const error = ref<string | null>(null)
  const errorDetail = ref<ActionErrorInfo | null>(null)
  const { ok, err } = useToasts()
  const { t } = useI18n()

  async function run<T>(
    fn: () => Promise<T>,
    opts: { success?: string | ((r: T) => string); silent?: boolean } = {}
  ): Promise<T | undefined> {
    if (pending.value) return undefined
    pending.value = true
    error.value = null
    errorDetail.value = null
    try {
      const result = await fn()
      if (!opts.silent) {
        const msg = typeof opts.success === 'function' ? opts.success(result) : opts.success
        if (msg) ok(msg)
      }
      return result
    } catch (e) {
      const serverMessage =
        e instanceof ConsoleApiError ? e.serverMessage : e instanceof Error ? e.message : String(e)
      const errorId = e instanceof ConsoleApiError ? e.errorId : undefined
      const msg = e instanceof ConsoleApiError ? e.message : serverMessage
      error.value = msg
      errorDetail.value =
        e instanceof ConsoleApiError
          ? {
              message: serverMessage,
              code: e.code,
              status: e.status,
              errorId,
              ...(e.missing ? { missing: e.missing } : {}),
              ...(e.cellId ? { cellId: e.cellId } : {}),
            }
          : { message: serverMessage }
      // A stable plane code with localized copy toasts that copy (keeping the
      // errorId for support); anything else toasts the server's own text.
      const codeKey =
        e instanceof ConsoleApiError && e.code ? CONSOLE_ERROR_CODE_KEYS[e.code] : undefined
      err(codeKey ? (errorId ? `${t(codeKey)} (errorId: ${errorId})` : t(codeKey)) : msg)
      return undefined
    } finally {
      pending.value = false
    }
  }

  return { pending, error, errorDetail, run }
}
