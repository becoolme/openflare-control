import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const pages = join(process.cwd(), 'app/pages/')
const read = (file: string) => readFileSync(pages + file, 'utf8')

describe('metrics failure honesty', () => {
  it('worker list captures endpoint failure and never invents the source', () => {
    const src = read('workers/index.vue')
    expect(src).toContain('error: metricsError')
    expect(src).toContain('metricsUnavailable')
    expect(src).not.toContain("metrics?.source ?? 'logs'")
    expect(src).toContain("t('common.metricsUnavailable')")
  })

  it('worker list labels runtime-source header values with their freshness', () => {
    const src = read('workers/index.vue')
    expect(src).toContain('metricsFreshness')
    expect(src).toContain('metrics.value')
    expect(src).toContain('sampledAt')
    expect(src).toContain('sampleIntervalMs')
    expect(src).toContain("t('workers.foot.asOfEvery'")
    expect(src).toContain("t('workers.foot.asOf'")
    // Requests, latency and CPU/wakes cards all carry the freshness label.
    expect(src.match(/metricsFreshness \?/g)?.length).toBeGreaterThanOrEqual(3)
  })

  it('worker detail gates zero-valued metric cards on endpoint success', () => {
    const src = read('workers/[name]/index.vue')
    expect(src).toContain('error: metricsError')
    expect(src).toContain('metricsUnavailable')
    expect(src).toContain('<UiNum v-else :value="workerMetrics?.requests ?? 0" />')
    expect(src).toContain("t('common.metricsUnavailable')")
    expect(src).toContain('metricsFreshness')
    expect(src).toContain("t('workers.foot.asOfEvery'")
  })
})
