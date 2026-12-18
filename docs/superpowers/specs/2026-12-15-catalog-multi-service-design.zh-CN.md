# App catalog 多服务模板设计

日期：2026-12-15
状态：已确认（2026-12-15）

## 1. 背景与目的

App catalog（`apps/plane/src/appCatalog.ts`）目前每个模板只有一个 `recipe`，展开后只创建一个 standalone container。依赖数据库的应用（plausible、umami）只能在描述里让用户先手动部署 PostgreSQL / ClickHouse，再把连接串粘贴进来——不是一键部署。

compose import（`POST .../compose/deploy`，`admin/standaloneContainers.ts`）已经实现了"同一 project/environment 下按依赖顺序创建多个容器，失败时倒序删除"的多服务部署，但它服务于用户粘贴的 compose 文件，和 catalog 无关。

目标：让 catalog 模板可以声明多个服务，一次创建、自动接线，第一个落地的是 plausible（PostgreSQL + ClickHouse + Plausible）。

## 2. 目标 / 非目标 / 反目标

**目标**

- catalog 模板可声明 `services[]`，一次创建请求部署全部服务。
- 服务间的连接信息（内部主机名、自动生成的共享密码）在展开时自动填好，用户无需粘贴连接串。
- 多服务部署复用 compose deploy 已验证的"预校验全部 → 依赖序创建 → 失败倒序补偿"逻辑。
- 现有单服务模板和运维自带的 `OPENFLARE_APP_CATALOG_FILE` 不需要任何修改即可继续工作。
- 内置 bundle 中的 plausible 改为三服务模板，并完成 boot 验证。

**非目标（本期不做）**

- stack 级生命周期：整体删除、整体升级、整体回滚。部署后是 N 个独立 app，和 compose import 的结果一致。
- 控制台里把一组服务折叠成一个"stack"对象展示。
- 运行时按健康状态等待依赖（`depends_on: service_healthy` 语义）。只保证创建顺序，依赖未就绪时由 `restartPolicy` 重启兜底。
- catalog 编译器 / 从上游 compose 自动生成 recipe。
- umami 等其他模板改为多服务（作为后续单独 PR）。

**反目标（即使能跑也算失败）**

- 放松 catalog 现有的严格校验（未知字段、secret/var 区分、JWT 只能用生成的密钥签名、必填输入校验）。
- 自动生成的密码在响应、日志、错误信息里泄露，或者在多个服务之间生成出不一致的值。
- 部署失败留下半套服务、且同名重试被挡住。
- 破坏单服务创建接口的请求/响应格式。

## 3. 约束

- 不在 plane 或 cell 上执行 Docker Compose；仍然是把模板编译成普通的 `CreateContainerInput`。
- 每个服务创建出来的仍是普通 standalone container，走同一套部署、日志、计费、删除路径。
- 容器名是 DNS label，最长 63；同一 cell/team 下不能与已有容器或 worker 重名。
- 公共 contract 变更需要同步 `contract/definitions/app-catalog.v1.json`、`docs/openapi.json` 与 console 的生成类型，并通过现有 contract 检查。

## 4. 方案比较

| 方案                                    | 做法                                                                                          | 取舍                                                                                                                      |
| --------------------------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| **1. recipe 支持 `services[]`（选定）** | bundle 里一个模板声明多个服务，plane 展开成 N 个创建请求，复用 compose deploy 的创建/补偿逻辑 | 保持 catalog 严格模型，单服务模板不受影响；需要改 schema、plane、UI，工作量最大                                           |
| 2. catalog 条目内嵌 compose YAML        | 走 compose import 编译部署                                                                    | 复用最多，但 compose 表达不了 secret/var、生成 token、settings、域名请求，要加大量 `x-openflare` 扩展，等于退回更松的模型 |
| 3. 引用已有模板组合成 stack             | 如官方 postgres 模板 + catalog clickhouse + plausible，输出接输入                             | 能用上 postgres 模板的 TLS 和大版本守护，但两套模板系统耦合，接线规则复杂且不通用                                         |

用户选择方案 1。

## 5. 设计

### 5.1 bundle 格式

`schemaVersion` 保持 `1`，模板新增可选字段 `stack`，与 `recipe` 二选一：

```jsonc
{
  "id": "plausible",
  "status": "compatible-current",
  "features": { "serviceCount": 3, "activeServiceCount": 3, "multiService": true },
  "stack": {
    "tokens": [ /* 模板级 token，所有服务共享同一个生成值 */ ],
    "services": [
      { "key": "db",        "dependsOn": [],                 "recipe": { /* 与现有 recipe 同构 */ } },
      { "key": "events-db", "dependsOn": [],                 "recipe": { ... } },
      { "key": "web",       "dependsOn": ["db", "events-db"], "primary": true, "recipe": { ... } }
    ]
  }
}
```

规则：

- `status === 'compatible-current'` 时必须恰好有 `recipe` 或 `stack` 之一；不兼容状态两者都不能带（沿用现有检查）。
- `services[].key`：小写 DNS label，模板内唯一；恰好一个 `primary: true`。
- `dependsOn` 只能引用同模板内的 key，不能成环（加载时校验，失败则整个 bundle 拒绝加载，与现有行为一致）。
- 服务内 `recipe` 复用现有 `recipeSchema`；服务自己的 `tokens` 仍然允许，只在本服务内生效。
- `features.multiService` 必须与是否有 `stack` 一致，`serviceCount` 等于 `services.length`。

### 5.2 跨服务引用

新增 token helper `serviceHost`，字段 `service: <key>`。展开时替换为该服务实际容器名 + `.internal`（例如 `myplausible-db.internal`）。

模板级 `stack.tokens` 在一次创建中只生成一次，所有服务里出现的同一个 token 得到同一个值——这就是共享密码的机制。例如 `__OPENFLARE_GENERATED_1__` 是 password helper，db 的 `POSTGRES_PASSWORD` 和 web 的 `DATABASE_URL` 都引用它。

token 名在模板级和服务级之间不能重复（加载时校验）。

### 5.3 容器命名

- primary 服务使用用户填写的 `name`。
- 其余服务使用 `${name}-${key}`。
- 名字超过 63 字符或不是合法 DNS label 时，在展开阶段直接 400，报出是哪个服务。
- 所有名字在创建任何容器之前一次性检查冲突（容器 + worker），冲突时 409，与 compose deploy 的 `OF_COMPOSE_NAME_CONFLICT` 行为一致（错误码用 catalog 自己的，见 5.5）。

### 5.4 创建请求（API）

沿用现有 `POST /api/v1/cells/:cellId/teams/:teamId/containers`，`template.source === 'catalog'`。

`templateInput` 增加可选的 `services` 字段，用于按服务覆盖：

```jsonc
{
  "name": "myplausible",
  "template": { "source": "catalog", "id": "plausible" },
  "templateInput": {
    "services": {
      "web": { "values": { "DISABLE_REGISTRATION": "invite_only" } },
      "db": { "volumes": { "data": 5 } },
    },
    "domains": [{ "hostname": "stats.example.com", "service": "web", "portName": "http" }],
    "autoDomain": false,
  },
}
```

- 多服务模板：顶层 `values` / `volumes` 不允许（400），必须写在 `services.<key>` 下；未知 key 400。
- 单服务模板：`services` 不允许，其余完全不变。
- `domains[].service` 可选，缺省取 primary（兼容旧客户端），`portName` 必须是该服务 `domainRequests` 中的端口。`autoDomain` 默认对所有声明了 `domainRequests` 的服务生效。
- `instance` 只作用于 primary 服务；其他服务使用各自 recipe 的 `instance`。（本期不提供按服务覆盖 instance。）
- `project` / `environment` 语义不变：缺省时以 `name` 自动创建 project 和 `production` 环境，所有服务落在同一个 environment。注意 `createStandaloneContainer` 缺省 project 时取 `body.name`，而最先创建的是依赖服务，所以展开时**每个服务的创建体都必须显式写上 project/environment**（compose deploy 已是如此）。
- 非 primary 服务若声明 `domainRequests`，托管主机名按该服务自己的容器名生成（`catalogManagedHostname` 现在固定用 `input.name`，需要按服务传入）。
- **覆盖规则（用户已确认）**：值里含模板级 `stack.tokens` 或 `serviceHost` token 的条目不允许覆盖，处理方式与现在跟随域名的条目一致（400），详情 API 标记为不可编辑，控制台显示为只读。

### 5.5 展开与部署

- 把 `expandCatalogTemplate` 拆成"单服务展开"内核，多服务模板对每个服务调用一次，传入共享的 token 替换表和 `serviceHost` 映射。现有单服务的输出保持逐字节等价（用现有单测保证）。
- 从 compose deploy 中抽出共享函数（暂名 `deployContainerSet`）：输入是已按依赖排好序、已逐个通过 `createContainerInput` 校验的创建体列表，顺序调用 `createStandaloneContainer`，失败时倒序 `deleteStandaloneContainer(..., true)`，补偿失败返回部分失败错误。compose deploy 改为调用它，行为不变。
- 依赖排序复用 compose 的拓扑排序逻辑（同一实现，按 key 排序保证稳定）。
- 错误码：名字冲突 `OF_TEMPLATE_NAME_CONFLICT`（409），补偿失败 `OF_TEMPLATE_DEPLOY_PARTIAL`（500）。

### 5.6 元数据记录

每个容器仍写 `template_id` / `template_major`：

- `template_id = catalog:<templateId>`（primary）或 `catalog:<templateId>:<serviceKey>`（其他服务）。
- `template_major = catalog.source.revision`（与现在一致）。

建造者需确认 `template_id` 列与读取侧（`templateRetirement`、`containerTemplate` 等按 id 查找的地方）对带冒号的新格式安全，查不到时视为无官方模板元数据。

### 5.7 响应

单服务模板响应不变。多服务模板响应：

```jsonc
{
  "data": {
    // 顶层字段 = primary 服务的结果，与单服务结构一致，保证旧客户端可用
    "container": { ... }, "deployment": { ... }, "revision": ..., "generatedSecrets": [...], "managedDomains": [...],
    "services": [
      { "key": "db", "name": "myplausible-db", "container": {...}, "deployment": {...} },
      ...
    ]
  }
}
```

`generatedSecrets` 保持现有粒度：每一项是一个值里含敏感 token 的 secret 环境变量条目（name + 整串 value）。多服务时汇总所有服务，每项新增 `service` 字段（单服务模板不带此字段）。同一个共享密码会以不同条目出现多次（如 db 的 `POSTGRES_PASSWORD` 和 web 的 `DATABASE_URL`），这是预期行为；控制台成功页按服务分组展示。`services[]` 中的每一项不再重复携带 secrets。

### 5.8 catalog 列表 / 详情 API

- 列表摘要：`multiService`、`serviceCount` 已存在；可部署判断（`available` / `unavailableReason`）改为所有服务都可部署才为 true，任一服务需要 cell 不支持的能力（如 TCP 端口）即不可用。
- 详情：多服务模板返回 `stack.services[]`，每项含 `key`、`primary`、`dependsOn`、`recipe`（与现在单服务 `recipe` 同样的脱敏规则），以及按服务分组的 settings。

### 5.9 控制台（`apps/console/app/pages/apps/new.vue`）

- catalog 卡片对多服务模板显示"N 个服务"标记。
- 详情表单：顶部列出服务（key、镜像、卷），settings 按服务分组展示，卷大小按服务展示；域名设置只在声明了 `domainRequests` 的服务下出现。
- 名称提示：显示将要创建的全部容器名。
- 创建成功页：列出所有已创建的 app，生成的密钥只展示一次，"打开 app"跳到 primary。
- 文案走 i18n（`locales/en.ts`、`zh-CN.ts`），遵守 `check-no-cjk`。

### 5.10 plausible 模板

替换内置 bundle 里现有的单服务 plausible：

| key              | 镜像                                         | 要点                                                                                                                                                                                                                                           |
| ---------------- | -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `db`             | `postgres:16-alpine`                         | 卷 `data` → `/var/lib/postgresql/data`；`POSTGRES_PASSWORD` 引用模板级 password token；仅内部                                                                                                                                                  |
| `events-db`      | `clickhouse/clickhouse-server:24.12-alpine`  | 卷 `data` → `/var/lib/clickhouse`；`CLICKHOUSE_SKIP_USER_SETUP=1`；不挂上游的 xml 配置；仅内部                                                                                                                                                 |
| `web`（primary） | `ghcr.io/plausible/community-edition:v3.2.2` | `DATABASE_URL=postgres://postgres:<pw>@<db host>:5432/plausible_db`，`CLICKHOUSE_DATABASE_URL=http://<events-db host>:8123/plausible_events_db`，`SECRET_KEY_BASE` 生成，`BASE_URL` 跟随域名；启动命令先建库、迁移再运行；HTTP 端口 + 域名请求 |

**内部端口是否需要声明**：声明 tcp 端口会要求 cell 具备 `containerTcpPorts` 能力，否则模板不可用。db 与 events-db 先**不声明端口**，依赖同 environment 网络 + `<name>.internal` 互通；需在 colo001 上实测同 environment 内访问未声明端口是否被拦。若被拦，改为声明 tcp 端口，并在 PR 中说明该模板只在支持 TCP 端口的 cell 上可用。

**boot 验证**：在 colo001 测试环境通过 plane 实际创建整套 plausible（不是本地 docker 模拟），验证启动、探活、重启 web、再探活、以及首次注册可用。`verification.evidence` 改为按服务记录（每项带 `service`、`image`、`probe`），schema 用 looseObject 已允许，无需改 contract。

### 5.11 contract 与测试

- 更新 `contract/definitions/app-catalog.v1.json`，重新生成 `docs/openapi.json` 和 console 生成类型，通过 contract 检查。
- 加载校验新增一条：敏感 token 只能出现在 `secrets` 条目里（现有加载器并未校验这一点，本期对多服务和单服务模板都补上；若内置或测试 bundle 有违反项一并修正）。
- 单测：bundle 加载校验（二选一、primary 唯一、dependsOn 环、token 冲突、敏感 token 位置）、共享 token 一致性、`serviceHost` 替换、命名长度、单服务展开逐字节不变。
- e2e：多服务创建成功；第 N 个服务失败时前面的被删除且可重试；名字冲突 409；compose deploy 回归。
- console 页面测试：多服务详情与成功页。

## 6. 留给建造者的决定

（以下为设计者已定、可被用户推翻的决定：命名规则、`generatedSecrets` 粒度、内部端口先不声明、在 colo001 做 boot 验证、补敏感 token 位置校验。）

- `deployContainerSet` 的具体位置与签名。
- 拓扑排序是直接复用 compose 的实现还是抽到公共模块。
- console 里多服务详情的具体布局（在上面 5.9 的范围内）。
- plausible 启动命令的具体写法与 ClickHouse 最小可用配置，以 boot 验证通过为准。
- PR 拆分方式（例如：后端 + contract 一个 PR，console 一个 PR，plausible bundle 一个 PR）。

## 7. 用户决定

1. 引用了共享 token / `serviceHost` 的配置项不允许用户覆盖（见 5.4）。
