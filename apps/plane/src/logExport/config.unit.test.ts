import { describe, expect, it } from 'vitest'
import { assertLogExportS3Endpoint, createLogExportInput, patchLogExportInput } from './config.js'

describe('log export configuration schema', () => {
  it('applies cadence defaults only on create', () => {
    const created = createLogExportInput.parse({
      name: 'archive',
      destination: { type: 'webhook', url: 'https://hooks.example.com/logs' },
    })
    expect(created.batchIntervalMs).toBe(60_000)
    expect(created.batchSize).toBe(100)

    const patch = patchLogExportInput.parse({ enabled: false })
    expect(patch).toEqual({ enabled: false })
    expect(patch.batchIntervalMs).toBeUndefined()
    expect(patch.batchSize).toBeUndefined()
  })

  it('rejects an empty patch and invalid cadence values', () => {
    expect(patchLogExportInput.safeParse({}).success).toBe(false)
    expect(patchLogExportInput.safeParse({ batchIntervalMs: 4_999 }).success).toBe(false)
    expect(patchLogExportInput.safeParse({ batchSize: 501 }).success).toBe(false)
  })

  it('applies the private-network S3 endpoint safety policy', () => {
    expect(() => assertLogExportS3Endpoint('http://10.0.0.8:9000')).not.toThrow()
    expect(() => assertLogExportS3Endpoint('https://s3.example.com')).not.toThrow()
    for (const endpoint of [
      'http://127.0.0.1:9000',
      'http://169.254.169.254/latest/meta-data',
      'https://metadata.google.internal',
      'https://access:secret@s3.example.com',
      'https://s3.example.com?x=1',
    ]) {
      expect(() => assertLogExportS3Endpoint(endpoint), endpoint).toThrow()
    }
  })
})
