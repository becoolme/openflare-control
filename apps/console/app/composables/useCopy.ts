import { useI18n } from './useI18n'

export interface CopyOptions {
  /** Localized success toast message; defaults to common.copiedToast. */
  success?: string
}

/**
 * Clipboard copy with toast feedback. The clipboard API rejects outside
 * secure contexts and when permission is denied — that failure is surfaced
 * instead of dying silently in a promise. The toast never echoes the copied
 * value: callers copy one-time tokens and credentials, and a fixed overlay
 * that repeats them for seconds defeats "shown once" for anyone watching
 * the screen — the value is already in the clipboard either way.
 *
 * Returns whether the write succeeded so copy buttons can briefly show their
 * own "Copied" state only when the clipboard actually accepted the value.
 */
export function useCopy() {
  const { t } = useI18n()
  async function copy(text: string, options: CopyOptions = {}): Promise<boolean> {
    try {
      await navigator.clipboard.writeText(text)
    } catch {
      useToasts().err(t('common.copyFailed'))
      return false
    }
    useToasts().ok(options.success ?? t('common.copiedToast'))
    return true
  }
  return { copy }
}
