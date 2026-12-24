import { computed } from 'vue'
import type { OfFeatureId } from 'openflare-control/features'
import { consoleApi } from './useConsoleApi'
import type { NavItem } from '~/utils/nav'

interface ExtensionNavItemWire {
  key: string
  label: string
  path: string
  feature?: string
}

interface ExtensionManifestWire {
  id: string
  name: string
  feature: string
  navItems: ExtensionNavItemWire[]
}

interface ExtensionsResponse {
  extensions: ExtensionManifestWire[]
}

let loading: Promise<void> | null = null

/** Registered extension navigation. The plane carries only public manifest
 *  facts here; the internal UI base URL and the per-request identity token
 *  never reach browser JavaScript. */
export function useExtensions() {
  const extensions = useState<ExtensionManifestWire[]>('console-extensions', () => [])
  const loaded = useState('console-extensions-loaded', () => false)
  const error = useState<string | null>('console-extensions-error', () => null)
  const features = useFeatures()

  async function load() {
    loading ??= (async () => {
      try {
        const payload = await consoleApi<ExtensionsResponse>('/api/v1/extensions', {
          timeout: 10000,
          retry: 0,
        })
        extensions.value = Array.isArray(payload.extensions) ? payload.extensions : []
        loaded.value = true
        error.value = null
      } catch (e) {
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
      // The extension-level feature owns the whole slot: the proxy refuses
      // the route while it is off, so its entries must not render either.
      if (!features.on(extension.feature as OfFeatureId)) return []
      return extension.navItems.flatMap((item) => {
        const feature = (item.feature ?? extension.feature) as OfFeatureId
        if (!features.on(feature)) return []
        const path = item.path
        return [
          {
            key: `Extension:${extension.id}:${item.key}`,
            icon: 'Extension',
            literalLabel: true,
            label: item.label,
            to: `/ext/${encodeURIComponent(extension.id)}${path}`,
            hardNav: true,
            feature,
          },
        ]
      })
    })
  })

  return { items, loaded, error, resolve, refresh }
}
