# Console Chinese glossary

This glossary is the shared reference for the Simplified Chinese
(`apps/console/app/locales/zh-CN.ts`) and Traditional Chinese (Taiwan,
`apps/console/app/locales/zh-TW.ts`) console catalogs. `apps/console/test/zh-glossary.test.ts`
enforces it together with the repeated-label and untranslated-label checks.

## Core labels

Pick the first translation and do not introduce the banned variant:

| English                   | zh-CN        | zh-TW        | Banned variants                                         |
| ------------------------- | ------------ | ------------ | ------------------------------------------------------- |
| Cell                      | 单元         | 單元         | `Cell` inside Chinese copy                              |
| Host                      | 主机         | 主機         |                                                         |
| Hostname                  | 主机名       | 主機名稱     | `域名` / `網域` for Hostname (reserve those for Domain) |
| Team                      | 团队         | 團隊         |                                                         |
| Deploy                    | 部署         | 部署         |                                                         |
| Audit log                 | 审计日志     | 稽核日誌     | `审计记录`, `稽核記錄`                                  |
| Two-factor authentication | 双重验证     | 雙重驗證     | `双因素认证`                                            |
| Disconnect                | 断开连接     | 中斷連線     | bare `断开` as a label                                  |
| Confirm disconnect        | 确认断开连接 | 確認中斷連線 |                                                         |
| Remove                    | 移除         | 移除         | `删除` / `刪除` (reserve for Delete)                    |
| Secret                    | 密钥         | 機密         | `机密`, non-passkey `密鑰`                              |
| API key                   | 密钥         | 金鑰         | `密鑰`                                                  |
| Map/object key            | 键           | 鍵           |                                                         |
| Cron                      | 定时任务     | 排程工作     | `Cron` as a label (keep `Cron` in syntax names)         |
| Cron triggers             | 定时触发器   | 排程觸發器   |                                                         |
| Account                   | 账户         | 帳戶         | `账号`, `帳號`                                          |
| User                      | 用户         | 使用者       | `用戶端` for a user in zh-TW (reserve for Client)       |
| Pull request              | 拉取请求     | 拉取請求     | untranslated `Pull request`                             |
| Service props             | 服务属性     | 服務屬性     | untranslated `Service props`                            |
| Hook URL                  | Hook 地址    | Hook 網址    | untranslated `Hook URL`                                 |
| Class A / Class B         | A 类 / B 类  | A 類 / B 類  | untranslated `Class A` / `Class B`                      |
| Fork                      | 分叉         | 分叉         | untranslated `fork`                                     |

Use one Chinese term for repeated English labels. The progress labels share
their `common.*` wording (`检查中…`, `保存中…`, `删除中…`, `创建中…`,
`部署中…`, `正在运行…` in zh-CN; `檢查中…`, `儲存中…`, `刪除中…`, `建立中…`,
`部署中…`, `正在執行…` in zh-TW). Relative times keep a space before the unit:
`{count} 分钟前` / `{count} 分鐘前`.

## Product names and technical tokens

Keep product names in English in both Chinese catalogs: Analytics Engine,
Browser Run, Cloudflare DNS, D1, Durable Object(s), Hyperdrive, KV, MCP, R2,
Workers and Worker. The same applies to protocol or format tokens such as
`CPU`, `SQL`, `HTTP`, `RPC`, `GB-s`, `ETag`, `User-Agent`, `TLS` and
`Dockerfile`, and to sample values such as `users`, `users, orders`, `ci` and
`{placeholder}`-only templates. Everything else visible to a user is translated.

## English capitalization

In the English catalog, capitalize `Worker` and `Workers` when the text refers to
the resource or product, including mid-sentence. Exceptions are an action
identifier or code sample such as `audit.actionPlaceholder` (`worker.deploy`) and
the lowercase breadcrumb slug `crumbs.workers` that matches the route label.

## Contextual homonyms

An English label that is a verb/noun homonym or a different domain concept keeps
its context-specific translation instead of forcing one wording:

| Label                | Exception                                  | Reason                                                                                        |
| -------------------- | ------------------------------------------ | --------------------------------------------------------------------------------------------- |
| Key                  | `apiKeys.key`                              | API credential (`密钥` / `金鑰`), not a map key (`键` / `鍵`)                                 |
| Bucket               | `alerts.bucket`                            | alert metric bucket (`分桶`), not an R2/backup bucket (`存储桶` / `儲存桶`)                   |
| Rate                 | `doUsage.cost.rate`, `alerts.rate`         | billing unit price (`单价` / `單價`) vs alert counter rate (`速率`)                           |
| Start                | `appSettings.start`, `workerTraffic.start` | start action button (`启动` / `啟動`) vs timestamp column (`开始时间` / `開始時間`)           |
| Action               | `audit.action`                             | audit event verb (`动作` / `動作`), not a UI operation column (`操作`)                        |
| Active               | `versionLabel.active`                      | the version serving traffic (`当前版本` / `目前版本`), not an account state (`活跃` / `活躍`) |
| Operations           | `ops.title`                                | the operations console (`运维` / `維運`), not a list of operations (`操作`)                   |
| From                 | `runtimeSettings.field.smtp.from`          | mail sender (`发件人` / `寄件者`), not the start of a range (`从` / `從`)                     |
| critical             | `workerLabels.valuePlaceholder`            | sample label value (`critical`), not the risk level (`严重` / `嚴重`)                         |
| queues               | `storageHub.desc.queues`                   | counted noun fragment after a number (`个队列` / `個佇列`)                                    |
| users                | `d1Transfer.targetTablePlaceholder`        | technical table-name example (`users`)                                                        |
| `.`, `on this cell.` | sentence-fragment keys                     | assembled sentences with context-specific grammar                                             |

Status badges (`status.*` enum labels such as `已完成`, `等待中`, `运行中`) are state
words and may differ from a same-spelled column header or action, so the
repeated-label check skips them.

When a new repeated English label needs a different translation, add the key and
reason to this table and to the exception map in `apps/console/test/zh-glossary.test.ts`.
