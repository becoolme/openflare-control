# OpenFlare 契约驱动测试矩阵设计

> 归档说明：作为当前执行参考，本设计提案已由 [contract-test-matrix.md](../contract-test-matrix.md) 取代；保留设计演变历史。

第三批实现与实测结果见 [完整 binding 与统计覆盖](contract-test-matrix-complete.md)。设计范围与执行证据分开记录。

状态：设计提案，2026-12-06（同日按评审意见修订，并按两仓修复历史补充覆盖分析与自动化机制）。适用范围为 openflare 与 openflare-control 对外或跨组件承诺的 binding、字段和 API，包括管理 HTTP 接口、部署配置与 Worker 可调用的方法。

**新增能力的第一个交付物是一份可枚举的行为定义。** 作者描述允许什么输入、在什么条件下执行、调用方应观察到什么。生成器据此产生带断言的测试计划，现有测试框架执行。评审时可以直接回答三个问题：这次增加了哪些承诺，哪些测试会因违反承诺而失败，哪些行为仍缺证据。

```mermaid
flowchart LR
  D[行为定义<br/>值域 / 字段 / 操作 / 场景] --> R[发现与对账<br/>路由、配置解析器、Worker 方法]
  R --> E[展开<br/>边界、负例、组合、序列]
  E --> P[plan.json<br/>caseId + 断言 + 依据]
  P --> X[分层执行<br/>Vitest / Plane HTTP / conformance]
  X --> V[结果与证据<br/>修订、seed、实际值]
  V --> G[覆盖报告与 CI 门禁]
```

## 术语

| 术语 | 含义 |
| --- | --- |
| 定义（契约） | 机器可读的行为声明，按值域、字段、操作、场景、关系分层，每项有稳定 ID |
| 入口 | 某个值进入或离开系统的具体位置：管理 API 请求体、binding 记录、git 部署配置、CLI 项目配置、响应字段、运行时 binding 属性等。同名字段在不同入口分别定义 |
| 测试义务 | 定义自动派生的“必须有证据”的检查项，例如“PATCH 拒绝 86401 且读回原值” |
| 必测规则 | 不允许在 PR 或发布时缺失证据的义务；其余义务可登记为基线缺口 |
| 目标 / 目标层 | 执行环境，如纯结构（Vitest）、真实 Plane 加隔离数据库、真实 workerd 加真实依赖 |
| 适配器 | 把定义中的 fixture、readBack、freshScan 等抽象动作解析为具体调用的代码 |
| 依据 | 期望的来源：已评审的产品承诺、版本固定的协议，或标为“现状”的兼容行为 |
| 分母 | 覆盖率计算中“应测”的数量，例如可行值对数、声明支持的 binding × 目标数 |

## 现有资产与设计取舍

| 已核对的入口 | 可以复用的部分 | 还需要补的定义 |
| --- | --- | --- |
| [bindingRecordSchema](openflare-control/apps/plane/src/admin/bindingSchema.ts) 和 [现有样例](openflare-control/apps/plane/src/bindingSchema.test.ts) | 按 type 区分形状，已有必填、默认值、严格对象和范围规则 | 哪些入口消费这个字段，值如何传递，拒绝后要观察什么 |
| [OpenAPI registry](openflare-control/apps/plane/src/openapi/registry.ts) 和 [管理 API 描述](openflare-control/docs/openapi.json) | 路径、方法、请求 schema 和部分响应模型。registry 复用了 handler 的 Zod 输入 | 通用 data 响应仍需细化，数据库状态、重试语义、错误顺序及跨字段 refine 需要显式建模 |
| [binding conformance](openflare/conformance/README.md) 和 [queues-basic](openflare/conformance/cases/queues/queues-basic/case.json) | 可部署的 Worker 探针、步骤、期望、证据、真实 workerd 和 skip 报告 | 步骤目前只有 name，需要稳定 ID 映射到具体断言；一个 binding 下的成功用例仅证明所执行的行为 |
| [facade 请求契约](openflare/contract/facade-requests.json) 与 [Control 固定的运行时修订](openflare-control/OPENFLARE_CONTRACT_REV) | 跨仓数据已有生成样本和版本锚点 | 关联同一行为在控制面和运行时的执行证据，报告实际使用的两个修订 |

以上为本地调研快照，openflare HEAD 为 db73cc77，openflare-control HEAD 为 c0fe8a70。建议各仓维护自己对外承诺的定义，跨仓通过版本化 ID 引用（机制见下节）。若复制整份 schema，修改一个上限就要同步两套类型；若只由 OpenAPI 枚举合法请求，又无法得出“重复创建后仍只有一个队列”。因此复用结构定义，额外声明可观察行为。新约束先进入契约评审，已有约束以当前版本建立基线。

### 跨仓引用（提议）

- 每个仓库在自己的 `contract/` 目录维护定义（openflare 已有该目录），ID 全局形如 `openflare:binding.queue`，跨仓引用时带主版本：`openflare:binding.queue@1`。
- 定义文件声明 `version`。放宽约束或新增可选字段只升次版本；收紧值域、改变缺失语义、删除字段升主版本，引用方必须显式改引用。
- 引用方以已固定的对方修订解析引用：Control 侧使用 `OPENFLARE_CONTRACT_REV` 指向的 openflare 修订。引用解析失败或主版本不匹配时编译失败。
- 计划与报告同时记录两侧修订；跨仓场景只有在“报告中的修订对”与被验收的修订对一致时才计入证据。

## 作者需要定义什么

| 对象 | 必填信息 | 自动产生的测试义务 |
| --- | --- | --- |
| Binding | 稳定 ID、判别值、配置 schema 引用、资源与能力前提、支持的入口及关联操作 | 合法最小配置、错误种类或资源、绑定解析、部署后调用已声明操作；有读写策略时覆盖授权与拒绝 |
| 字段 | 所属对象和路径、方向（输入/输出）、值域与单位、各入口的缺省/null 语义（见下节词汇）、可观察位置 | 值域边界、序列化往返、版本兼容、遗漏与清空的区别；响应字段检查存在性、类型和值，不向请求盲目注入 |
| 关系 | requires、互斥、判别联合，以及**优先级与继承**（多个来源决定同一生效值时的顺序与兜底） | 每条规则成立与单独违反的样本；优先级规则对每一层“有值/无值”各取一例，验证生效值 |
| API 操作 | HTTP 方法与路径或 Worker 方法、输入与输出、调用身份、前置状态、成功及失败结果、**错误判定顺序**、副作用、重试规则 | 正常调用、验证拒绝、授权拒绝、资源状态变化、多个错误同时出现时的结果；写入后从独立入口读回，失败后验证状态 |
| 场景 | 引用上述 ID，声明 fixture、操作序列、目标环境、观察点、时间限额、清理方式和依据 | 状态迁移、重要的多因素组合、曾经的回归、跨层协作和故障恢复 |

每条期望记录依据（`basis`）与负责人（`owner`）。依据取 `reviewed-promise`（已评审的产品承诺）、`pinned-protocol`（版本固定的协议）或 `status-quo`（现状兼容）。现状有争议时额外标 `status: pending`，由该接口维护者裁定；待定项生成的测试照常执行，但报告单列，不作为承诺对外引用。配置、管理端输入和 Worker 方法参数即使同名，也分别绑定各自入口。敏感字段声明允许观察的位置以及日志、列表等必须脱敏的位置。

### 缺失与 null 的语义词汇

`omit` 指删除属性，在线上 JSON 中与显式 `null` 可区分。每个输入入口对 `onOmit` 和 `onNull` 各取下表一个值；输出入口用同一词汇描述“存储为 null 时对外呈现什么”。

| 取值 | 含义 | 生成的断言 |
| --- | --- | --- |
| `absent` | 接受，结果中不出现该属性 | 解析结果或下游记录无该键 |
| `keep-null` | 接受，结果中保留显式 null | 解析结果该键为 null |
| `store-null` | 接受，持久化为 null | 独立读回为 null |
| `default(x)` | 接受，取默认值 x | 解析结果或读回为 x，且与显式传 x 的结果可区分时另行断言 |
| `reject` | 拒绝 | 返回契约指定的错误，状态不变 |

## 一个字段怎样生成各入口的测试

QUEUE 的 deliveryDelaySeconds 是一个整数秒数。调研发现它至少出现在七个入口，共享 0..86400 的区间，但对缺失值和非法值的约定不同：

| 入口 | 方向 | 缺失 / null 语义 | 非法值 | 位置 |
| --- | --- | --- | --- | --- |
| binding 记录 | 入 | 省略 → `absent`，null → `keep-null` | 拒绝 | [bindingSchema.ts](openflare-control/apps/plane/src/admin/bindingSchema.ts:33) |
| git 部署配置 `bindings.queue.<name>` | 入 | 省略与 null 都 → `absent`（null 折叠为省略） | 拒绝并指出字段路径 | [gitDeploymentResources.ts](openflare-control/apps/plane/src/admin/gitDeploymentResources.ts:469) |
| 队列创建 POST | 入 | 省略 → `store-null`，null → `reject` | 400 | [queues.ts](openflare-control/apps/plane/src/admin/services/queues.ts:19) |
| 队列更新 PATCH | 入 | 省略与 null 都 → `reject` | 400 | [queues.ts](openflare-control/apps/plane/src/admin/services/queues.ts:27) |
| CLI 项目配置（JSON 读取路径） | 入 | 省略与 null 都 → `absent` | 负数、小数、字符串被当成未设置**静默丢弃**；86401 透传后由 Control 拒绝。待定 | [plane.rs](openflare/vrt-local/src/plane.rs:1996) |
| services 投影中的建议 binding | 出 | 存储为 null → `absent` | — | [services/index.ts](openflare-control/apps/plane/src/admin/services/index.ts:127) |
| 运行时 binding 属性 | 出 | 未设置 → 无队列级默认延迟，线上不出现该键；旧 cell 以 `deny_unknown_fields` 拒绝该字段 | 超过 86400 拒绝 | [compute_desired.rs](openflare/snapshot-protocol/src/compute_desired.rs:855) |

git 部署自动创建的队列，其队列行的延迟固定为 null（[gitDeploymentResources.ts:334](openflare-control/apps/plane/src/admin/gitDeploymentResources.ts:334)）。CLI 的 TOML 类型路径（[worker_pkg.rs](openflare/vrt-local/src/worker_pkg.rs:411)）另行核对。这张表本身就是第 1 步“发现与校验”应产出的结果：入口不只来自 HTTP 路由，部署配置解析器与 CLI 配置同样要纳入清单。

下面是提议的机器可读写法节选，覆盖其中四个入口。source 指向评审时解析的 schema，domain 在新功能中可作为生产 schema 的输入；迁移已有 schema 时作为独立契约样本检查两端一致性。

```yaml
version: 1
domain:
  id: queue.delay-seconds
  type: integer
  unit: seconds
  min: 0
  max: 86400
  basis: {kind: pinned-protocol, ref: "openflare:snapshot-protocol#MAX_QUEUE_DELIVERY_DELAY_SECS"}
  owner: queues
binding:
  id: binding.queue
  discriminator: {type: QUEUE}
  source: admin/bindingSchema.ts#bindingRecordSchema
  fixture: queue-binding-with-valid-resource-id
fields:
  - id: binding.queue.deliveryDelaySeconds
    domain: queue.delay-seconds
    onOmit: absent
    onNull: keep-null
    basis: {kind: status-quo}
    owner: queues
  - id: git-deploy.queue.deliveryDelaySeconds
    domain: queue.delay-seconds
    onOmit: absent
    onNull: absent
    basis: {kind: status-quo}
    owner: git-deploy
  - id: queue.create.deliveryDelaySeconds
    domain: queue.delay-seconds
    onOmit: store-null
    onNull: reject
    basis: {kind: status-quo}
    owner: queues
  - id: queue.patch.deliveryDelaySeconds
    domain: queue.delay-seconds
    onOmit: reject
    onNull: reject          # 设置后无法清回 null，是否为承诺待定
    basis: {kind: status-quo}
    status: pending
    owner: queues
relations:
  - id: queue.delay.send-over-binding
    kind: precedence        # 高优先级在前；全部无值时取 fallback
    order: [queue.send.delaySeconds, binding.queue.deliveryDelaySeconds]
    fallback: 0
    note: 单条消息显式传 0 也优先
    basis: {kind: pinned-protocol, ref: "openflare:snapshot-protocol#QueueBinding.delivery_delay_seconds"}
    owner: queues
  - id: queue.delay.binding-vs-queue-row
    kind: precedence
    order: [binding.queue.deliveryDelaySeconds, queue.create.deliveryDelaySeconds]
    status: pending         # 未找到部署时把队列行的值合并进 binding 的代码
    owner: queues
operation:
  id: queue.patch
  method: PATCH
  path: /api/v1/cells/{cellId}/queues/{queueId}
  source: admin/services/queues.ts#patchQueueInput
  fixture: authorized-existing-queue-with-delay-17
  input: [queue.patch.deliveryDelaySeconds]
  errorOrder: [validate-body, resolve-resource]
  onValid: {status: 200, readBack: {delivery_delay_seconds: "$input.deliveryDelaySeconds"}}
  onInvalid: {status: 400, errorPath: deliveryDelaySeconds, readBack: {delivery_delay_seconds: 17}}
  onMissingResource: {status: 404}
  basis: {kind: status-quo}
  owner: queues
```

source 的基目录为 openflare-control/apps/plane/src。fixture 和 readBack 在适配器中注册，例中读回按 cell、team、queue ID 从列表定位唯一记录。生成器对未知引用报错。接受输入、HTTP 成功、值已持久化、运行时延迟生效是四种不同的断言。

| 生成输入或序列 | Binding 解析 | git 部署配置 | POST 创建（新名称） | PATCH 更新（原值 17） |
| --- | --- | --- | --- | --- |
| 省略字段 | 接受，属性缺失 | 接受，binding 无该属性 | 201，读回 null | 400，读回 17 |
| 显式 null | 接受并保留 null | 接受，binding 无该属性 | 400，无新增记录 | 400，读回 17 |
| 0、1、86399、86400（各一例） | 接受并保留输入值 | 接受，写入 binding | 201，读回输入值 | 200，读回输入值 |
| -1、86401、1.5、字符串 "0"（各一例） | 分别拒绝 | 拒绝，错误指出 `bindings.queue.<name>.deliveryDelaySeconds` | 400，无新增记录 | 400，读回 17 |
| 同一 team/cell/name 先以 17 创建，再以 5 创建 | — | — | 首次 201，再次 200，ID 相同、值仍为 17、列表只有一条 | — |
| 合法值，目标 ID 合法但资源不存在 | — | — | — | 404，列表未变化 |
| 非法值，目标 ID 合法但资源不存在 | — | — | — | 400（先校验请求体再查资源），列表未变化 |

前四行单独展开就是 40 个检查（10 种输入 × 4 个入口）。管理接口的解析器只报告第一个出错的路径（`Invalid request: deliveryDelaySeconds`），因此负例每次只改变一个字段，`errorPath` 断言才有意义。仅在结构层探测 86400 的上限；实际延迟交付另设短延迟探针，避免 CI 等待一天。创建、更新及重复创建的依据见[队列处理逻辑](openflare-control/apps/plane/src/admin/services/queues.ts)，验证错误映射见[管理接口解析器](openflare-control/apps/plane/src/admin/context.ts:182)。Worker send 的 delaySeconds 有独立的[运行时证据](openflare/conformance/cases/queues/queues-basic/case.json)，须另行证明 binding 配置到投递时间的传递，以及 `queue.delay.send-over-binding` 的优先级。

## 每个 binding 的最低实测要求

发布为支持的每个 binding 都须登记一个 `smoke` 场景：通过目标环境的正常入口创建资源、部署带绑定的 Worker、从 ingress 调用 Worker、观察业务结果，最后释放资源。每个新增的公开方法至少关联一个执行到该方法且检查返回值或副作用的步骤。新增影响运行时的字段还要给出一对可区分的输入，例如权限开启与关闭，或配置值与默认值；探针必须能观察到两次使用的差异。仅影响管理端的字段在管理入口读回即可。

作者提供最小 Worker 代码和 fixture；生成器按 binding 定义填充 manifest、资源 ID、输入、步骤和断言。同一探针可复用到多个目标。现有 conformance 探针在异常时返回 HTTP 200 和 `{error, name}`（如 [r2-basic](openflare/conformance/cases/r2/r2-basic/worker.js:99)），因此**生成器给每个 Worker 步骤默认加两条断言：状态码为 2xx，响应中不含 `error` 字段**；只有声明了预期错误的步骤才覆盖这条默认值。没有业务 expect 的步骤同样受默认断言约束，避免异常被后续步骤“替罪”。

下表是选择最小动作的模板，具体能力与返回值以各 binding 的版本契约为准。[Binding 文档](openflare/docs/bindings/README.md)

| Binding 或能力 | Worker 实际动作 | 业务断言 |
| --- | --- | --- |
| KV、R2、D1、DO | KV 写读删同一个 key；R2 上传后读回字节；D1 插入后按主键查询；DO 对同一对象发两次请求 | 值与输入一致，第二次请求看到第一次写入；不同命名空间或对象不串数据 |
| QUEUE、K2 | QUEUE 发送带唯一标记的消息并由消费者确认；K2 调用 send 写入一批记录 | QUEUE 在期限内观察到该标记并核对正文，按至少一次语义处理重复；K2 检查 commit 返回的 success，订阅读取仅在提供订阅 fixture 的目标验证 |
| SERVICE、PG、HYPERDRIVE | 部署带标记的目标 Worker 并经 SERVICE 调用；准备隔离数据库，通过绑定连接并执行只读查询 | 得到目标 Worker 或数据库预置的唯一值，错误目标不能产生相同结果 |
| VAR、SECRET、SECRETS_STORE、ASSETS | Worker 比对注入值或经绑定获取值；通过 ASSETS.fetch 读取确定内容 | 变量值或文件字节匹配；秘密只返回是否匹配，报告及日志检查使用专用测试标记 |
| VECTORIZE、FLAGSHIP、RATELIMIT | 查询预置向量、求值已知 flag、以独立 key 调用限制器 | 命中预置 ID、返回规则对应的值、检查 limit 结果；跨实例配额需独立场景 |
| BROWSER、IMAGES、SEND_EMAIL、AI | 渲染小页面、处理固定图像、向隔离收件端投递、在支持的推理目标上提交最小输入 | 校验截图格式与尺寸、图像输出规格、收到的消息标记、模型输出约定结构。外部目标用测试账户并设调用预算 |
| ANALYTICS_ENGINE、WORKER_LOADER、UNSAFE_EVAL | 写入带标记的数据点、加载固定模块并调用、执行固定纯表达式 | 在支持查询的目标读回数据点；模块和表达式分别返回约定值。仅支持写入的目标单列可观察的写入结果 |

运行环境按 `binding × target × capability` 登记。真实 workerd 加真实依赖的结果用于对应目标的发布验收。本地替身可以检查参数映射；多 Worker 部署、测试凭证或依赖服务尚缺时标记 blocked，保留 fixture 缺口与负责人。已有探针直接引用步骤，如 [R2 Worker](openflare/conformance/cases/r2/r2-basic/worker.js)；SERVICE、Hyperdrive 等当前 runner 的已知限制见[未验证行为](openflare/conformance/UNVERIFIED.md)。

## 统计也是契约：从实际动作验证数字

新增公开统计字段时，定义 `metricId`、类型（累计量、窗口增量、当前值或分布）、单位、事件来源、计入与排除条件、归属维度、时间窗口、聚合方式、读数入口、缺样语义和可见期限。关联至少一个能改变该值的真实动作；定义不会改变它的对照动作。一个使用场景可以引用多个 metricId；每个未声明资源级指标的 binding 仍需验证实际调用，报告只列该版本承诺的统计项。

| 统计对象 | 生成的动作与观测 |
| --- | --- |
| R2 对象数、字节数 | 在专用空桶写入已知字节，读取，再删除。每阶段等待晚于该阶段动作的扫描（见下文 freshScan）并核对 objects、sizeBytes。classAOps/classBOps 来自控制面操作账本，另用相应管理操作验证。 |
| Queue 积压 | 给独占队列发一条已知消息，暂缓消费者，等新样本中 backlog 为 1，再启用消费并确认，等 backlog 回到 0。另测首次采样前 backlog 为 null；delivered 按成功 ACK 计数，覆盖重复确认、重试、DLQ 与 SQL 进程重启后持久读回。 |
| D1 资源与查询 | 在独占数据库建一张表，比对新快照的 tableCount 增量；执行已知 SELECT 验证结果行和查询统计。先记录建表后的基线，按已执行语句与返回行数计算期望。管理迁移账本另行核对。 |
| Worker 请求、Team 月用量 | 预热专用 Worker，待预热批次入账；向它发送固定数量的请求，再从 cell usage 的 worker 项与 team usage 的同 cell/worker 项核对增量。用单独团队和 Worker 承载就绪检查及背景流量。团队月度计数按 UTC window_start 归属，按接口类型解码十进制字符串。 |
| CPU、延迟等环境相关读数 | 用隔离负载验证出现有效样本、单位及归属；聚合精度用可控时钟和已知数列验证。按定义分别覆盖无样本、真零、窗口边界、重复上报与旧样本迟到。 |

统计来源和接口字段已对照 [资源与 cell 统计](openflare-control/apps/plane/src/admin/stats.ts) 和 [Team 用量](openflare-control/apps/plane/src/admin/teamUsage.ts)。已有[统计 API 测试](openflare-control/apps/plane/src/stats.e2e.test.ts)可承接固定样本的聚合断言。真实动作场景则让运行时采集、上报、聚合并由管理 API 返回，能发现漏采和错误归属。

### 一条可生成的 R2 使用与统计测试

下面的计划节选复用 r2-basic 的 Worker 路由（`/delete` 从 JSON body 读取 `keys`，不读查询参数）。适配器将 `stats` 解析为 GET /api/v1/cells/{cellId}/r2/buckets/{bucketName}/stats，将 `freshScan` 解析为“晚于上一步动作完成的有界扫描”。两个桶均在本次运行中独占，均已就绪。Worker 步骤另带上节的默认断言。

```yaml
id: binding.r2.object-roundtrip-and-stats
target: integrated-plane-real-workerd
fixtures: [worker-with-bucket-A, empty-bucket-B]
metrics: [r2.objects, r2.sizeBytes]
steps:
  - freshScan: [A, B]
    expectEach: {objects: 0, sizeBytes: 0}
  - worker: {method: POST, path: "/put?key=sample", bodyUtf8: abc}
    expect: {meta.size: 3}
  - worker: {method: GET, path: "/get?key=sample"}
    expect: {hit: true, text: abc}
  - freshScan: [A, B]
    expectByBucket: {A: {objects: 1, sizeBytes: 3}, B: {objects: 0, sizeBytes: 0}}
  - worker: {method: POST, path: "/delete", json: {keys: [sample]}}
    expect: {ok: true}
  - worker: {method: GET, path: "/get?key=sample"}
    expect: {hit: false}
  - freshScan: [A, B]
    expectEach: {objects: 0, sizeBytes: 0}
```

freshScan 的判定规则：

- **新鲜度以动作时刻为准，而不是“时间戳推进”。** 适配器记录上一步业务动作完成的时刻 `t_action`（首个 freshScan 取场景开始时刻），只接受 `sampledAt ≥ t_action + skew` 的样本，`skew` 取目标环境声明的 cell 与 runner 时钟偏差上限。原因：服务端会把并发刷新合并到已在途的 `R2_STATS` 请求，并把扫描结果缓存 60 秒（[stats.ts:358-381](openflare-control/apps/plane/src/admin/stats.ts:358)），一个早于写入发起的扫描同样会让时间戳推进。
- **显式传 `waitMs`。** 刷新只在 `refresh=1` 且 `waitMs>0` 时发起，单次请求最多等待 15 秒。适配器以 `refresh=1&waitMs=15000` 发起，未满足新鲜度时继续轮询；轮询只重复读取，已有在途扫描时不重复发起刷新。
- **样本有效性。** 要求 stale=false、pending=false、truncated=false，且响应的 `error` 字段为 null。
- **超时与报告。** 超过目标环境声明的采集/刷新期限即失败，报告最后样本、`t_action`、资源 ID、动作结果和等待时长。

业务调用只执行一次；finally 清理两个桶及 Worker。将漏写、漏采和归到 B 桶分别作为验收负控，三个错误应在业务读回、A 桶统计、资源隔离断言中留下可定位的失败记录。

## 如何决定覆盖够不够

| 测试义务 | 展开规则 | 可观测结果 |
| --- | --- | --- |
| 类型与边界 | 数值取上下界、相邻内外值、非整数与错误类型；字符串取空、长度边缘、非法格式和 Unicode；数组取空、单项、上限及超限。明确计数单位 | 接受并保留值，或拒绝指定字段；默认值与显式 false、0、空串分别验证 |
| 字段关系 | 每条 requires、互斥、判别联合规则各取成立及单独违反的样本。例：消息 encoding=base64 与 contentType=bytes 配对，再改变其中一项 | 精确定位关系断言；另一条独立测试覆盖 base64 内容本身的格式 |
| 优先级与继承 | 对 precedence 的每一层取“有值 / 无值”，并包含高优先级显式取 0 或 false 的样本；全部无值时验证 fallback。例：单条消息 delaySeconds=0 而 binding 为 5 | 生效值来自声明的那一层；在能观察生效值的入口断言（运行时投递时间，或配置投影） |
| 错误顺序 | 对声明了 errorOrder 的操作，同时构造两类错误，例如非法请求体加不存在的资源 | 返回顺序中靠前那一类的错误，状态不变 |
| 身份与隔离 | 对有作用域的操作预置有权、缺 scope、其他团队、其他 cell；给两个资源设置可区分的值 | 成功方仅访问目标，拒绝方无受保护数据和写入；状态码取该操作契约 |
| 生命周期与恢复 | 按操作声明挑选创建、读取、更新、删除、再建、重复提交、并发、提交后超时重试、重启读回 | 明确 ID 是否复用、最终记录数、返回值、可见时间窗；并发允许结果列成集合 |
| 兼容与入口 | 历史 manifest 或持久化样本省略新字段；对承诺等价的入口输入同一意图；声明能力可用、缺失或版本不匹配（例如旧 cell 拒绝 deliveryDelaySeconds） | 旧数据可读、默认语义正确，或有契约指定的拒绝；绑定投影经真实消费者读取 |
| 故障与副作用 | 在契约标记的位置注入失败，如存储写入失败、下游超时、批量部分成功 | 校验原子性或逐项结果、重试后终态和重复副作用数量；超时保留最后一次观察 |

先保留所有强制边界、拒绝、状态序列和回归案例。对其余有限离散维度按**可行的两两组合**补齐；有明确三因素依赖时指定该组三元全覆盖，例如“消息内容格式 × encoding × contentType”。重要的单条场景可以直接固定输入与步骤。约束分两类：物理不可构造的组合从候选空间排除并记录原因；用户可以提交但业务应拒绝的组合进入负例。两两覆盖率的分母是至少能扩展成一个可行完整输入的值对数。组合模型与覆盖度量可参考 [NIST SP 800-142](https://csrc.nist.gov/pubs/sp/800/142/final) 和 [NIST IR 7878](https://csrc.nist.gov/pubs/ir/7878/final)。

## 用历史回归检验覆盖

为判断上面的机制够不够，逐条梳理了两仓至调研快照为止的修复提交：openflare-control 约 215 个，openflare 约 100 个（同一问题的多次提交合并计）。下表按缺陷成因归类，判断前文机制能否在合并前拦住，并给出补充机制（编号见下节）。

| 成因 | 规模 | 代表提交 | 前文机制 | 补充 |
| --- | --- | --- | --- | --- |
| 管理 API 值域、缺失语义、错误映射、作用域 | Control 约 93 个 API/线协议修复中的多数 | f3640222、59b14277、4a2f39a9 | **能**：边界、omit/null、错误顺序、身份隔离 | A |
| 契约本身与外部权威不一致：Control 或校验器的上限、格式与 workerd 硬限制或真实连接串不符 | 两仓各约 10 个 | 0b5532eb / 35ae0109（outboundConnections 上限）、c9e33017、99a4a7b0、7f40fafb、2ed0bd05 | **不能**：边界测试只证明实现符合契约，契约值错了照样全绿 | B |
| 与 Cloudflare 语义或配置解析不一致 | 运行时约 10 个 | 5df5ba11、08c6d36a、d4c1cbbf、44382346（conformance 自身期望写错） | **不能**：没有外部参照 | B |
| 配置项在管线中被丢弃或未翻译 | 运行时约 6 个 | e734ccbe、8b7a0c16、b43ecf3f、205c6b4d | **部分**：只有字段对运行时有可区分效果时，smoke 才能发现 | A、C |
| 跨仓线协议：新 cell 报文被旧 plane 严格 schema 拒绝、非有限数值上线、fixture 漂移 | Control 约 7 个，运行时约 18 个（含 14 个 fixture 漂移） | b2d6f146、14124ea2、d5ea5ff1、b94e38de | **部分**：跨仓引用只解析 ID，不回放真实报文 | D |
| 安全与隔离：跨租户数据、路径逃逸、秘密进入 argv/日志、CSRF | 两仓约 15 个 | e596992a、9d12aa32、476166dd、abafa323、3c52c269、7b73746c | **部分**：租户与作用域类可拦；路径逃逸和秘密泄漏不能 | E |
| 生命周期、并发、重启、休眠 | 运行时约 9 个，Control 若干 | 3870e4c7、b3e7a750、f8805719 | **部分**：只覆盖作者列出的序列，不探索交错和进程重启 | F |
| 时间、TTL、心跳 | Control 若干 | 8942b611 | **不能** | F |
| 数据库迁移与回填 | Control 约 4 个 | edd283ef、2cd729a1、08d93c91 | **不能**：兼容义务只覆盖“历史样本省略新字段” | G |
| Console 与 Plane 响应形状漂移、操作轮询 | Control 约 8 个 | f74eb655、c757e2c2、fd077443、242077a3 | **不能**：Console 只在有录入承诺时映射 | H |
| 安装器、升级器、compose、部署模板 | Control 约 50 个（23%） | 488ce73d → 3708ed6b → 36556eec（同一秘密逐个入口补齐）、16809a73、8684268d、a12e4e59、f950fd9d | **不能**：不在 API 契约范围内 | I |
| 测试没真正运行、合并偏斜 | 运行时约 6 个，Control 若干 | 188c7a0f、81811978、cb16f932、8987bb04 | **部分**：`--fail-on-skip` 只管 conformance | J |
| 范围外：CI 波动、lint、UI 细节、文档、性能、打包 | 两仓各约三分之一 | — | 不计入 | — |

结论：**按前文机制，约能拦住 Control 全部修复的 30–35%（API 与线协议类中的 70–75%），运行时约 53 个产品缺陷中的 15–18 个。** 拦不住的主要不是“少测了几个边界”，而是四类结构性缺口：期望本身错误（缺外部参照）、跨仓报文只对 ID 不对字节、契约之外的配置与安装路径、时间与状态交错。下一节逐类补上。补充后能拦住多少，不在此预估，以下文“历史回放”实测为准。

## 补齐的自动化机制

现有可直接接入的门禁：`pnpm check:openapi` 已对账实际挂载的路由与 [OpenAPI 文档](openflare-control/apps/plane/src/openapi/document.ts)，[openapi-diff](openflare-control/scripts/openapi-diff.mjs) 已在 PR 上检查破坏性变更，[check-openflare-contract](openflare-control/scripts/check-openflare-contract.mjs) 已核对 Control 内置的线协议 fixture 与 openflare 上游一致，[e2e-fullstack](openflare-control/scripts/e2e-fullstack.mjs) 已能驱动真实 workerd。它们分别作为下面 A、D 和真实栈适配器的实现基础，不重写。

差距同样明确：运行时的 [conformance](openflare/.github/workflows/conformance.yml) 只在每周一 03:00 UTC 和手动触发时运行，PR 上不跑；[与真实 Cloudflare 的差分](openflare/.github/workflows/conformance-diff.yml)只能手动触发；conformance 用例目录覆盖 23 种 binding 中的 9 种；两仓都没有性质测试、模型测试或变异测试工具。

| 编号 | 机制 | 做法 | 针对的历史缺陷 |
| --- | --- | --- | --- |
| A | **从 schema 自动派生基线并快照审批** | 发现步骤从 Zod（Control）与 serde 类型（运行时）提取每个字段的类型、上下界、可选/可空、严格对象，写成 `contract/derived/*.json` 提交入库。每个字段即使还没有手写定义，也自动获得解析层的边界、omit/null 和类型负例。PR 中快照变化以 diff 呈现、须评审；快照与代码不一致则 CI 失败。期望取自已审批的快照而非当次解析结果，避免同义反复。手写定义只补跨入口语义 | 重构悄悄放宽或收紧值域、字段改名、可空性变化；新字段漏写定义 |
| B | **外部权威差分** | 值域的 basis 可取 `external`，并给出可执行的参照：① 生成器把边界值写入 workerd 配置并实际加载，以加载成功与否校准上限（compat flag、连接数、socket 路径长度）；② 定期对真实 Cloudflare 运行 conformance-diff，录制响应作为金样；③ 配置解析与 wrangler、minimatch、dotenv 等参考实现做差分；④ Control 的值域与运行时校验器对同一语料求值，结果必须一致；⑤ 维护一份真实用户合法输入语料（连接串、glob、wrangler.jsonc），只增不减 | 0b5532eb、c9e33017、7f40fafb 系列、5df5ba11、08c6d36a、44382346 |
| C | **字段可达性** | 运行时字段的定义必须声明“最终在哪个产物里出现”（workerd 配置的某个路径、facade 请求字段）。生成器对每个字段注入哨兵值，经完整渲染管线后在声明位置查找；找不到即失败，不依赖 Worker 能否观察到差异 | e734ccbe、8b7a0c16、b43ecf3f |
| D | **跨仓双向消费者契约** | 运行时 PR：由单一生成器产出真实报文（ACK、cell report、能力位），交给 Control 的严格 schema 校验，取 Control 的固定修订、main 和最近一次发布三个版本；Control PR：把 desired 快照交给运行时的固定修订与最近发布的 cell 反序列化（`deny_unknown_fields`）。另存每个二进制的序列化字节金样，检查非有限数、省略 false/None 等编码规则。fixture 只由生成器产出，漂移在产生它的那个 PR 失败，而不是合并后在另一仓失败 | b2d6f146、14124ea2、d5ea5ff1、b94e38de 及 14 个 fixture 漂移 |
| E | **安全不变量自动生成** | 每个带作用域的操作自动生成双租户样本，作用域从路由模板推导而非手写；路径类输入用 symlink、`..`、编码绕过做模糊输入；运行时注入金丝雀秘密，扫描 argv、环境变量、日志、GET 响应、备份产物；有状态的 Console 写操作自动生成缺 CSRF token 的负例 | e596992a、59b14277、476166dd、abafa323、3c52c269、7b73746c |
| F | **模型状态机与可控时间** | 用 fast-check（TS）和 proptest（Rust）的状态机模式，以定义中的操作为命令、以契约为模型，随机生成序列与交错，失败时自动缩减到最短序列；plane 的时钟可注入，TTL、心跳、过期按模拟时间推进；真实栈场景在操作中途重启 cell-controller 或 workerd 后读回 | 3870e4c7、b3e7a750、f8805719、8942b611 |
| G | **迁移重放** | 每个已发布版本保存一份 schema 加代表性数据的快照；PR 修改迁移时，从每个快照迁移到 HEAD，检查不变量并经管理 API 读回 | edd283ef、2cd729a1、08d93c91 |
| H | **Console 契约** | Console 的 API 客户端类型由 OpenAPI 生成；Console 组件测试使用真实 Plane 录制的响应，录制随 HTTP 层测试更新；操作轮询、待定操作期间的写入有组件测试 | f74eb655、c757e2c2、fd077443、242077a3 |
| I | **配置清单对账与模板冒烟** | 每个配置项、环境变量、秘密在一份清单中登记一次，声明消费者；检查器核对安装器、compose、升级器、CI、本地开发是否都提供该项，以非 root 用户在 Linux 上跑一次安装与升级演练（复用 [updater-drill](openflare-control/scripts/updater-drill.sh)）；对 `$` 等转义做性质测试。每个部署模板解析并在 workerd 中启动 | 488ce73d → 36556eec 链、16809a73、8684268d、a12e4e59、f950fd9d |
| J | **测试确实在跑** | 把 `--fail-on-skip` 推广到所有测试层：每个包记录用例数下限，新增 `it.skip`、`#[ignore]`、条件跳过须在 PR 说明理由；必测 case 在 CI 中“从未执行”视同失败。合并前在合并后的提交上运行必需检查（GitHub merge queue） | 188c7a0f、81811978、cb16f932、8987bb04 |
| K | **变异测试** | 对契约覆盖的模块（管理服务、bindingSchema、compute_desired、vrt-config）每晚运行 Stryker 与 cargo-mutants，按契约规则汇总存活变异体，基线只减不增 | 检出“断言写了但什么都没证明”的测试 |
| L | **历史回放** | 每个可复现的历史修复登记为回归锚点：一个 caseId 加一个把缺陷重新植入 HEAD 的最小补丁（`contract/regressions/<sha>.patch`）。每晚逐个在临时副本上打补丁，期望指定 caseId 失败；补丁无法应用时报告“锚点失效”，由负责人更新 | 直接度量本设计对真实缺陷的检出率 |

### 新增资源、字段或重构时由编译器强制

下表在清单对账阶段执行，缺项即编译失败（首批为非阻断报告）。这让“新增能力时忘记某类测试”变成可机器发现的错误，而不是依赖评审记忆。

| 变化 | 必须同时提供 | 自动生成 |
| --- | --- | --- |
| 新 binding 类型（Zod 联合或 Rust 枚举新增分支） | binding 定义；smoke 场景及 conformance case，或带负责人的 blocked 登记；Cloudflare 差分 case 或不适用理由 | 双租户隔离样本、线上字节金样、旧 cell 与旧 plane 的兼容样本 |
| 新字段 | 每个入口的 onOmit/onNull；值域及依据，外部上限须给出 `external` 参照；运行时字段的产物位置；敏感标记 | 派生快照 diff、边界与负例、哨兵可达性、历史样本省略该字段的读取 |
| 新路由或操作 | 操作定义、errorOrder、副作用 | 从路由模板推导的作用域负例、OpenAPI 差异、Console 客户端重新生成 |
| 新指标 | metricId 定义与真实动作场景 | 无样本、真零、窗口边界的可控时钟样本 |
| 新迁移 | 不变量声明 | 从每个已发布快照的迁移重放 |
| 新配置项、环境变量或秘密 | 清单登记与消费者 | 各安装入口对账、金丝雀秘密扫描 |
| 新部署模板 | — | 解析与 workerd 启动冒烟 |
| 不新增承诺的重构 | 无 | 派生快照必须无差异；有差异即说明行为变了，须在 PR 中审批 |

## 从定义编译到执行

1. **发现与校验。** 提取实际注册的 method/path、binding 联合分支、部署配置与 CLI 配置的解析入口、请求与响应嵌套字段、公开 Worker 方法，按稳定 ID 与定义双向对账。展开引用、数组元素、联合分支；路径含方向和所属分支。路由挂载清单独立于 OpenAPI registry；配置解析器（如 git 部署的 `bindings.*`、CLI 项目配置）不在任何路由表中，需在入口处显式注册。动态注册或宽松响应无法静态枚举时，同样要求显式注册公开形状，并用真实调用核对。缺定义、孤立引用、缺 fixture、无依据的期望、必测规则无适配器均使编译失败。
2. **展开。** 从每个入口的合法最小 fixture 出发，每次改变一个字段生成边界和负例；再加入声明的关系、错误顺序和操作序列。生成器按约束选择补充行，优先覆盖最多尚未覆盖的组合，平手按稳定 ID 排序。独立检查器重算可行值对和指定三元组，输出未覆盖项。预算不足时返回未满足的义务及预计层级，禁止截断后报告成功。
3. **形成计划。** 每行携带 caseId、契约版本、规则 ID、具体输入、前置状态、步骤、断言、目标能力、依据和待定标记。caseId 由逻辑入口、分区名、步骤和目标层生成；另存规范化内容摘要区分同一案例的修订。相同输入清单、生成器版本和 seed 必须生成字节一致的计划。跨用例隔离资源与时钟；同一用例中才共享状态。
4. **分层执行。** 纯结构用 Vitest 表驱动；HTTP、权限、数据库写入用真实 Plane 路由和隔离数据库；跨 facade/provider 的行为复用 conformance 的 Worker 探针与 case.json（步骤补稳定 ID）；Console 有字段录入、编辑或显示承诺时才映射到浏览器场景。适配器负责 setup、执行、独立观察与 finally 清理。准备失败、清理失败、能力不足各有结果。轮询只重试读取；带副作用的请求仅在明确测试重试语义的步骤中重复。
5. **核验与重放。** 输出 plan.json 和带 caseId 的结果，记录两侧源码修订、seed、实际值、期望值、fixture 和环境标识。可按 ID 重建隔离资源并重放；敏感值用 fixture 别名。覆盖按“对象 → 规则 → 目标层 → 最近匹配修订的通过证据”回溯。执行 schema 解析时不能以同一次解析结果生成期望；HTTP 写入也需独立读取验证。

## 变更流程与 CI 门禁

作者先在 PR 声明新对象、入口差异、行为依据与 fixture，再实现能力。可在同一 PR 完成。评审看契约差异及展开后的代表行；CI 验证最终提交中所有新增项已登记。提交先后属于开发流程，仅凭最终 diff 无法证明。

| 时机 | 执行范围 | 合格条件 |
| --- | --- | --- |
| PR | 清单全量对账与派生快照（A）；沿“值域 → 字段 → 关系 → 操作 → 场景”反向依赖重跑受影响规则，共用模板或适配器变更触发其全部消费者；跨仓双向报文回放与字节金样（D）；配置清单对账（I）；跳过检测（J）。按路径过滤：改动某 binding 的渲染或 facade 时，在真实 workerd 上跑该 binding 的 conformance；改动迁移时跑迁移重放（G）；改动模板时跑模板冒烟 | 新增或变更项的必测规则有匹配断言并通过；所有可行必测组合被计划覆盖；报告删减的规则、分母变化和新增待定项。必需检查在合并后的提交上运行 |
| 每晚 | 全部结构、HTTP、有状态场景和真实运行时探针；固定跨仓版本对；模型状态机长序列与重启场景（F）；变异测试（K）；历史回放（L） | 分层报告 planned、passed、failed、skipped、blocked；失败保留复现资料与缩减后的序列；模拟环境通过仅计入该环境；存活变异体与失效锚点只减不增 |
| 每周 | 与真实 Cloudflare 的 conformance-diff（B），更新录制金样 | 差异逐项登记为待定或缺陷，不自动改期望 |
| 发布 | 对候选修订和声明支持的目标复核跨层证据；Linux 非 root 安装与升级演练（I） | 必测项有对应目标的成功记录，缺设备、缺 workerd 和超时均为未完成。复用 conformance 的 --fail-on-skip |

存量缺口建立只减基线，记录对象、规则、目标、负责人及清除条件。新增能力进入门禁。明确不适用的义务需给出可审查的理由；基础设施暂缺保留在未验证分母。报告同时展示登记率、已执行通过的必测义务数/应测数，以及目标环境的组合覆盖率。生成行数可用于估算耗时。

## 首批实施及验收

首批交付一个**最小可用的编译链**：入口对账脚本、只支持整数值域与上述缺失词汇的单字段展开、Control 侧 HTTP 适配器、覆盖检查器，以及以非阻断模式运行的 PR 检查。同批纳入历史上性价比最高的三项：派生快照（A）、跨仓双向报文回放（D，在现有 check-openflare-contract 上扩展）、测试确实在跑（J）。两两组合展开、其余 binding 的适配器、跨仓引用解析、B/E–I/K 和阻断式发布门禁属于后续实现，按上节历史规模排序推进：安装与配置（I）、外部权威差分（B）、模型状态机（F）优先。

1. 在 Control 试点 QUEUE binding、git 部署配置与队列创建、更新四个入口。先实现整数、缺失、null、类型、错误顺序和独立读回；上表作为固定验收样本。对 POST 并发同名创建，额外验证两个响应收敛到同一 ID 且列表唯一。
2. 由队列接口维护者裁定三个待定项：PATCH 是否支持清回 null、CLI 是否应拒绝而非静默丢弃非法值、队列行的延迟是否应在部署时进入 binding。裁定结果写回 basis 与 status。
3. 接入运行时已有 queues-basic，为步骤补稳定 ID，按探针步骤映射 Worker 行为。为“绑定延迟确实传到投递端”补一个专用端到端场景，覆盖 `queue.delay.send-over-binding` 的每一层（含单条消息显式 0），以受控时间或带容差的观察窗口校验早到和最终送达。版本组合写入报告。
4. 加入形状不同的 VECTORIZE（必填 dimensions、metric）、SERVICE（可选 entrypoint、props）以及无 binding 的管理 API，检验定义能否复用。随后按实际清单逐批迁移。已有手写回归可按断言映射，只有覆盖义务和目标都等价时才合并重复测试。
5. 验收时在临时测试副本中依次植入四个错误：新增字段却无定义、将 PATCH 上限改成 86399、令 PATCH 返回成功但漏写数据库、把必测 workerd 案例标成 skip。预期分别在清单对账、合法上界行、独立读回和 conformance 的 `--fail-on-skip` 处失败（首批 PR 检查为非阻断，但报告必须指出该项）。恢复后重跑同一计划应通过。再删除一个必要值对，覆盖检查器必须指出具体缺项。
6. 首批真实栈验收增加上面的 R2 场景及专用 Worker 请求计数场景。PR 报告分别展示“支持的 binding 中实际调用通过数 / 应测数”和“公开指标中真实事件到查询通过数 / 应测数”，按目标及修订计算。增量 PR 必须跑受影响的基础场景；发布必须覆盖所有声明支持且必测的场景。一次真实调用成功、一次聚合 fixture 测试成功分别记录，只有同一真实事件链读回正确才能计入第二项。
7. 登记首批回归锚点（L）：从上节每个成因各挑一到两个能在 HEAD 上重新植入的修复，至少包括 f3640222（管理输入无界）、0b5532eb（上限超过 workerd 硬限制）、b2d6f146（新能力位被旧 plane 拒绝）、e596992a（跨租户 vars）、e734ccbe（binding 被丢弃）。报告每个锚点由哪个 caseId 拦住；拦不住的锚点即下一批要补的机制。

首批交付标准是：从一个字段变更追溯到所有受影响入口，按 caseId 重现失败，看见尚未通过的跨层义务与待定项，并给出首批回归锚点的实测检出率。
