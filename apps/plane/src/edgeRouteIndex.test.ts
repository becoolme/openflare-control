import { describe, expect, it } from 'vitest'
import { formatRouteIndexRevision, routeIndexEtag } from './edgeRouteIndex.js'

describe('route-index revision', () => {
  it('formats the epoch and counters deterministically', () => {
    expect(
      formatRouteIndexRevision('epoch-a', {
        plane_workers: 7,
        plane_cells: '3',
        plane_hostnames: 11,
      })
    ).toBe('epoch-a:plane_cells=3;plane_hostnames=11;plane_workers=7')
    expect(formatRouteIndexRevision('epoch-a', {})).toBe('epoch-a:')
    expect(formatRouteIndexRevision('epoch-a', { plane_cells: 3 })).toBe(
      formatRouteIndexRevision('epoch-a', { plane_cells: '3' })
    )
  })

  it('wraps the revision in a strong ETag', () => {
    expect(routeIndexEtag('epoch-a:plane_cells=3')).toBe('"route-index-epoch-a:plane_cells=3"')
  })

  it('never repeats an ETag across an epoch change with identical counters', () => {
    const counters = { plane_cells: 100, plane_hostnames: 100 }
    const beforeRestore = routeIndexEtag(formatRouteIndexRevision('epoch-before', counters))
    const afterRestore = routeIndexEtag(formatRouteIndexRevision('epoch-after', counters))
    expect(afterRestore).not.toBe(beforeRestore)
  })
})
