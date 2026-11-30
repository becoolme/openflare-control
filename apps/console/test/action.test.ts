import { describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import { ConsoleApiError } from '~/composables/useConsoleApi'

vi.stubGlobal('ref', ref)
vi.stubGlobal('useToasts', () => ({ ok: vi.fn(), err: vi.fn() }))

const { useAction } = await import('~/composables/useAction')

describe('useAction', () => {
  it('preserves typed plane error details alongside the legacy string error', async () => {
    const action = useAction()
    const result = await action.run(
      async () => {
        throw new ConsoleApiError(409, 'binding is disabled', 'VRT_GIT_BINDING_DISABLED')
      },
      { silent: true }
    )
    expect(result).toBeUndefined()
    expect(action.error.value).toBe('binding is disabled')
    expect(action.errorDetail.value).toEqual({
      message: 'binding is disabled',
      code: 'VRT_GIT_BINDING_DISABLED',
      status: 409,
    })
  })

  it('keeps untyped failures compatible without inventing a code or status', async () => {
    const action = useAction()
    await action.run(
      async () => {
        throw new Error('local failure')
      },
      { silent: true }
    )
    expect(action.error.value).toBe('local failure')
    expect(action.errorDetail.value).toEqual({ message: 'local failure' })
  })
})
