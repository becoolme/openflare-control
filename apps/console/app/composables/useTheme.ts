export type Theme = 'light' | 'dark'

const KEY = 'openflare-theme'

function initial(): Theme {
  if (!import.meta.client) return 'dark'
  // The head script in nuxt.config has already resolved stored-or-system.
  const set = document.documentElement.dataset.theme
  return set === 'light' ? 'light' : 'dark'
}

/** Light/dark preference: applied to <html data-theme>, persisted in localStorage. */
export function useTheme() {
  const theme = useState<Theme>('theme', initial)

  function apply(next: Theme) {
    theme.value = next
    if (!import.meta.client) return
    document.documentElement.dataset.theme = next
    try {
      localStorage.setItem(KEY, next)
    } catch {
      // Private mode or blocked storage: the choice just lasts for this page.
    }
  }

  return {
    theme,
    setTheme: apply,
    toggleTheme: () => apply(theme.value === 'light' ? 'dark' : 'light'),
  }
}
