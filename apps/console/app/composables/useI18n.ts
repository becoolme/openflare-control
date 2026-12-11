import { ref } from 'vue'
import { en, type ConsoleMessageKey } from '../locales/en'
import { zhCN } from '../locales/zh-CN'

/**
 * Lightweight console localization.
 *
 * The catalog is deliberately small and dependency-free: the console is a
 * static SPA, so a runtime i18n framework would add more bundle weight than
 * the couple of hundred messages we ship. `useI18n()` exposes a reactive
 * locale, a `t()` lookup and a setter that persists the choice in
 * localStorage. The first visit follows the browser language.
 *
 * Only user-facing copy belongs in `app/locales/*`. Code identifiers, log
 * messages, API field names and test data stay English (enforced by
 * scripts/check-no-cjk.py for console sources).
 */
export type Locale = 'en' | 'zh-CN'

export const LOCALES: readonly Locale[] = ['en', 'zh-CN']
export const LOCALE_STORAGE_KEY = 'openflare-locale'

export type InterpolationParams = Record<string, string | number>

const catalogs: Record<Locale, Record<string, string>> = { en, 'zh-CN': zhCN }

function isLocale(value: unknown): value is Locale {
  return value === 'en' || value === 'zh-CN'
}

/** Pick the closest supported locale for an ordered browser language list. */
export function resolveLocale(languages: readonly string[] | null | undefined): Locale {
  return (languages ?? []).some((language) => language.toLowerCase().startsWith('zh'))
    ? 'zh-CN'
    : 'en'
}

function storedLocale(): Locale | null {
  if (typeof window === 'undefined') return null
  try {
    const value = window.localStorage.getItem(LOCALE_STORAGE_KEY)
    return isLocale(value) ? value : null
  } catch {
    // Private mode or blocked storage: fall back to the browser language.
    return null
  }
}

function browserLanguages(): string[] {
  if (typeof navigator === 'undefined') return []
  const languages =
    navigator.languages && navigator.languages.length > 0
      ? navigator.languages
      : [navigator.language]
  return languages.filter((language): language is string => typeof language === 'string')
}

/** Initial locale: an explicit saved choice, otherwise the browser language. */
export function detectLocale(): Locale {
  return storedLocale() ?? resolveLocale(browserLanguages())
}

const locale = ref<Locale>(detectLocale())
if (typeof document !== 'undefined') document.documentElement.lang = locale.value

/** Translate a key for an explicit locale. Missing keys fall back to English. */
export function translate(target: Locale, key: string, params?: InterpolationParams): string {
  const message = catalogs[target][key] ?? en[key as ConsoleMessageKey] ?? key
  if (!params) return message
  return message.replace(/\{(\w+)\}/g, (match, name: string) =>
    name in params ? String(params[name]) : match
  )
}

export function useI18n() {
  function setLocale(next: Locale) {
    if (!isLocale(next)) return
    locale.value = next
    if (typeof document !== 'undefined') document.documentElement.lang = next
    try {
      window.localStorage.setItem(LOCALE_STORAGE_KEY, next)
    } catch {
      // The choice still lasts for this page when storage is unavailable.
    }
  }

  const t = (key: string, params?: InterpolationParams) => translate(locale.value, key, params)

  return { locale, locales: LOCALES, setLocale, t }
}
