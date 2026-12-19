import type { CellInfo } from '~/composables/useConsoleApi'

/** Default cell for a session with no valid saved choice. The API returns
 *  cells in insertion order, not by relevance, so prefer one that already
 *  holds workers (ACTIVE ahead of DRAINING), then the first ACTIVE cell, and
 *  only then the first cell in API order. */
export function defaultCellId(cells: readonly CellInfo[]): string | null {
  const active = cells.filter((cell) => cell.status === 'ACTIVE')
  const populated = (list: readonly CellInfo[]) =>
    list.find((cell) => (cell.workerCount ?? 0) > 0)?.cellId
  return populated(active) ?? populated(cells) ?? active[0]?.cellId ?? cells[0]?.cellId ?? null
}
