import { computed } from 'vue'
import { useCellSelection } from '~/composables/useConsoleApi'

/** Capabilities the active cell reported; `has(key)` is true only for an
 *  explicit `true`. Opt-in features (containers) are shown only then: a
 *  cell that has not reported capabilities does not count as enabled. */
export function useCellCapabilities() {
  const { activeCell, cells, pending, error, loaded, refresh } = useCellSelection()
  const caps = computed(
    () => cells.value.find((c) => c.cellId === activeCell.value)?.capabilities ?? null
  )
  /** The cell list has not answered yet, so a missing capability means
   *  "unknown", not "unavailable". */
  const resolving = computed(() => !caps.value && !loaded.value && !error.value)
  return {
    caps,
    pending,
    error,
    resolving,
    refresh,
    has: (key: string) => caps.value?.[key] === true,
  }
}
