import { ref } from 'vue'
import { en, type ConsoleMessageKey } from '../locales/en'
import { zhCN } from '../locales/zh-CN'
import { zhTW } from '../locales/zh-TW'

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
export type Locale = 'en' | 'zh-CN' | 'zh-TW'

export const LOCALES: readonly Locale[] = ['en', 'zh-CN', 'zh-TW']
export const LOCALE_STORAGE_KEY = 'openflare-locale'

export type InterpolationParams = Record<string, string | number>
export type PluralCategory = 'zero' | 'one' | 'two' | 'few' | 'many' | 'other'
export type PluralKeyForms = Partial<Record<PluralCategory, string>> & { other: string }

const catalogs: Record<Locale, Record<string, string>> = { en, 'zh-CN': zhCN, 'zh-TW': zhTW }
const pluralRules = new Map<Locale, Intl.PluralRules>()
const pluralCountFormatters = new Map<Locale, Intl.NumberFormat>()

function pluralRule(target: Locale): Intl.PluralRules {
  let rules = pluralRules.get(target)
  if (!rules) {
    rules = new Intl.PluralRules(target)
    pluralRules.set(target, rules)
  }
  return rules
}

function pluralCount(target: Locale, count: number): string {
  let formatter = pluralCountFormatters.get(target)
  if (!formatter) {
    formatter = new Intl.NumberFormat(target)
    pluralCountFormatters.set(target, formatter)
  }
  return formatter.format(count)
}

function isLocale(value: unknown): value is Locale {
  return value === 'en' || value === 'zh-CN' || value === 'zh-TW'
}

/**
 * Pick the closest supported locale for an ordered browser language list.
 * Traditional Chinese tags (zh-TW/HK/MO or any zh-Hant*) map to zh-TW;
 * every other Chinese tag (zh-CN/SG, zh-Hans*, bare zh) maps to zh-CN.
 */
export function resolveLocale(languages: readonly string[] | null | undefined): Locale {
  for (const language of languages ?? []) {
    const tag = String(language).toLowerCase()
    if (!tag.startsWith('zh')) continue
    const parts = tag.split('-')
    const traditional =
      tag.includes('hant') || parts.includes('tw') || parts.includes('hk') || parts.includes('mo')
    return traditional ? 'zh-TW' : 'zh-CN'
  }
  return 'en'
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

/** Reactive console locale. Formatters read this ref so changing the
 *  language re-renders dates, numbers, sizes and durations with the UI copy. */
export const activeLocale = ref<Locale>(detectLocale())
const locale = activeLocale
if (typeof document !== 'undefined') document.documentElement.lang = locale.value
// Follow a language change made in another tab of the console.
if (typeof window !== 'undefined')
  window.addEventListener('storage', (event) => {
    if (event.key !== LOCALE_STORAGE_KEY || !isLocale(event.newValue)) return
    locale.value = event.newValue
    document.documentElement.lang = event.newValue
  })

/** Translate a key for an explicit locale. Missing keys fall back to English. */
export function translate(target: Locale, key: string, params?: InterpolationParams): string {
  const message = catalogs[target][key] ?? en[key as ConsoleMessageKey] ?? key
  if (!params) return message
  return message.replace(/\{(\w+)\}/g, (match, name: string) =>
    name in params ? String(params[name]) : match
  )
}

function hasMessage(target: Locale, key: string): boolean {
  return key in catalogs[target] || key in en
}

function pluralCandidates(baseKey: string, category: string): string[] {
  const upper = category[0]!.toUpperCase() + category.slice(1)
  const keys = [`${baseKey}.${category}`, `${baseKey}${upper}`]
  // Most of the console's plural pairs predate this helper and use `many`
  // for the plural form. Treat it as the `other` category when resolving them.
  if (category === 'other') keys.push(`${baseKey}.many`, `${baseKey}Many`)
  return keys
}

/**
 * Translate the plural form selected by `Intl.PluralRules` for `target`.
 * `baseKey` is the shared stem of `.one`/`.other` (or legacy `One`/`Many`)
 * catalog keys; the bare stem itself is the final fallback, covering legacy
 * pairs such as `doList.footerCountOne`/`doList.footerCount`. Pass explicit
 * category keys for irregular stems. `{count}` is interpolated with the
 * locale-formatted count unless `params` overrides it (for example with a
 * compact-formatted count).
 */
export function translatePlural(
  target: Locale,
  forms: string | PluralKeyForms,
  count: number,
  params: InterpolationParams = {}
): string {
  const category = pluralRule(target).select(count)
  const interpolated = { count: pluralCount(target, count), ...params }
  if (typeof forms !== 'string')
    return translate(target, forms[category] ?? forms.other, interpolated)

  const categories = category === 'other' ? ['other'] : [category, 'other']
  for (const candidateCategory of categories) {
    for (const key of pluralCandidates(forms, candidateCategory)) {
      if (hasMessage(target, key)) return translate(target, key, interpolated)
    }
  }
  return translate(target, forms, interpolated)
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
  const plural = (forms: string | PluralKeyForms, count: number, params?: InterpolationParams) =>
    translatePlural(locale.value, forms, count, params)

  return { locale, locales: LOCALES, setLocale, t, plural }
}
