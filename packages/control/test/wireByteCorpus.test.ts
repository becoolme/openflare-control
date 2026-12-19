/**
 * Mechanism D byte corpus: raw JSON byte handling at the control-plane
 * deserializer/serializer boundary. Expectations come from the checked-in
 * corpus (RFC 8259 + canonical-v2 rules), not from observed implementation
 * output. Differences between ordinary JSON.parse and the runtime's strict
 * snapshot parser are intentional and explicitly recorded.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { canonicalControlPlaneSnapshotV2, ofDesiredAckSchema } from '../src/index.js'
import { cellReportSchema } from '../../../apps/plane/src/cellReport.js'

interface CorpusCase {
  id: string
  encoding: 'utf8' | 'hex'
  bytes: string
  controlJsonParse: 'accept' | 'reject'
  controlCanonicalSerializer: {
    result: 'accept' | 'reject' | 'not-applicable'
    canonical?: string
  }
}

const corpus = JSON.parse(
  readFileSync(join(__dirname, '../../../contract/wire-byte-corpus.v1.json'), 'utf8')
) as { cases: CorpusCase[] }

describe('wire byte corpus — control deserializer/serializer', () => {
  it('contains the required independent byte-edge categories', () => {
    const ids = corpus.cases.map((entry) => entry.id)
    for (const required of [
      'malformed-truncated-object',
      'nonfinite-nan-literal',
      'duplicate-key-last-wins-in-json-parse',
      'preserves-false-null-zero',
      'valid-unicode-canonical',
    ]) {
      expect(ids).toContain(required)
    }
  })

  for (const entry of corpus.cases) {
    it(entry.id, () => {
      const raw =
        entry.encoding === 'hex'
          ? Buffer.from(entry.bytes, 'hex')
          : Buffer.from(entry.bytes, 'utf8')
      let parsed: unknown
      let parseOk: boolean
      try {
        // Production readJson uses Buffer.toString('utf8') before JSON.parse;
        // that lossy UTF-8 behavior is deliberately part of this probe.
        parsed = JSON.parse(raw.toString('utf8'))
        parseOk = true
      } catch {
        parseOk = false
      }
      expect(parseOk ? 'accept' : 'reject').toBe(entry.controlJsonParse)

      const expected = entry.controlCanonicalSerializer
      if (!parseOk || expected.result === 'not-applicable') return
      let actual: string | undefined
      let canonicalOk: boolean
      try {
        actual = canonicalControlPlaneSnapshotV2(parsed)
        canonicalOk = true
      } catch {
        canonicalOk = false
      }
      expect(canonicalOk ? 'accept' : 'reject').toBe(expected.result)
      if (expected.result === 'accept') expect(actual).toBe(expected.canonical)
    })
  }
})

describe('typed wire byte edges at real control consumers', () => {
  const ack = JSON.parse(
    readFileSync(join(__dirname, 'fixtures/desired-ack-partial.json'), 'utf8')
  ) as Record<string, unknown>
  const report = JSON.parse(
    readFileSync(join(__dirname, 'fixtures/cell-report.json'), 'utf8')
  ) as Record<string, unknown>

  it('JSON.parse duplicate ACK members are last-wins before strict schema validation', () => {
    const compact = JSON.stringify(ack)
    const lastValid = compact.replace('"revision":7', '"revision":6,"revision":7')
    expect(lastValid).not.toBe(compact)
    const parsedValid = ofDesiredAckSchema.safeParse(JSON.parse(lastValid))
    expect(parsedValid.success).toBe(true)
    if (parsedValid.success) expect(parsedValid.data.revision).toBe(7)

    const lastInvalid = compact.replace('"revision":7', '"revision":7,"revision":0')
    expect(lastInvalid).not.toBe(compact)
    expect(ofDesiredAckSchema.safeParse(JSON.parse(lastInvalid)).success).toBe(false)
  })

  it('malformed/truncated ACK bytes never reach schema validation', () => {
    const compact = JSON.stringify(ack)
    expect(() => JSON.parse(compact.slice(0, -3))).toThrow()
  })

  it('overflowing JSON exponent becomes Infinity and is rejected by the cell-report schema', () => {
    const compact = JSON.stringify(report)
    const overflowing = compact.replace('"sumSeconds":0.42', '"sumSeconds":1e999')
    expect(overflowing).not.toBe(compact)
    const parsed = JSON.parse(overflowing) as {
      pods: { workers: { requestDuration: { sumSeconds: number } }[] }[]
    }
    expect(parsed.pods[0]?.workers[0]?.requestDuration.sumSeconds).toBe(Number.POSITIVE_INFINITY)
    expect(cellReportSchema.safeParse(parsed).success).toBe(false)
  })

  it('explicit false is preserved and omitted optional false-capability remains absent', () => {
    const withFalse = structuredClone(ack) as {
      capabilities: Record<string, unknown>
      tenantFailures?: unknown
    }
    withFalse.capabilities.cache = false
    const parsed = ofDesiredAckSchema.safeParse(withFalse)
    expect(parsed.success).toBe(true)
    if (parsed.success) {
      expect(parsed.data.capabilities?.cache).toBe(false)
      expect('tenantFailures' in parsed.data).toBe(true)
    }
    const omitted = structuredClone(withFalse)
    delete (omitted as { tenantFailures?: unknown }).tenantFailures
    const parsedOmitted = ofDesiredAckSchema.safeParse(omitted)
    expect(parsedOmitted.success).toBe(true)
    if (parsedOmitted.success) expect('tenantFailures' in parsedOmitted.data).toBe(false)
  })

  it('null is not silently equivalent to omission for typed optional arrays', () => {
    const nulled = { ...structuredClone(ack), tenantFailures: null }
    expect(ofDesiredAckSchema.safeParse(nulled).success).toBe(false)
  })

  it('Unicode scalar strings survive typed validation byte-exactly', () => {
    const unicode = structuredClone(ack) as { reason?: string }
    unicode.reason = 'pods-not-applied:雪☃𐀀'
    const parsed = ofDesiredAckSchema.safeParse(unicode)
    expect(parsed.success).toBe(true)
    if (parsed.success) expect(parsed.data.reason).toBe('pods-not-applied:雪☃𐀀')
  })
})
