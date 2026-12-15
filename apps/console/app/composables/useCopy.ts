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
  const { t } = useI18n()
  const toasts = useToasts()
  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text)
      toasts.ok(t('copy.copied'))
    } catch {
      toasts.err(t('copy.failed'))
    }
  }
  return { copy }
}
