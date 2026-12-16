import { computed, onBeforeUnmount, ref, watch, type Ref } from 'vue'

/**
 * Unified "this button is working" state for UiButton / UiIconButton.
 *
 * A control is busy (disabled + spinner) when either
 *  - its click handler returned a promise — busy until it settles, or
 *  - its click made the parent disable it (`:disabled="pending"` flipped to
 *    true right after the click) — busy until that disabled state clears.
 * The second path keeps the clicked button the only one that spins when
 * several buttons share one `pending` flag; the others just dim.
 * An explicit `loading` prop forces the state for the cases neither covers.
 */
export function useBusyClick(opts: {
  handlers: () => unknown
  disabled: () => boolean | undefined
  loading: () => boolean | undefined
}): { busy: Ref<boolean>; disabled: Ref<boolean>; onClick: (event: MouseEvent) => Promise<void> } {
  const promised = ref(false)
  const armed = ref(false)
  const owner = ref(false)
  let armTimer: ReturnType<typeof setTimeout> | undefined

  watch(
    () => !!opts.disabled(),
    (now) => {
      if (now && armed.value) owner.value = true
      if (!now) {
        owner.value = false
        armed.value = false
      }
    },
    { flush: 'sync' }
  )
  onBeforeUnmount(() => clearTimeout(armTimer))

  async function onClick(event: MouseEvent) {
    if (promised.value) return
    const raw = opts.handlers()
    const list = (Array.isArray(raw) ? raw : raw ? [raw] : []) as ((e: MouseEvent) => unknown)[]
    const results = list.map((fn) => fn(event))
    const pending = results.filter(
      (r): r is Promise<unknown> => !!r && typeof (r as Promise<unknown>).then === 'function'
    )
    if (!pending.length) {
      armed.value = true
      clearTimeout(armTimer)
      armTimer = setTimeout(() => {
        if (!owner.value) armed.value = false
      }, 250)
      return
    }
    promised.value = true
    try {
      await Promise.all(pending)
    } finally {
      promised.value = false
    }
  }

  const busy = computed(
    () => !!opts.loading() || promised.value || (owner.value && !!opts.disabled())
  )
  const disabled = computed(() => !!opts.disabled() || busy.value)
  return { busy, disabled, onClick }
}
