# Contract test matrix 首批验收

> 归档说明：作为当前执行参考，本文已由 [contract-test-matrix.md](../contract-test-matrix.md) 取代；保留首批验收历史。

> 本文保留该批历史验收。后续 6 项 Runtime 统计实现、当前源码与实测结果见 [Runtime 真实统计](../runtime-live-statistics.md)。

第三批新增 10 类 binding 与全部统计字段验证义务，见 [完整实测覆盖](contract-test-matrix-complete.md)。本页保留对应阶段的结果。

> 本文件保留首批历史结果。第二批已扩展至 binding 18/28、统计字段 38/200；
> 当前结果和边界见 [扩展验证记录](contract-test-matrix-expanded.md)。

验收日期：2026-12-06。范围按用户确认的“完成文档首批及当前修复”。设计依据为
[设计文档](contract-test-matrix-design.zh-CN.md)的“首批实施及验收”；复现命令见
[执行说明](../contract-test-matrix.md)。本文件替代早期试跑的累计结论。

## 首批结果

| 验收项                     | 结果与证据                                                                                                                                                                                                         |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 定义、生成、对账、覆盖检查 | Control 生成 2064 项：2035 结构行、24 HTTP 行、2 集成场景、3 统计场景。固定 Runtime checkout 上的 `pnpm check:contract-matrix` 通过，无 warning。新增 API、binding、字段不能进入存量基线逃过定义；基线只允许缩减。 |
| Queue 四入口               | binding、Git 部署、创建、PATCH 共用 delay 值域；整数、边界、缺失、null、类型和错误顺序已展开。生产 Git 解析器由实现与测试共同使用。HTTP 24/24，包括同名并发、列表唯一和独立 SQL 读回。                             |
| 形状复用                   | VECTORIZE 的 dimensions/metric、SERVICE 的 entrypoint/props 和无 binding 的 Team API 已纳入结构定义与回放；不据此声称完成这些 binding 的真实调用。                                                                 |
| Queue 真实调用             | `queues-basic` 与 `queues-binding-delay` 通过。绑定默认延迟、消息覆盖延迟和显式 0 通过实际投递时序验证；有稳定步骤 ID。                                                                                            |
| 派生快照 A                 | Control 嵌套对象、数组、联合分支、record 等派生结构行全部回放；Runtime 189 项计划的生成及覆盖检查通过。现有 Parser 派生义务无 deferred 项。                                                                        |
| 双向回放 D                 | 3 组 fixture 比较，18 个 Control 版本组合、9 个 Runtime 版本组合和 2 个报文字节负控通过；absent=0、failures=0。版本化源码归档隔离运行。                                                                            |
| 执行证明 J                 | 本轮 Control 脚本 193/193、Runtime conformance 单测 60/60，无 skip。计数器实际运行 13 个 matrix 单测、10 个 Console 用例、9 个 sensitivity 控制，均达到下限；78 个条件门禁均有登记。                               |
| 失败敏感性                 | 缺定义、生产 PATCH 上限改为 86399、成功却漏写 SQL、必测项 skip、删除必要值对均能检出。PATCH 负控同时运行真实 Zod schema 和生成的 `queue.patch.deliveryDelaySeconds.max` 行，不能只靠源码字符串命中。               |
| R2 与专用 Worker 用量      | 两个真实 workerd 集成场景通过：R2 PUT/GET/DELETE、双桶隔离、新鲜统计；Worker 专属请求、字节、CPU 和 team/cell 对账。夹具清理 2/2 成功。                                                                            |
| 统计基础场景               | D1、Queue、Worker 的 3 个真实场景通过，41 条断言通过，夹具清理 3/3 成功。字段的 event 证据与 observation/shape 证据分别记录。                                                                                      |
| 基础 binding 使用          | 本轮 conformance 10/10、74 个步骤通过，包含 ASSETS、Cache、D1、DO、KV、Queues、R2、Rate Limit、vars。另有 JSON/版本元数据、Browser Run、Hyperdrive 三个 smoke lane 通过；Browser 另连续重复两轮通过。              |
| PR 接入                    | 首批 matrix、J、D、漏写负控以 advisory 方式运行，失败保留报告。历史回放 checkout 拉取完整历史；未声称 GitHub 托管的 CI 已实际运行或外部 branch protection 已配置。                                                 |

真实覆盖分母报告：`contract/reports/acceptance-denominators.json`。
在下述历史目标与补丁下，**支持的 binding 中基础调用通过 12/28，公开指标中真实事件到查询通过 22/200（11%）**，证据校验错误为 0。
前一个数字表示至少一个基础 smoke 通过，不表示该 binding 的每个行为均已覆盖。
尚余 177 个指标存量缺口、1 个明确 Runtime 缺口；`queue.delivered` 的固定 null 不计为真实事件证据。
历史较大分子混入 observation 或旧目标结果，本次已剔除。

## 历史回归锚点

五项均先确认当前基线通过，再在临时副本植入历史错误，并要求对应测试因目标断言失败。
编译失败、零测试、进程启动失败或其他测试失败都不算检出。实测检出率 **5/5**；这不是全量 mutation score。

| 锚点                             | 检出 caseId                                                                 | 本地报告                                                  |
| -------------------------------- | --------------------------------------------------------------------------- | --------------------------------------------------------- |
| f3640222 管理输入无界            | `schema.opExpiresAt.maximum`                                                | Control `contract/reports/history-extra.json`             |
| 0b5532eb 超过 workerd 连接上限   | `snapshot-protocol.validate_table_driven.quota-conns-high`                  | Runtime `contract/reports/0b5532eb-mutation-control.json` |
| b2d6f146 新能力位被旧 Plane 拒绝 | `wire.ack.analyticsEngine`                                                  | Control `contract/reports/history-extra.json`             |
| e596992a 跨租户 vars             | `vrt-config.render.vars_are_tenant_scoped_cross_tenant_lookup_fails`        | Runtime `contract/reports/e596992a-mutation-control.json` |
| e734ccbe 丢失 binding 投影       | `vrt-local.local_ops.pack_wrangler_hyperdrive_and_ratelimits_into_bindings` | Control `contract/reports/history-extra.json`             |

R2 的漏写、漏采、错桶负控使用共享 freshness/isolation checker 注入错误观测；它们与真实业务场景分开，不宣称已修改部署中的计量实现。

## 历史修复及目标来源

Control 工作树：`wt-contract-test-matrix`，基线 `c0fe8a70`。
Runtime 工作树：`wt-runtime-test-matrix`，基线 `db73cc77`。
两者均为已有任务工作树，没有创建额外分支、提交或推送。

历史真实 Compose SUT 当时从固定 Runtime `e2a856a4d93e7b423612cb7af9584f0ef20b9ebb` 构建，并显式应用
现已退役的 render-input isolation 补丁，SHA-256 为
`3e530c0ee3652684aee0bdfeb9eb6467ce9a4be36a4cc1fb65bc3693a262c935`。
因此该批真实测试结论属于“当时的固定版本加声明补丁”，不能当作原始固定版本或当前 pinned revision 的通过证明。
该小节只解释历史证据来源，不是当前复现步骤。当前验证必须使用 `OPENFLARE_CONTRACT_REV` 本身，
不得应用本地 Runtime 补丁；未修改固定 revision 的报告应将 `runtimeSourcePatchSha256` 记录为 null。
当时的报告记录镜像 ID、SUT revision、补丁哈希及 harness digest；验收会拒绝不同目标、过期源码和旧通过覆盖新失败的证据。

| 修复                         | 原因与验证                                                                                                                                                                                                             |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Render inputs 顺序及租户隔离 | Controller 先刷新输入再收敛；host 按租户计算 vars/secrets 指纹，避免其他团队变更引发无关 Worker 重建。render_inputs 6/6，host lib 454/454；移除租户过滤的负控失败，恢复后通过。干净 SUT 的 Browser 和 usage 重跑通过。 |
| PostgreSQL TLS               | Runtime 旧任务基线补齐 sslmode/sslrootcert 及真实 TLS 传输，保留证书校验。真实 PostgreSQL TLS 2/2、pgwire 28/28、provider 173/173、controller 237/237；Hyperdrive smoke 包含错误 CA、主机名及密码负控。                |
| Unix socket 正常路径         | 用 Tokio 测试运行时和短临时目录修正验证夹具；4/4，包含原先 ignored 的正常路径。                                                                                                                                        |
| Backup 路径逃逸              | 生产路径拒绝 symlink 逃逸；backup 回归 11/11。                                                                                                                                                                         |
| 证据与夹具生命周期           | 统计、集成和 binding 报告核对当前源码哈希；只清理本轮成功创建的团队。外部团队行会阻止删除，清理失败导致非零退出。相关证据/清理单测通过。                                                                               |
| CI 计数与历史源码            | 固定 TAP reporter 并解析机器可读计数；跨仓历史回放拉全历史；修正旧 nightly 调用不含新脚本的 pinned checkout 问题。                                                                                                     |

本轮 `pnpm lint`、typecheck、format、OpenAPI、配置清单、两仓 `git diff --check` 均通过。
此前真实 TLS/provider/controller 等验证的完整日志在 `/tmp/openflare-matrix-*`；本轮报告均在各仓忽略的 reports/results 目录，不包含凭证。

## 明确保留的待定项

- Queue owner 尚未裁定 PATCH 是否支持清回 null、CLI 是否应拒绝非法值、队列行延迟是否应隐式进入 binding。保留现状测试与 pending 状态，未代替产品负责人修改语义。
- 首批验收不要求把 28 个 binding、200 个指标全部迁移；未测项保留分母和缺口，不能按结构检查或替身测试转为通过。
- B/E–I/K 的已有部分试点（参考实现差分、状态模型、安全、迁移、配置/安装、mutation）作为后续工作保留。全量 Stryker/cargo-mutants、136 条安全路由逐条执行、完整故障恢复与跨版本发布门禁未完成，不纳入本次完成声明。
- 真实 Cloudflare 凭证缺失；本轮证据是本地真实 workerd 与依赖，不代表 Cloudflare 全目标兼容。KV 参考错误 envelope 等差异仍需后续裁定。
- Browser 平台管理的 `sys-` Worker 不允许经普通 DELETE API 删除，binding/conformance 使用专用可销毁 Compose 项目。项目级 teardown 承担最终清理，不能对生产项目运行。

## 清理结果

本轮 `openflare-matrix-clean` 和早期试跑的 `openflare-matrix` 两个专用
Compose 项目均已完成 `down --volumes --remove-orphans`，退出码为 0。
独立 HTTP 验证用的临时 PostgreSQL 容器也已删除。此前旧 host 的退出问题已解除，
没有重启 Docker 或操作其他项目。报告已在删除数据卷前写入工作树。
