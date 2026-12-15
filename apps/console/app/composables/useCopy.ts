import { useI18n } from './useI18n'

/**
 * Clipboard copy with toast feedback. The clipboard API rejects outside
 * secure contexts and when permission is denied — that failure is surfaced
 * instead of dying silently in a promise. The toast never echoes the copied
 * value: callers copy one-time tokens and credentials, and a fixed overlay
 * that repeats them for seconds defeats "shown once" for anyone watching
 * the screen — the value is already in the clipboard either way.
 */
export function useCopy() {
  const toasts = useToasts()
  const { t } = useI18n()
  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text)
      toasts.ok(t('common.copiedToast'))
    } catch {
      toasts.err(t('common.copyFailed'))
    }
  }
  return { copy }
}
