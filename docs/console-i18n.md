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

## Glossary

Use the same term for each concept in every catalog. The table is normative
for English, Simplified Chinese and Traditional Chinese (Taiwan).

| Concept       | en            | zh-CN    | zh-TW    | Usage                                                                                                                                                                                                                                                                                                                 |
| ------------- | ------------- | -------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| cell          | cell          | 节点     | 節點     | The runtime and placement unit. This is the term shown in tenant-facing UI as well as operator pages. English copy keeps `cell`; Chinese copy calls it 节点 / 節點, because the literal 单元 / 單元 did not tell operators what it is. Never leave `cell` untranslated in a Chinese catalog. A cell runs on one host. |
| host          | host          | 主机     | 主機     | The physical or virtual machine running a cell or the control plane. Use host on operator pages such as Hosts and installation hints; do not use node or server.                                                                                                                                                      |
| control plane | control plane | 控制面   | 控制平面 | The management service. Use `plane` only as part of a literal container, process or environment name; do not leave a bare `plane` in Chinese copy.                                                                                                                                                                    |
| deploy        | deploy        | 部署     | 部署     | Ship Worker code, an app image or a configuration to a cell. The Deployments page lists deployments. Do not translate deploy as 发布/發佈.                                                                                                                                                                            |
| publish       | publish       | 发布     | 發佈     | Make a version snapshot, security policy, source or queue message available to the runtime. Edge policy publication uses this term too, even though it does not deploy a Worker.                                                                                                                                      |
| activate      | activate      | 激活     | 啟用     | Make an existing version live or resume a drained cell. Activate is separate from deploy and publish. Use 启用/禁用 in zh-CN only for enable/disable.                                                                                                                                                                 |
| rollout       | rollout       | 发布     | 發佈     | The cell applying a published snapshot. Rollout status is 发布状态 / 發佈狀態; it belongs to the publish family, not to a new deploy action.                                                                                                                                                                          |
| team          | team          | 团队     | 團隊     | The tenancy and access boundary for workers, resources and members. Do not call a team a workspace.                                                                                                                                                                                                                   |
| member access | member access | 成员访问 | 成員存取 | The signed-in member landing page titled My workers. Do not use workspace / 工作区 / 工作區 as another word for a team or this page.                                                                                                                                                                                  |
| operation     | operation     | 操作     | 操作     | One asynchronous or management operation (for example a KV, D1, R2 or queue operation). The Operations observability page is 运维 / 維運 so it does not read as the plural of "action".                                                                                                                               |
| audit event   | audit event   | 审计事件 | 稽核事件 | An immutable record in the audit log. Its action field is 动作 / 動作, not 操作; keep operations and audit events distinct.                                                                                                                                                                                           |
| login         | login name    | 登录名   | 登入名稱 | The account identifier. Use sign in (登录 / 登入) for the action, and label the sign-in and user-list identifier fields Login name rather than Login.                                                                                                                                                                 |
| live tail     | live tail     | 实时日志 | 即時日誌 | The streaming log view. Use this one term everywhere; do not use 实时跟踪 / 即時追蹤.                                                                                                                                                                                                                                 |

The catalog lint in `scripts/check-console-i18n.mjs` enforces the glossary in
the Chinese catalogs. It rejects bare `cell`, `plane` and `node` tokens
(outside `{placeholders}` and product names such as Node.js), and the banned
drift terms 服务器/伺服器, 单元/單元 and 工作区/工作區. Keep that check in the
same `pnpm check:console-i18n` gate as the template scan.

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
the catalogs from drifting. Chinese terms, banned variants, repeated English
labels, untranslated labels and English `Worker` capitalization follow the
[Chinese glossary](console-zh-glossary.md), enforced by
`apps/console/test/zh-glossary.test.ts`.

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

## Copy supplied by the plane

The plane sends some display copy in English:

- system-setting labels (`apps/plane/src/settingGroups.ts`);
- notification event descriptions (`apps/plane/src/notifications/events.ts`);
- step-up action descriptions (`apps/plane/src/stepUp/catalog.ts`);
- Browser Run capability notes (`BROWSER_RUN_SUPPORT_NOTES` in
  `apps/plane/src/admin/browserRun.ts`, keyed by each row's `noteCode`);
- official container template descriptions
  (`apps/plane/src/containerTemplates.generated.ts`);
- queue stats notes (`QUEUE_STATS_NOTES` in `apps/plane/src/admin/stats.ts`,
  keyed by `noteCode`).

The source guard above cannot see them, because the console only renders a
variable. `apps/console/app/utils/serverCopy.ts` maps their ids or codes to
catalog keys and falls back to the server text for ids it does not know, so a
newer plane still shows its own English. Copy without an id gets a stable code
on the plane side (`noteCode`) rather than being matched by its English text.

Errors follow the same rule through their `OF_*` code:
`CONSOLE_ERROR_CODE_KEYS` in `apps/console/app/utils/consoleError.ts` drives
both the inline error state and the `useAction` toast. The passkey status uses
`unavailableReason`; only an `invalid_origin` detail stays server text.

`apps/console/test/server-copy.test.ts` walks the plane's definitions and fails
when a group, field, unit, option, event, step-up action, note or template has
no entry in every catalog, or when the English entry no longer matches the
plane wording. When adding any of them, add its keys to all three catalogs in
the same change.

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
