# Contract matrix 第三批：剩余 binding 与公开统计字段

> 归档说明：作为当前执行参考，本文已由 [contract-test-matrix.md](../contract-test-matrix.md) 取代；保留第三批验收历史。

> 本文保留该批历史验收。后续 6 项 Runtime 统计实现、当前源码与实测结果见 [Runtime 真实统计](../runtime-live-statistics.md)。

本批目标是补齐第二批剩余 10 类 binding 的基础真实调用，并为全部 200 个公开统计字段建立可执行验证义务。
统计结果区分事件证据、元数据读回、Runtime 缺口及环境阻塞；固定 null 不会提升为事件覆盖。
最终结果以 `contract/reports/acceptance-denominators.json` 中通过目标身份与当前 harness 哈希校验的证据为准。

## 定义驱动执行

`contract/definitions/extended-binding-smokes.v1.json` 中的 `recipe` 声明资源创建、部署源码、绑定形状、
请求、发布、读回与预期。执行器 `scripts/lib/live-recipes.mjs` 解释这些步骤，不要求每新增一个 binding 再复制一份 runner。
新增 binding 记录仍通过生产 `bindingRecordSchema` 验证；字段未知、引用未解析、步骤重复、未知操作、
空断言和轮询写操作都必须失败。数组字段必须存在真实行，空 `series` 或 `instances` 不能通过逐字段验证。

| Binding          | 基础使用与边缘验证                                                                                |
| ---------------- | ------------------------------------------------------------------------------------------------- |
| WebSockets       | HTTP 426；真实升级；ASCII、中文和空消息逐条回显；1000 正常关闭                                    |
| Workflows        | 声明 WorkflowEntrypoint；创建固定实例；持久步骤完成并读回输出 42                                  |
| PG               | 实际 PostgreSQL 参数化查询；事务提交写入；事务内和提交后的独立读回；不支持的 prepare 拒绝         |
| Flagship         | boolean getter、缺失默认值、类型不匹配；更新配置后不重部署即可读回新值                            |
| Images           | 已知 2×1 PNG 的 info；WASM 转换为 4×2 PNG；独立读取输出 IHDR；非法输入拒绝                        |
| Send Email       | 受限收件人拒绝；真实 SMTP 交互；唯一主题对应一封收到的 MIME 消息及正文                            |
| K2               | 空 batch 拒绝；字符串和二进制写入；独立订阅消费，核对内容字节、顺序和 headers                     |
| Secrets Store    | 原生 get、只读表面、轮换无需重部署；管理列表不泄露值；引用中删除拒绝                              |
| Tail Workers     | 调用前 KV 无记录；生产者输出唯一 marker；消费者收到 tail 后写入 KV，再独立读回                    |
| Analytics Engine | Worker 写 datapoint；等待真实 Parquet flush/sync；通过 cell 的 DataFusion 查询核对 blob 和 double |

PG gateway、SMTP sink 与 K2 独立消费读回位于显式测试服务 `contract-upstream`。
PG 的 TCP 负控使用有效地址并尝试 PostgreSQL SSLRequest 的实际读写；原生 socket 的 `opened` 可能先于 I/O 失败解析，不能将其当成可用的 PG wire 会话。
PG 使用独立的 `contract-pg` PostgreSQL 实例，不访问 Plane 数据库；邮件只发送到本地 SMTP sink。
PostgreSQL 与 Vectorize 的测试存储使用 tmpfs，本轮不据此声称重启持久性通过。

## 统计验证义务

`contract/metric-scenarios.v1.json` 是动作、字段断言和 proof 的唯一执行定义。
`contract/definitions/integrated-metrics.v1.json` 将场景纳入统一生成计划。
端点名称由 `scripts/lib/metric-endpoints.mjs` 映射，禁止通过不认识的端点或缺失字段提升覆盖。

在前批 D1、Queue、Worker 测量上补充：

- 成功/500/异常请求的全 cell 与目标 Worker 行对账、时延与 duration、CPU 读回；
- DO 的真实存储写入、实例与存储量采样、声明和 binding 归属；
- Workflow 的真实完成、WF_GET 操作账本、实例逻辑 ID、状态与采样；
- R2 实际写读后的新鲜扫描与 pending/stale/truncated/error 状态；
- Queue 重试耗尽后 dead-letter depth；
- KV 实际子请求在 cell/team 用量账本中的精确计费读回；
- 实际主机指标及由这些样本触发的告警；
- 在具备能力的 cell 上创建独立 Container，读取真实 cgroup memory series。

首次 counter 采样只建立基线。测量动作必须在声明的采样屏障后执行，不能把少采一次解释为容差。
图表的历史空档可为 null。`samples: observed` 只用于 series value，必须存在真实样本；全空序列、非数值和缺失值仍失败。
DO/Workflow 的说明文本只验证非空，实例 ID、归属、存储量、完成输出和采样时间另有业务断言，避免将说明措辞当成功能契约。
事件断言使用 `proof: event`；身份、来源、窗口和说明使用 `proof: observation`。
`covered-observation` 与 `covered-real` 分开计数；不使用 metadata 的通过数抬高事件覆盖率。

## 已发现的问题与修复

Images 原有 renderer 会生成 `sock-images-<workerId>`，host readiness 却只认识 ingress、queue、workflow 和 cron socket，
因此 Images 租户收到 `unexpected_socket` 并进入 circuit-open。
现在 launch spec 明确声明 Images endpoint，readiness 必须观察到并连接该 endpoint；未声明、缺失、地址不匹配仍失败。
4 条独立就绪测试分别验证上述情况。没有把任意 `sock-images-*` 加入忽略列表。

Flagship 的固定 workerd 公开类型使用 `getBooleanValue`/`getStringValue` 等方法，旧 Runtime 文档示例省略了 `Value`。
测试与文档已按公开类型修正；不因错误示例另造一套 API。

Tail 投递实现已在 Runtime 中，但 ACK 漏报 `tailConsumers`，Control 因缺少能力位拒绝合法部署。
新增可选 bool 字段，false 时不序列化，新 controller 报告 true；7 个定义样本覆盖缺失、true/false 和错误类型，
Rust 测试直接读取定义执行，旧 wire fixtures 保持兼容。

AE 冷启动时，controller 通过只读 mount 打开尚不存在的 FS object-store root，初始化报 EROFS 后永久禁用 AE_QUERY。
现在 cell-init 在 reader 启动前创建并设置私有目录的 owner/mode；controller 仍使用只读 mount。
验证需要清空本项目 volumes 后启动，再完成真实 Parquet 查询，不能靠重启复用已存在的目录通过。

Provider 子请求计费原先只记录本地 counter，controller 用量采集只抓 host，导致 cell/team 账本缺失子请求。
新增 `meter_sources`，将 provider loopback metrics 独立纳入采集；它们不进入 pod 路由或日志投递。
配置拒绝重复 ID、重复标准化地址、非 loopback、非 HTTP、凭据和非 origin URL，避免重复计费和错误信任边界。
9 个定义样本经实际 Rust 构造器验证；真实 KV 场景从一次 get 的账本基线到 put/get 后增量 2，分别核对 cell/team 的数值类型。
该配置需要支持 `meter_sources` 的新 controller，旧版 `deny_unknown_fields` 会明确拒绝。
基础安装模板提供注释示例，测试 overlay 通过私有配置副本显式启用；已发布旧镜像的安装不会被自动切换为新配置。
新 controller 与启用配置应配套发布，本地实测使用实际 provider counter，没有代理或注入计数。

首次实测还检出了夹具假设错误：Images 默认 `scale-down` 不放大小图，SMTP 用 base64 MIME 发送，
RPC stub 的未知方法也会呈现为函数。现同时验证默认不放大与显式 cover 放大，独立解码 SMTP 正文，
并实际调用 Secrets Store 的 put/delete 验证拒绝且值未改变。

本批历史本地 SUT 曾在旧 Runtime 基线 `e2a856a4d93e7b423612cb7af9584f0ef20b9ebb` 上应用
`complete-binding-matrix.patch`。该补丁包含前批 render-input 隔离、本批 Images readiness、Tail 能力声明与
provider 用量采集修复；这些 Runtime 修复均已包含在当前 `OPENFLARE_CONTRACT_REV` 中，本地补丁已退役。
当前复现必须直接使用固定 revision，不得再应用补丁；报告的 `runtimeSourcePatchSha256` 应为 null。
AE bootstrap 修复位于 Control 的 Compose 与 init-cell 脚本，也纳入 harness 哈希。

## 真实缺口与执行条件

目前源码明确没有提供以下实时数据，返回 null 的实测只能验证诚实缺失：

- Queue `delivered`：dispatcher 计数尚未按资源进入公开采样；
- DO `activeInstances`：缺少 engine liveness 索引；
- Workflow `runningInstances`、`waitingInstances`、`completedInstances`、`erroredInstances`：缺少 engine 状态索引。

Container 统计场景需要 cell 宣告 `standaloneContainers`，并提供 `CONTRACT_CONTAINER_IMAGE`（按 digest 固定、监听 80 端口的 HTTP 镜像）。
本地 Docker 没有注册 gVisor `runsc`，因此该场景在本地仍应报告 blocked，严格 runner 返回非零；
这 7 个字段不会因为空数组、伪造 report 或替换 runtime 而通过。
前置条件证据见 `contract/reports/container-runtime-prerequisite.json`。

发布矩阵新增专用 `e2e-container-metrics` lane（#1706）：注册 gVisor `runsc`、启用 containers 与
standalone overlays，并以 digest 固定的 nginx 作为 `CONTRACT_CONTAINER_IMAGE`，严格运行完整统计矩阵
（不使用允许 Container 阻塞的本地 gate）。该 lane 首次通过时 16/16 场景通过，Container 场景从真实
cgroup 样本（容器 agent 用量文件 → cell report → plane 入库 → 端点读回）得到实例与
`memory_bytes` 序列；据此对账后 7 个 Container 字段与 usage series 的 `points[].subrequests`
字段不再是 `legacy-gap`。本地无 gVisor 时仍按上述 blocked 口径报告，不计为通过。

测试 overlay 中将磁盘告警阈值降低到 0.1%、持续时间 1 分钟，只作用于专用 Compose 项目；
告警仍由真实主机样本和正常维护器生成，不直接写告警表。
本地验证继续明确保留该阻塞；发布证据由专用 lane 提供。

涉及 Workflow、Tail 等资源依赖的 recipe 使用整项目 teardown；中断或失败后同样需要清理项目和 volumes。
复用 stack 时按 family 顺序运行，避免删除排空和后续业务断言争用发布窗口。

## 本地复现

使用 `OPENFLARE_CONTRACT_REV` 的 Runtime checkout，并核对 `git rev-parse HEAD` 与该文件一致；
不要应用任何本地 Runtime 补丁。启用 source-build 与 `.github/docker-compose.contract-matrix.yml` overlay，
构建并启动真实服务。数据库、Vectorize 和 SMTP sink 均为专用测试资源；不要对生产项目执行 teardown。

设置 `PLANE_ADMIN_TOKEN`、Plane/ingress 地址和目标 cell。不要设置 `OPENFLARE_RUNTIME_PATCH_SHA256`；
针对未修改固定 revision 的报告应将该字段记录为 null。然后运行：

```sh
pnpm test:contract-bindings
pnpm test:contract-metrics
node scripts/contract-matrix-integrated.mjs --require
```

每个测试 family 之间清理同一专用 Compose 项目的 volumes，再启动，避免前一组的计数或发布排空影响下一组。
`--wait` 的显式服务列表应只含常驻服务；初始化服务通过 `service_completed_successfully` 依赖确认，
不能把成功退出的 one-shot 当成常驻服务失败。`silo-init` 还必须显式启动并检查退出码 0，
否则租户 R2 凭据没有创建，常驻服务虽健康，R2 操作仍会报 InvalidAccessKeyId。
Container 前置条件不足时，metrics 严格退出码仍为 1。
CI 配置已更新，但本报告的通过证据来自本地实际执行，未声明 hosted CI 已运行。

## 本轮已验证的统计结果

正式报告 `contract/reports/metrics-report.json`：12 个场景，11 通过、0 失败、1 Container 前置条件阻塞；
223 条字段断言通过，harness 在执行过程中未变化。普通夹具的 4 组清理均通过，recipe 资源由专用项目 teardown 清理。

200 个登记字段按实际证据去重：86 个事件对账、101 个元数据/结构读回、6 个 Runtime 固定 null 缺口、7 个 Container 环境阻塞。
前两类合计 187 个，不能将 6 个诚实 null 提升为功能事件覆盖，也不能用空序列替代 7 个阻塞字段的验证。
KV 账本分别验证 cell 的 number 与 team 的 decimal string，从 get 基线 1 到 put/get 后 3；增量必须恰好为 2。

本轮 Rust wire/config 测试 9/9、meter 增量/重试/重置测试 7/7、Images readiness 独立测试 4/4；
脚本测试 213/213、生产 binding schema 测试 13/13、结构回放 2035/2035、敏感性负控 9/9。
Runtime 定义计划为 205 条，Control 定义计划为 2088 条。编译通过本身不计入真实 binding 或事件对账分子。

## 试跑与正式证据的边界

试跑检出的夹具预期错误和生产问题均保留失败记录。一次 binding 试跑期间本地 Docker daemon 不可用，
该报告另存为 `third-bindings-daemon-interruption.json`；它不能替代完整通过，也未计入最终分子。
恢复 daemon 后清理了本任务的 Cargo 编译缓存，重新创建专用项目及 volumes。磁盘空间不足曾被观察到，
但没有将其断言为 daemon 中断原因。测试没有执行全局 Docker prune/reset，也没有操作其他项目的资源。

`third-metrics-trial.json`、早期 binding trial 和旧补丁上的通过仅用于诊断。
正式证据必须同时匹配 Runtime base revision、完整补丁 SHA-256、harness 内容哈希，且没有执行中修改；
同一目标的后一次失败不能被旧通过覆盖。最终验收报告由这些条件重新计算。

构建输入审计另见 `third-source-build-audit.json`：功能补丁之外的两份 tracked 文件差异，
均逐字验证为当前 rustfmt 对 pinned 原文的输出，未混入其他功能修改；实际 image digest 在每份正式实测报告中保留。
补丁 SHA 标识功能修改，不能把它表述为整个工作目录或编译产物的字节哈希。

集成复测保留了 `third-integrated-bootstrap-trial.json` 与 `third-r2-prerequisite-trial.json`。
该轮请求账本已通过，R2 失败来自测试 reset 漏跑 silo-init；已修复本地和 CI 的启动顺序。
正 CPU 校验还改为读取定义中的每请求 25ms 工作量、等待 CPU 账本基线后再发业务请求，避免短响应的零 CPU 增量使夹具不确定。
7 次业务请求现同时要求 cell/team 增量恰好为 7；CPU 正值断言仍然保留。

## 本轮已验证的 binding 与集成结果

`contract/reports/binding-smoke-matrix.json`：18/18 lane 通过，含本批新增的 10 类；harness 未发生执行中变化。
7 组普通夹具清理通过，其余（含 Browser、Workflow、Tail）由专用项目 teardown 清理。
AE 冷启动之后实际查询 Parquet，读到 `blob1=matrix-blob`、`double1=42`；不以 SELECT 常量替代写入查询验证。

`contract/reports/integrated-report.json`：R2 隔离扫描/管理账本与 Worker 请求用量两组均通过，2 组夹具清理通过。
业务请求数按定义执行 7 次，cell/team 账本增量均恰好为 7；CPU 基线为 0，业务执行后读到 350ms。
该结果来自带明确工作量与采样基线的夹具，没有把零计数放宽成正值通过。

## 最终验收

`contract/reports/acceptance-denominators.json` 校验通过，`evidenceErrors=[]`：

| 项目                        | 正式结果                                                     |
| --------------------------- | ------------------------------------------------------------ |
| 支持的 binding 基础真实调用 | 28/28                                                        |
| 定义驱动 binding smoke      | 18/18 lane，含新增 10 类                                     |
| Conformance                 | 19/19 场景、115/115 步骤，无失败或跳过                       |
| R2 与请求用量集成           | 2/2                                                          |
| 统计场景                    | 11 通过、0 失败、1 Container 环境阻塞                        |
| 200 个登记统计字段          | 86 事件对账、101 元数据读回、6 Runtime null 缺口、7 环境阻塞 |
| 错误 Runtime 目标负控       | CLI 退出 1，拒绝过期证据                                     |

Runtime 目标为 `e2a856a4d93e7b423612cb7af9584f0ef20b9ebb`，功能补丁 SHA-256 为
`7fb977aeb38def8af9ed0191748a7a1e24287d244270e9ee650be351f19837bb`。
实际 host/controller/provider/Plane image digest 随正式报告记录，未以 harness worktree HEAD 代替实际 SUT revision。
Conformance 的本轮完整副本为 `contract/reports/third-conformance.json`。

`third-stale-evidence-control.json` 是故意指定错误目标生成的失败负控，不是正常验收结果。
`third-environment-cleanup.json` 确认专用项目已无容器、volumes 或网络。
另仅按两个已确认属于本任务的精确 cache ID 回收编译缓存；未执行全局 prune 或 reset。
