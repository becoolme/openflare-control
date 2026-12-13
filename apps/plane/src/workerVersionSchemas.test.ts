import { describe, expect, it } from 'vitest'
import { deployBody, deploySourceBody, versionBody } from './admin/workerVersionSchemas.js'

const digest = 'a'.repeat(64)

const minimalVersion = {
  versionId: 'v1',
  bundleSha256: digest,
}

const minimalDeploySource = {
  modules: [{ name: 'index.js', text: 'export default {}' }],
}

describe('exportedClassNames cap', () => {
  const classNames = (count: number) => Array.from({ length: count }, (_, i) => `Class${i}`)

  it('accepts 64 exported class names across the version schemas', () => {
    for (const schema of [versionBody, deployBody, deploySourceBody]) {
      const base = schema === deploySourceBody ? minimalDeploySource : minimalVersion
      const parsed = schema.safeParse({ ...base, exportedClassNames: classNames(64) })
      expect(parsed.success).toBe(true)
    }
  })

  it('rejects 65 exported class names before any per-class insert can run', () => {
    for (const schema of [versionBody, deployBody, deploySourceBody]) {
      const base = schema === deploySourceBody ? minimalDeploySource : minimalVersion
      const parsed = schema.safeParse({ ...base, exportedClassNames: classNames(65) })
      expect(parsed.success).toBe(false)
    }
  })

  it('rejects a body-sized flood even when every entry is a valid class name', () => {
    const parsed = deployBody.safeParse({
      ...minimalVersion,
      exportedClassNames: classNames(10_000),
    })
    expect(parsed.success).toBe(false)
  })
})
