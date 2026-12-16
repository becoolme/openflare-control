import { onScopeDispose, watch, type Ref } from 'vue'

/**
 * Poll `tick` only while `active` and the document is visible. When the tab
 * becomes visible again, refresh once immediately instead of waiting for the
 * next interval. The timer and listener are bound to the calling scope.
 */
export function useVisiblePolling(
  tick: () => void | Promise<unknown>,
  intervalMs: number,
  active: Ref<boolean>
) {
  let timer: ReturnType<typeof setInterval> | null = null
  const hidden = () => typeof document !== 'undefined' && document.hidden
  const run = () => {
    if (active.value && !hidden()) void tick()
  }
  const stop = () => {
    if (timer !== null) clearInterval(timer)
    timer = null
  }
  const start = () => {
    if (timer !== null || !active.value) return
    timer = setInterval(run, intervalMs)
  }
  watch(
    active,
    (enabled) => {
      if (enabled) start()
      else stop()
    },
    { immediate: true }
  )
  const onVisibilityChange = () => {
    if (!hidden()) run()
  }
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibilityChange)
  }
  onScopeDispose(() => {
    stop()
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  })
}
