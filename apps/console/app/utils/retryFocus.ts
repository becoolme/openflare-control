import { nextTick } from 'vue'

const FOCUSABLE =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

/**
 * Run the Retry handler of an inline error banner without dropping keyboard
 * focus to <body>. The banner (and the Retry button inside it) unmounts while
 * the reload is pending or once it succeeds. Afterwards focus goes back to the
 * banner's Retry button when the error came back, else to the first focusable
 * control in the banner's container, else to the container itself. Focus is
 * left alone when the user has already moved it somewhere else.
 */
export async function retryKeepingFocus(marker: string, refresh: () => unknown): Promise<void> {
  const active = typeof document === 'undefined' ? null : document.activeElement
  const banner = active instanceof HTMLElement ? active.closest<HTMLElement>(`[${marker}]`) : null
  const container = banner?.parentElement ?? null
  await refresh()
  if (!container) return
  await nextTick()
  if (!container.isConnected) return
  const now = document.activeElement
  if (now && now !== document.body && now.isConnected) return
  const target =
    container.querySelector<HTMLElement>(`[${marker}] button:not([disabled])`) ??
    container.querySelector<HTMLElement>(FOCUSABLE)
  if (target) {
    target.focus()
    return
  }
  if (!container.hasAttribute('tabindex')) container.setAttribute('tabindex', '-1')
  container.focus()
}
