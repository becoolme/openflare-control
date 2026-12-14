import { describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'

const stateStore = new Map<string, ReturnType<typeof ref>>()
vi.stubGlobal('useState', (key: string, init: () => unknown) => {
  if (!stateStore.has(key)) stateStore.set(key, ref(init()))
  return stateStore.get(key)
})

const { useToasts } = await import('~/composables/useToast')

describe('useToasts', () => {
  it('uses unique ids across composable instances', () => {
    const first = useToasts()
    const second = useToasts()
    const firstId = first.err('first')
    const secondId = second.err('second')
    expect(firstId).not.toBe(secondId)
    expect(new Set(first.toasts.value.map((toast) => toast.id)).size).toBe(
      first.toasts.value.length
    )
    first.dismiss(firstId)
    expect(first.toasts.value.some((toast) => toast.id === secondId)).toBe(true)
  })
})
