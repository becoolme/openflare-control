import { describe, expect, it } from 'vitest'
import {
  aggregateBuildCacheOwnerSizes,
  BuildCacheMetrics,
  BUILD_CACHE_OTHER_OWNER,
} from '../src/index.js'

const owner = (teamId: string, containerId: string, projectId = 'prj_1') => ({
  teamId,
  projectId,
  containerId,
})

describe('build cache metrics rendering', () => {
  it('exports every §9.2 series at zero before any build', () => {
    const metrics = new BuildCacheMetrics()
    const text = metrics.render()
    expect(text).toContain('# TYPE openflare_build_cache_steps_total counter')
    expect(text).toContain('openflare_build_cache_steps_total{result="hit"} 0')
    expect(text).toContain('openflare_build_cache_steps_total{result="miss"} 0')
    expect(text).toContain('openflare_build_cache_builds_total{cache="cold"} 0')
    expect(text).toContain('openflare_build_cache_builds_total{cache="hit"} 0')
    expect(text).toContain('openflare_build_cache_builds_total{cache="skipped"} 0')
    expect(text).toContain('# TYPE openflare_build_cache_size_bytes gauge')
    expect(text).toContain('openflare_build_cache_evictions_total{reason="ttl"} 0')
    expect(text).toContain('openflare_build_cache_evictions_total{reason="lru"} 0')
    expect(text).toContain('openflare_build_cache_evictions_total{reason="corrupt"} 0')
    expect(text).toContain('openflare_build_cache_evictions_total{reason="secret_leak"} 0')
    expect(text).toContain('openflare_build_cache_evictions_total{reason="over_capacity"} 0')
    expect(text).toContain('openflare_build_cache_evicted_bytes_total{reason="lru"} 0')
    expect(text).toContain('openflare_build_cache_entries 0')
    expect(text).toContain('openflare_build_cache_protected_entries 0')
    expect(text.endsWith('\n')).toBe(true)
  })

  it('counts builds, steps and evictions by label', () => {
    const metrics = new BuildCacheMetrics()
    metrics.recordBuild({ outcome: 'cold', hitSteps: 0, missSteps: 4 })
    metrics.recordBuild({ outcome: 'hit', hitSteps: 4, missSteps: 0 })
    metrics.recordBuild({ outcome: 'skipped', hitSteps: 0, missSteps: 3 })
    metrics.recordEvictions([
      { reason: 'ttl', sizeBytes: 100 },
      { reason: 'lru', sizeBytes: 50 },
      { reason: 'lru', sizeBytes: 25 },
    ])
    metrics.recordOverCapacityPass()
    const text = metrics.render()
    expect(text).toContain('openflare_build_cache_steps_total{result="hit"} 4')
    expect(text).toContain('openflare_build_cache_steps_total{result="miss"} 7')
    expect(text).toContain('openflare_build_cache_builds_total{cache="cold"} 1')
    expect(text).toContain('openflare_build_cache_builds_total{cache="hit"} 1')
    expect(text).toContain('openflare_build_cache_builds_total{cache="skipped"} 1')
    expect(text).toContain('openflare_build_cache_evictions_total{reason="ttl"} 1')
    expect(text).toContain('openflare_build_cache_evictions_total{reason="lru"} 2')
    expect(text).toContain('openflare_build_cache_evicted_bytes_total{reason="lru"} 75')
    expect(text).toContain('openflare_build_cache_evicted_bytes_total{reason="ttl"} 100')
    expect(text).toContain('openflare_build_cache_evictions_total{reason="over_capacity"} 1')
    expect(text).toContain('openflare_build_cache_evicted_bytes_total{reason="over_capacity"} 0')
  })

  it('exports per-owner sizes and entry gauges from the snapshot', () => {
    const metrics = new BuildCacheMetrics()
    metrics.setSnapshot({
      entries: [
        { owner: owner('team-a', 'ctr_1'), sizeBytes: 300 },
        { owner: owner('team-a', 'ctr_1'), sizeBytes: 100 },
        { owner: owner('team-b', 'ctr_2', 'prj_2'), sizeBytes: 50 },
      ],
      protectedEntries: 1,
      totalEntries: 4,
    })
    const text = metrics.render()
    // Two states of one app (different environments/scopes) sum into one series.
    expect(text).toContain(
      'openflare_build_cache_size_bytes{team_id="team-a",project_id="prj_1",container_id="ctr_1"} 400'
    )
    expect(text).toContain(
      'openflare_build_cache_size_bytes{team_id="team-b",project_id="prj_2",container_id="ctr_2"} 50'
    )
    expect(text).toContain('openflare_build_cache_entries 4')
    expect(text).toContain('openflare_build_cache_protected_entries 1')
  })

  it('escapes label values for the text format', () => {
    const metrics = new BuildCacheMetrics()
    metrics.setSnapshot({
      entries: [{ owner: owner('tea"m', 'ctr\\1'), sizeBytes: 1 }],
      protectedEntries: 0,
    })
    expect(metrics.render()).toContain('team_id="tea\\"m"')
    expect(metrics.render()).toContain('container_id="ctr\\\\1"')
  })

  it('refuses invalid counters, reasons and snapshot sizes', () => {
    const metrics = new BuildCacheMetrics()
    expect(() =>
      metrics.recordBuild({ outcome: 'warm' as never, hitSteps: 0, missSteps: 0 })
    ).toThrowError(/build outcome is invalid/)
    expect(() => metrics.recordBuild({ outcome: 'hit', hitSteps: -1 })).toThrowError(
      /hitSteps must be a non-negative safe integer/
    )
    expect(() =>
      metrics.recordEvictions([{ reason: 'bogus' as never, sizeBytes: 1 }])
    ).toThrowError(/eviction reason is invalid/)
    expect(() => metrics.recordEvictions([{ reason: 'ttl', sizeBytes: 1.5 }])).toThrowError(
      /eviction.sizeBytes must be a non-negative safe integer/
    )
    expect(() =>
      metrics.setSnapshot({
        entries: [{ owner: owner('team-a', 'ctr_1'), sizeBytes: -1 }],
        protectedEntries: 0,
      })
    ).toThrowError(/entry.sizeBytes must be a non-negative safe integer/)
    expect(() => new BuildCacheMetrics({ maxOwnerLabelSets: -1 })).toThrowError(
      /maxOwnerLabelSets must be a non-negative safe integer/
    )
    expect(() => new BuildCacheMetrics({ maxOwnerLabelSets: 10_001 })).toThrowError(
      /maxOwnerLabelSets must not exceed/
    )
  })
})

describe('owner cardinality bound', () => {
  it('keeps the largest owners and aggregates the rest into other', () => {
    const entries = [
      { owner: owner('team-a', 'ctr_small'), sizeBytes: 10 },
      { owner: owner('team-b', 'ctr_big'), sizeBytes: 900 },
      { owner: owner('team-c', 'ctr_mid'), sizeBytes: 100 },
    ]
    const aggregated = aggregateBuildCacheOwnerSizes(entries, 2)
    expect(aggregated).toEqual([
      { owner: BUILD_CACHE_OTHER_OWNER, sizeBytes: 10 },
      { owner: owner('team-b', 'ctr_big'), sizeBytes: 900 },
      { owner: owner('team-c', 'ctr_mid'), sizeBytes: 100 },
    ])
  })

  it('breaks size ties on the label tuple so selection is deterministic', () => {
    const entries = [
      { owner: owner('team-z', 'ctr_1'), sizeBytes: 10 },
      { owner: owner('team-a', 'ctr_1'), sizeBytes: 10 },
      { owner: owner('team-m', 'ctr_1'), sizeBytes: 20 },
    ]
    const aggregated = aggregateBuildCacheOwnerSizes(entries, 2)
    // team-m (20) and team-a (10, alphabetically first of the tie) survive.
    expect(aggregated.map((entry) => entry.owner.teamId)).toEqual(['other', 'team-a', 'team-m'])
    expect(aggregated[0]?.sizeBytes).toBe(10)
  })

  it('aggregates everything into other at a zero cap', () => {
    const aggregated = aggregateBuildCacheOwnerSizes(
      [
        { owner: owner('team-a', 'ctr_1'), sizeBytes: 5 },
        { owner: owner('team-b', 'ctr_2'), sizeBytes: 7 },
      ],
      0
    )
    expect(aggregated).toEqual([{ owner: BUILD_CACHE_OTHER_OWNER, sizeBytes: 12 }])
  })

  it('exports no other bucket while owners fit under the cap', () => {
    const metrics = new BuildCacheMetrics({ maxOwnerLabelSets: 3 })
    metrics.setSnapshot({
      entries: [
        { owner: owner('team-a', 'ctr_1'), sizeBytes: 1 },
        { owner: owner('team-b', 'ctr_2'), sizeBytes: 2 },
      ],
      protectedEntries: 0,
    })
    const text = metrics.render()
    expect(text).not.toContain('team_id="other"')
    expect(text).toContain('openflare_build_cache_size_bytes{team_id="team-a"')
    expect(text).toContain('openflare_build_cache_size_bytes{team_id="team-b"')
  })

  it('renders the other bucket once the cap is exceeded', () => {
    const metrics = new BuildCacheMetrics({ maxOwnerLabelSets: 1 })
    metrics.setSnapshot({
      entries: [
        { owner: owner('team-a', 'ctr_1'), sizeBytes: 1 },
        { owner: owner('team-b', 'ctr_2'), sizeBytes: 2 },
        { owner: owner('team-c', 'ctr_3'), sizeBytes: 3 },
      ],
      protectedEntries: 0,
    })
    const text = metrics.render()
    expect(text).toContain(
      'openflare_build_cache_size_bytes{team_id="team-c",project_id="prj_1",container_id="ctr_3"} 3'
    )
    expect(text).toContain(
      'openflare_build_cache_size_bytes{team_id="other",project_id="other",container_id="other"} 3'
    )
    expect(text).not.toContain('team_id="team-a"')
    expect(text).not.toContain('team_id="team-b"')
  })
})
