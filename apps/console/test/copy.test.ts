import { globSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const ok = vi.fn()
const err = vi.fn()
// useToasts is a Nuxt auto-import inside useCopy; stub the global the way
// the other composable-level tests do.
vi.stubGlobal('useToasts', () => ({ ok, err }))

const writeText = vi.fn()
vi.stubGlobal('navigator', { clipboard: { writeText } })

describe('useCopy', () => {
  beforeEach(() => {
    ok.mockReset()
    err.mockReset()
    writeText.mockReset()
  })

  it('never echoes the copied value into the toast', async () => {
    const { useCopy } = await import('~/composables/useCopy')
    writeText.mockResolvedValue(undefined)
    const secret = 'ofk_one_time_token_value'
    await useCopy().copy(secret)
    expect(writeText).toHaveBeenCalledWith(secret)
    expect(ok).toHaveBeenCalledTimes(1)
    const message = String(ok.mock.calls[0]![0])
    expect(message.includes(secret)).toBe(false)
  })

  it('reports clipboard failure without a value echo', async () => {
    const { useCopy } = await import('~/composables/useCopy')
    writeText.mockRejectedValue(new Error('denied'))
    const copied = await useCopy().copy('ofk_secret')
    expect(copied).toBe(false)
    expect(err).toHaveBeenCalledTimes(1)
    expect(String(err.mock.calls[0]![0]).includes('ofk_secret')).toBe(false)
  })

  it('accepts a localized success message and reports success', async () => {
    const { useCopy } = await import('~/composables/useCopy')
    writeText.mockResolvedValue(undefined)
    const secret = 'ofk_custom_secret'
    const copied = await useCopy().copy(secret, { success: 'SQL copied' })
    expect(copied).toBe(true)
    expect(ok).toHaveBeenCalledWith('SQL copied')
    expect(String(ok.mock.calls[0]![0]).includes(secret)).toBe(false)
    expect(err).not.toHaveBeenCalled()
  })

  it('is the only place in the console app that writes to the clipboard', () => {
    const root = join(process.cwd(), 'app')
    const direct = globSync('**/*.{ts,vue}', { cwd: root })
      .filter((file) => file !== 'composables/useCopy.ts')
      .filter((file) =>
        /navigator\.clipboard|clipboard\.writeText/.test(readFileSync(join(root, file), 'utf8'))
      )
    expect(direct).toEqual([])
  })
})
