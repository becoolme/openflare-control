# Console localization

The console ships in English, Simplified Chinese and Traditional Chinese
(Taiwan). Localization is deliberately lightweight: a small message catalog and a composable, with no runtime i18n
framework and no extra dependency in the static SPA bundle.

## Where copy lives

- `apps/console/app/locales/en.ts` is the source catalog.
- `apps/console/app/locales/zh-CN.ts` is the Simplified Chinese catalog.
- `apps/console/app/locales/zh-TW.ts` is the Traditional Chinese (Taiwan) catalog.
- `apps/console/app/composables/useI18n.ts` resolves the locale, exposes
  `t(key, params)` and persists the choice.

Keys are stable identifiers (`workers.title`, `signIn.error.expired`), not
English sentences, so the English wording can change without touching every
call site. Values may contain `{name}` placeholders:

```ts
const { t } = useI18n()

t('workers.deleteTitle', { name: worker.name })
```

The first visit uses `localStorage['openflare-locale']` when it holds a
supported locale, otherwise the browser language: traditional Chinese tags
(`zh-TW`, `zh-HK`, `zh-MO`, any `zh-Hant*`) select `zh-TW`, every other `zh*`
tag selects `zh-CN`, and everything else selects `en`. Changing the language
updates `document.documentElement.lang` and saves the choice. The language selector is
in the top bar and on the sign-in card.

## What must stay English

Only user-facing copy belongs in the catalogs. Keep these in English:

- code identifiers, file names, comments and documentation;
- log messages, audit event names, status codes and API field names;
- shell commands, environment variables, hostnames and product names;
- test data. If a test needs non-ASCII input, write it as an escape such as
  `"\u96ea"`, not as a literal character.

`scripts/check-no-cjk.py` enforces that rule for `apps/console/`. It exempts
`apps/console/app/locales/` only; that directory is the single place where
localized copy may contain CJK characters. CI runs the check in the `quality`
job.

## Adding a locale

1. Copy `apps/console/app/locales/en.ts` to a new file named after the locale,
   for example `ja.ts`.
2. Translate every value. Keep the keys and placeholders unchanged.
3. Add the locale code to `Locale` and `LOCALES` in
   `apps/console/app/composables/useI18n.ts`, and register the catalog in the
   `catalogs` map.
4. Add the language name to every catalog under `locale.<code>`, including the
   new one.
5. Extend `resolveLocale()` so browser languages that should select the new
   locale do so.
6. Add a parity test in `apps/console/test/i18n.test.ts` for the new catalog
   (same key set and same placeholders as English).
7. Run `pnpm --filter openflare-console test` and `pnpm format:check`.

The key-set and placeholder tests fail on a missing or renamed key, which keeps
the catalogs from drifting.

The same console source guard (`scripts/check-console-i18n.mjs`) rejects
browser-native `window.confirm`, `window.alert` and `window.prompt` calls (and
bare global calls) under `apps/console/app`. Use `UiDialog` with `alert` and
localized consequence copy instead.

## Hard-coded copy baseline

`scripts/check-console-i18n.mjs` also scans console templates and
`apps/console/app/utils/**/*.ts` modules for user-visible English copy, and
enforces `scripts/console-i18n-baseline.json` as a shrink-only ratchet. Counts
are per file; files absent from the baseline have zero tolerance. lint-staged
checks staged `.vue` and utility `.ts` files against their own entries, and
the CI quality lane scans the whole console.

When migrating copy out of a file, regenerate the baseline in the same commit
with:

```sh
pnpm update:console-i18n
```

Do not raise a count or add an entry for a new file. If a short protocol or
format sample is intentionally untranslated, put an adjacent
`<!-- i18n-ignore: <reason> -->` comment by it in a template (or a
`// i18n-ignore: <reason>` comment in a utility module) and regenerate the
baseline if the file's count changes. In a utility module, the comment may
instead sit on a constant declaration when every nested literal is technical
data rather than user-facing prose.

## Translating more pages

Navigation, sign-in, the worker list and detail pages, deployments, logs,
settings, D1/KV/R2/queues list pages and the main notification, audit and backup
headings use the catalog today. Other pages still contain inline English copy.

When converting a page:

- import `useI18n` explicitly (`import { useI18n } from '~/composables/useI18n'`)
  so unit tests that mount the page outside a Nuxt app can resolve it;
- wrap reactive labels in a `computed` so a language change re-renders them;
- add the English and Chinese keys in the same change;
- keep the English default identical to the previous string where tests or
  documented selectors depend on it.
