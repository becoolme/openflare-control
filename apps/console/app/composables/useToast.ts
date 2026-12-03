export interface Toast {
  id: number
  kind: 'ok' | 'err'
  text: string
}

let seq = 0

/**
 * Process-wide action feedback. Mutations report through `toast()`; the
 * layout-mounted <UiToasts/> renders them. Errors stay until dismissed —
 * a failed operation must never scroll away unnoticed. IDs are module-scoped:
 * every composable instance shares the same list, so per-instance counters
 * would collide and make dismissal remove the wrong toast.
 */
export function useToasts() {
  const toasts = useState<Toast[]>('console-toasts', () => [])
  function push(kind: Toast['kind'], text: string) {
    const id = ++seq
    toasts.value = [...toasts.value, { id, kind, text }]
    if (kind === 'ok') {
      setTimeout(() => dismiss(id), 4000)
    }
    return id
  }
  function dismiss(id: number) {
    toasts.value = toasts.value.filter((t) => t.id !== id)
  }
  return {
    toasts,
    dismiss,
    ok: (text: string) => push('ok', text),
    err: (text: string) => push('err', text),
  }
}
