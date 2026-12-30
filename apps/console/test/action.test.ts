import { describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import { ConsoleApiError } from '~/composables/useConsoleApi'

vi.stubGlobal('ref', ref)
const toastErr = vi.fn()
vi.stubGlobal('useToasts', () => ({ ok: vi.fn(), err: toastErr }))

const { useAction } = await import('~/composables/useAction')

describe('useAction', () => {
  it('toasts localized copy for a mapped plane code and the server text otherwise', async () => {
    const action = useAction()
    toastErr.mockClear()
    await action.run(async () => {
      throw new ConsoleApiError(409, 'A backup job is already pending', 'OF_BACKUP_BUSY', 'err_b')
    })
    expect(toastErr).toHaveBeenLastCalledWith(
      'A backup job is already pending or running. Backups run one at a time. (errorId: err_b)'
    )
    expect(action.error.value).toBe('A backup job is already pending (errorId: err_b)')
    await action.run(async () => {
      throw new ConsoleApiError(409, 'name already exists')
    })
    expect(toastErr).toHaveBeenLastCalledWith('name already exists')
  })

  it('preserves typed plane error details alongside the legacy string error', async () => {
    const action = useAction()
    const result = await action.run(
      async () => {
        throw new ConsoleApiError(409, 'binding is disabled', 'OF_GIT_BINDING_DISABLED')
      },
      { silent: true }
    )
    expect(result).toBeUndefined()
    expect(action.error.value).toBe('binding is disabled')
    expect(action.errorDetail.value).toEqual({
      message: 'binding is disabled',
      code: 'OF_GIT_BINDING_DISABLED',
      status: 409,
    })
  })

  it('displays the plane error id without losing the typed details', async () => {
    const action = useAction()
    await action.run(
      async () => {
        throw new ConsoleApiError(500, 'internal error', 'INTERNAL_ERROR', 'err_123')
      },
      { silent: true }
    )
    expect(action.error.value).toBe('internal error (errorId: err_123)')
    expect(action.errorDetail.value).toEqual({
      message: 'internal error',
      code: 'INTERNAL_ERROR',
      status: 500,
      errorId: 'err_123',
    })
  })

  it('preserves capability missing keys in the typed error detail', async () => {
    const action = useAction()
    await action.run(
      async () => {
        throw new ConsoleApiError(
          409,
          'Cell edge-1 lacks capabilities: standaloneContainers',
          'OF_CELL_CAPABILITY_MISSING',
          'err_cap_1',
          ['standaloneContainers'],
          'edge-1'
        )
      },
      { silent: true }
    )
    expect(action.errorDetail.value).toEqual({
      message: 'Cell edge-1 lacks capabilities: standaloneContainers',
      code: 'OF_CELL_CAPABILITY_MISSING',
      status: 409,
      errorId: 'err_cap_1',
      missing: ['standaloneContainers'],
      cellId: 'edge-1',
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
  it('exposes pending through the normal mutation entrypoint and suppresses re-entry', async () => {
    const action = useAction()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let calls = 0
    const first = action.run(async () => {
      calls++
      await gate
      return 'done'
    })
    expect(action.pending.value).toBe(true)
    const second = await action.run(async () => {
      calls++
      return 'must-not-run'
    })
    expect(second).toBeUndefined()
    expect(calls).toBe(1)
    release()
    await expect(first).resolves.toBe('done')
    expect(action.pending.value).toBe(false)
  })
})
