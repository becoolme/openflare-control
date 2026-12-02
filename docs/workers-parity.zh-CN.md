# OpenFlare 控制台与 Cloudflare Workers 功能对照

2026-12-02 · `openflare-control` 的 `feat/one-click-install` 分支，提交 `fd1d03b`。

基线审计发现三处会影响线上行为的问题：变量页可能覆盖部署配置，同名 Worker 的详情可能选错团队，自定义域名在检查 DNS 前就进入路由。下表记录本 worktree 在基线之后的改动。第 1 至 6 节保留原始差距和验收条件，便于复测。

## 本 worktree 的实施进度

| 用户任务                     | 已接通的入口与行为                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | 仍需验证或实现                                                                                                                               |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| 修改变量和 Secret            | Variables 直接使用配置写接口返回的 revision，显示 cell ACK；取消二次部署。普通变量支持带引号和多行的 .env 往返，批量失败项可重试。Variables 可按键编辑并预览 JSON、保存候选版本；激活时核对当前版本及 cell 能力。                                                                                                                                                                                                                                                                                                                | 锁定 cell 缺少通用 JSON 绑定，候选版可保存。文本变量、KV 和 Cron 已在真实 cell 验证。                                                        |
| 打开同名 Worker              | 列表、搜索、用量和详情标签携带 team。旧链接只在名称唯一时自动解析。个人工作区按服务端授权列举和打开所属团队的 Worker。                                                                                                                                                                                                                                                                                                                                                                                                           | 跨团队共享资源和委派基础设施管理未开放。                                                                                                     |
| 管理默认域名和自定义域名     | Domains 可关闭或重新启用默认域名，关闭期间保留归属。只有已验证且启用的域名进入签名路由，Visit 可回退到已验证的自定义域。自定义域使用有期限的 TXT 验证；已有流量可补做验证。                                                                                                                                                                                                                                                                                                                                                      | DNS 归属、路由 ACK 与 HTTPS 分开显示；逐域 TLS 签发及实际证书状态需要 ingress 上报。                                                         |
| 升级兼容日期或切换 flag      | Deploy 按本安装锁定的 workerd 版本列出稳定 flags，可搜索、添加或移除。日期有上限，互斥项显示冲突原因。可先保存候选版，再从部署记录激活或回滚。                                                                                                                                                                                                                                                                                                                                                                                   | 候选版本的独立请求预览仍需运行时路由支持。                                                                                                   |
| 修改代码、配置或保存候选版本 | Deploy 打开当前制品的模块，可添加、替换或删除模块并指定入口，原有二进制保留。可选择 KV、R2、D1、Queue、DO、Service、Vectorize、PG、Hyperdrive、K2、Secrets Store、Flagship。可设置 Service 命名入口与 props，配置限流、Analytics Engine、邮件收发约束、Browser、Images、Worker Loader 和 Unsafe Eval。可编辑 JSON 变量、Cron、flags、限额、缓存和 consumer 配置，保存版本后再激活。提交带基线版本，服务端在事务内拒绝过时编辑并读取最新字符串变量。                                                                              | 配置中的部分字段用 JSON 编辑；按版本预览 URL、请求试跑和分流依赖上游。                                                                       |
| 给人员和 CI 授权             | Settings 可签发、轮换和撤销个人凭据，按团队分配 viewer 或 deployer。Worker Settings 也可签发有期限的单 Worker CI 令牌。部署版本和发布记录保存个人登录名或令牌 ID。                                                                                                                                                                                                                                                                                                                                                               | 外部身份提供方与 Wrangler 登录契约待验。                                                                                                     |
| 按条件查日志                 | Logs 支持时间、级别、结果、文本筛选，历史按时间及 ID 翻页，实时按入库 ID 追读。同一 cell 的多个 pod 按批提交；短暂断线时保留已读行并按游标重试。                                                                                                                                                                                                                                                                                                                                                                                 | 回归覆盖三路并发、900 条日志和浏览器断线追读。持续负载容量、超过保留期的恢复仍未验证。                                                       |
| KV 与 R2                     | KV 支持游标续页、TTL、metadata 和批量写删。R2 支持游标、二进制文件、元数据和下载，管理接口与 cell 对齐至单个 4 MiB 对象。                                                                                                                                                                                                                                                                                                                                                                                                        | 新建资源已验证管理端与 Worker 双向读写。旧资源可能存在两份数据；跨位置 KV 缓存、R2 大文件分片和断点续传仍待上游。                            |
| 重试模板、比较版本           | Workers 列表的 Resume template 可在新浏览器恢复首次部署。plane 保存建项时的源码、入口和兼容日期。在一个事务中创建模板资源、激活版本、签名发布；并发重试返回同一版本与 revision。版本页可比较两个版本的模块、绑定、配置和变量，并按 Worker 翻页查看 publication 历史、变更说明及创建者。                                                                                                                                                                                                                                          | 老安装缺少模板记录时，原创建键可恢复未部署的 Worker。已存在的同名 KV/D1 会提示冲突。公网 HTTPS 首次访问还需目标 cell 验证。                  |
| 静态目录与 Cron              | 部署表单可选择公开目录、检查相对路径、设 HTML 与 404/SPA 行为。可查看已有清单、选择要编辑的 ASSETS 绑定、单改 HTML 或回退策略并复用已上传文件。可设置资源挂载路径、Worker 优先路径及例外，按路径和方法预览。Cron 支持单行增删改和 UTC 预览。队列 consumer 表单可选源队列和 DLQ，设置批次、并发和重试；队列详情按 ID 定位，并显示发送操作的 cell ACK。                                                                                                                                                                            | 已在本地 cell 验证两种路由优先级、挂载路径及回滚。逐次 Cron 成功和失败需要新增运行时事件。                                                   |
| 查看 Worker 流量与延迟       | 概览可选最近一小时、一天或七天。流量按计量窗口汇总请求、错误、出口字节和 Cron 次数。请求耗时按 cell 采样时刻展示样本数、均值、P50、P99，可从有上报的区间打开该 Worker 的日志。                                                                                                                                                                                                                                                                                                                                                   | 分位数取多个 pod 共用的直方图边界，区分缺采、零次请求和超出末桶。Worker CPU、冷启动与按版本比较仍需上游。                                    |
| 查看和调整 Worker 执行限额   | Settings 展示选中版本的 CPU、内存、子请求和出站连接配置，标明默认值、版本覆盖和 cell 能力。Deploy 可逐项编辑、恢复默认、保存候选版本。创建和激活都会校验已上报的能力。                                                                                                                                                                                                                                                                                                                                                           | 实际超限次数和触发原因需要运行时事件。发布状态仅对应当前版本最近一次关联发布。                                                               |
| D1、DO、Workflow             | 可上传 SQL 迁移并查看操作结果；DO 按声明 Worker 和类查询，可从绑定表单选类；Worker Settings 可预览并应用建类、改名、转移和删除，查看迁移历史与 cell ACK。Workflow 可配置绑定名、执行 Worker、保留期、步数和并发，给已有实例发事件并筛选控制面已观察到的实例。                                                                                                                                                                                                                                                                    | D1 在线恢复、完整 Workflow 实例索引与步骤时间线依赖上游。                                                                                    |
| 查 Worker 之间的依赖         | 概览列出当前版本的 Service、跨 Worker DO 和独立声明的跨 Worker Workflow，可以从调用方跳到目标，再从目标查引用方。Service 选择器只列同团队、同 cell 且有活动版本的其他 Worker。被选中版本通过 Service 引用的目标在暂停或删除时返回冲突。                                                                                                                                                                                                                                                                                          | 页面展示配置关系。实际调用量、RPC 错误传播和调用期间版本切换仍需在运行时验证。                                                               |
| 查团队用量与阈值             | Usage 按 UTC 自然月跨 cell 汇总请求、租户 CPU、各 Worker 的流量和各类子请求。展示首末观测时间及当前 Worker 数。管理员可修改团队阈值，当月达到 80%、100% 或超出时有单独提示。成员从个人工作区查看获授权团队。                                                                                                                                                                                                                                                                                                                     | 阈值用于提醒。逐 Worker CPU 和逐资源 ID 的调用次数需要运行时归因；自托管计费单价和出账规则待产品定义。                                       |
| 查看资源历史                 | D1、Queues、Durable Objects、Workflows、R2 详情可查看最近一小时、一天或七天的指标，展开采样表可见 UTC 时间、缺采区间和截断标记。R2 复用已完成的扫描。                                                                                                                                                                                                                                                                                                                                                                            | D1 的 Worker 查询读写量、队列累计确认数、DO 活跃数及 Workflow 各状态实例数需要在执行端采集。                                                 |
| 轮换或删除共享 Secret        | Binding resources 在操作前按 cell 列出团队内引用该 Secret 的 Worker，可打开其部署记录。当前选中的版本和仅保存的版本分开标记；任何保留版本有引用都会阻止删除。两个管理员同时轮换时，过期的操作返回 412。                                                                                                                                                                                                                                                                                                                          | 页面能确认控制面已写入。逐实例读到新值的时间尚无上报。                                                                                       |
| 扩展资源与缓存               | Binding resources 可管理 Vectorize、K2、Secrets Store、Flagship；Worker Settings 按 Worker 清缓存，团队入口可按 tag、路径或全团队清理并查看最近 20 次执行状态。R2 详情展示扫描时间、截断下限和管理操作计数。                                                                                                                                                                                                                                                                                                                     | Cache purge 需要 cell 广播执行；R2 的扫描和管理计数不能量出 Worker 或外部 S3 的全部流量。                                                    |
| 构建和数据库凭据             | Settings 可发现已安装该 GitHub App 的账户并回填注册表单；支持分页选择授权仓库及分支。创建 Worker 时可从 Git 导入并按选中提交排队首个构建；创建、受管域名、绑定和入队在同一事务完成。首次导入和已有绑定均可设置构建变量及只写密钥。每次入队保存独立加密快照，构建日志遮盖密钥；已有 Worker 也可通过 Settings 选仓库。同一仓库和分支可按目录分别绑定 Worker，一次推送逐 Worker 排队。Git 设置支持按提交 SHA 或前缀查历史构建、向前翻页。可按执行尝试和阶段读回日志、失败诊断、产出版本及 revision。Hyperdrive 可从行菜单轮换凭据。 | GitHub App 真实授权接入和首构建上线待实测；分支预览和 Hyperdrive 查询观测待补。Docker 安装、仓库构建和打包共用同一进程输出；阶段结束后可读。 |

同一团队可在 Worker Settings 将独立 Worker 分配给同一项目的 staging、production 等环境，跨 cell 查看生效版本、绑定、变量、Secret 名称和已验证域名，并打开对应环境。解除关联保留该 Worker 的数据与部署。此关联仅管理已有 Worker；使用 CLI 创建的项目可在控制台补充映射。

### 本地真实 cell 验收（2026-12-02）

运行时使用与仓库锁定提交 `6e63a106b4e9` 对应的 `v0.8.0-rc.3` 镜像。入口经本地测试域名访问，HTTPS 使用本地 CA；公网 DNS、ACME 和外部存储分别验收。

| 操作                   | 实际观察                                                                                                                                                                                                                                                                                                                                |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 恢复模板、管理默认域名 | 独立 Chromium 会话能恢复未完成的模板。真实 cell 接受 KV+D1 模板，Worker 能写入、读回 D1 笔记；停用默认域名后请求不再命中 Worker，恢复后读回原笔记。                                                                                                                                                                                     |
| 更新一个变量           | 真实请求读到新值、原第二个变量及原 KV 数据。保存后 Cron 仍写入 KV。                                                                                                                                                                                                                                                                     |
| JSON 变量与版本元数据  | Variables 和 Deploy 都能预览 JSON 类型，Variables 复用当前制品保存候选版。锁定 cell 接受专用的版本元数据绑定，真实 Worker 在 `nodejs_compat` 下调用 `node:buffer`，读到与 versions API 一致的 ID、tag 和 UTC 创建时间，更换版本和回滚后均与选中版本相符。该 cell 缺少通用 JSON 绑定；直接发布或激活候选版均返回 409，入口仍服务原版本。 |
| 兼容 flag 生效与回滚   | 两个版本使用同一份源码和最高支持日期。保存候选版后，入口仍读到 `typeof globalThis.navigator === "object"`。激活 `no_global_navigator` 后读到 `"undefined"`，回滚后恢复 `"object"`。互斥 flags 在提交候选版时收到 422。[入口验收](../scripts/verify-worker-compatibility.mjs)                                                            |
| KV 数据与分页          | 新 namespace 中管理 API 写入 `40`，Worker 读出并递增，管理端读到 `41`；恢复默认域名后 Worker 返回 `42`。另一个 namespace 批量写入 201 个键，Chromium 续页显示 201 个不同键，核对 metadata、TTL，批量删除后列表为空。                                                                                                                    |
| 同名变量与私有 Secret  | 同团队两个 Worker 使用同名文本变量、变量别名和私有 Secret。两个入口分别返回各自标记；单独修改第一个 Worker 后，第二个继续使用原值。旧安装的同名引用过渡见[运行时输入说明](workers-api-parity.zh-CN.md#同名变量和普通-worker-secret)。                                                                                                   |
| Static Assets          | 首次部署普通 Worker 后，provider 正常启动。静态首页、CSS 的 GET/HEAD、导航深链接、Worker 优先的 API 和显式 ASSETS.fetch() 均从入口核对。保存候选版保留线上文件，激活后读到新文件和自定义 404，回滚读回旧文件。挂载到 `/docs/` 后根路径回到 Worker。[验收用例](../scripts/verify-static-assets.mjs)                                      |
| 共享 Secret 轮换       | 两个独立 Worker 共用一个 Secrets Store 引用。经各自入口确认初值，轮换一次后，两者均通过 `await env.KEY.get()` 读到新值，各自的活动版本 ID 保持原值。[可复跑用例](../scripts/verify-shared-secret.mjs)                                                                                                                                   |
| R2 对象                | 在自带 Silo 后端，Chromium 下载的 4 MiB 二进制与上传文件 SHA-256 一致。新桶中，管理端写入 4 MiB 和自定义元数据，按桶名绑定的 Worker 核对摘要及元数据；Worker 写回含零字节的对象，管理端逐字节读回。                                                                                                                                     |

可复跑的 all-in-one 用例覆盖 KV、R2 双向读写与默认域名停用/恢复。旧 KV 和 R2 保留原存储地址；迁移方案见运行时对照。逐桶 Cloudflare R2 / S3 代理已在配套的控制台及运行时工作树打通。[all-in-one 用例](../scripts/e2e-all-in-one.mjs) · [Worker 和绑定 API](workers-api-parity.zh-CN.md) · [R2 代理后端](r2-proxy-backends.zh-CN.md)

**基线比较口径。** 以下对照开发者在 Workers 控制台、Wrangler、配置文件及关联资源中能完成的任务。表中注明 CF 的入口，避免把 CLI 能力误写成 CF 已有的网页按钮。OpenFlare 侧核对了页面实际提交的请求、plane 的路由与存储、两个上游锁定版本和现有测试源码。结论限定于此分支，基线审计未登录 Cloudflare 控制台，也未使用线上环境。P0 表示操作可能改变错误的资源、配置或用户对上线状态的判断；P1 表示日常开发发布受阻；P2 表示规模化运维或扩展能力。优先级是针对自托管产品的建议。

方法、参数、返回值、错误语义及站外管理接口的逐项对照见 [Worker 运行时与绑定 API 兼容性](workers-api-parity.zh-CN.md)。

## 1. 优先修正的行为

| 编号 | 用户操作                                              | 当前行为与影响                                                                                                                                                                                                                                                                                      | 完成条件                                                                                                                                                                            |
| ---- | ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P0-1 | 在 Variables 修改一个值，点击 Redeploy now            | 保存变量已触发配置发布。随后页面向普通 `/deploy` 仅提交 bundle、入口及激活参数；省略的 `vars`、`bindings`、`crons`、flags 会取默认值。激活再按版本变量替换整张 Worker 变量表。只有 `/deploy-source` 对省略的字符串变量有显式继承逻辑。可能既丢掉刚改的值，又移除原有绑定。成功提示也早于 cell ACK。 | 在绑定 KV、含两个变量、Cron 和非默认 flag 的 Worker 上只改一个变量；部署后从入口读到新值，另一个值、KV 访问和 Cron 正常，版本差异只含预期变更。界面分别显示已保存、已发布、已应用。 |
| P0-2 | 在同一 cell 切换团队，打开同名 Worker 后部署或删改    | API 按 team 和 name 定位；详情 URL 只有 name，`useWorkerDetail` 从整个 cell 的列表中取第一个同名项，后续动作使用该项的 teamId。在允许同名的配置下，管理员可能操作另一团队的 Worker。                                                                                                                | 在同一 cell 用两个团队创建同名 Worker，通过列表、深链接、刷新、切换团队分别编辑；每次读写都命中 URL 明确指定的团队及 Worker。                                                       |
| P0-3 | 在 Domains 添加自定义域名，看到 VERIFIED 后点击 Visit | plane 归一化域名、检查保留名和唯一性，然后将自定义域写为 VERIFIED；上述操作没有提供逐域 DNS 所有权或证书就绪的证据。一键安装为受管后缀配置的泛域名 DNS/TLS 是另一条链路。                                                                                                                           | 对受管域与外部域分别展示归属、DNS、TLS 和路由状态。错误 DNS 或待签发证书不会显示为可用；正确绑定后用真实 HTTPS 验证命中目标 Worker。                                                |

代码依据：[变量页][vars-ui]、[域名和变量写入][config-api]、[版本创建及激活][workers-api]、[变量替换][store]、[详情团队解析][console-api]、[域名校验][hostnames]。CF 对照：[版本与部署][cf-versions]、[账户角色][cf-roles]、[自定义域名][cf-custom]。

## 2. Worker 开发、配置和发布

| 能力 / CF 基线                                                     | 当前分支已经做到                                                                                                             | 尚缺什么、如何验收                                                                                                                                                                                                            |
| ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 创建项目、模板与首次部署 [Workers][cf-workers]                     | 四个可部署模板，含自动创建 KV 和 D1 的示例。                                                                                 | **P1 部分完成**。创建 Worker、KV、D1、部署分多步；中途失败后同名重试从头开始。应能从已完成步骤继续，最后从 HTTPS 验证模板确实工作。                                                                                           |
| 在线编辑与试请求 [Playground][cf-playground]                       | 详情页可粘贴单个 ES module 并部署；plane 的源码入口支持多模块。                                                              | **P1 UI**。每次打开编辑框都是 Hello 示例，不能读回当前代码；缺文件树、草稿预览和请求测试。已有项目应能打开当前版本、只改一个文件，预览后再发布。                                                                              |
| 变量、JSON 与 Secret [变量][cf-vars] · [Secrets][cf-secrets]       | 独立 Variables 页，字符串增删、Secret 掩码输入和仅列键名、批量粘贴、导出普通变量、重新部署入口均存在。版本 API 可接收 JSON。 | **P0-1 / P1 UI**。补类型化 JSON 编辑与预览；批量保存应逐键指出无效或失败项。覆盖引号、多行值的导入导出，验证 Secret 不进入导出内容。                                                                                          |
| 环境隔离 [Wrangler environments][cf-env]                           | CLI 有 `--env`，控制台按 cell、team、Worker 组织。                                                                           | **P1 管理流程**。缺能识别 staging / production 的关联视图及各自绑定、变量、域名的差异。验收同一项目分别部署两个环境，修改 staging 不触及生产资源。                                                                            |
| Worker 资源绑定 [Bindings][cf-bind]                                | 版本 API 有类型化 bindings 和引用校验；KV+D1 模板可自动绑定，资源列表有各自的管理页。                                        | **P1 UI**。缺通用的 Worker → 选择已有资源 → 命名 → 发布流程。先支持 KV、D1、R2、Queue、Service，再补其余类型；可查看生效绑定、解除绑定并回滚。                                                                                |
| 兼容日期和 flags [Compatibility dates][cf-compat]                  | 创建/更新及版本 API 支持日期，版本接受 flags；仓库包含 flags 名单和冲突规则。                                                | **P1 UI**。Settings 主要是 Git；缺查看当前生效值、编辑、升级前试跑和回滚入口。对 Node.js 等兼容开关应能查看实际运行结果。                                                                                                     |
| Cron [Cron Triggers][cf-cron]                                      | 版本记录含 schedule ID、表达式，Usage 可见 Worker 的 Cron 调用汇总。                                                         | **P1 UI + 历史**。缺触发器列表、增删改、UTC 下一次执行、按计划查看最近执行及失败原因。创建一个计划后，以实际触发记录验收。                                                                                                    |
| 资源限制和放置 [Limits][cf-limits] · [Placement][cf-placement]     | 版本带 CPU、内存、子请求等配额，team 有额度字段，部署选择 cell。                                                             | **P1/P2 部分完成**。显示有效限制、来源和超限结果；缺按后端位置选择/评估放置策略的体验。自托管内存设置单列，CF 的平台内存上限不等同于其控制台可调项。                                                                          |
| Static Assets [静态资源][cf-assets]                                | plane 可上传内容寻址对象和 manifest，版本支持 ASSETS、路由优先级和路径规则；Git 有制品部署。                                 | **P1 UI / 待验**。手动部署只收源码；缺目录上传与路径规则预览。用带深链接、404 和 API 路径的 SPA 验证资源与 Worker 的优先级。                                                                                                  |
| 默认域名、自定义域名、路径 Routes [Routes and domains][cf-routing] | 配置默认后缀时可分配受管域；有独立 Domains 页、添加/移除、复制、访问。                                                       | **P0-3 / P1 平台**。当前 desired 的 HTTP 路由项按 hostname；没有 CF 的 zone + 路径模式、匹配优先级及回源流程。概览的域名管理链接还指向 Settings，应跳转 Domains。分别验收默认域开关、同域不同路径、未匹配请求回源和证书状态。 |
| 保存版本、上线与回滚 [Versions][cf-versions]                       | 版本列表、重新激活、publication revision 和 ACK 均已有；API 支持创建不激活。                                                 | **P1 UI**。补“保存版本，稍后上线”、版本配置差异、变更说明和操作者。部署页只取 cell 最近 20 条 publication 再过滤，繁忙 cell 会丢失当前 Worker 的历史关联；需按 Worker 分页。                                                  |
| 每版本预览与分支别名 [Version URLs][cf-preview]                    | 上游 standalone CLI 有 preview / share / promote；控制台 Visit 指向 Worker 域名。                                            | **P1 控制面 + UI**。缺远端版本专属 URL、别名、停用与访问控制；两个候选版本应可同时访问，生产域名继续返回原版本。                                                                                                              |
| 渐进发布 [Gradual deployments][cf-gradual]                         | 当前 Worker 通过一个 `activeVersionId` 上线，允许切回旧版本。                                                                | **P2 平台**。缺双版本权重、按版本观察与撤回流量。要在 ingress 验证两个版本按策略接收流量，再验证撤回后候选版本停止接收新请求。                                                                                                |

本地依据：[模板和创建][workers-list]、[源码部署及标签页][worker-shell]、[部署历史][deploy-ui]、[版本 API][workers-api]、[绑定类型][binding-schema]、[静态资源 API][assets-api]、[路由快照][desired]。

## 3. Git、CLI 与自动化

| 能力 / CF 基线                                                                               | 当前分支已经做到                                                                                                | 尚缺什么、如何验收                                                                                                                                                                        |
| -------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 连接 Git 仓库 [Workers Builds][cf-builds]                                                    | Settings 可登记 GitHub App installation，Worker 可连接/停用/恢复仓库，配置分支、根目录、安装和构建命令。        | **P1 UI**。仍需手填 installation、密钥引用及仓库名；缺浏览授权仓库、选择分支和从新仓库直接创建 Worker 的引导。GitLab 等提供方另列为 P2。                                                  |
| 构建记录与日志 [Builds][cf-builds]                                                           | 有 webhook、runner、commit SHA、最近作业状态、日志尾部、取消与重新部署；plane 可按 Worker 查多条作业。          | **P1 UI**。界面只取最近作业；应能按提交选择历史构建、查看各阶段及失败日志，并定位产出的版本和实际发布结果。                                                                               |
| 构建变量、分支构建及 monorepo [Build settings][cf-buildconf] · [Build branches][cf-branches] | 可指定目录和一条生产分支；数据库唯一约束是 repo owner + name + branch。                                         | **P1 平台**。缺用户可配置的构建期变量/密钥、非生产分支预览。同仓同分支不同目录不能独立绑定多个 Worker；用两个目录、两套构建参数验收，并检查构建密钥不出现在运行时。                       |
| 本地开发、登录与资源 CLI [本地开发][cf-dev] · [Wrangler 配置][cf-wrangler]                   | Git 构建镜像锁定的 Rust `of` 已有 login/profile、build/dev/deploy、远端 rollback/logs、KV/R2/D1/Queues 子命令。 | **P1 一致性待验**。不能沿用仓库早期“待开发 CLI”说明。需用对外分发版本登录目标站点，用同一份配置本地开发、部署、读取资源；列清支持的 Wrangler 字段、远端 bindings 和不支持项。             |
| 自动化 API 与人员权限 [账户角色][cf-roles] · [Wrangler 配置][cf-wrangler]                    | plane 有自己的 REST API；当前浏览器共享管理员 Basic 登录，由代理注入管理 token；版本作者字段使用 `plane-api`。  | **P1；开放多用户前优先**。缺按成员、团队和操作授权、细粒度令牌及可归责的变更记录。只有读取权限的成员能看日志但不能部署；CI 凭据只操作指定目标。原生 Wrangler 客户端直连仍需独立契约验证。 |

本地依据：[Git 接入表单][git-ui]、[安装管理][inst-ui]、[Git 作业读取][git-composable]、[Git 管理 API][git-api]、[仓库约束][schema]、[控制台身份入口][auth]、[CLI 构建锁][cli-lock]、[该锁定版本的 of 命令][up-cli]。

## 4. 日志、指标和故障定位

| 能力 / CF 基线                                                           | 当前分支已经做到                                                                                           | 尚缺什么、如何验收                                                                                                                                       |
| ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 历史查询、实时日志 [Observability][cf-obs]                               | Logs 每 5 秒请求该 Worker 最新 200 条；API 支持 workerId 与 limit，记录含级别、结果和状态。                | **P1 部分完成**。缺时间区间、条件搜索、游标和持续 tail。高流量下两次轮询之间可能超过 200 条；应能精确找回一次失败，并区分断流与没有事件。                |
| 请求、错误、时延、CPU [Metrics][cf-metrics]                              | Worker 有请求、错误和时延分位数等窗口汇总；Usage 可选 1 小时、24 小时、7 天。cell 有运行时采样及日志回退。 | **P1 采集 + UI**。Worker 无分桶趋势、按版本比较；每 Worker 的 CPU 和冷启动归因不足。区分 wall time 与 CPU、未知与零，并可从异常时间段下钻到日志。        |
| Tracing、采样与导出 [Observability][cf-obs] · [OpenTelemetry][cf-otel]   | 版本 API 有日志配置、采样、tail 和 streaming tail consumer；控制台可读调用日志。                           | **P2 平台 + UI**。无完整的调用链瀑布图、跨 Worker/资源关联、导出目的地和交付状态。用 Worker → Service → D1 的同一次请求验收。                            |
| 每个资源实例的统计 [D1 指标][cf-d1stats] · [Hyperdrive 指标][cf-hdstats] | D1、R2、Queue、DO、Workflow 各有部分实例统计，来源包括 cell 报告、按需扫描与管理操作台账。                 | **P1**。保留已有快照接口，补按资源 ID 和时间分桶的运行时指标，显示采样时间、缺数和过期。用两个同类资源制造不同负载，确保不能互相串数。各资源缺项见下表。 |

本地依据：[日志页][logs-ui]、[日志 API][logs-api]、[Worker 概览][worker-overview]、[用量页][usage-ui]、[指标来源和空值][stats-api]、[cell 上报][cell-report]。

## 5. 存储、队列和有状态服务

| 产品与用户任务                                                                          | OpenFlare 现状                                                                                                                               | 功能差距与验收                                                                                                                                                                                   |
| --------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| KV：浏览和批量维护 [KV 命令][cf-kv]                                                     | 可建删 namespace，以前缀查 key、读写删除文本；API 已有 cursor、TTL、metadata、批量写删。                                                     | **P1 UI**。页面只取前 200 个 key；补翻页、TTL/metadata 编辑、批量操作和结果。验收第 201 个 key 可见；另补 namespace 的运行时读写量、容量趋势。                                                   |
| R2：对象浏览和传输 [R2][cf-r2]                                                          | 可建删桶，按前缀浏览，文本上传、查看、删除，管理 API 有 list/head/get/put/delete；锁定 CLI 可读写文件。                                      | **P1 UI**。网页应支持二进制文件上传下载、对象元数据；大文件分片/续传需另验数据路径。上传图片再下载，字节摘要应相同。                                                                             |
| R2：创建时选择代理后端                                                                  | 可选 cell 默认、Cloudflare R2 或 Amazon S3。                                                                                                 | 真实 R2 与本地 S3 兼容服务已联调。待验收 AWS 托管 S3 并发布配套镜像。详见[逐桶代理需求与验收](r2-proxy-backends.zh-CN.md)。                                                                      |
| R2：桶策略和统计 [桶设置][cf-r2]                                                        | stats 有对象数、字节数、扫描是否截断及新鲜度；Class A/B 是管理操作台账。                                                                     | **P2 平台 / P1 统计**。缺桶级 CORS、公开访问、生命周期、事件通知的管理流程；缺 Worker/S3 流量的真实桶级操作趋势。应能验证策略生效并区分扫描不完整与空桶。                                        |
| D1：SQL、结构与迁移 [D1][cf-d1]                                                         | SQL 工作台、表浏览、建表、原始结果/元数据弹窗已实现；迁移有提交、状态和列表 API，锁定 CLI 有 migrations 子命令。                             | **P1 UI**。补迁移历史、失败原因和 SQL 文件导入/导出流程。验收迁移后可追踪名称、结果，导出后在空库还原结构和行数据。                                                                              |
| D1：指标、复制与恢复 [指标][cf-d1stats] · [Time Travel][cf-time] · [读复制][cf-replica] | 列表可显示实例大小、表数、待处理迁移；查询有单次 meta；有 writer promote。上游有 Sessions 用例，锁定 CLI 提供 time-travel。                  | **P1 平台**。缺分库读写行数、慢查询历史；plane 的 D1 op 枚举仅接收 EXECUTE、MIGRATIONS_APPLY、PROMOTE，没接通 time-travel。验收恢复到时间/书签后查询实际数据，并验证 Sessions 在副本上的一致性。 |
| Queues：投递、消费和积压 [配置][cf-queue] · [消息管理][cf-qmsg]                         | 可建删、发消息、改延迟，显示 backlog、in-flight、最老消息年龄和死信深度；版本 API 支持批次、并发、重试、DLQ。                                | **P1**。Worker 缺 consumer/DLQ 配置表单；队列缺消息列表、确认/重试、保留期和 HTTP pull consumer 管理。delivered 目前为空；验收一次失败重试、进入 DLQ、处理后可从指标追踪。                       |
| Durable Objects：类、实例、迁移 [DO][cf-do] · [类迁移][cf-domigration]                  | 可看类、实例和存储大小，有 alarm 运维页、SQL 类声明及转移 API；按类名统计可能合并多个 Worker。                                               | **P1 部分完成**。详情应定位到所属 Worker 和类；补迁移预览/历史、实例活动与请求指标。用同名类验证分开统计；验证升级后既有对象 ID 和数据可读。                                                     |
| Workflows：实例生命周期 [Workflows][cf-wf] · [观测][cf-wfobs]                           | 可创建流程和实例，按 ID 查询、暂停/恢复/重启/终止；plane 支持 WF_EVENT、实例列表和快照。                                                     | **P1 UI + 索引**。补按状态查实例、步骤时间线、重试详情与发送事件；running/waiting/completed 等统计尚为空。验收等待事件的实例从 UI 收到事件后继续执行，并可定位失败步骤。                         |
| Hyperdrive：连接、凭据与性能 [Hyperdrive][cf-hd]                                        | UI 能建删配置，plane 支持凭据轮换及 binding，创建校验接受 PostgreSQL 协议，API 可存储 caching 字段；锁定版代理支持会话池，尚无查询结果缓存。 | **P1 UI / P2 引擎**。补凭据轮换入口、连接测试、连接池及缓存命中趋势。CF 还支持 MySQL，本分支创建入口不接受；若纳入目标须用实际 MySQL 查询验收。                                                  |

本地依据：[KV 页面][kv-ui]、[R2 对象页][r2-ui]、[D1 工作台][d1-ui]、[队列详情][q-ui]、[DO 详情][do-ui]、[Workflow 详情][wf-ui]、[Hyperdrive 页][hd-ui]、[各产品管理 API][services]、[统计 API][stats-api]、[D1 op 类型][ops-api]。

## 6. 扩展绑定、运行时兼容与产品边界

| 能力                                                      | 当前证据                                                                                                                          | 差距与判定                                                                                                                                                                                                                                                    |
| --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Service bindings、Rate Limiting、动态加载器               | plane 接受 SERVICE、RATELIMIT、WORKER_LOADER；上游有基础限流用例。                                                                | **P1/P2**。补服务依赖关系和调用目标选择；跨 Worker 的命名入口、错误传播以及多实例限流共享语义在锁定版上游仍有未验项。[绑定目录][cf-bind]                                                                                                                      |
| Vectorize、Secrets Store                                  | plane 有索引生命周期、生成绑定、共享密钥管理 API；CLI 有对应命令，控制台导航无独立管理页。                                        | **P2 UI**。索引应可管理并从 Worker 完成一次写入/查询；共享 Secret 应能按引用轮换并列出受影响的 Worker。逐 Worker Secret 表单已存在。[Vectorize][cf-vector] · [绑定目录][cf-bind]                                                                              |
| Analytics Engine、Browser、Images、发信                   | plane 有 ANALYTICS_ENGINE、BROWSER、IMAGES、SEND_EMAIL 类型；上游 Browser 有 launch/connect 和截图用例。                          | **P2 部分 / 待验**。缺对应的配置、试调用、用量和错误入口。Browser 的高级 CDP、PDF 等行为仍需验证。声明类型足以证明可配置，完整产品兼容需分别演示。[绑定目录][cf-bind]                                                                                         |
| Workers AI、AI Search、mTLS、Dispatcher、媒体转换、Stream | 在该分支的版本绑定 schema 中未找到相应的一等类型；K2 和 Flagship 各有 CF 对应产品；PG 是 OpenFlare 的扩展绑定。                   | **P2 产品选择**。依目标应用需求决定是否实现；对导入项目逐类报告未支持的 binding。Pages 整站托管与 Workers Static Assets 有重叠，独立 Pages 项目迁移应另作评估。[绑定目录][cf-bind] · [Pages][cf-pages]                                                        |
| Cache API、缓存策略与清理                                 | 上游有 Cache 基础用例，plane 有版本响应缓存策略和 team purge 路由。                                                               | **P2 UI / 待验**。补缓存键、作用域、清理状态，区分入口响应缓存与代码调用 Cache API；用两个版本和不同 query 测试隔离及失效。[Cache API][cf-cache]                                                                                                              |
| JS/TS、Node.js、Wasm、Python、WebSockets                  | 锁定运行时使用 workerd；浏览器源码入口此处分发 ES module/CommonJS；Git/CLI 另有构建链路。上游有逐绑定兼容测试，也列有未验证行为。 | **待验**。用代表性项目分别验证打包、上传、执行；优先验证 Node.js 兼容开关、Wasm 模块、WebSocket 升级与 DO 休眠。Python 单列产品支持结论；不能从“使用 workerd”推断所有语言和 API 均可部署。[运行时 API][cf-runtime] · [Node.js][cf-node] · [Python][cf-python] |
| 用量、限额与成本                                          | team 的 quota 有请求、CPU 和 Worker 数字段；Usage 按 Worker 汇总部分用量。                                                        | **P2**。将配额值、实际执行的限制和测量值分别显示；补账期、接近上限提示、按资源拆分。自托管成本模型需单独决定，可对照 CF 的计量单位。[定价与计量][cf-pricing]                                                                                                  |

上游依据分为两套锁定版本。运行时契约使用 `6e63a10`，Git 构建镜像内的 CLI 使用 `08a9306`。两者能力有差别，尤其是远端资源命令。上游未验清单描述的是其 conformance harness 的覆盖范围；某项可能另有单元或集成测试。[运行时锁][runtime-lock]、[CLI 锁][cli-lock]、[上游兼容用例][up-cases]、[上游未验项][up-unverified]、[本仓库全栈测试范围][fullstack]。

现有回归用例可用作起点。部署页已有激活与 publication 显示测试，Worker 详情已有异步请求顺序测试；P0-1 需要额外覆盖从变量页发起的完整请求，P0-2 需要两团队同名数据。对指标，则可复用已有统计接口用例并增加真实 Worker 流量。[部署页测试](../apps/console/test/deployments-page.test.ts) · [Worker 详情测试](../apps/console/test/worker-detail-composable.test.ts) · [版本字段测试](../apps/plane/src/versionFields.e2e.test.ts) · [资源统计测试](../apps/plane/src/stats.e2e.test.ts)

## 7. 建议实施顺序

1. **先保护现有部署。** 用一个带 KV、变量、Cron 的 Worker 覆盖配置修改、激活旧版本、实际入口访问；用两个团队覆盖同名寻址；把外部域名的验证结果与证书状态分开。三项均可作为发布门禁。
2. **再打通一个完整开发流程。** 从仓库导入，选择 D1/KV，设置环境和 Cron，生成候选版本 URL，验证后上线。优先复用现有版本、绑定、Git jobs API；需要新增模型的是独立预览、构建环境和部署流量策略。
3. **按资源补可观测性。** 先补 Worker 日志分页与时间范围，再补 Worker、D1、Queue 的运行时序列；随后接入 KV、R2、DO、Workflow 和 Hyperdrive。每个详情页都要能解释数据来源、采样时间以及缺数。
4. **最后扩大兼容面。** 优先选用真实迁移项目做回归，公布哪些配置可原样导入、哪些需改写。高级绑定、全球放置、Pages 完整产品和商业计费分别排期。

旧矩阵中标作缺失或存疑的 **菜单弹层、Variables / Domains 分栏、批量 .env、重新部署入口、D1 建表和结果弹窗、Git 连接、回滚按钮、轮询日志** 在当前源码中均有对应实现。下一轮验收应关注操作结果和数据口径，避免重复开发这些入口。[早期现场记录](console-cf-parity-matrix.md) · [控制台测试目录](../apps/console/test)

[vars-ui]: ../apps/console/app/pages/workers/%5Bname%5D/variables.vue
[config-api]: ../apps/plane/src/admin/config.ts
[workers-api]: ../apps/plane/src/admin/workers.ts
[store]: ../apps/plane/src/store.ts
[console-api]: ../apps/console/app/composables/useConsoleApi.ts
[hostnames]: ../apps/plane/src/hostnames.ts
[workers-list]: ../apps/console/app/pages/workers/index.vue
[worker-shell]: ../apps/console/app/pages/workers/%5Bname%5D.vue
[deploy-ui]: ../apps/console/app/pages/workers/%5Bname%5D/deployments.vue
[binding-schema]: ../apps/plane/src/admin/bindingSchema.ts
[assets-api]: ../apps/plane/src/admin/assets.ts
[desired]: ../packages/control/src/computeDesired.ts
[git-ui]: ../apps/console/app/components/WorkerGitDeploy.vue
[inst-ui]: ../apps/console/app/components/GitInstallations.vue
[git-composable]: ../apps/console/app/composables/useWorkerGitDeploy.ts
[git-api]: ../apps/plane/src/admin/gitDeployments.ts
[schema]: ../apps/plane/src/schema.sql
[auth]: ../apps/console/server/main.mjs
[cli-lock]: ../scripts/release/openflare-cli-lock.env
[runtime-lock]: ../OPENFLARE_CONTRACT_REV
[up-cli]: https://github.com/becoolme/openflare/blob/08a93067b4e7074f4db6af528e14a0bf472bccae/vrt-local/src/bin/of.rs
[up-cases]: https://github.com/becoolme/openflare/blob/6e63a106b4e9bf5851386b6ced62686fb428b1a5/conformance/README.md
[up-unverified]: https://github.com/becoolme/openflare/blob/6e63a106b4e9bf5851386b6ced62686fb428b1a5/conformance/UNVERIFIED.md
[fullstack]: fullstack-e2e.md
[logs-ui]: ../apps/console/app/pages/workers/%5Bname%5D/logs.vue
[logs-api]: ../apps/plane/src/admin/logs.ts
[worker-overview]: ../apps/console/app/pages/workers/%5Bname%5D/index.vue
[usage-ui]: ../apps/console/app/pages/usage.vue
[stats-api]: ../apps/plane/src/admin/stats.ts
[cell-report]: ../apps/plane/src/cellReport.ts
[kv-ui]: ../apps/console/app/pages/kv/%5Bnamespace%5D.vue
[r2-ui]: ../apps/console/app/pages/r2/%5Bbucket%5D/objects/%5B%5B...path%5D%5D.vue
[d1-ui]: ../apps/console/app/pages/d1/%5Bdb%5D.vue
[q-ui]: ../apps/console/app/pages/queues/%5Bname%5D.vue
[do-ui]: ../apps/console/app/pages/durable-objects/%5Bclass%5D.vue
[wf-ui]: ../apps/console/app/pages/workflows/%5Bname%5D.vue
[hd-ui]: ../apps/console/app/pages/hyperdrive/index.vue
[services]: ../apps/plane/src/admin/services
[ops-api]: ../apps/plane/src/admin/ops.ts
[cf-workers]: https://developers.cloudflare.com/workers/
[cf-playground]: https://developers.cloudflare.com/workers/playground/
[cf-vars]: https://developers.cloudflare.com/workers/configuration/environment-variables/
[cf-secrets]: https://developers.cloudflare.com/workers/configuration/secrets/
[cf-env]: https://developers.cloudflare.com/workers/wrangler/environments/
[cf-bind]: https://developers.cloudflare.com/workers/runtime-apis/bindings/
[cf-compat]: https://developers.cloudflare.com/workers/configuration/compatibility-dates/
[cf-cron]: https://developers.cloudflare.com/workers/configuration/cron-triggers/
[cf-limits]: https://developers.cloudflare.com/workers/platform/limits/
[cf-placement]: https://developers.cloudflare.com/workers/configuration/placement/
[cf-assets]: https://developers.cloudflare.com/workers/static-assets/
[cf-routing]: https://developers.cloudflare.com/workers/configuration/routing/
[cf-custom]: https://developers.cloudflare.com/workers/configuration/routing/custom-domains/
[cf-versions]: https://developers.cloudflare.com/workers/versions-and-deployments/
[cf-preview]: https://developers.cloudflare.com/workers/versions-and-deployments/version-urls/
[cf-gradual]: https://developers.cloudflare.com/workers/versions-and-deployments/gradual-deployments/
[cf-builds]: https://developers.cloudflare.com/workers/ci-cd/builds/
[cf-buildconf]: https://developers.cloudflare.com/workers/ci-cd/builds/configuration/
[cf-branches]: https://developers.cloudflare.com/workers/ci-cd/builds/build-branches/
[cf-wrangler]: https://developers.cloudflare.com/workers/wrangler/configuration/
[cf-dev]: https://developers.cloudflare.com/workers/local-development/
[cf-roles]: https://developers.cloudflare.com/fundamentals/manage-members/roles/
[cf-obs]: https://developers.cloudflare.com/workers/observability/
[cf-metrics]: https://developers.cloudflare.com/workers/observability/metrics-and-analytics/
[cf-otel]: https://developers.cloudflare.com/observability/export/opentelemetry/
[cf-kv]: https://developers.cloudflare.com/kv/reference/kv-commands/
[cf-r2]: https://developers.cloudflare.com/r2/buckets/
[cf-d1]: https://developers.cloudflare.com/d1/
[cf-d1stats]: https://developers.cloudflare.com/d1/observability/metrics-analytics/
[cf-time]: https://developers.cloudflare.com/d1/reference/time-travel/
[cf-replica]: https://developers.cloudflare.com/d1/best-practices/read-replication/
[cf-queue]: https://developers.cloudflare.com/queues/configuration/configure-queues/
[cf-qmsg]: https://developers.cloudflare.com/queues/examples/list-messages-from-dash/
[cf-do]: https://developers.cloudflare.com/durable-objects/
[cf-domigration]: https://developers.cloudflare.com/durable-objects/reference/durable-objects-migrations/
[cf-wf]: https://developers.cloudflare.com/workflows/
[cf-wfobs]: https://developers.cloudflare.com/workflows/observability/
[cf-hd]: https://developers.cloudflare.com/hyperdrive/
[cf-hdstats]: https://developers.cloudflare.com/hyperdrive/observability/metrics/
[cf-vector]: https://developers.cloudflare.com/vectorize/
[cf-pages]: https://developers.cloudflare.com/pages/
[cf-cache]: https://developers.cloudflare.com/workers/runtime-apis/cache/
[cf-runtime]: https://developers.cloudflare.com/workers/runtime-apis/
[cf-node]: https://developers.cloudflare.com/workers/runtime-apis/nodejs/
[cf-python]: https://developers.cloudflare.com/workers/languages/python/
[cf-pricing]: https://developers.cloudflare.com/workers/platform/pricing/
