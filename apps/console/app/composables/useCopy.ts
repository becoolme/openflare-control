/**
 * Clipboard copy with toast feedback. The clipboard API rejects outside
 * secure contexts and when permission is denied — that failure is surfaced
 * instead of dying silently in a promise.
 */
export function useCopy() {
  const toasts = useToasts()
  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text)
      toasts.ok(`copied ${text}`)
    } catch {
      toasts.err('copy failed — clipboard unavailable')
    }
  }
  return { copy }
}
