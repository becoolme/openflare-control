# Contract matrix 第二批扩展

> 归档说明：作为当前执行参考，本文已由 [contract-test-matrix.md](../contract-test-matrix.md) 取代；保留第二批扩展历史。

> 本文保留该批历史验收。后续 6 项 Runtime 统计实现、当前源码与实测结果见 [Runtime 真实统计](../runtime-live-statistics.md)。

第三批新增 10 类 binding 与全部统计字段验证义务，见 [完整实测覆盖](contract-test-matrix-complete.md)。本页保留对应阶段的结果。

本批在首批基础上增加真实调用、统计错误路径和已有 binding 的边缘行为。
通过数量只采纳同一 Runtime revision/声明补丁、当前 harness 哈希下的实际结果；
完整结果见 `contract/reports/acceptance-denominators.json`。

## Binding 定义与自动执行

`contract/definitions/extended-binding-smokes.v1.json` 声明场景、owner、basis、fixture、
API binding 模板与预期结果。默认 binding runner 从定义中选择新 lane；新增场景不是另写一份待办清单。
实际请求模板先通过生产 `bindingRecordSchema` 验证，避免进入真实部署后才发现字段形状错误。

| 场景          | 实际行为与断言                                                                                                |
| ------------- | ------------------------------------------------------------------------------------------------------------- |
| SERVICE       | 同团队部署 callee/caller；default fetch、named WorkerEntrypoint、嵌套 `ctx.props` 和 RPC `add(2,3)=5`         |
| Secrets       | 缺失 → 注入 → 轮换 → 删除；Worker 返回 SHA-256，测试进程独立计算预期；管理 API 仅返回 key，检查不含明文       |
| Unsafe Eval   | 先无 capability 验证缺失，再注入 binding；真实 `eval` 与 `newFunction` 均得到 42                              |
| Worker Loader | 先验证 binding 缺失，再通过原生 loader 动态加载固定模块，并调用其入口读取约定正文                             |
| Vectorize     | 隔离的 3 维 cosine index，写入两个向量；未知 ID 不返回数据，查询返回预置 `known` 且 score=1；随后删除测试向量 |

生产 schema 的负控覆盖 capability 不允许权限字段、Vectorize 缺失 indexName、维度超过上限，以及未创建资源却尝试解析模板。
不同 lane 使用不同团队。先收集所有业务断言，再统一删除本轮创建的资源，防止 Worker 排空阻塞下一条业务断言。
Browser 的平台管理 Worker 仍由专用 Compose 项目 teardown 清理。

## SERVICE 跨仓回归修复

真实 named/props 调用发现：Control 的数据库字段保存 JSON 文本，序列化函数却把文本原样放到 wire。
固定 Runtime 的 `ServiceBinding.props` 要求 JSON 对象，因此发布被 `payload-invalid` 拒绝。
现在只在数据库边界保留文本，wire 发送解析后的对象，最终 wire-shape backstop 同时校验对象类型及 16 KiB 上限。

验证包含生产 serializer、完整 desired builder、真实 Runtime 调用。
`contract/reports/service-props-sensitivity.json` 记录重新植入“wire 发送字符串”后，目标测试失败；
恢复精确源码后目标测试通过。没有放宽 Runtime 的协议校验。

## 统计错误路径

新增 `metrics.worker.errors-and-bytes`，继续由 `contract/metric-scenarios.v1.json` 声明动作与逐字段义务。
先声明并执行 3 次预热请求（成功、显式 500、异常各一次），等待 runtime 报告的
`lastEventAt` 晚于预热完成至少 1 秒，并确认目标 Worker 行和 meter 基线存在，再采集基线并发送：

- 5 个成功响应、3 个显式 HTTP 500、2 个未捕获异常；
- 每次请求体 `abc`，独立预期合计 10 次请求、30 个请求体字节；
- 客户端实际读取响应字节，与 Worker 指标、cell 中该 Worker 的行、usage 读数核对差值；
- 按固定 Runtime 的 ingress 分类，所有 5xx 归为 `worker_error`，因此 errors/serverErrors/exceptions 的预期均为 5。

固定 Runtime 的 `cell-controller/src/report.rs` 明确规定：新 counter series 的首次采样贡献为 0，
避免把进程已有的生命周期计数误当成窗口增量。因此先建立采样基线，测量段仍严格要求 10 次请求、
30 字节及 5 次错误的精确增量。

本场景不声称能区分显式 500 与异常的内部原因；只验证该版本公开的计数契约。
跨团队行不得代替目标 Worker。漏采、重复采样、错误归属、缺少字段、NaN 和字符串伪数字的负控由独立 delta checker 检出。
分子仍只提升有 `proof: event` 且当前实测断言通过的字段，不提升 source、note 等观察字段。

## Conformance 扩展

除首批基础行为外，扩展 Cron、KV list、D1 session/dump/raw、DO alarm、Queue batch/retry/DLQ、R2 multipart 和 assets routing。
Plane deploy adapter 显式映射 cron、retry delay、dead-letter queue，并拒绝未知 consumer 字段；保留团队内 queue display name，避免改变 Worker 看到的 `batch.queue`。

允许后来 APPLIED 的全量发布证明部署，但必须包含同一 workerId 与 versionId。
错误版本、其他团队、PARTIAL ACK 均不能作为成功证据。
D1 dump/raw 夹具的 SQL 语句补全分号，保留原有转义、重复列、空结果、导出恢复和 50 MB 上限断言。

## 本轮验证结果

| 项目                               | 首批           | 本轮           |
| ---------------------------------- | -------------- | -------------- |
| 至少一个基础使用场景通过的 binding | 12/28          | 18/28          |
| 公开统计字段的真实事件到查询证据   | 22/200（11%）  | 38/200（19%）  |
| Control binding smoke              | 3/3 lane       | 8/8 lane       |
| 真实统计场景                       | 3/3，41 条断言 | 4/4，59 条断言 |
| 真实 workerd conformance           | 10/10，74 步   | 19/19，115 步  |

本轮 conformance 结果由同目标、同源码哈希的主运行及 3 个重试场景合并；主运行曾有 3 项失败，
对应重试均通过。分母报告只使用各 case 的最新结果，后续失败不能被旧通过覆盖。
18/28 表示基础调用覆盖，不表示这些 binding 的全部行为已覆盖。

Control library 208/208、脚本单测 202/202、binding recipe 5/5、Runtime conformance 单测 61/61 通过；
Control 2035 条结构回放及 2070 项计划生成检查、Runtime 189 项计划检查、lint 和格式检查通过。
R2/usage 集成 2/2 复验通过，SERVICE 回归的植入负控成功检出。
本地 SUT 为固定 Runtime revision 加声明补丁、包含 SERVICE 修复的 Control 构建，
报告记录源码、补丁、harness 和镜像身份；不把工作区 HEAD 当作完整构建来源。

尚余 10 类 binding 缺少基础实际调用证据；统计仍有 161 个存量缺口及 1 个 Runtime 缺口，
`queue.delivered` 的固定 null 不计为事件证据。DO 重启、WebSocket 等行为及首批记录的 3 项 Queue 政策决策仍未完成。

## 执行与 CI

Vectorize 实测需在 all-in-one Compose 文件后追加 `.github/docker-compose.contract-matrix.yml`。
该显式测试 overlay 通过 `scripts/contract-provider-fixture.sh` 为真实 provider 追加 SMTP 夹具配置；
安装配置已含 `[vectorize]`（all-in-one 默认使用 provider 自身卷）时直接复用，否则在专用 64 MiB tmpfs
中配置 SQLite-vec 后端。临时配置位于该 tmpfs；生产默认配置不变，也不据此声称重启持久性通过。
夹具报告见 `contract/reports/vectorize-fixture.json`。

```sh
# 需显式配置 scratch Plane、ingress、token 与 cell。
E2E_PLANE_URL=http://127.0.0.1:18788 \
E2E_INGRESS_URL=http://127.0.0.1:18081 OF_CELL_ID=local \
node --env-file=.env scripts/e2e-binding-smoke-matrix.mjs

PLANE_URL=http://127.0.0.1:18788 \
OPENFLARE_INGRESS_URL=http://127.0.0.1:18081 OF_CELL_ID=local \
node --env-file=.env scripts/contract-matrix-metrics.mjs
```

快捷命令为 `pnpm test:contract-bindings` 和 `pnpm test:contract-metrics`。
`BINDING_SMOKE_LANES` 可选定义中的具体 lane；未注册的名字会失败。
真实测试按 family 顺序运行，避免旧 Worker 的批量排空占用发布窗口；不要在业务断言期间批量回收另一轮的工作负载。

Control all-in-one CI 增加三个非阻断步骤：binding、metric、R2/usage；无论结果如何上传报告并执行已有项目 teardown。
本地使用固定 Runtime 加首批声明补丁，CI 使用仓库固定 Runtime，结果分别标明来源；此处不宣称托管 CI 已运行成功。
