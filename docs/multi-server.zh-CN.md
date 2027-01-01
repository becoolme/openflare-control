# 多服务器部署设计（multi-server）

> 状态：**第一期已实现**（as-built 见 §12，真机演练见 §12.7）。本文档最初基于 `feat/one-click-install` 分支的架构事实写成，
> 描述如何把单机 all-in-one 扩展为「一个管理节点 + 多个 cell 节点」的部署形态。
>
> 明确的前置决策（2026-12，与项目所有者确认）：**第一期不做按资源自动选择服务器**。
> worker 的落点由操作者在创建时显式指定。自动调度只作为后续演进方向记录在案。

## 1. 背景与动机

all-in-one 安装把控制面（plane/console/postgres）和一个完整 cell
（of-host/cell-controller/of-provider/of-sql/redis）压缩进同一个
compose project。这覆盖了大量自托管场景，但有两类需求它无法满足：

- **隔离与分摊**：按环境、地区或客户把 worker 分布到不同机器；让重型租户
  workload 不与管理面争抢资源。
- **水平扩容**：单机 vertical scaling 到顶之后增加机器。

与 Coolify / Dokploy 的成熟实践对照（见 §11），前者（显式选择服务器、按机隔离）
是用户最大公约数需求，也是本文第一期的目标。Dokploy 文档对用户的诚实建议同样
适用于此：**优先垂直扩容；多服务器是给真正有隔离/容量需求的人的**，console
的文案不应诱导用户过早引入分布式复杂度。

## 2. 已经存在的地基

这是本设计最重要的前提：**控制面从第一天起就是按多 cell 的分布式系统设计的**，
all-in-one 只是把所有角色恰好放在了同一台机器上。以下机制已经实现并经过测试，
不需要重新发明：

| 机制                | 现状                                                                                                                                                                 | 出处                                     |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| cell 数据模型       | `plane_cells`（cell_id/cluster_id/revision/capabilities），worker 严格归属一个 cell，跨 cell 重名拒绝                                                                | `apps/plane/src/schema.sql`              |
| 每 cell 独立凭据    | `plane_cell_tokens` 只存 sha256；明文由 `POST /api/v1/cells/:cellId/token` **恰好返回一次**；文档明确「不存在共享 cell token」                                       | `docs/management-api.md`                 |
| cell 注册 API       | `POST /api/v1/cells` 已存在（all-in-one 的 `cell-init` 就是调它）                                                                                                    | `deploy/docker/all-in-one/init-cell.mjs` |
| pull 式同步         | cell-controller 主动拉取**签名的** desired state 并 ACK；plane **不在租户流量路径上**；快照单调 revision fence；cell 持有最后快照最长 24h 后 fail-closed             | `docs/architecture.md`                   |
| artifact 分发       | bundle/asset 内容寻址，cell 按需拉取；未引用 digest 404（无存在性预言机）                                                                                            | `docs/architecture.md`                   |
| 远程 cell 通道      | all-in-one 的 Traefik 已经把 `/api/internal/`（且**仅**该前缀）发布在 `OPENFLARE_API_HOST` 上——compose 注释明确写着这是给 remote cell pull desired-state/bundle 用的 | `docker-compose.all-in-one.yml`          |
| cell 遥测回报       | cell-controller 周期性上报 `POST /api/internal/clusters/{cell}/of/metrics`（请求量、CPU、RSS、hibernation、DO storage）                                              | `apps/plane/src/cellReport.ts`           |
| 显式放置的 API 形状 | worker 创建路径就是 `/api/v1/cells/{cell}/teams/{team}/workers`——**放置从来都是显式的**，只是单机时代只有一个 cell 可选                                              | `docs/management-api.md`                 |
| k8s 组合的同行验证  | `deploy/k8s` 早已是「一个 cell = 一个 pod」的多 cell 形态，含独立 wildcard TLS secret 概念                                                                           | `docs/kubernetes.md`                     |
| 升级文档的预期      | 「Zero-downtime is a multi-cell draining concern, not a single-node compose concern」                                                                                | `docs/upgrades.md`                       |

因此本文档真正要补的缺口只有四个：

1. **节点生命周期**：远程机器的注册、安装、配置渲染、升级、退役。
2. **edge 路由**：租户流量如何到达正确的 cell（详见 §6，全文最难的部分）。
3. **cell endpoint 注册表**：pull 模式下 plane 不需要知道 cell 在哪里，但 edge 需要。
4. **运维可见性**：cell 健康/版本/容量的展示与 drain 语义。

## 3. 目标与非目标

### 目标（第一期，M1-M2）

- 一台管理节点（运行现有 all-in-one 控制面组件）+ N 台 cell 节点（仅运行 cell stack）。
- 操作者在 console/API 创建 worker 时**显式选择 cell**；不选则落入默认 cell（管理节点本地的 `local`）。
- 租户流量经中心 edge 正确路由到目标 cell，TLS 行为与单机一致（wildcard 证书、Cloudflare DNS-01、proxied/dns-only 两种模式都保持工作）。
- cell 节点的安装是一次复制的精简流程：不需要 Cloudflare token、不需要 ACME、不需要 postgres/console。
- cell 失控（plane 不可达、token 被吊销）时遵循现有 fail-closed 语义：服务最后快照至过期。

### 非目标（明确不做）

- **不做自动调度/按资源选机**（前置决策）。cell 遥测已经在上报，未来加调度器时不需要返工数据通道，但放置逻辑本身不在本期。
- **不做有状态 worker 的跨 cell 迁移**。KV/D1/R2/queue/DO 等持久状态仍是
  cell-local 的，搬这些状态等于在线搬数据库，仍是单独的大课题。无状态 worker
  已支持 make-before-break 迁移（见 §5.1），用于排空 cell 与迁移负载；有状态
  worker 仍会被报告为 blocker，只能由操作者显式重建（并接受状态语义，见 §5）。
- **不做自动 rebalancing**（同上，且与状态粘性根本冲突）。
- **不做控制面 HA**（第一期）。plane/postgres 仍是单点；它的失不影响已发布 workload 的运行
  （快照存续语义），这是与 Coolify 相同的「控制路径与流量路径分离」性质。
  后续补充：管理节点的温备（WAL 传送 + 一条命令提升）见
  [控制面冗余](control-plane-redundancy.zh-CN.md)；同一时间仍只运行一个 plane。
- **不引入新的编排层**（不接 Docker Swarm / k3s 作为依赖）。docker-compose 形态
  保持纯 Docker；k8s 形态已有 `deploy/k8s` 自己的答案。

## 4. 拓扑与信任模型

```
                        ┌────────────────────────────────────┐
                        │ 管理节点                            │
                        │  postgres / plane / console        │
                        │  traefik（中心 edge，唯一 TLS 终结）│
                        │  cell-router（新增，见 §6）         │
                        │  updater / git-runner（可选）       │
                        │  cell "local" 的完整 cell stack     │
                        └───────┬────────────────────────────┘
              pull desired/bundles │ HTTPS（仅 /api/internal/）
              + cell report 上报   │  + 每 cell 独立 pull token
                ┌───────────────┼───────────────┐
        ┌───────▼──────┐ ┌──────▼───────┐ ┌─────▼────────┐
        │ cell 节点 A   │ │ cell 节点 B   │ │ cell 节点 C   │
        │ of-host      │ │ of-host      │ │ of-host      │
        │ cell-controller│ │ cell-controller│ │ cell-controller│
        │ of-provider  │ │ of-provider  │ │ of-provider  │
        │ of-sql/redis │ │ of-sql/redis │ │ of-sql/redis │
        └──────────────┘ └──────────────┘ └──────────────┘

租户流量路径（方案 A，§6）：
  client →（DNS: *.workers.example.com → 管理节点 IP）→ traefik
         → cell-router（按 Host 查 worker→cell 映射）
         → cell 节点的 of-host ingress（经私网/overlay）
```

信任模型要点：

- **pull 不 push**。cell 主动连 plane，节点只需要出网 443，NAT/防火墙后可用。
  plane 从不主动连接 cell。这与 cell-controller 现有行为完全一致，不引入新方向。
- **每 cell 独立凭据**（已存在）。一个节点的 token 泄露不能读取其他 cell 的
  render-inputs（其中含该 cell 全部 worker secret）。吊销 = 重新签发 token 后
  旧 token 失效（轮转语义见 §7.4）。
- **edge 信任链延长一跳**。今天 of-host 的 trusted CIDR 是固定的 Traefik 地址；
  多节点后变成「信任 cell-router 的地址」，XFF 链由 traefik → cell-router → of-host
  逐跳追加。proxied 模式下 Cloudflare 真实客户端 IP 的提取规则（`renderClientIpTemplate`
  已有）不变，只是信任锚点从 traefik 换成 cell-router。
- **节点间流量必须加密或在私网**。cell 的 of-host ingress 说 plaintext HTTP
  （TLS 在中心终结）。跨公网部署时，操作者必须用私网/VPC 或 WireGuard/Tailscale
  overlay 连接节点——这与 Dokploy 对 Swarm 集群的官方建议完全相同，作为安装前置
  条件写进文档，而不是自己发明加密层。

## 5. 放置语义与状态粘性

- 创建 worker：`POST /api/v1/cells/{cell}/teams/{team}/workers` 已经要求显式 cell。
  console 目前硬编码/默认唯一 cell；M2 把它变成选择器（默认 `local`）。
- **放置默认粘性；无状态 worker 可显式迁移**：worker 的 cell 归属不会自动改变，
  但操作者可以通过下面的迁移 API 把无状态 worker 从一个 cell 搬到另一个 cell，
  而不删除重建（hostname、版本、vars、secrets、assets 与审计历史都保留）。
- 状态亲和性清单（全部 cell-local）：D1（of-sql）、KV（redis/kvrocks）、R2 本地卷、
  queue、Durable Object storage、Workflow、container/volume、Workers Cache。带这些
  绑定的 worker 在迁移报告中返回对应 blocker，仍不做自动搬状态。
- cell 失联时的语义**不是**在别处重建副本：有状态 worker 盲重建等于数据分裂。
  v1 的行为是诚实地标 unavailable，等运维介入（这与自动调度无关，即使将来做
  自动调度这条也不变）。运维确认主机丢失并显式宣告 `LOST` 后，无状态 worker
  可以按 §5.2 显式迁移；有状态绑定仍然是 blocker。

### 5.1 排空 cell：用迁移 API 搬走无状态 worker

排空一个 cell 的标准运维流程（先停止新 worker 落入，再迁走已有无状态 worker）：

1. 标记源 cell 为 `DRAINING`，阻止新建 worker（已有 worker 继续发布，
   `PUT /api/v1/cells/{cellId}/status` body `{"status":"DRAINING"}`）：
   ```sh
   curl -X PUT "$PLANE/api/v1/cells/$CELL_A/status" \
     -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
     -d '{"status":"DRAINING"}'
   ```
2. 列出 worker 并逐个查看可迁移性（不传 `target` 只看目标无关的 blocker）：
   ```sh
   curl "$PLANE/api/v1/cells/$CELL_A/teams/$TEAM/workers" \
     -H "Authorization: Bearer $TOKEN"
   curl "$PLANE/api/v1/cells/$CELL_A/teams/$TEAM/workers/$NAME/transferability?target=$CELL_B" \
     -H "Authorization: Bearer $TOKEN"
   ```
   返回 `{"transferable": bool, "blockers": [{"code": "...", "binding": "...", "detail": "..."}]}`。
   常见 blocker：`KV_CELL_LOCAL`、`D1_CELL_LOCAL`、`R2_CELL_LOCAL`、
   `QUEUE_CELL_LOCAL`、`DO_CELL_LOCAL`、`CONTAINER_CELL_LOCAL`、
   `VOLUME_CELL_LOCAL`、`SERVICE_CELL_LOCAL`、`WORKFLOW_CELL_LOCAL`、
   `GIT_BINDING_CELL_LOCAL`（Git 仓库绑定或 Git 部署记录）、`PREVIEW_CELL_LOCAL`（进行中的预览）、
   `TARGET_NOT_ACTIVE`、`TARGET_VERSION_SKEW`（与新建 worker 使用同一版本偏差判定）、
   `TARGET_CAPABILITY_MISSING`、`NAME_TAKEN`。有 blocker 的
   worker 需要先移除对应绑定或按业务重建。
3. 先 dry-run 看计划发布：`POST .../workers/$NAME/move` body
   `{"targetCellId":"$CELL_B","dryRun":true}`，返回 `report` 与
   `plannedPublications`，不写任何状态。
4. 逐个发起 move（一次一个 worker；请求带 `Idempotency-Key` 可安全重试）：
   ```sh
   curl -X POST "$PLANE/api/v1/cells/$CELL_A/teams/$TEAM/workers/$NAME/move" \
     -H "Authorization: Bearer $TOKEN" -H "Idempotency-Key: $KEY" \
     -H 'content-type: application/json' \
     -d '{"targetCellId":"'$CELL_B'"}'
   ```
   blocker 返回 `409 OF_WORKER_MOVE_BLOCKED`（error envelope 带 `blockers`）。
   成功返回 `{"moveId","state":"PENDING","sourceCellId","targetCellId","reason"}`。
5. 轮询 `GET /api/v1/worker-moves/$MOVE_ID` 直到 `DONE`（目标 cell 未 ack 前
   路由仍在源 cell；目标 reject 或 publication 过期会结束为 `FAILED` 并在
   `reason` 说明，路由不会离开源 cell，同时向目标 cell 发布一次清理 revision，移除迁移期间的副本）。迁移期间流量始终有可用 cell：
   目标 cell 先应用包含该 worker 的 desired state（此时 cron 触发在目标侧
   关闭，仍由源 cell 触发），目标 ack `APPLIED` 后再切路由、把 cron 交给目标，
   并让源 cell 在下次 pull 时移除该 worker。源 cell 暂时不可达也不会卡住切换。
   迁移完成后旧 cell 路径（`/cells/$CELL_A/...`）回答 404，后续请使用
   `/cells/$CELL_B/...`。
6. 所有 worker 迁移或删除后，可删除空 cell 或把它重新置为 `ACTIVE`。

### 5.2 源 cell 丢失后的迁移

主机毁坏或永久失控不是普通排空：先在带外确认主机确实不可恢复，再用
`POST /api/v1/cells/{cellId}/declare-lost`（或 Cells 页的「标记为丢失」）
宣告 `LOST`。console 会要求输入原因并逐字输入 cell 名称；请求必须携带
`expectLastPollBefore` 新鲜度防线，cell 在该时刻之后仍轮询过 desired state
时控制面拒绝声明。比较精度与 cells API 暴露的毫秒精度一致，因此页面读到的
精确 `lastPollAt` 可以直接作为相等防线复用。`LOST` cell 不会成为目标，收到
空的完整替换 desired 文档，也不能再接受新 placement。

对源 cell 已 `LOST` 的无状态 worker，仍使用上面的 transferability 检查和
move API。迁移语义保持 make-before-break：目标 cell 先收到 overlap
publication 并 ack；只有目标 ack 后才在同一个事务里切换
`plane_workers.cluster_id`、写源 cell removal 和目标 cell cutover publication。
状态机从不等待源 cell 的 removal ack——源已经丢失，这个 ack 可能永远不存在。
迁移完成后路由与后续管理路径都指向目标 cell；如果丢失主机后来又上线，它
仍只会收敛到空的 loss projection，直到运维明确 reactivate。将 `LOST`
cell 置回 `ACTIVE` 或 `DRAINING` 时，控制面会在同一事务里撤回仍在进行的
Durable Object failover，并让尚未投递的 fence 操作过期；若已投递到目标
cell 的 fence 副本仍可能执行，这次状态转换会暂时以
`409 OF_CELL_DO_FAILOVER_FENCE_ACTIVE` 拒绝。两种恢复方式都不会自动把
已切走的负载迁回。

`LOST` 不绕过状态亲和性：KV/D1/R2/queue/DO/Workflow/container/volume 等
cell-local 绑定依旧让 transferability 失败。对有状态负载必须使用相应恢复
流程（例如卷备份的 restore-elsewhere）或应用自有重建计划，不能把 move 当作
数据复制机制。

权限：查询报告/状态需要 API key 的 `workers:read`，发起迁移需要
`workers:write`（没有按 cell 细分的 scope，同一 scope 覆盖源和目标 cell）。
审计日志记录 `worker.move`（含源/目标 cell 与 transferability 报告），
迁移后的计量按 `plane_worker_placements` 历史归属到目标 cell。

## 6. Edge 路由（核心难题）

### 6.1 问题

单机时代 Traefik 把 `HostRegexp` 单级 wildcard 静态指向唯一的 `of-host`。
多节点后，worker `foo` 在 cell B 上，请求必须到达 cell B 的 of-host——
而 of-host 只加载本 cell 的 desired snapshot，发错 cell 就是 404/失败。
routing key 是**每个 worker 的 hostname**，worker 集合随创建/删除高频变化，
所以任何「静态配置生成」方案本质上都是在追赶一个动态索引。

### 6.2 方案 A：中心 edge + cell-router（**第一期采用**）

保持 TLS 在管理节点集中终结（现有 Traefik、wildcard 证书、Cloudflare DNS-01、
proxied/dns-only 校验全部不变），把 wildcard router 的上游从 `of-host` 换成一个
新增的轻量反向代理服务 **cell-router**：

- cell-router 从 Host header 提取单级 worker label（wildcard matcher 已经保证了
  恰好一个 label），在本地缓存的 **route index**（worker → cell → endpoint）中查找，
  反向代理到对应 cell 的 of-host ingress。
- route index 由 cell-router 周期性（秒级）从 plane 的内部 API 拉取：
  新增 `GET /api/internal/edge/route-index`（scope 独立的 edge token），
  返回 hostnames⋈workers⋈cell endpoint 的紧凑映射 + 版本号，支持增量/全量。
- cell 的 endpoint 不需要 plane 参与数据面——它只是一个注册表：
  新增 `plane_cell_endpoints`（cell_id, endpoints jsonb, updated_at），由管理员
  在注册节点时通过 `PUT /api/v1/cells/:cellId/endpoint` 写入（通常是节点在
  overlay/私网中的地址+端口）。

采用理由：

1. **wildcard 私钥不离开管理节点**。对照方案 B，任何单节点被攻陷都不会泄露
   全域 wildcard 私钥。
2. **plane 不需要长期持有 Cloudflare DNS 写权限**。DNS 拓扑保持静态
   （wildcard → 管理节点），安装完就可以收回/冻结 DNS token；worker 的创建、
   删除、（未来的）迁移零 DNS churn、零传播延迟。
3. **一键安装器的严格 DNS 校验保持正确**：wildcard A 记录指向唯一 IP
   （管理节点）在方案 A 下依然恰恰是真相，installer 不需要为此放松任何校验。
4. **行业先例**：Dokploy 的 Swarm 模式就是中心 Traefik 终结 TLS + 内部转发的
   拓扑。对中小规模自托管，带宽集中是可接受的代价。
5. cell 节点不需要公网入站 80/443——只需要能被 cell-router 到达（私网/overlay）。
   甚至管理节点与 cell 节点可以跨运营商/跨云，只要 overlay 连通。

诚实的代价：

- **所有租户流量经过管理节点**（带宽 hairpin），管理节点在流量路径上
  （但它今天本来就在——单机时代 traefik 就在这）。
- **cell-router 是新的关键路径组件**，必须正确处理：流式 body、WebSocket
  upgrade（worker 的 WS/hibernation 依赖它）、背压、XFF 追加、上游超时与
  cell 失联时的快速失败（502/503，不悬挂）。建议用 Rust（与 of-host 同技术栈）
  或经严格 review 的 Node 实现，表面积控制在「Host 提取 + 查表 + 反代」。
- route index 传播的秒级延迟：worker 创建后最多几秒才可路由。这与 DNS 传播
  分钟级相比是数量级优势，但要在 console 创建反馈中如实反映。

### 6.3 方案 B：DNS 直指 + 证书分发（后续演进，本期不实现）

Coolify 与 Dokploy remote-server 的模式：每台节点自己终结 TLS，DNS 直接把
worker 指向所在节点的 IP，流量完全不经过管理节点。对照到我们身上需要：

- 中心 ACME 签发 wildcard 证书后**把证书+私钥分发到每个节点**
  （pull 通道天然加密且按 cell 认证，传输不难；但私钥在 plane 侧落盘 +
  每个节点一份拷贝，攻陷面显著扩大）；
- plane 长期持有 DNS 写权限，为每个 off-primary worker 维护更具体的 A 记录
  （具体记录优先于 wildcard），容忍传播延迟与 Cloudflare API 速率约束；
- 每个节点需要公网入站 443。

何时重新评估：管理节点带宽成为瓶颈、或出现「控制面宕机时业务也必须零影响」
的硬性需求时。方案 A 的 route index 注册表（worker→cell→endpoint）对方案 B
同样必需，所以第一期的投入不会浪费。

### 6.4 明确否决的方向

- **traefik 文件provider 逐 worker 渲染路由**：wildcard 之外生成成千上万条
  `Host()` rule，每次 worker 变更触发全量重渲染+热加载，规模性和健壮性都差。
- **反向 tunnel mesh**（cell 主动建连承载回传流量）：解决 NAT 但引入连接管理、
  多路复用、断线重排的整套复杂度，v1 不值得。
- **per-node 子域命名空间**（`worker.node1.workers.example.com`）：把基础设施
  拓扑泄露进用户可见 hostname，且与单 label wildcard 语义冲突。

## 7. 节点生命周期

### 7.1 注册（enrollment）

全部复用已有 API，新增的只是「远程执行 cell-init 的能力」：

1. 操作者在 console（M2）或 API：`POST /api/v1/cells`（body 含 cellId，
   命名约束同现有 cell id）→ `POST /api/v1/cells/:cellId/token` 取回**只显示一次**
   的 pull token → `PUT /api/v1/cells/:cellId/endpoint` 登记节点地址。
2. cellId 是不可变身份；endpoint 可改（节点换 IP/overlay 重建时更新即可，
   route index 自然收敛）。

### 7.2 节点安装

`scripts/install.sh` 增加 `--role=node`（或独立的 `install-node.sh`，实现上共享
lib）。输入面大幅收缩：

```
--plane-url https://api.example.com   # 即 OPENFLARE_API_HOST 的 /api/internal/ 入口
--cell-id edge-eu-1
--cell-token-file ./cell-token        # 7.1 取得的一次性 token，装完即焚
--advertise-addr 10.8.0.12            # overlay/私网地址，供 route index 登记
```

节点侧 preflight 只做：Docker/compose 可用、 outbound HTTPS 到 plane 通、
token 能成功拉一次 desired state（端到端自检）、advertise 地址本机确实存在。
**不做**：Cloudflare 全部校验、ACME、DNS 探测、端口 80/443 检查（节点不需要
公网入站）、postgres/console 相关的一切。

节点 compose project 只含 cell stack：of-host / cell-controller / of-provider /
of-sql / redis + 一个一次性的远程版 `cell-init`（把现有 init-cell.mjs 泛化：
plane URL 外置化、token 从文件读、配置渲染逻辑原样复用——它已经能把
cell id / 签名公钥 / trusted CIDR 渲染进四个 TOML）。trusted CIDR 在节点上
渲染为 **cell-router 的地址**而非 traefik。

### 7.3 升级

- 第一期：**手动**。节点升级 = 重跑安装脚本（pin 新的 `OPENFLARE_IMAGE_TAG`）。
  安装脚本在拉取前下载并用 cosign 校验该版本签名的 `image-digests.txt`，把四个
  cell 镜像写成 `tag@sha256` 引用；证据缺失或校验失败即中止（见 `docs/image-pinning.md` 的 Worker nodes 一节）。
  管理节点仍由现有 updater 负责，updater 的作用域明确只有管理节点自己。
- 版本偏斜策略：plane 先升，cell 允许落后一个 minor（N-1）。signed snapshot
  的 wire format 演进必须遵守既有 fence/兼容承诺；cell 的能力位
  （`plane_cells.capabilities`，已有机制）上报 format 版本，plane 在 M2 的
  console 里把不兼容节点标红。第一期手动放置意味着「不往不兼容的 cell 放
  新 worker」是操作者责任，console 给警告而不是硬门。
- 共享升级核心的方向决策（`f063290`）与本文档一致：updater 的
  interrupted-job/rollback 语义将来泛化为 per-node job，而不是发明第二套。

### 7.4 token 轮转与吊销

- 重新签发 `POST /api/v1/cells/:cellId/token` 立即替换 hash。现有语义下旧 token
  即刻失效——cell 会在下一次 pull 失败并按快照存续语义进入倒计时。第一期
  接受这个语义（轮转 = 计划内小事），但**文档必须写清**：轮转前确保 cell 在线，
  否则拿旧 token 的离线 cell 回不来。
- 真正的无缝轮转（双 token 宽限）留作开放问题（§10）。

### 7.5 退役（decommission）

显式、手动、有顺序：

1. console/API 标记 cell `draining`（纯元数据；手动放置时代它只是禁止新 worker
   选择的 UI/校验约束）。
2. 操作者把还要的 worker 在其他 cell 重建（接受状态语义，§5），删除原 worker。
3. cell 清空后删除 endpoint 注册、revoke token、删除 cell row（`on delete cascade`
   已存在）。节点机器上的剩余数据卷由操作者自行销毁。

## 8. 数据模型与 API 变更清单

新增（第一期全部）：

```
plane_cell_endpoints (
  cell_id    text primary key references plane_cells(cell_id) on delete cascade,
  endpoints  jsonb not null,        -- ["10.8.0.12:8080", ...] 有序、可多个做后续冗余
  updated_at timestamptz not null default now()
)

plane_edge_tokens (               -- cell-router 的专用凭据，与 cell token 同构
  token_hash text primary key,
  created_at timestamptz not null default now()
)
```

新增/扩展 API：

- `PUT /api/v1/cells/:cellId/endpoint`（admin）— 写注册表。
- `GET /api/v1/cells`（admin）— 列表增强：endpoint、draining、最近上报时间、
  capabilities 摘要（M2 console 的数据源）。
- `GET /api/internal/edge/route-index`（edge token scope）— worker→cell→endpoint
  映射，带版本号/etag。内部不含任何 secret——它本质上是 hostname 路由信息，
  但仍按内部 API 标准鉴权，因为它精确枚举了全部租户 worker 的存在性。
- cell row 增加 `draining` 布尔（或 status 枚举），worker 创建时校验拒绝
  draining cell（手动放置时代的「调度器」一共就这么大）。

不改动：`plane_cell_tokens`、sync/ACK、bundle 分发、cell report——都是现成的。

## 9. 与 one-click-install 分支的接口调整

review 中确认的现状大多**不需要改**，明确列出的少数触点：

1. **无需放松 installer 的 wildcard DNS 校验**（方案 A 下 wildcard 单 IP 依然正确）
   ——这是选方案 A 的直接红利。
2. `cell-init` 泛化为「本地/远程两吃」：plane URL、token 来源、trusted CIDR
   参数化。这是第一期唯一的 install 面实质改动。
3. updater 文档与自检中写明作用域=管理节点；多节点拓扑下它不得尝试 reconcile
   其他机器（现状天然满足，因为 compose project 只覆盖本机）。
4. git-runner 的部署后 probe（`https://<worker>.<base>/`）路径不变——probe 走
   中心 edge，和真实用户流量同路，语义反而更真。
5. `hooks`/console/api 的 exact-host 路由不变；`/api/internal/` 的暴露面已经是
   为远程 cell 设计的，唯一新增是 route-index 端点进入同一前缀。

## 10. 开放问题

1. ~~cell-router 实现语言与 ws 正确性验证方案~~（**已解决**，见 §12：Node 零依赖
   实现 + 原始 TCP 隧道 e2e 测试）。
2. ~~无缝 token 轮转~~（**已解决**：`plane_edge_tokens` 天然支持多 token 并存，
   轮转 = 签新 token → 部署 → 吊销旧 token 的交叠流程，无需宽限窗口机制）。
3. endpoints 多值时的语义（v1 取第一个；冗余/ failover 是方案 B 时代的题）。
4. route index 的推送化（现在秒级轮询足够；将来量大后是否改 SSE/长轮询）。
5. 节点的本地 redis/kvrocks 是否允许替换为外部托管服务（k8s 文档已有外部化
   先例，compose 形态未定型）。
6. 未来做自动调度时的输入：cell report 已有 cpu/rss gauge，但**容量上限**
   （节点总CPU/内存/worker 位数）需要节点安装时登记或上报——这是唯一建议
   现在就提前埋下的字段（endpoints 注册时可附带 capacity 元数据，纯记录、
   不参与任何决策）。

## 11. 行业对照（决策记录）

调研了 Coolify 与 Dokploy 的多服务器实现，结论影响了本设计：

| 决策点         | Coolify            | Dokploy remote     | Dokploy swarm                              | 本设计                           |
| -------------- | ------------------ | ------------------ | ------------------------------------------ | -------------------------------- |
| 节点控制通道   | SSH push，无 agent | SSH push，无 agent | swarm join token                           | pull（cell-controller 原生）     |
| TLS 终结       | 每节点自己         | 每节点自己         | **集中 manager**                           | **集中管理节点（A）**            |
| 流量过控制机   | 否                 | 否                 | 是                                         | 是（A）/否（未来的 B）           |
| 自动按资源选机 | **无**             | **无**             | swarm spread（按副本数，**不看实际资源**） | 第一期不做；将来 least-allocated |
| 有状态服务     | 禁止多机部署       | 手动选机           | placement constraints 钉死                 | 放置粘性 + 显式重建              |
| 跨节点加密     | SSH/私网           | SSH/私网           | 官方建议私网或 WireGuard/Tailscale         | 同（§4）                         |

两点值得记录的反直觉事实：

- **「按资源自动选服务器」超越了这两家的实际能力**——Coolify/Dokploy remote
  完全手动，swarm 的 spread 只是副本计数均摊。未来 OpenFlare 即使做最简单的
  「创建时 least-allocated」也已超出业界基准，这支持「第一期不做」的决定。
- 两家对多机构建的硬前提都是 registry；OpenFlare 的 content-addressed bundle
  store 天生内置了这个角色，是架构优势。

## 12. 第一期实现状态（as-built，2026-12-02）

第一期已在 `feat/multi-server` 分支实现。与上文设计的偏差和补充决策记录在此。

### 12.1 已交付组件

| 组件                 | 位置                                                                | 说明                                                                                                                                                                                                                                |
| -------------------- | ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| cell 注册表/生命周期 | `apps/plane/src/admin/cells.ts`                                     | `PUT/DELETE /api/v1/cells/:id/endpoint`（严格校验 host:port、IPv6 方括号、去重、1-8 个）；`PUT /api/v1/cells/:id/status`（ACTIVE/DRAINING）                                                                                         |
| edge token 管理      | `apps/plane/src/admin/edge.ts`                                      | `POST/GET/DELETE /api/v1/edge/tokens`，hash-only 存储，明文仅签发时返回一次                                                                                                                                                         |
| route index          | `apps/plane/src/routes.ts`                                          | `GET /api/internal/edge/route-index`，edge token 鉴权（sha256 查库，无比较 oracle）；version 为内容 sha256 前 32 hex，不变可跳过；ETag 由每表计数器与数据库 epoch 组成，恢复后不会重复旧值                                          |
| enrollment discovery | `GET /api/v1/enrollment-info`                                       | 返回签名公钥+keyId（设计稿未列出，实现时发现节点自举必需）                                                                                                                                                                          |
| cell-router          | `apps/cell-router/`                                                 | **Node 零依赖 `.mjs`**（非设计稿倾向的 Rust）——与 updater/git-runner 同构；10 个行为测试含原始 WebSocket 隧道                                                                                                                       |
| compose/traefik      | `docker-compose.all-in-one.yml`                                     | wildcard 上游 `of-host:8080` → `cell-router:8791`；init-cell 自动注册本地 endpoint + 签发 write-once edge token（edge-secrets 卷）                                                                                                  |
| 节点安装             | `scripts/install-node.sh` + `deploy/docker/node/docker-compose.yml` | 7 服务 cell 栈、状态 bind-mount 在 `$OPENFLARE_NODE_ROOT`、https 强制、ingress 只发布在朝向管理节点的接口上（通配绑定需显式 `--allow-wildcard-bind` opt-in 且端口防火墙限制到 trusted CIDR；`OF_BIND` 缺失时 compose 渲染直接失败） |
| 管理侧 provisioning  | `scripts/enroll-node.sh`                                            | 建 cell + 注册 endpoint + 签 token + 读 enrollment-info，输出节点环境                                                                                                                                                               |
| console              | `apps/console/app/pages/cells.vue`                                  | `/cells` 管理页：状态徽章、endpoint 编辑、drain/activate、输入 cell 名称确认的「标记为丢失」；worker 创建对话框对 draining cell 提前警告                                                                                            |

### 12.2 实现期发现的关键约束（设计稿未预见）

1. **cell 二进制对非 loopback HTTP fail-closed**：`of-host` 的 `[bundles]/[assets]`
   baseUrl 和 cell-controller 的 `control_plane_url` 都拒绝非 loopback 明文 HTTP。
   因此远程节点**只能**用 HTTPS 连 plane（即 `OPENFLARE_API_HOST` 的 exact-host
   ingress——它存在的意义在此兑现）。模板因此参数化为
   `__CONTROL_PLANE_URL__`/`__ALLOW_INSECURE_HTTP__`（all-in-one 渲染值不变）。
2. **Docker 出口 NAT 改变 trusted-CIDR 推导**：cell-router 从 compose 网络出访时
   源地址被 masquerade 成管理宿主机**公网 IP**，但 XFF 链里保留的是 Traefik 的
   pinned compose IP（172.31.42.250）。节点端 client-IP 信任列表因此必须是两者
   的并集——`client-ip-config.mjs` 已扩展为逗号分隔列表校验，
   `--trusted-cidr`（管理节点出口）+ `--traefik-ip`（默认 pinned 值）在安装时合成。
3. **lazy-cell 语义必须保留**：cell 在首次 publish 时惰性建行，因此 draining 校验
   只对**显式注册且为 DRAINING** 的 cell 拒绝创建（409 `OF_CELL_DRAINING`）；
   未注册的 cell 按 ACTIVE 处理，全部为建议性预检，无行锁——drain 是运维流程，
   毫秒级竞态无正确性权重。

### 12.3 明确的设计遵循

- 未知 hostname 落到 fallback cell 由 of-host 自己回答「未知/过期 worker」——
  edge 不发明答案；worker 存在但 cell 无 endpoint 时 router 直接答 503（unwired），
  与「查无此人」严格区分。
- WebSocket 隧道不做空闲超时（hibernation 安全：休眠是合法状态），但并发隧道
  数有上限（`EDGE_MAX_TUNNELS`，默认 4096；超限直接 503），避免未认证客户端
  通过 fallback cell 无限堆积隧道耗尽 edge 的文件描述符；HTTP 有空闲超时
  （默认 120s）。
- 上游连接被拒（升级时 of-host 正在重建）时，请求在 router 里等待并只重试
  _连接_：连接建立之前不读取请求体，所以请求体绝不会发送两次。等待时长
  （`EDGE_UPSTREAM_HOLD_MS`，默认 60s，0 关闭）和同时等待的请求数
  （`EDGE_UPSTREAM_HOLD_MAX_REQUESTS`，默认 2000）都有上限，超出直接
  503 + Retry-After。连接已建立后的失败仍只对无请求体的幂等请求重放。
- XFF 只追加不替换；hop-by-hop 头（含 Connection 提名头）不过代理。
- 单节点拓扑 = 多节点拓扑（本地 cell 就是 fallback cell），无特例。

### 12.4 暂未实现（设计稿内但推迟）

- cell token 的**注册驱动签发**（enrollment token 一次性交换）：当前 flow 是管理
  侧直接操作 admin API（enroll-node.sh 封装）。一次性 enrollment token 仍是值得
  做的安全收紧，但不阻塞第一期。
- console 的 edge token 管理 UI（目前仅 API）。
- 节点容量元数据登记（开放问题 6 的预埋字段）。

### 12.5 多节点 enrollment 端到端验证（#330，compose 单层近似）

`scripts/verify-multi-node.mjs` + `docker-compose.test.node-enrollment.yml` 在
e2e-all-in-one lane 内对**操作者真实使用的 enrollment 路径**做端到端验证：
管理侧原样执行 `scripts/enroll-node.sh`（建 cell、注册 endpoint、签 token、读
enrollment-info），其输出再用 admin API 交叉核对；节点侧用
`scripts/install-node-render.mjs`（install-node.sh 的渲染器）渲染四份配置，按
install-node.sh 的 write-once 布局物化 secret/目录，然后才启动第二个 cell
（of-host-b + cell-controller-b + plane-loopback-b）。断言覆盖：per-cell
publication 被 enrolled cell 自己 ACK（APPLIED）；worker 经 cell-router 按 cell
正确路由、双向无串扰；cell 心跳在 plane metrics 读路径可见（source=runtime）；
伪造/被轮转吊销/跨 cell 的 token 在拉取边界一律 401；轮转吊销后运行中的 cell
拉不到新 desired（never ack）但继续服务最后快照（fail-closed）；cell 死亡后边缘
快速 502（绝不 black-hole）、plane 侧 metrics 读路径回落到无报告状态；重启后
**无需重新 enrollment** 即可回归。随后同一 harness 只停止本地 cell-controller，
让 of-host 继续服务最后快照：过期 freshness fence 先被 409 拒绝，再用静止后的
精确 poll 时间宣告 `LOST`；无状态 worker 在目标 cell ack 后无需源 cell ack 即完成
迁移并经 edge 继续服务，而失控源仍短暂服务旧副本。controller 重新上线但 cell 仍是
`LOST` 时，它只 ACK 空的完整替换文档并停掉旧副本；明确 reactivate 后未迁走的 worker
恢复，已迁走的 worker 仍归目标 cell。

**这一层不覆盖什么**（诚实边界，需要真机 drill 才能断言）：

- 拉取路径是 plaintext loopback 而非 TLS——compose 内 plane 不提供 TLS，所以
  enrolled 配置渲染的是与 all-in-one 自身相同的 plane-loopback 转发模式。
  传输层之后的所有环节（token 认证、签名快照验证、pull/ack、artifact 拉取）
  完全一致。TLS 传输本身由 e2e-tls-edge lane 在边缘侧覆盖。
- 单内核单 dockerd：没有真实网络分区行为、异构架构、独立故障域。
- OS 级安装器（install-node.sh 的 compose project 管理、对宿主机的改动）按步骤
  镜像执行但并未作为整体执行——它需要 root、https 和第二台机器。其
  render+materialize 步骤是真实跑过的。
- cell-b 是最小服务 cell（of-host + cell-controller）：KV/D1/R2/queue/DO 等
  binding 数据面不在 enrollment/路由的验证面内，其二进制本身与 cell 无关，
  已由 local cell 的矩阵覆盖。

### 12.6 测试覆盖分层（2026-12-06 补）

多服务器正确性按「无需双机即可验证」分层覆盖，剩余部分才是 drill-only：

| 层               | 覆盖                                                                                                                                                                                                                                                                                                 | 位置                                                                                                                    |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| 渲染/静态        | 模板渲染零未解析占位符（scale-to-zero 漂移类）、node compose 结构（状态包含、单端口发布、密钥不入 argv、compose 必需变量 ⊆ 安装器持久化变量）、ingress 绑定门（通配/畸形绑定在 preflight 与探针前拒绝、无 `--bind` 时检测或拒绝、持久化 `.env` 的旧通配值同样被拒绝、compose 缺 `OF_BIND` 渲染失败） | `scripts/test/install-node-render.test.mjs`、`scripts/test/node-compose.test.mjs`、`scripts/test/install-node.test.mjs` |
| 失败分类学端到端 | 无 endpoint cell → 503 unwired；endpoint 死上游 → 502（开启升级 hold 时为 hold 到期后的 503 + Retry-After）；DRAINING → 409 拒绝新建                                                                                                                                                                 | `scripts/verify-multi-cell-routing.mjs`（all-in-one lane）                                                              |
| enrollment 链    | enroll-node.sh 真跑 → admin API 交叉验证 → 铸出 token 探 cell pull API（正/负/跨 cell scoping）→ 输出喂渲染器                                                                                                                                                                                        | `scripts/verify-enroll-node.mjs`（all-in-one lane）                                                                     |
| 正路径端到端     | 非本地 cell 的 worker：per-cell publication APPLIED ack → cell-router 200 → 本地 cell 直连 404 排除                                                                                                                                                                                                  | `scripts/e2e-multi-node.mjs`（e2e-multi-node lane，`docker-compose.test.multi-cell.yml` 叠加第二套独立 cell 栈）        |

**单宿主机多节点 lane 的诚实边界**：跨机网络、pull 路径 TLS（与 all-in-one
同一个 plane-loopback 权衡——of-host 对非 loopback 明文 fail-closed 且无逃生门，
TLS shim 不可行除非削弱运行时）、OS 级 preflight，仍是真双机 drill-only。
节点数据面别名冲突（`of-sql.openflare.svc`/`silo.openflare.svc` 硬编码于共享模板）
以 per-netns extra_hosts 遮蔽解决，与 containers overlay 同一手法。

drill-only 清单：install-node.sh 全链路（含 docker 安装探测）、真实 HTTPS enrollment、
防火墙/NAT/overlay 网络现实、证书校验行为（tls-edge lane 的 pebble 可覆盖大半）。
前三项现由 §12.7 的真机演练脚本覆盖；跨物理机的 NAT/overlay 与 VM 级 OS preflight
（`--vm`）仍待第二台机器。

### 12.7 真机多节点演练（`scripts/drill-multi-node.sh`，2026-12-15）

在一台已装好的 all-in-one 管理节点上，以 root 运行：

```bash
sudo bash scripts/drill-multi-node.sh [--plane-url https://<api-host>] [--repo <checkout>] [--vm] [--keep]
sudo bash scripts/drill-multi-node.sh --cleanup   # 清理 --keep 留下的资源
```

远端节点是同机的 LXD 系统容器（`--vm` 换成 VM）：独立网络命名空间、独立 dockerd、
LXD 网桥上的独立 IP。与 compose lane 不同，这里**不做任何镜像/替身**：
`enroll-node.sh` 与 `install-node.sh` 原样执行，cell 经真实公网 HTTPS 拉取，
分区是 `DOCKER-USER` 里的真实丢包。plane 侧步骤（`scripts/drill-multi-node.mjs`）
在 plane 容器内用 admin token 调 API。15 步依次为：preflight、network、launch、
provision、enroll、install、heartbeat、deploy（APPLIED ack + 经 edge 出 200）、
host-metrics（Hosts 节点列表出现该节点）、partition（edge 应答 5xx，新 deploy 不被 ack）、
heal（恢复后收敛）、revoke（轮换 token：旧 token 401，最后快照继续服务）、
reprovision（写入新 token 后收敛）、reboot（重启后免重新 enrollment 回归）、cleanup。
任一步失败即跳过后续，报告与节点 compose 日志落在 `/var/tmp/of-drill/<时间戳>/`。

**前置条件**

- 必须开启 `OPENFLARE_API_HOST`（`ofctl config set OPENFLARE_API_HOST <host>`）：
  console 域名**不**代理 `/api/internal`（未认证访问回 `401 OF_SESSION_REQUIRED`），
  远端节点只能走这条 opt-in 的 plane API 路由。preflight 会比对公网 URL 与 plane
  loopback 对同一未认证 pull 请求的应答（错误码 + 状态码），不一致即拒绝并提示。
- 该域名不能有 AAAA 记录：`install-node.sh` 对 IPv6 plane 主机报 `E_IPV6_UNSUPPORTED`。
- Rust cell 二进制只信 webpki 根证书，plane URL 必须是公开签发的证书，不能用自签 CA。
- `--repo` 应与管理节点版本一致（节点模板须匹配其镜像）。

**演练发现并已修复的问题**

| 问题                                                                                                                | 影响                                                                  | 修复                                                                                                              |
| ------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `install-node.sh` 只 `mkdir -p` 共享 run 目录（0755），cell-controller 要求 `[[pods]].dir`（`pod-delivery`）为 0700 | 所有远端节点 cell-controller 反复拒绝 pod-0 目录（健康检查仍绿）      | 与 all-in-one `init-cell` 一致地 `chmod 700` `pod-delivery`/`render-inputs`/`listeners`；测试锁定两边目录清单一致 |
| node compose 的 cell-controller 未挂载 of-host 数据目录，而共享配置 `[objstore.fs] root = "/host-data/objstore"`    | 所有远端节点 objstore 初始化失败，AE_QUERY 被静默禁用（健康检查仍绿） | 与 all-in-one 一致地把 of-host 的 `/data` 只读挂到 `/host-data`；测试锁定挂载源与只读                             |
| 首次启动时 controller 可能先于 of-host 创建 `objstore/`，在只读挂载上 mkdir 失败（EROFS）                           | 同上，且重启后才恢复                                                  | 与 `init-cell` 一致，安装器预建 `data/objstore` 并把 `data`、`data/objstore` 收紧到 0700；测试锁定                |
| 演练脚本自身：partition 步客户端 30s 超时短于 cell-router 升级 hold（默认 60s，黑洞连接在 hold 到期后才回 503）     | 误报 FAIL                                                             | 读取 router 的 `EDGE_UPSTREAM_HOLD_MS`，按 hold + 30s 等待                                                        |

前三项都不让任何健康检查变红，因此演练在 heartbeat 步额外检查节点 controller 启动日志
（`objstore init failed`、`dir: mode … != 0700`），出现即判 FAIL。

**观察到、不在本仓库修复的问题**：runtime 仓库 of-container-agent 的租户隔离规则
所有权解析期望 `-i <bridge>` 在 `-d <cidr>` 之前，而 `iptables -S` 输出顺序相反，
deny 规则永远不被识别为自有、每轮被重复插入（测试环境 `DOCKER-USER` 累积约 6.5 万条，
列表一次约 10s）。另行在 runtime 仓库修复。

**结果**

v0.17.0 管理节点 + Ubuntu 24.04 LXD 容器节点，打上上述修复后完整跑一遍（不带 `--keep`）：

| 步骤         | 结果 | 秒  | 关键观测                                                  |
| ------------ | ---- | --- | --------------------------------------------------------- |
| preflight    | PASS | 1   | 公网 plane URL 与 loopback 应答一致                       |
| network      | PASS | 11  |                                                           |
| launch       | PASS | 47  |                                                           |
| provision    | PASS | 66  |                                                           |
| enroll       | PASS | 4   | admin API 交叉验证 endpoint                               |
| install      | PASS | 79  | 经公网 HTTPS 拉取                                         |
| heartbeat    | PASS | 34  | controller 启动日志无缺陷                                 |
| deploy       | PASS | 17  | 远端 cell 16s 内 APPLIED，经 edge 出 200                  |
| host-metrics | PASS | 6   | Hosts 节点列表出现该节点                                  |
| partition    | PASS | 110 | edge 在 62.6s（hold 60s）回 503；新 revision 保持 PENDING |
| heal         | PASS | 19  | 恢复后 7s APPLIED                                         |
| revoke       | PASS | 47  | 旧 token 401，最后快照继续服务                            |
| reprovision  | PASS | 23  | 新 token 写入后 10s APPLIED                               |
| reboot       | PASS | 55  | 重启后免重新 enrollment 回归服务                          |
| cleanup      | PASS | 46  | cell、team、实例、防火墙规则全部清除                      |

修复前同环境的失败依次为：network（脚本自身 pipefail）、install（误用 console 域名）、
controller pod 目录 0755、partition（hold 等待不足）、objstore 首启竞态。
