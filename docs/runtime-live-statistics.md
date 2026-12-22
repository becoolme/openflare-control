# Runtime 真实实例与投递统计

本轮替换 6 个固定 null：Queue `delivered`，DO `activeInstances`，以及 Workflow 的
`runningInstances`、`waitingInstances`、`completedInstances`、`erroredInstances`。
Container 的 7 个字段当时仍保留 gVisor/standaloneContainers 环境阻塞，不改用 runc 或空数据通过；
该阻塞已由 #1706 专用 lane 在发布矩阵中实测关闭，见文末。

API、binding、Runtime 协议、统计与测试的统一引用入口见 [统一资源目录](resource-catalog.md)。

## 定义与事实来源

| 字段                        | 唯一事实来源                         | 口径                                                           |
| --------------------------- | ------------------------------------ | -------------------------------------------------------------- |
| Queue delivered             | Queue SQLite `_of_q_meta.delivered`  | 被渠道成功接受的 ACK 数；与消息删除同事务提交                  |
| DO activeInstances          | 当前服务 workerd 的 `/proc/<pid>/fd` | 打开实例主 SQLite 存储的去重实例数，包含空闲但存储仍打开的实例 |
| Workflow runningInstances   | 引擎 `_cf_KV.ENGINE_STATUS`          | 状态 1（running）                                              |
| Workflow waitingInstances   | 同上                                 | 状态 7（waiting）                                              |
| Workflow completedInstances | 同上                                 | 状态 5（complete）                                             |
| Workflow erroredInstances   | 同上                                 | 状态 3（errored）                                              |

DO 的口径是存储活跃实例，不是正在执行的请求数，也不是 V8 堆中 JS 对象数。
只统计当前服务代进程、目标 worker/class 目录中的主 `.sqlite` 文件，重复 FD、WAL/SHM、其他类及旧代均不计。
持久文件保留而服务代替换后读数可降为 0，再次调用会重新增加。进程更换、procfs 不可读、非 Linux 或扫描超限时保持未知，不能填 0。

Workflow 使用只读 SQLite 事务读取同一快照中的实例存在标记和状态，包含已提交 WAL；不调用实例 RPC，不唤醒或恢复 Workflow。
无 `INSTANCE_METADATA` 的删除残留/未初始化文件不计实例。queued、paused、terminated、waitingForPause 不混入上述四桶。
当前固定 workerd 的数值状态为 V8 ValueSerializer wire version 15；不支持的编码、版本或非法值明确失败，不能当成 queued/0。

Queue 的重试、DLQ、拒绝的旧租约与重复 ACK 不增加 delivered；HTTP 消费者也按实际删除行数统计，并沿用其 receipt 接受语义。
计数存于 Queue 数据库，进程重启不清零。旧队列从升级后首次成功 ACK 开始累计，无法从已删除消息倒推历史；新队列从创建开始累计。
ACK 持久化失败时，消息与计数一并恢复；溢出/坏计数拒绝结算，避免只删消息不记数。

## 边界与升级

新 report 字段为可选，Control 继续接受旧 Runtime 报告并对缺失事实返回 null。
部署顺序是先升级 Control 的消费者 schema，再升级 Runtime；不能向旧版 strict schema 直接发送新字段。
实例列表的传输预算与实例总数分开：裁剪列表保留已采集总数和统计值，设置 truncated；原始扫描不完整时不声称完整状态计数。

## 定义驱动测试

Runtime 定义为 `contract/definitions/runtime-live-metrics.v1.json`，测试直接读取状态编码与 Queue 序列，覆盖
全部引擎状态、编码漂移、重复/部分/过期 ACK、重试、DLQ 和重开数据库。另有真实 WAL、持久化失败与 Linux FD 生命周期测试。

Control 的 `contract/metric-scenarios.v1.json` 新增三个实测场景：

- DO：两个实例活跃 → 替换服务代但保留存储 → 只重开一个实例，并核对持久值。
- Workflow：四种状态均为正数 → terminate/sendEvent 后发生计数变化 → 替换服务代后保持持久状态。
- Queue：成功、重试和毒消息共同投递，仅三个 ACK 计入；重启 of-sql 后计数仍为 3。

重启只允许定义中的 of-sql，且要求显式 `CONTRACT_MATRIX_COMPOSE_PROJECT` 指定专用项目。
运行结果保留实际读数；最终分子只接受匹配源版本、镜像和 harness 哈希的完整报告。

## 实测检出与修复

首轮实测保留为 `contract/reports/six-first-trial-metrics.json`，不计最终验收：

- DO 短调用后实例存储会关闭，可能错过采样窗口。生命周期 fixture 改为维持 30 秒真实后台只读 SQL 活动，仍要求活跃数 2 → 0 → 1；持久值断言不变。
- vendored Workflow 引擎此前从未写入 waiting 状态，挂起的 waitForEvent 被记作 running。OF fork 在 sleep、重试等待、事件等待期间提交 waiting，并通过执行 step 的信号处理并行；恢复后提交 running。事务检查保护 paused、waitingForPause 和终态，附带 7 组定义序列回归测试。
- of-sql 重启后的 compose up 可能重配网络。测试工具改为重启目标服务并检查原容器健康，不再重建服务或网络。

修复后的定向诊断为 3/3 场景、26/26 字段断言通过：DO 活跃数 2 → 0 → 1；
Workflow 四态各 1 → running/waiting 为 0、completed 为 2、errored 为 1，替换服务代后不变；
Queue delivered=3、deadLetterDepth=1、backlog=0，SQL 进程重启后不变。
该诊断报告明确标记 debugOnly、final=false，不作为最终覆盖分子。完整验收使用后续完整报告。

## 目标身份

当前集成 pin 已更新为 `d7dbbc9827ed39b43b1e19d301bd346d9dad9783`，合并了
Runtime 主干公网 TCP 能力与本分支统计实现。下述完整本地实测仍是原实现 pin 的历史证据，
不能作为新 pin 的新实测报告；新目标通过手动完整矩阵或发布 gate 重跑。

本地实测的 Runtime 实现提交为 `2659cb7af96e539805cae4d8427ba8addad276fe`，
Control 的 `OPENFLARE_CONTRACT_REV` 固定该提交，不叠加源码补丁。
Runtime PR 为 [openflare #319](https://github.com/becoolme/openflare/pull/319)。
该 PR 后续的 CI 编排与测试 fixture 修复不改变上述实现提交的生产代码；bundled-reference 校验由实际生成报告的任务严格执行。
报告记录 host、controller、provider、of-sql、Plane 五个镜像 ID。

## 完整统计实测结果

完整报告 `contract/reports/metrics-report.json`：final=true，harnessChangedDuringRun=false，
15 个场景中 14 通过、0 失败、1 个 Container 能力阻塞；249 个字段断言通过。
200 个登记字段经当前目标与 harness 校验后为 92 项真实事件对账、101 项读回、7 项 Container 环境阻塞，
不再保留 Runtime null 缺口。Container 仍需 gVisor/standaloneContainers 专用环境，未计为通过。

本轮镜像：

| 服务            | 镜像 ID                                                                   |
| --------------- | ------------------------------------------------------------------------- |
| cell-controller | `sha256:145e8b96111d5c9c4dfc2ea688c8a5802c57f35baa0a78ed33e7b86a0f51d498` |
| of-host         | `sha256:b3cfe7be32d3087a3ffdc147a88e7fb421f2c8ebdf861f3d6aeb9aad9addeeaf` |
| of-provider     | `sha256:5aacf02c72b3e9a0be4e6966b6af986f5de88ab0f680c093e03e11f0ed751c07` |
| of-sql          | `sha256:dd42f95e13b4ca46b9a029591bc5a8703867e1a3615477ff22d9284f14d524fa` |
| plane           | `sha256:834f1d2981cf63d513547dbd33a29a770023a226d55f1e329e3d41050d307e4c` |

其他完整回归分别记录在 `contract/reports/six-bindings.json`、
`contract/reports/integrated-report.json` 和 Runtime 的 `conformance/results/latest.json`。
最终覆盖对账由 `contract/reports/acceptance-denominators.json` 生成；未匹配目标身份或 harness 的旧报告不计通过。
完整回归的最终状态保留在 PR 描述与 CI artifacts，避免把历史报告作为新目标的结果。

[Runtime PR 检查](https://github.com/becoolme/openflare/pull/319/checks) ·
[Control PR 检查](https://github.com/becoolme/openflare-control/pull/337/checks)

重启、服务代替换后的断言还必须满足 `sampledAt > completedAtMs`。
报告同时保留 `sampledAt` 和 `requiredAfterMs`；旧采样、相同时间戳、缺失或无效时间戳均拒绝。

## Container 指标与 usage subrequests 的实测证据（#1706）

发布矩阵新增专用 `e2e-container-metrics` lane：注册 gVisor `runsc` 并启用 containers 与
standalone overlays，cell 宣告 `standaloneContainers`；以 digest 固定的 nginx 为
`CONTRACT_CONTAINER_IMAGE` 创建真实 standalone 容器。严格运行完整统计矩阵（不走允许
Container 前置阻塞的本地 gate）后，16/16 场景通过、260 个字段断言通过：Container 端点从
容器 agent 的用量文件经 cell report 入库后读回真实实例与 `memory_bytes` 序列（样本值为正），
usage series 的 `points[].subrequests` 则按场景内精确账本总数严格求和断言。
对账后，Container 的 7 个字段与 `points[].subrequests` 共 8 个字段由 `legacy-gap` 提升为
已覆盖，并由 `contract/metrics.v1.json` 的 `coveredBy` 指回各自场景。
本地 Docker 未注册 `runsc` 时仍按既有口径报告 blocked 并由本地 gate 明确保留，不计为通过；
上文“完整统计实测结果”中的历史数字仍对应其记录的旧目标，不回写。

## Per-worker CPU time and cold starts

usage series（`GET .../workers/{name}/usage/series`）会把 meter batch 中可选的
`cpuMs` 与 `coldStarts` 按分钟桶聚合。`cpuMs` 是该 Worker 的 CPU 时间（毫秒）；
`coldStarts` 统计没有热代可复用的 generation 启动次数。Plane schema 将两个字段
定义为可选的非负整数；桶内没有任何 entry 上报该字段时，`plane_meter_usage_rollups`
保持 `NULL`，序列点也返回 `null`，已上报的零仍为 `0`。同一桶累加后续 batch 时
只累加已上报值，不会把缺失测量变成零；按更大的 step 合并多个分钟桶时同样只累加已上报值，全部缺失仍返回 `null`。

契约场景 `metrics.worker.cpu-and-cold-starts` 部署一个消耗 CPU 的 Worker，等 usage
series 出现真实请求后读回这两个字段。当前固定的 Runtime 契约版本已在 meter batch 中按
Worker 上报冷启动（becoolme/openflare#1291），因此 `coldStarts` 以 `covered-observation`
登记，场景用 `someGte` 要求至少一个已上报的非 `null` 值。Runtime 仍未上报按 Worker 的
`cpuMs`（其 meter batch 文档明确省略该字段），所以 `cpuMs` 仍以 `runtime-gap` 登记，场景用
`gteOrNull` 接受 `null`，但字段缺失或非法值仍判失败。Runtime 的 CPU 测量落地并更新契约版本后，
`cpuMs` 也应改用 `someGte` 要求真实的正值。
