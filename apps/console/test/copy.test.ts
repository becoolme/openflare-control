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
    await useCopy().copy('ofk_secret')
    expect(err).toHaveBeenCalledTimes(1)
    expect(String(err.mock.calls[0]![0]).includes('ofk_secret')).toBe(false)
  })
})
