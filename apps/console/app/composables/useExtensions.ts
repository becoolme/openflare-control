import { computed } from 'vue'
import { consoleApi } from './useConsoleApi'
import type { NavItem } from '~/utils/nav'

/** Wire shape of `GET /api/v1/extensions/nav`. */
interface ExtensionNavItemWire {
  id: string
  label: string
  path: string
  icon?: string
}

interface ExtensionNavWire {
  id: string
  displayName: string
  navItems: ExtensionNavItemWire[]
}

interface ExtensionNavResponse {
  extensions: ExtensionNavWire[]
  truncated: boolean
}

const EXTENSION_ID = /^[a-z0-9][a-z0-9-]{0,62}$/

/** A nav path is rendered as a plain `href`, so accept only a path inside the
 *  extension's own `/ext/<id>` slot (the plane enforces the same rule). */
function slotPath(id: string, path: unknown): string | null {
  if (typeof path !== 'string') return null
  const slot = `/ext/${id}`
  if (path === slot) return `${slot}/`
  if (!path.startsWith(`${slot}/`) || /[\\\s]/.test(path)) return null
  return path
}

let loading: Promise<void> | null = null

/** Console navigation contributed by registered extension UIs. The plane
 *  already drops offline extensions and entries whose features are off; the
 *  internal UI base URL and the per-request identity never reach the browser. */
export function useExtensions() {
  const extensions = useState<ExtensionNavWire[]>('console-extensions', () => [])
  const loaded = useState('console-extensions-loaded', () => false)
  const error = useState<string | null>('console-extensions-error', () => null)
  const features = useFeatures()

  async function load() {
    loading ??= (async () => {
      try {
        const payload = await consoleApi<ExtensionNavResponse>('/api/v1/extensions/nav', {
          timeout: 10000,
          retry: 0,
        })
        extensions.value = Array.isArray(payload?.extensions) ? payload.extensions : []
        loaded.value = true
        error.value = null
      } catch (e) {
        extensions.value = []
        error.value = e instanceof Error ? e.message : String(e)
      } finally {
        loading = null
      }
    })()
    return loading
  }

  async function resolve() {
    if (loaded.value) return
    await load()
  }

  async function refresh() {
    await load()
  }

  const items = computed<NavItem[]>(() => {
    if (!features.ready.value || !features.on('extensions')) return []
    return extensions.value.flatMap((extension) => {
      if (!EXTENSION_ID.test(extension.id) || !Array.isArray(extension.navItems)) return []
      return extension.navItems.flatMap((item) => {
        const to = slotPath(extension.id, item.path)
        if (!to || typeof item.label !== 'string' || typeof item.id !== 'string') return []
        return [
          {
            key: `Extension:${extension.id}:${item.id}` as const,
            icon: 'Extension' as const,
            literalLabel: true,
            label: item.label,
            to,
            hardNav: true,
            feature: 'extensions' as const,
          },
        ]
      })
    })
  })

  return { items, loaded, error, resolve, refresh }
}
