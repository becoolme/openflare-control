# 一键安装、域名绑定、证书签发与 GitHub 自动部署实施文档

状态：主体已实现；本文兼作行为文档。文中描述未加标注的能力即为当前代码行为。
适用范围：Docker Compose all-in-one 单机部署

已知未完成项（除这些以外不要假设其他缺口）：

1. custom domain 完整生命周期属于第二阶段（§15），第一版不实现。

> 里程碑章节（§21）描述的是实施时的排序，不代表当前进度。

## 1. 背景

`openflare-control` 具备：

- Docker Compose all-in-one 部署形态；
- plane / console / updater / cell 的完整 release train；
- console 中的 worker hostname 管理；
- 创建 worker 时自动附加默认 hostname；
- file-provider Traefik TLS 边缘入口；
- 基于 git tag 和 GHCR 镜像的升级机制。

第一版把这套形态补成“一键安装后生产可用”：

1. release asset `install.sh` 一键安装器；
2. wildcard `Host()` router + DNS-01 泛域名证书签发；
3. `plane_hostnames.hostname` 全局唯一约束和显式迁移门（§6.5）；
4. 域名解析校验、Cloudflare 状态校验和明确的错误反馈；
5. worker hostname 冲突、保留子域名、Cloudflare 代理模式等边界定义；
6. installer 输入变量、compose 变量、Traefik 配置和 updater 之间的完整契约；
7. updater 在新 release 引入新必填配置时 fail closed。

## 2. 第一版目标

用户在一台 Linux VPS 上：

1. 在 Cloudflare 准备 worker wildcard DNS 记录（或显式允许 installer 创建）以及 console/api/webhook 等管理面 exact 记录；
2. 运行一条安装命令；
3. installer 自动完成 Docker/compose、release checkout、secrets、Traefik、证书申请和服务启动；
4. 浏览器通过 HTTPS 打开 console；
5. 创建 worker 后自动得到一级子域名，例如 `demo.example.com`；
6. `https://demo.example.com` 可以直接访问；
7. 证书自动续期；
8. 后续可以继续使用 updater 做 release train 升级；
9. DNS、证书、Cloudflare 代理、端口冲突等失败路径都有明确状态和下一步；
10. 可选启用 GitHub push 自动构建和部署 worker（Docker 单机模式）。

### 2.1 安装前检查清单

运行 installer 前，先完成以下 Cloudflare 准备。installer 会 fail closed，但不会替 operator 修正这些前提；`--create-dns` 的唯一例外是 worker wildcard `A` 记录。

1. **DNS 记录**：
   - worker zone 中 `*.<worker-base-domain>` 必须最终恰好有一条指向服务器公网 IPv4 的 `A` 记录；可以预先创建，也可以显式传 `--create-dns` 授权 installer 创建/修正这一条记录。
   - 为已启用的管理 host 准备 exact `A` 记录：`OPENFLARE_CONSOLE_HOST`（默认 `console.<base-domain>`）、`OPENFLARE_API_HOST`（如设置）、`OPENFLARE_GITHUB_WEBHOOK_HOST`（如启用 gitdeploy，默认 `hooks.<base-domain>`）。这些记录的值必须也是服务器公网 IPv4。即使传入 `--create-dns`，installer 也不会创建或修改非 wildcard exact record；对 console/API host，当 host 不在 worker wildcard coverage 内且记录缺失时，preflight 以 `E_CLOUDFLARE_DNS` 失败（例如 `error[E_CLOUDFLARE_DNS]: missing required A record for dash.example.com; exact management records are not created automatically`）。webhook host 同样必须在启用 gitdeploy 前准备好，否则 webhook route 没有公共 DNS 入口。如果某个管理 host 故意配置为 worker base domain 下的一级名称，worker wildcard 可以覆盖它；base domain 与 worker base domain 分属两个 zone 时没有这种覆盖，exact records 必须事先存在。
   - proxied edge mode 下，上述 wildcard 和管理 host 记录都必须 `proxied=true`（橙色云）。一部分记录 proxied、一部分 DNS only 会被识别为 mixed mode，而不是“proxied mode 的例外”。
   - 删除这些名称上的 `AAAA` 记录；第一版 IPv4-only。wildcard/console/api 上的 `AAAA` 会以 `E_IPV6_UNSUPPORTED` fail closed；webhook 上的 `AAAA` 同样会把 IPv6 客户端导向安装无法服务的地址族。
2. **Cloudflare API token**：`OPENFLARE_CLOUDFLARE_ZONE_API_TOKEN` 与 `OPENFLARE_CLOUDFLARE_DNS_API_TOKEN` 可以是同一个 token。若拆成两个 token，zone token 至少承担 zone lookup 所需的 `Zone → Zone → Read`，DNS token 至少承担记录读取/写入所需的 `Zone → DNS → Write`（Cloudflare 部分 UI 称为 `Edit`）；其余 SSL 读取权限可以分布在任一侧，但两个 token 合起来必须对**每个相关 zone**（base domain zone，以及不同的 worker base domain zone）覆盖全部四项：
   - `Zone → Zone → Read`
   - `Zone → DNS → Write` / `Edit`
   - `Zone → SSL and Certificates → Read`
   - `Zone → Zone Settings → Read`
3. **SSL/TLS mode**：每个承载 proxied record 的 zone 都必须设置为 `Full (strict)`；base/management zone 与 worker zone 分开时两者都要检查。新加入 Cloudflare 的 zone 常见默认值只是 `Full`，不要假设已经满足。只能在 Cloudflare dashboard 手工设置：`SSL/TLS → Overview → Full (strict)`。installer 所需权限不包括 `Zone Settings Write`，installer 也不提供修改该设置的入口。不要使用 `Full` 或 `Flexible`。
4. **Universal SSL**：刚加入 Cloudflare 的新 zone 的 Universal SSL edge certificate 可能需要数分钟才会变为 active。只要 zone 承载 proxied record，installer 就会检查 Universal SSL enabled 且 universal certificate pack active；pending 时等待 issuance 完成后重跑 installer，不要改用 `Flexible` 绕过。

## 3. 非目标

第一版不做：

- 多级 worker 域名，例如 `<worker>.workers.example.com`；
- 任意外部 custom domain 的完整生命周期；
- preview worker hostname；
- 多机 cell 调度或 Kubernetes 一键安装；
- Cloudflare Tunnel 自动配置；
- 自动购买/注册域名；
- apex `example.com` 到 console 的默认跳转；
- 非 Cloudflare DNS provider 的专门 UI。Traefik/lego 的环境变量可以作为高级路径透传；
- Kubernetes 的 GitOps/build job 集成；
- PR preview deployment。第一版只处理已绑定分支的 push。

这些能力可以后续扩展，但不能阻塞第一版闭环。

## 4. 冻结的架构决策

| 决策                 | 结论                                                                                        |
| -------------------- | ------------------------------------------------------------------------------------------- |
| 单机部署形态         | 继续使用 Docker Compose all-in-one，不引入 Swarm                                            |
| 默认域名层级         | 只使用各自 zone 下的一级子域名，worker hostname 不得再嵌套                                  |
| worker 域名          | 第一版使用 `<worker>.<worker-base-domain>`                                                  |
| worker namespace     | managed hostname 必须全局唯一，冲突返回明确 409                                             |
| console 域名         | TLS 模式下必填，默认建议 `console.<base-domain>`                                            |
| cell API 域名        | 默认不公开；启用时建议 `api.<base-domain>`，且只暴露 `/api/internal/*`                      |
| 边缘代理             | 继续使用 Traefik，但边缘路由全部由 file provider 生成                                       |
| Docker API           | Traefik 不使用 Docker provider，不接触 Docker socket；移除该攻击面                          |
| 主证书路径           | Cloudflare DNS-01 签发 `*.<worker-base-domain>` 泛域名证书                                  |
| console/api 证书     | 第一版保留 exact certificate，不依赖 wildcard 复用行为                                      |
| 证书权威             | Traefik ACME storage，plane 不复制私钥                                                      |
| DNS 权威             | Cloudflare authoritative DNS 和 installer 记录的 edge 配置                                  |
| hostname intent 权威 | plane Postgres，数据库唯一约束是最终防线                                                    |
| worker 路由          | Traefik v3.7+ 一级 wildcard `Host` router，不再是任意 `PathPrefix` catch-all                |
| custom domain        | 第二阶段通过 exact-host route/edge-sync 实现                                                |
| GitHub 自动部署      | Docker 单机可选 profile；plane 管 webhook/job，独立 runner 管执行                           |
| 不可信构建           | build container 不持有 plane/GitHub 凭据、不挂 Docker socket；runner 做 artifact 验证和上传 |
| 更新机制             | 继续复用现有 git checkout + release train updater，但增加配置 reconcile gate                |

## 5. 已核实的协议和平台事实

实施时按以下事实设计，不要再沿用旧假设：

1. Traefik ACME 只会从 `tls.domains` 或 `Host()` / `HostSNI()` 推导证书域名；`PathPrefix('/')` 不提供域名。
2. Traefik v3 没有可依赖的“任意 SNI 首次握手自动签发”模式。
3. `HostSuffix` 不是 Traefik v3 的合法 HTTP matcher。
4. Traefik v3.3 的 `Host()` 不支持 wildcard；v3.7.0 起，`Host('*.example.com')` 支持一级 wildcard，且默认使用 v3 rule syntax。
5. `*.example.com` 匹配 `foo.example.com`，不匹配 `example.com` 或 `foo.bar.example.com`。
6. Cloudflare wildcard DNS 在 DNS 层可以匹配更深层级，但 Universal SSL 只覆盖 apex 和一级 wildcard。
7. Cloudflare proxied wildcard 对普通套餐可用，但 partial/CNAME setup 不适用；第一版只承诺 full setup。
8. Cloudflare proxied 模式下 TLS-ALPN-01 不会到达源站；源站 wildcard certificate 必须走 DNS-01。
9. Cloudflare `Full (strict)` 要求源站证书有效且匹配请求 host；不能使用 Flexible。
10. lego 的 Cloudflare provider 使用 `CF_DNS_API_TOKEN`，可选 `CF_ZONE_API_TOKEN`；这些变量支持 `_FILE` 后缀。
11. root domain 和 wildcard 放在同一张证书中会触发两个同名 `_acme-challenge` TXT 记录；虽然 RFC 合法，但会增加 provider/缓存/清理竞态。第一版不为 tenant 证书默认包含 apex。

## 6. 域名模型

### 6.1 默认布局

假设用户输入：

```text
example.com
```

默认得到：

```text
console.example.com      # console
api.example.com          # 可选，仅 remote cell 需要时启用
<worker>.example.com     # worker
```

worker hostname 只允许一个 label：

```text
demo.example.com         # 允许
api-v2.example.com       # 允许
demo.apps.example.com    # 不允许
```

实现上必须在 plane 层强制校验：去掉 worker base suffix 后，剩余部分不得包含 `.`。

### 6.2 独立 worker base domain

第一版可以把 console 和 worker 放在同一个根域下，适合个人或单团队自托管。

如果面向不可信多租户用户，建议拆成两个独立 Cloudflare zone：

```text
console.example.com
api.example.com
<worker>.exampleapps.com
```

配置项：

```env
OPENFLARE_BASE_DOMAIN=example.com
OPENFLARE_WORKER_BASE_DOMAIN=example.com
```

默认两者相同；运营商可以显式把 `OPENFLARE_WORKER_BASE_DOMAIN` 改成独立域名。这里的“独立域名”指 **独立 Cloudflare zone 的 apex**，不是 `apps.example.com` 这种普通子域。否则：

- `*.apps.example.com` 是二级 wildcard；
- `example.com` 的 Universal SSL 不覆盖它；
- DNS-01 还可能落在不同 zone/token 权限边界内。

拆域的额外安全理由是 Cookie 隔离：同一根域下的 worker 可以设置 `Domain=example.com` Cookie，影响 console 或其他子域。console 的登录会话使用 `__Host-of_session` Cookie（`Secure`、`Path=/`、不带 `Domain`），子域 worker 无法覆盖它；仍建议 worker 使用独立根域。

### 6.3 保留子域名

默认保留：

```text
console
api
www
mail
smtp
imap
pop
auth
admin
status
traefik
dashboard
hooks
```

配置项：

```env
PLANE_RESERVED_WORKER_LABELS=console,api,www,mail,smtp,imap,pop,auth,admin,status,traefik,dashboard,hooks
```

plane 在创建 worker 或 hostname 时拒绝，而不是依赖 Traefik 路由优先级掩盖冲突。

installer 的验证 worker 使用随机名，例如 `install-probe-<random>`，验证完成后删除；不长期保留 `hello`。因此 `hello` 不必默认保留，但如果 operator 选择保留 hello worker，则必须把 `hello` 加入 reserved labels。

### 6.4 hostname 规范化和校验

所有 managed/custom hostname 统一经过同一组 helper，不允许各路由自行解释：

- lowercase；
- 去掉尾部 `.`；
- 拒绝 scheme、path、port、空白；
- 拒绝空 label、连续 `..`、下划线、`*`；
- 单 label 长度 1–63；
- 全名最长 253；
- label 不得以 `-` 开头或结尾；
- 非 ASCII 必须先转 punycode；Traefik matcher 不直接支持非 ASCII；
- 不得是 IP 地址；
- managed hostname 必须严格以 worker base suffix 结尾；
- 去掉 suffix 后必须恰好是一个 label。

建议在 `apps/plane/src/admin/context.ts` 提供：

```text
normalizeBaseDomain()
validateManagedHostname()
validateCustomHostname()
assertNotReservedLabel()
```

`workers.ts` 和 `config.ts` 都必须使用这些 helper。

### 6.5 hostname 全局唯一性和迁移门

当前行为：

1. managed/custom 两条路径统一走 `claimHostname()`；数据库全局唯一索引 `plane_hostnames_hostname_unique` 是最终防线，`23505` 映射为 409；`isHostnameTaken` 只用于提前返回友好错误；
2. 干净数据库在 boot 时直接获得唯一索引；含有重复或非规范化行的旧数据库**保持可启动**（plane 只发 warning），但不隐式删除或改写用户数据；
3. 写入门（write gate）：只要索引缺失、或仍有 canonical 重复/非法行/待规范化行，所有 hostname 写入路径 fail closed：

   ```text
   503 OF_HOSTNAME_MIGRATION_REQUIRED
   ```

   读取路径不受影响——已有 worker 的 hostname 查询、路由渲染和流量分发全部继续工作，只有创建/修改 hostname 的写操作被拒绝。干净的判定结果按进程缓存；脏判定不缓存，迁移完成后同一进程内写入即恢复，不需要重启 plane；

4. 修复路径是显式的 operator 迁移，不是 boot 隐式行为。先在 plane 容器内 dry-run 审计：

   ```sh
   docker compose --env-file /var/lib/openflare/.env -f docker-compose.all-in-one.yml \
     exec plane sh -c 'DATABASE_URL=$(cat /run/secrets/database_url) node dist/migrateHostnames.js'
   ```

   输出重复组、非法行和可自动规范化的行。重复/非法行必须**人工**解决（删除或改名冲突 hostname），迁移工具永远不删除用户数据；大小写、尾部根点、Unicode→punycode 这类纯表示层差异由迁移自身改写。清理干净后执行：

   ```sh
   docker compose --env-file /var/lib/openflare/.env -f docker-compose.all-in-one.yml \
     exec plane sh -c 'DATABASE_URL=$(cat /run/secrets/database_url) node dist/migrateHostnames.js --apply'
   ```

   `--apply` 在单个事务内规范化行并创建唯一索引；仍有阻塞问题时整体 blocked、不改任何行。

### 6.6 现有 hostname 生产者清单

| 生产者                   | 第一版处理                                                          |
| ------------------------ | ------------------------------------------------------------------- |
| console                  | exact host route，必须配置                                          |
| remote cell internal API | 默认不生成 route；启用后 exact host route，只允许 `/api/internal/*` |
| managed worker hostname  | wildcard worker route                                               |
| custom worker hostname   | 第二阶段 exact-host route                                           |
| preview hostname         | 第一版不支持；plane 当前也不发射 `workers[].preview`                |
| `of` CLI                 | 第一版不新增 tenant hostname；后续 CLI 走 console/plane 认证入口    |
| unknown host             | 不得进入 worker；返回 404/502，不触发证书申请                       |

## 7. Cloudflare DNS 和代理模式

### 7.1 用户需要配置的记录

worker wildcard 的最低要求：

| 类型 | 名称 | 值          | 代理状态            |
| ---- | ---- | ----------- | ------------------- |
| `A`  | `*`  | 服务器 IPv4 | Proxied 或 DNS only |

管理面 exact host 也需要按启用功能准备：

- `OPENFLARE_CONSOLE_HOST`：总是需要；
- `OPENFLARE_API_HOST`：仅在设置时需要；
- `OPENFLARE_GITHUB_WEBHOOK_HOST`：仅在启用 gitdeploy 时需要。

每个管理 host 要么已经有一条指向服务器公网 IPv4 的 exact `A` 记录，要么作为 worker base domain 下的一级名称明确由 worker wildcard 覆盖。installer 只 reconcile worker wildcard；即使传入 `--create-dns`，也不会创建或修改非 wildcard exact record。base domain 和 worker base domain 分属两个 Cloudflare zone 时，`console.example.com`、`hooks.example.com` 这类 base/management 名称不在 `*.<worker-base-domain>` coverage 内，exact `A` 记录必须事先存在。console/API 记录缺失时 preflight 以 `E_CLOUDFLARE_DNS` 失败，典型错误是 `error[E_CLOUDFLARE_DNS]: missing required A record for <host>; exact management records are not created automatically`；webhook 记录也必须由 operator 准备，否则启用 gitdeploy 后 webhook route 没有公共 DNS 入口。

proxied edge mode 下，worker wildcard 和上述管理 host 记录都必须是 `proxied=true`。console/API exact record 已存在时 installer 保留并验证其 proxied 状态，不会替 operator 翻转橙色云；webhook exact record 也不会由 installer 创建或翻转，operator 必须提前把它设为 `proxied=true`。一部分 proxied、一部分 DNS only 构成 mixed mode，而不是 proxied mode 的例外。

第一版明确只支持 IPv4：

- Traefik 只发布 `0.0.0.0` 的 80/443 绑定，installer 只验证 wildcard `A` 记录；
- 如果 wildcard 或 console/api 精确 host 上已存在 `AAAA` 记录，IPv6 客户端（以及 proxied 模式下 Cloudflare 边缘回源）会被导向安装无法服务的地址族，installer 会以 `E_IPV6_UNSUPPORTED` 明确失败，提示先删除 `AAAA` 记录，而不是给出内部错误；
- 不支持 IPv6-only / NAT64 环境；双栈支持留待后续版本单独设计和实测。

说明：

- `*.example.com` 不覆盖 apex `example.com`；
- 第一版不默认配置 apex 跳转；
- 已存在的精确记录优先于 wildcard；
- Cloudflare DNS wildcard 在 DNS 层可能匹配更深层级，但平台仍禁止多级 worker hostname；
- 如果 console/API 使用精确记录而不是 wildcard 覆盖，也必须逐一验证。

### 7.2 DNS only 模式

流量路径：

```text
browser → server → Traefik → of-host
```

特点：

- 服务器 IP 直接暴露；
- 浏览器看到 Traefik 的 Let’s Encrypt 证书；
- 安装器可以用“解析结果是否等于服务器公网 IP”直接验证。

### 7.3 Proxied 模式

流量路径：

```text
browser → Cloudflare edge → server → Traefik → of-host
```

要求：

- Cloudflare zone 必须是 full setup；
- 每个承载 proxied record 的 zone 的 SSL/TLS mode 必须是 `Full (strict)`；worker zone 和 base/management zone 分开时，两者都必须检查；
- 每个承载 proxied record 的 zone 必须启用 Universal SSL，且 universal certificate pack 已 active；
- 源站防火墙/安全组必须允许 Cloudflare IP 段访问 80/443；
- 不能使用 Flexible；
- 源站证书必须通过 DNS-01 签发；
- Traefik/of-host 必须正确还原客户端 IP：proxied/mixed 模式下 of-host 使用 `cloudflare` client-IP policy，只在相邻 XFF hop 属于已渲染 Cloudflare edge CIDR 时信任 `cf-connecting-ip`；直连流量回退到 XFF 推导。

`Full (strict)` 是手工前提，不是 installer 可以代为修改的 DNS 状态：在 Cloudflare dashboard 的 `SSL/TLS → Overview` 中对每个相关 zone 选择 `Full (strict)`。新加入 Cloudflare 的 zone 常见默认值只是 `Full`，不是 strict；不要根据“刚创建的 zone 没有改过设置”推断它已经满足。installer 只读取 zone SSL mode，不会也不应修改它；完成该设置不需要也不应给 installer token 增加 Zone Settings Write。

不能把 `Full` 当作可接受 fallback。proxied 模式下 Cloudflare edge 终止浏览器 TLS，然后向源站发起另一条 TLS 连接；`Full` 只加密这条回源连接，不校验源站证书链或 hostname，因此路径上的 MITM 可以用自签证书冒充源站。`Full (strict)` 同时校验证书链和 hostname；本设计的源站持有 DNS-01 签发的真实公开可信证书，所以 strict 既可行也是必须。

刚加入 Cloudflare 的 zone 的 Universal SSL edge certificate issuance 可能需要数分钟。installer 对承载 proxied record 的 zone 检查 enabled 状态和 certificate pack active 状态；pending 时的修复是等待 issuance 完成后重跑 installer，不是降低 SSL/TLS mode。

proxied 模式下，外部 `curl https://console.example.com` 只能证明 Cloudflare edge 正常，不能证明源站证书正常。post-check 必须分别检查边缘和源站。

### 7.4 Cloudflare SSL/TLS 状态校验

installer 需要校验：

- zone active；
- wildcard record 存在且内容正确；
- `proxied` 状态；
- Universal SSL status；
- SSL/TLS mode 是 `Full (strict)`。只要 zone 承载 proxied record，这就是外部正确性要求；当前 installer 对每个已配置 base/worker zone 都执行该检查，包括暂时 DNS-only 的安装，使之后切到 proxied 不需要再改 zone 设置。

这要求 `OPENFLARE_CLOUDFLARE_ZONE_API_TOKEN` 与 `OPENFLARE_CLOUDFLARE_DNS_API_TOKEN` 合起来，对每个相关 zone 都具有：

```text
Zone.Zone Read                         # Zone → Zone → Read
Zone.DNS Edit                          # Zone → DNS → Write/Edit
Zone.SSL and Certificates Read         # Zone → SSL and Certificates → Read
Zone.Zone Settings Read                # Zone → Zone Settings → Read
```

权限范围必须覆盖 base domain zone；worker base domain 不同时，也必须覆盖第二个 zone。`SSL and Certificates Read` 不是 `Zone Settings Read` 的替代品：`/ssl/universal/settings` 和 `/ssl/certificate_packs` 使用前者，`/settings/ssl` 使用后者。Cloudflare 的错误文案可能写成 “Zone Settings Read or SSL and Certificates Read”，但实测中前两个 endpoint 已返回 200 时，`/settings/ssl` 仍会在缺少 `Zone Settings Read` 时返回 403。缺失权限在 preflight 以 `E_CLOUDFLARE_PERMISSION` fail closed，Cloudflare 常见错误码是 9109；installer 不会把未验证的 SSL mode 当成成功。

### 7.5 Cloudflare token 方案

lego 需要把域名解析到 zone ID。支持两种方案。

#### 方案 A：单 token

一个 token 对每个相关 zone 同时拥有：

```text
Zone.Zone Read
Zone.DNS Edit
Zone.SSL and Certificates Read
Zone.Zone Settings Read
```

把同一个值同时提供给 `OPENFLARE_CLOUDFLARE_ZONE_API_TOKEN` 和 `OPENFLARE_CLOUDFLARE_DNS_API_TOKEN` 即可。zone 查找可能要求 token 能列出目标 zone。按 lego 文档，某些 scoped-token 组合需要把 Zone Read 范围放宽到所有 zone。installer 必须实测目标 token，而不是只检查 HTTP 200。

#### 方案 B：双 token，推荐

```text
CF_ZONE_API_TOKEN  # Zone.Zone Read，用于 zone lookup
CF_DNS_API_TOKEN   # Zone.DNS Edit，限定目标 zone，用于 TXT record
```

这两行是 role minimum，不是完整权限清单。`Zone.SSL and Certificates Read` 与 `Zone.Zone Settings Read` 也必须覆盖每个相关 zone，但可以集中在这两个 token 中的任一个上：installer 读取 SSL 状态时先尝试 zone token，401/403 时再尝试 DNS token。无论怎样拆分，两个 token 合起来必须具备 §7.4 列出的全部四项；如果拆错，preflight 会在 ACME issuance、checkout 或镜像拉取之前失败。

这两个变量都支持 `_FILE` 形式。第一版优先使用：

```text
CF_ZONE_API_TOKEN_FILE=/run/secrets/cloudflare_zone_api_token
CF_DNS_API_TOKEN_FILE=/run/secrets/cloudflare_dns_api_token
```

这样符合项目已有的 file-backed secret 模式，避免把 token 直接放进容器环境变量。安装器需要验证 Traefik 使用的 lego 版本确实读取 `_FILE`；如果实测不支持，必须记录原因并退回 env 方案，而不是静默失败。

token 只写入服务器本地 secret 文件，权限 `0640`（固定状态组 `10002`，不可 world 读取），不得写入日志、console API response 或浏览器。

### 7.6 DNS 自动验证和创建

#### 验证模式，默认

installer 调用 Cloudflare API 验证：

- zone 存在且 active；
- wildcard `A` 记录存在且唯一；
- wildcard 或精确 host 上不得存在 `AAAA` 记录（IPv4-only，见 §7.1）；
- 记录值等于 installer 探测到的公网 IP；
- `proxied` 状态明确；
- DNS token 真的拥有每个证书相关 zone 的写权限；
- console/api host 若使用精确记录，也逐一检查；
- CAA 记录允许 Let’s Encrypt，或明确提示风险。

`/user/tokens/verify` 通常不暴露足够可靠的 zone-scoped policy 细节；即使 policy 名称里出现 “DNS Write”，也不等于目标 zone 的 create/delete 会成功。因此 installer 不等到 ACME 第一次写 `_acme-challenge` 才暴露权限问题：在读取 wildcard 目标状态后、exact-host/CAA/SSL 检查前，用随机 `_ofw-*` TXT 记录对每个证书相关 zone 做一次 create+delete 实证。这个 probe 不承载流量、内容随机、TTL 120 秒，成功路径立即删除；创建或删除响应歧义时先按精确随机名重新读取再决策，绝不盲目重试。读权限足够但写权限不足的 token 会在这里以 `E_CLOUDFLARE_PERMISSION` fail closed，而不是在 checkout、镜像拉取或 ACME issuance 后才失败。

#### 自动创建模式，显式 opt-in

传入：

```sh
--create-dns
```

或：

```env
OPENFLARE_CREATE_DNS_RECORDS=1
```

installer 可以创建或更新目标 `*` 记录。边界必须固定：

- 只触碰目标 wildcard 记录；唯一例外是上述随机 `_ofw-*` TXT 权限 probe，它必须随即删除；
- 不触碰 apex 或非 wildcard 精确记录；
- 不擅自改变 proxied 状态；
- 修改前打印 diff；
- TTY 下要求确认，非交互模式需要显式 `--yes`；
- 操作写入安装日志，但不得记录 token。

因此 `--create-dns` 不是“补齐全部 DNS”的模式：它最多创建/更新 `*.<worker-base-domain>` 这一条承载 worker 流量的记录。console、api、webhook 等管理面 exact host 仍必须由 operator 预先创建，或明确落在该 wildcard coverage 内；否则会出现 `missing required A record for <host>; exact management records are not created automatically` 或后续公共入口不可达。

wildcard 变更分两段执行。第一段只做 read-only desired-state planning：读取记录、计算 create/update/noop、确定 renderer 应使用的 proxied 状态。真正承载流量的 A 记录 mutation 不在此时执行，而是推迟到 exact release checkout、配置渲染、`docker compose config` 静态验证以及全部镜像 pull 都成功之后；这样既让 ACME 所需的 DNS 变更尽量早完成，又确保 tag 不存在、模板不可渲染、compose 模型无效或镜像不可拉取时不会改变运营商可见 DNS。mutation 前必须重新读取 wildcard：若 proxied 状态在验证窗口内被并发改变，installer fail closed 并要求重跑，绝不用过期 plan 覆盖并发状态。

变更请求的重试必须是有界且安全的，绝不盲目重试歧义变更：

- GET 请求遇到 429/5xx/网络失败时按有界指数退避重试；
- 变更（POST/PATCH）响应歧义时——网络失败，或 429/5xx 等 Cloudflare 可能已部分处理的状态——先重新读取记录状态再决策：已收敛到目标状态则视为成功；create 仅在记录仍不存在时重试（避免重复创建）；update 重复同一目标状态的 PATCH 是幂等的；出现冲突或多条记录时 fail closed；
- 重试次数有上限，耗尽后给出明确错误，提示重新运行 installer reconcile，而不是无限循环或静默成功。

### 7.7 DNS propagation 和负路径

DNS 检查需要考虑：

- TTL 和 resolver 负缓存；
- 随机 wildcard probe；
- console/api 精确 host probe；
- split-horizon DNS；
- 动态公网 IP；
- hairpin NAT 不可用时，服务器内部访问公网域名可能失败。

刚变更的记录需要时间到达权威 nameserver 和递归缓存，因此 DNS probe 不做单次检查：权威 `dig` probe 和递归 resolver probe 都按有界次数和间隔轮询（秒级间隔、总时长约半分钟上限），收敛即通过；耗尽后报出与单次检查完全一致的精确错误——刚创建的 wildcard 记录传播滞后是暂时现象，但 TTL 较长的旧记录缓存可能超出轮询窗口，此时失败信息必须让 operator 能判断是传播未完成还是配置错误。

proxied 模式下，解析到 Cloudflare IP 是预期行为，权威判断以 Cloudflare API 中的 origin 内容和 proxy 状态为准。

DNS、compose 启动和 ACME issuance 不可能成为一个真正分布式事务。installer 能消除的是可验证失败发生在 DNS mutation 之前；不能消除的残余窗口是：wildcard mutation/传播已经完成，但随后的 compose startup、post-check 或 ACME issuance 仍失败。此时 installer 不自动回滚 operator 可见 DNS（旧记录可能本来就是 operator 数据，自动恢复同样非事务性），而是保留现场、打印精确失败阶段和下一步。operator 重跑 installer 会按幂等 desired-state reconcile 继续。换言之，DNS 变更必须被明确理解为 **non-transactional desired-state reconciliation**，绝不是可回滚事务。

## 8. 证书签发模型

### 8.1 为什么不能用当前 catch-all 设计

当前 tenant router 类似：

```yaml
rule: 'PathPrefix(`/`)'
tls:
  certResolver: le
```

它不包含域名信息，所以 Traefik 不知道该为哪个域名申请证书。必须改为：

- managed worker base domain 使用明确泛域名 `tls.domains`；
- 后续 custom domain 使用 exact-host `Host()` router。

### 8.2 第一版主路径：DNS-01 泛域名证书

tenant certificate 只签：

```text
*.example.com
```

不默认包含：

```text
example.com
```

原因：root + wildcard 会触发两个同名 `_acme-challenge` TXT 记录。即使多数情况下可以工作，也不是第一版必要能力。若以后支持 apex→console redirect，应使用独立的 apex router/certificate，并单独验证 DNS-01 propagation。

如果配置了独立 worker base domain，则为该 zone 单独签：

```text
*.exampleapps.com
```

不要把多个 zone 硬塞进同一张证书。

### 8.3 console/api/hooks 证书

第一版 console/api/hooks 继续使用 exact certificate：

```text
console.example.com
api.example.com    # 仅启用时
hooks.example.com  # 仅启用 GitHub auto-deploy 时
```

原因：

- 行为明确，不依赖 Traefik 是否会复用已有 wildcard certificate；
- 数量很小，不会形成显著 rate-limit 压力；
- 与独立 worker base domain 兼容。

Traefik 证书库确实可能通过 wildcard SNI 匹配复用证书，但这个行为依赖 router/证书生成顺序。后续如果要让 console/api/hooks 复用 wildcard，必须用以下两种场景分别实测：

1. 干净 ACME storage 首次启动；
2. wildcard certificate 已存在时重启。

未实测前不作为第一版设计前提。

### 8.4 证书续期和备份

- Traefik 自动续期；
- `traefik-acme` volume 必须持久化；
- 升级时不得删除该 volume；
- 备份方案需要包含 ACME account key 和证书材料；
- ACME storage 丢失后可以重新签发，但会消耗 CA rate limit，不应作为正常路径。

### 8.5 从现有 Traefik `acme.json` 导入证书

搬迁既有 Traefik 部署时，可以避免在迁移当天重新签发全部域名：

```sh
sudo ./install.sh ... --import-acme-json /srv/traefik/acme.json
```

- installer 在安装完成后把文件通过 stdin 流式传给 plane 容器内的一次性导入器；源文件只读，不会进入 release checkout 或镜像，也不会写日志。
- 只导入覆盖当前安装已配置（或通过 `hostname` 显式声明为“正在配置”）域名的证书；其余条目在 `skipped`/`invalid` 报告中列出，私钥不会出现在响应或日志里。
- 私钥与 worker secret 一样使用 `PLANE_SECRETS_KEY` 加密存储；`tls-materializer` 将证书写入 Traefik file provider，并由现有 router 按 SNI 直接使用。
- 导入证书进入续期接管窗口（`PLANE_CERT_RENEWAL_TAKEOVER_DAYS`，默认 7 天）后会被移出 Traefik 配置，由正常 ACME 流程在过期前完成续期。
- `--import-acme-json-dry-run` 只报告将导入的内容；管理 API 的 `POST /api/v1/certificates/import?dryRun=1` 提供同样的能力。完整规则见 [acme-json-import.md](acme-json-import.md)。

## 9. Traefik 配置设计

### 9.1 file provider only，移除 Docker socket 依赖

初稿沿用 Docker provider + socket-proxy。修订后改为：**所有边缘路由都由 installer 生成到 file provider**。

原因：

- console、plane、of-host 都是固定服务名，不需要 Docker API 服务发现；
- custom domain 后续也由 edge-sync 生成 exact-host file route；
- Traefik 不再需要访问 Docker socket；
- 可以移除 `docker-socket-proxy` 这条攻击面；
- 模板不依赖 Docker 网络命名细节。

第一版目标架构：

```text
browser/user
   │
   ▼
Traefik :80/:443
   │
   ├─ console.example.com  → http://console:8788
   ├─ api.example.com      → http://plane:8787，仅 /api/internal/*
   └─ *.example.com        → http://of-host:8080
```

### 9.2 生成配置位置

安装器生成：

```text
/var/lib/openflare/config/traefik.yml
/var/lib/openflare/config/traefik-dynamic/edge-routes.yml
```

变量命名：

```env
OPENFLARE_CONFIG_ROOT=/var/lib/openflare
OPENFLARE_TRAEFIK_STATIC_CONFIG=/var/lib/openflare/config/traefik.yml
OPENFLARE_TRAEFIK_DYNAMIC_DIR=/var/lib/openflare/config/traefik-dynamic
```

不要再使用 `OPENFLARE_STATE_DIR` 表示宿主机配置目录；该名称已经被 updater 用作容器内 `/state`。

生成配置不放在 git checkout 内，主要原因不是“untracked 文件会让 updater 失败”——updater 实际只检查 tracked modifications。真正原因是：

- 配置包含域名、网络模式和可能的 secret 引用；
- 生命周期属于服务器状态，不属于 release artifact；
- 避免 `git clean`、备份、误提交和 release checkout 互相影响。

### 9.3 `.env` 位置决策

第一版把 `.env` 放在：

```text
/var/lib/openflare/.env
```

原因：

- 它包含 secrets，不属于 release artifact；
- `/opt/openflare` 应保持为 exact release checkout，生命周期由 updater 控制；
- 备份、权限、重建和 `git clean` 边界更清晰；
- updater 已经显式使用 `--env-file`，不是依赖 compose 隐式查找，所以可以参数化 env 文件路径。

实现要求：

- 新增明确的 `OPENFLARE_ENV_FILE`，默认 `/var/lib/openflare/.env`；
- installer、诊断脚本和 updater 的所有 compose invocation 都必须显式传 `--env-file "$OPENFLARE_ENV_FILE"`；
- updater 容器必须挂载 `/var/lib/openflare`，并能原子更新 env 文件；
- updater 只更新 `OPENFLARE_IMAGE_TAG`，不得重写其他字段；
- mode `0640`（固定状态组 `10002`，不可被 world 读取），owner 固定为安装用户/root；
- 禁止提交、打包或通过日志输出；
- installer reconfigure 必须 atomic，并保留已有 secrets。

兼容已有 `/opt/openflare/.env` 的安装时，migrate/reconcile 必须先复制到外部路径，验证 compose 可用后才更新引用；不得在验证前删除旧文件。

迁移先只读解析并合并到内存；输入、secret 和渲染结果验证通过后，外部 env 才原子写入。迁移优先级为：显式 CLI/环境变量输入 > 已存在的外部 env > legacy checkout env。secret 不适用该覆盖顺序：两侧同 key 值不同必须 fail closed，不能自动选择或轮换。installer 只迁移能映射到一键安装契约的 key、兼容 alias（如 `WORKERS_DOMAIN`、`CONSOLE_HOST`、`OF_TLS_EMAIL`）和受管 secret；`COMPOSE_PROFILES` 只识别 `tls`、`update`、`gitdeploy`；直接 `OPENFLARE_ENABLE_UPDATER`/`OPENFLARE_ENABLE_GIT_DEPLOY` 值优先于 profile 推导。installer 已支持的 compose 级 key（如 `OPENFLARE_REGISTRY`、`OPENFLARE_UPDATER_URL`、gitdeploy runner/builder 配置和 installer 生成的 secret/file 路径）可按合同迁移；任何其他 active key（尤其是自定义 compose override，例如 `OF_BIND`）都必须以 coded error 拒绝，不能静默丢弃。legacy 文件只读，迁移后保留作人工核对材料。legacy 文件缺失的一键安装必需 secret 按新安装规则生成；已存在值不得因此被覆盖。

### 9.4 静态配置模板

新增：

```text
deploy/docker/all-in-one/traefik/traefik.template.yml
```

下面是 proxied 模式的渲染结果示意。`<cloudflare-ip-range>` 只是文档占位符；installer 必须把它替换为实际 CIDR 列表。DNS-only 模式应整段省略 `forwardedHeaders`，或只信任明确的反向代理地址。

```yaml
entryPoints:
  web:
    address: ':80'
    http:
      redirections:
        entryPoint:
          to: websecure
          scheme: https
  websecure:
    address: ':443'
    forwardedHeaders:
      trustedIPs:
        - '<cloudflare-ip-range>'

providers:
  file:
    directory: '/dynamic'
    watch: true

certificatesResolvers:
  le:
    acme:
      email: 'admin@example.com'
      storage: '/acme/acme.json'
      caServer: 'https://acme-v02.api.letsencrypt.org/directory'
      dnsChallenge:
        provider: 'cloudflare'
```

要求：

- `TRAEFIK_IMAGE` 必须升级并固定到经过验证的 v3.7+ patch tag，因为 v3.3 不支持 wildcard `Host()`；不得依赖 floating `latest`；
- 使用 `--configFile=/etc/traefik/traefik.yml` 后，删除 compose 中旧的 `--entrypoints.*`、`--providers.*`、`--certificatesresolvers.*` flags，避免双份配置；
- 不再保留 `--certificatesresolvers.le.acme.tlschallenge=true`；
- `caServer` 必须由 installer 渲染，支持 production/staging/Pebble；
- Pebble 自签 CA 时还要渲染 `caCertificates` 或 `caServerName`；
- `core.defaultRuleSyntax` 默认为 v3，不使用 v2 compatibility mode；
- 不使用 `HostRegexp` fallback 作为推荐路径，因为它不能关联 wildcard TLS options，可读性也更差；
- Cloudflare proxied 模式下，installer 获取并渲染 Cloudflare IP ranges；DNS-only 模式下不要盲目信任互联网 XFF；
- `traefik.yml` 是单文件 bind mount，且 Traefik 只在启动时读取 `--configFile`；reconcile 在静态配置内容 hash 变化后必须 force-recreate `traefik` 服务。dynamic route 由 file provider watch，dynamic-only 变化不得触发这次重建。

### 9.5 动态路由模板

新增：

```text
deploy/docker/all-in-one/traefik/edge-routes.template.yml
```

渲染结果示意：

```yaml
http:
  routers:
    console:
      rule: 'Host(`console.example.com`)'
      entryPoints: [websecure]
      service: console
      tls:
        certResolver: le

    plane-api:
      rule: 'Host(`api.example.com`) && PathPrefix(`/api/internal/`)'
      entryPoints: [websecure]
      service: plane-api
      tls:
        certResolver: le

    tenant-ingress:
      rule: 'Host(`*.example.com`) && !Host(`console.example.com`) && !Host(`api.example.com`) && !Host(`www.example.com`)'
      entryPoints: [websecure]
      service: tenant-ingress
      tls:
        certResolver: le
        domains:
          - main: '*.example.com'

  services:
    console:
      loadBalancer:
        servers:
          - url: 'http://console:8788'
    plane-api:
      loadBalancer:
        servers:
          - url: 'http://plane:8787'
    tenant-ingress:
      loadBalancer:
        servers:
          - url: 'http://of-host:8080'
```

规则要求：

- `plane-api` router 只有显式启用 `OPENFLARE_API_HOST` 时才生成；未启用时完全不存在；
- console host 在 TLS 模式下必填，没有 `localhost` 默认值；
- 不得生成任何 `*.invalid` 或 `localhost` + `certResolver` route；
- tenant router 只允许配置的 worker base domain；
- tenant router 排除全部 reserved labels，示例中的 `www` 只是缩写，真实模板由 installer 根据 `PLANE_RESERVED_WORKER_LABELS` 全部展开；
- 不使用 `PathPrefix('/')` catch-all；
- 不使用 apex；
- custom domain 不得借用这个 wildcard router。

如果 custom domain 恰好是 `foo.example.com`，第二阶段 exact-host route 和 wildcard route 的优先级必须用测试锁定，不能仅凭直觉假设。

### 9.6 unknown host 行为

目标行为：

- unknown managed subdomain 可以使用已有 wildcard certificate 完成 TLS handshake；
- 不得触发新证书申请；
- of-host 必须对 unknown Host 返回 404 或明确的 no-route 响应；
- 不得落入默认 worker。

`of-host` 在另一个仓库，本仓库无法控制其内部行为，因此必须把“unknown Host 返回 404”作为 runtime contract，在 openflare 侧补测试并在本仓库 e2e 中断言。

## 10. installer 输入和 `.env` 契约

### 10.1 用户-facing 输入

```env
OPENFLARE_BASE_DOMAIN=example.com
OPENFLARE_WORKER_BASE_DOMAIN=example.com
OPENFLARE_CONSOLE_HOST=console.example.com
# OPENFLARE_API_HOST=api.example.com
OPENFLARE_ACME_EMAIL=admin@example.com
OPENFLARE_PUBLIC_IPV4=203.0.113.10
OPENFLARE_CLOUDFLARE_ZONE_API_TOKEN=...
OPENFLARE_CLOUDFLARE_DNS_API_TOKEN=...
OPENFLARE_CREATE_DNS_RECORDS=0
OPENFLARE_ENABLE_UPDATER=0
OPENFLARE_ENABLE_GIT_DEPLOY=0
# OPENFLARE_GITHUB_WEBHOOK_HOST=hooks.example.com
# 新安装可以只设置 webhook host，然后在控制台 Settings → GitHub App 创建 App：
# OPENFLARE_GITHUB_APP_ID=123456
# OPENFLARE_GITHUB_APP_PRIVATE_KEY_PATH=/secure/github-app.pem
# OPENFLARE_GITHUB_WEBHOOK_SECRET_PATH=/secure/github-webhook-secret
# 私有/测试 ACME CA（如 Pebble），生产 Let's Encrypt 不需要：
# OPENFLARE_ACME_CA_SERVER=https://pebble.example.internal:14000/dir
# OPENFLARE_ACME_CA_CERTIFICATES=/secure/pebble-ca.pem
# OPENFLARE_ACME_CA_SERVER_NAME=pebble
```

`OPENFLARE_CLOUDFLARE_ZONE_API_TOKEN` 与 `OPENFLARE_CLOUDFLARE_DNS_API_TOKEN` 可以填同一个 token；拆分时也必须合起来覆盖 §7.4 列出的四项 zone 权限。两个 token 都只写入服务器本地 secret 文件，不进入日志或浏览器。

当前实现状态：compose/installer 已接入 `git-runner` 与 `openflare-git-builder` 镜像，artifact-capable `of` 的上游 pin 已合入 upstream main 并标记为 `upstream-fetchable`（见 §16.12）。供应链门禁仍然成立：release workflow、`cut-release --check` 和镜像拉取都要求 pin 保持 exact-commit 且公开可获取，任何回退到 pending 或不可获取状态都会 fail closed。

`OPENFLARE_ACME_CA_CERTIFICATES` 是逗号分隔的**宿主机 PEM 路径**（对应 `--acme-ca-certificates`）。installer 不假定这些路径在容器内可见：

- 安装前 fail-closed 校验：文件必须存在、非 symlink、可读、不超过 32 MiB，内容是可解析的 PEM 证书 bundle，且不包含私钥材料；
- installer 用原子写入把 PEM 复制到 `$OPENFLARE_CONFIG_ROOT/acme-ca/ca-<index>.pem`（目录 `0750`、文件 `0640`、组 `10002`），多余的旧 index 副本会被清理，operator 自己放的其他文件不受影响；
- compose 把该目录只读挂载到 Traefik 的 `/acme-ca`（`create_host_path: false`，缺失时 fail closed）；渲染器只接受 `/acme-ca/ca-N.pem` 形式的 installer 托管路径，operator 主机路径永远不会进入渲染配置或 `.env`；
- `.env` 中持久化的是容器路径，reconfigure/重复安装不显式传参时会沿用已复制的副本；副本被人工删除时 fail closed，提示用 `--acme-ca-certificates` 重新提供主机 PEM 路径；
- 信任范围严格分离：installer 为 TLS 校验构建两份 CA bundle——纯系统根的 bundle 用于一切公网下载与探测（Docker 仓库 key、sigstore 材料、release digest、GitHub/GHCR/Cloudflare 连通性），追加了 staged CA 的 bundle 只用于校验该 ACME CA 合法背书的证书（ACME server 连通性探测、以及由它签发的 edge 证书）。staged 私有 CA 永远不会扩大对公网下载的信任，因此即使它被人植入或密钥泄漏，也无法用于中间人攻击 installer 的下载路径。

GitHub App private key 与 webhook secret 文件必须是非 symlink 的可读普通文件、包含非空白内容，并且各自不得超过 1 MiB。

### 10.2 installer → compose/Traefik 映射

| installer 输入                          | 实际写入/用途                                                                                                                                                      |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `OPENFLARE_BASE_DOMAIN`                 | 派生 console/api host、apex 元数据、安装状态                                                                                                                       |
| `OPENFLARE_WORKER_BASE_DOMAIN`          | `WORKERS_DOMAIN`；plane 的 `PLANE_DEFAULT_WORKER_DOMAIN` 间接来源                                                                                                  |
| `OPENFLARE_CONSOLE_HOST`                | `CONSOLE_HOST`，同时渲染 console route                                                                                                                             |
| `OPENFLARE_API_HOST`                    | `PLANE_API_HOST`；未设置时不生成 plane-api route                                                                                                                   |
| `OPENFLARE_ACME_EMAIL`                  | `OF_TLS_EMAIL`（兼容期）和新模板 email                                                                                                                             |
| `OPENFLARE_CLOUDFLARE_ZONE_API_TOKEN`   | `CF_ZONE_API_TOKEN` secret 文件                                                                                                                                    |
| `OPENFLARE_CLOUDFLARE_DNS_API_TOKEN`    | `CF_DNS_API_TOKEN` secret 文件                                                                                                                                     |
| `OPENFLARE_VERSION`                     | `OPENFLARE_IMAGE_TAG`                                                                                                                                              |
| `OPENFLARE_ENABLE_UPDATER=1`            | `COMPOSE_PROFILES` 加入 `update`，并确保 `OPENFLARE_UPDATER_TOKEN` 存在                                                                                            |
| `OPENFLARE_REGISTRY`                    | 同名持久化 key；所有 control-plane 镜像的 registry/namespace 前缀，默认 `ghcr.io/becoolme`。这是高信任输入，必须是小写 registry/namespace 前缀，可含 registry 端口 |
| `OPENFLARE_UPDATER_URL`                 | 同名持久化 key；console 访问 updater 的 http(s) `host[:port]` origin，默认 `http://updater:8790`，不允许凭据、路径、query 或 fragment                              |
| `OPENFLARE_ENABLE_GIT_DEPLOY=1`         | `COMPOSE_PROFILES` 加入 `gitdeploy`；写入 GitHub/受控 runner secret 文件路径、workspace 路径和 builder 资源/egress 配置                                            |
| `OPENFLARE_GITHUB_WEBHOOK_HOST`         | 渲染 `github-webhook.yml` 中的 hooks exact route；未启用 gitdeploy 时该文件不存在                                                                                  |
| `OPENFLARE_GITHUB_APP_ID`               | 可选；旧版 installer App 配置。新安装可在控制台创建 App，无需提供                                                                                                  |
| `OPENFLARE_GITHUB_APP_PRIVATE_KEY_PATH` | 可选；与 `OPENFLARE_GITHUB_APP_ID` 一起提供时 installer 复制到 `/var/lib/openflare/secrets` 并作为 compose file secret 挂载                                        |
| `OPENFLARE_GITHUB_WEBHOOK_SECRET_PATH`  | 可选；与 `OPENFLARE_GITHUB_APP_ID` 一起提供时 installer 复制到 `/var/lib/openflare/secrets` 并作为 compose file secret 挂载                                        |
| `PLANE_GITHUB_WEBHOOK_URL`              | 由 installer 从 `OPENFLARE_GITHUB_WEBHOOK_HOST` 派生，写入控制台 App manifest 的 webhook URL                                                                       |
| `OPENFLARE_CONFIG_ROOT`                 | `/var/lib/openflare`                                                                                                                                               |
| `OPENFLARE_ENV_FILE`                    | `/var/lib/openflare/.env`                                                                                                                                          |
| `OPENFLARE_OFCTL_PATH`                  | 同名持久化 key；已安装 `ofctl` 的宿主机路径，updater 升级成功后校验并原子替换该文件，默认 `/usr/local/bin/ofctl`                                                   |
| `OPENFLARE_TRAEFIK_STATIC_CONFIG`       | compose mount 路径                                                                                                                                                 |
| `OPENFLARE_TRAEFIK_DYNAMIC_DIR`         | compose mount 路径                                                                                                                                                 |

#### gitdeploy 输入 → 持久化 key 精确映射

installer 输入名与 `.env`/compose 持久化 key **不同名**。compose 只认识后者；`.env` 中手写 installer 输入名不会改变任何行为。

| installer 输入                          | 持久化 `.env`/compose key                                                      | 默认值/取值                                                                                                                                                                                                                          |
| --------------------------------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `OPENFLARE_GIT_VERIFY_PROBE`            | `GIT_RUNNER_VERIFY_PROBE`                                                      | `public`（默认）/`off`；`off` 是 NAT/hairpin 受限主机的显式逃生门，verification 记录如实标记 probe disabled，绝不伪造可达性                                                                                                          |
| `OPENFLARE_GIT_RUNNER_ID`               | `GIT_RUNNER_ID`                                                                | `all-in-one`；必须匹配 git-runner 的 id shape；必须在 runner 进程或容器重建后保持不变，并在共享同一 plane 或 Docker host 的并发 runner 之间唯一                                                                                      |
| `OPENFLARE_GIT_RUNNER_COMMIT_STATUS`    | `GIT_RUNNER_COMMIT_STATUS`                                                     | `1`（默认）/`0`/`true`/`false`；installer 归一化为小写                                                                                                                                                                               |
| `OPENFLARE_GIT_BUILDER_EGRESS`          | `GIT_BUILDER_EGRESS`                                                           | `internal`（默认，零外部出口）/`bridge`                                                                                                                                                                                              |
| `OPENFLARE_GIT_BUILDER_CPUS`            | `GIT_BUILDER_CPUS`                                                             | `1`                                                                                                                                                                                                                                  |
| `OPENFLARE_GIT_BUILDER_MEMORY`          | `GIT_BUILDER_MEMORY`                                                           | `512m`                                                                                                                                                                                                                               |
| `OPENFLARE_GIT_BUILDER_PIDS_LIMIT`      | `GIT_BUILDER_PIDS_LIMIT`                                                       | `128`                                                                                                                                                                                                                                |
| `OPENFLARE_GIT_BUILDER_TIMEOUT_MS`      | `GIT_BUILDER_TIMEOUT_MS`                                                       | `600000`                                                                                                                                                                                                                             |
| `OPENFLARE_GIT_RUNNER_WORKSPACE_SOURCE` | `OPENFLARE_GIT_RUNNER_WORKSPACE_SOURCE` 和 `GIT_RUNNER_WORKSPACE_ROOT`（同值） | 默认 `/var/lib/openflare-gitrunner/workspace`；新建专用目录时 installer 设 mode `0700` 并交给 runner uid `1000`，复用已有目录时只校验（runner uid `1000` 或 legacy root 所有 + mode `0700`）绝不修改权限；宿主机与容器内同一绝对路径 |

注意：**不存在** `OPENFLARE_GIT_RUNNER_VERIFY_PROBE` 这个输入——installer 侧是 `OPENFLARE_GIT_VERIFY_PROBE`，持久化/容器侧是 `GIT_RUNNER_VERIFY_PROBE`。

`bridge` egress 还有三个高级网络策略 key。它们是持久化/容器 key 本身，不是 installer 输入，也没有独立 flag：`GIT_RUNNER_DNS_SERVERS`（逗号分隔的公网 DNS resolver IP，默认一组固定公网 DNS）、`GIT_RUNNER_DENY_CIDRS`（逗号分隔、额外拒绝的 platform CIDR，默认空）和 `GIT_RUNNER_NETWORK_IMAGE`（显式可信 network-policy holder 镜像，默认复用正在运行的 git-runner 镜像）。如需非默认值，在 `.env` 写这些精确 key 并重建 `git-runner`；`--reconfigure` 会保留非空值。resolver 必须是公网 IP，CIDR 必须是有效掩码形式（非网络地址会按掩码规范化）；无效值会让 runner 启动 fail closed。显式 holder 镜像是可信代码边界，建议使用 digest pin，且必须提供 `/bin/sleep` 与可在 `PATH` 中解析的 `nft`；缺失时 build 在运行仓库命令前 fail closed。

#### Containers（opt-in）输入 → 持久化 key

`--enable-containers` 打开 Container 模板（每租户 OCI 容器）。关闭时（默认）`.env` 不写入下表任何 key，`COMPOSE_PROFILES` 与 compose 模型和未启用前逐字节一致。启用后 installer 在 `COMPOSE_PROFILES` 追加 `containers`，并对每次 compose 调用叠加 `docker-compose.all-in-one.containers.yml`（updater/reconcile 读 `OPENFLARE_ENABLE_CONTAINERS` 做同样的事）。

| installer 输入 / flag                                                     | 持久化 `.env` key                | 默认值/取值                                                                                                                                    |
| ------------------------------------------------------------------------- | -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `OPENFLARE_ENABLE_CONTAINERS` / `--enable-containers`                     | `OPENFLARE_ENABLE_CONTAINERS`    | `0`（默认）/`1`                                                                                                                                |
| `OPENFLARE_CONTAINER_INTERCEPTOR_IMAGE` / `--container-interceptor-image` | `OF_CONTAINER_INTERCEPTOR_IMAGE` | 必须 digest-pinned（`repo@sha256:<64 hex>`）；同一值同时进 of-host `containerEgressInterceptorImage` 和 supervisor `--platform-allowed-digest` |
| `OPENFLARE_CONTAINER_RUNTIME` / `--container-runtime`                     | `OF_CONTAINER_RUNTIME`           | `runsc`（默认，生产）/`runc`（仅开发，需同时 `--container-allow-runc-dev`）                                                                    |
| `OPENFLARE_CONTAINER_ALLOW_RUNC_DEV` / `--container-allow-runc-dev`       | `OF_CONTAINER_ALLOW_RUNC_DEV`    | `0`；`1` 只在开发主机使用（runc 无沙箱）                                                                                                       |
| （preflight 自动探测）                                                    | `OF_DOCKER_SOCKET_GID`           | `/var/run/docker.sock` 的 gid，只授予 `of-container-agent`                                                                                     |

preflight 在启用时 fail closed：dockerd 未注册所选 runtime（默认 `runsc`，且必须带 `--network=host` runtimeArgs）、宿主机 9090/9091/9493/9494/9495/19543/18080 端口被占用，或 ufw 启用但未放行 `ufw allow from 172.31.42.0/24 to any port 18080 proto tcp` 时拒绝继续。网络取舍（of-host/cell-controller/of-provider 进入宿主机网络命名空间）见 overlay 文件头注释。

#### Standalone containers（opt-in，依赖 Containers）输入 → 持久化 key

`--enable-standalone-containers` 在 Containers cell 运行时之上打开 Standalone 常驻容器（自带域名的长期服务）。它**必须**与 `--enable-containers` 同时启用，否则 validation 以 `E_CONTAINERS_INPUT` 拒绝（“requires --enable-containers”）。关闭时（默认）`.env` 不写入下表任何 key，compose 模型与未启用前逐字节一致。启用后 installer、updater、reconcile hook 都会在 containers overlay **之后**再叠加 `docker-compose.all-in-one.standalone-containers.yml`（复用 `containers` profile，不新增 profile）。

| installer 输入 / flag                                                         | 持久化 `.env` key                        | 默认值/取值                                                                                                                                                                                                                                                                                                                                                          |
| ----------------------------------------------------------------------------- | ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OPENFLARE_ENABLE_STANDALONE_CONTAINERS` / `--enable-standalone-containers`   | `OPENFLARE_ENABLE_STANDALONE_CONTAINERS` | `0`（默认）/`1`；`--disable-standalone-containers` 关闭                                                                                                                                                                                                                                                                                                              |
| `OPENFLARE_TRUST_MODE` / `--trust-mode`                                       | `OPENFLARE_TRUST_MODE`                   | `single-owner`（默认）/`shared`；描述宿主是否会把 Standalone 容器交给不可信的多租户负载，升级与 `--reconfigure` 都保留该值                                                                                                                                                                                                                                           |
| `OPENFLARE_STANDALONE_RUNTIME` / `--standalone-runtime`                       | `OF_STANDALONE_RUNTIME`                  | `runsc`（默认，gVisor）/`runc`；`single-owner` 在未显式选择 runtime 且 runsc 缺失时回退 runc并警告，`shared` 永远拒绝 runc                                                                                                                                                                                                                                           |
| （preflight 自动回退标记）                                                    | `OF_STANDALONE_RUNTIME_FALLBACK`         | 仅在 runsc 缺失而自动回退 runc 时写 `1`；reconfigure 会重新优先探测 runsc，不会把自动回退误当作专家 runtime 选择                                                                                                                                                                                                                                                     |
| （preflight 自动探测）                                                        | `OF_STANDALONE_ENFORCE_DISK_QUOTA`       | `1`/`0`；仅当 Docker data root 位于挂载了 `pquota`/`prjquota` 的 XFS 时为 `1`，runner 据此传 `--enforce-disk-quota`；`shared` 必须为 `1`                                                                                                                                                                                                                             |
| `OPENFLARE_STANDALONE_PUBLIC_TCP_ADDRESS` / `--standalone-public-tcp-address` | `OF_STANDALONE_PUBLIC_TCP_ADDRESS`       | 全新安装启用 Standalone 时默认使用探测到的公网 IPv4（`OPENFLARE_PUBLIC_IPV4`），端口池默认开启但不会暴露任何容器，直到容器所有者在控制台打开端口；显式传 `off`（或 `OPENFLARE_STANDALONE_PUBLIC_TCP_ADDRESS=off`）关闭并写入 `.env`，`--reconfigure` / 升级保持已存值（空值仍为关闭）。也可设为租户连接用的 IP 或域名；不终止 TLS，需在宿主防火墙/云安全组放行端口池 |
| `OPENFLARE_STANDALONE_PUBLIC_TCP_PORTS` / `--standalone-public-tcp-ports`     | `OF_STANDALONE_PUBLIC_TCP_PORTS`         | `20000-20999`（默认；需 ≥ 1024，最多 8192 个端口）                                                                                                                                                                                                                                                                                                                   |
| `OPENFLARE_TCP_INGRESS_PORTS` / `--tcp-ingress-ports`                         | `OF_TCP_INGRESS_PORTS`                   | 默认关闭；`MIN-MAX`（需 ≥ 1024，最多 8192 个端口），供 Worker 的 `connect()` 接收入站 TCP，启用 `tcpingress` profile（`worker-tcp-ingress` 服务）；不能与 Standalone 公网 TCP 端口池重叠；`off` 关闭，`--reconfigure` / 升级保持已存值。还需在宿主防火墙/云安全组放行该端口段，并在控制台为实例和团队打开 `tcpIngress` 功能                                          |
| `OF_TLS_BIND`（环境变量；无独立 flag）                                        | `OF_TLS_BIND`                            | 启用 Standalone 时必须为本机特定 IPv4；未设置时 installer 用主 egress route 的源地址自动检测。显式 `0.0.0.0` 会被拒绝，因为 docker-proxy 通配监听会抢占未来 per-environment bridge gateway 的 `:80`                                                                                                                                                                  |
| `CONSOLE_PUBLIC_ORIGIN`（环境变量；无独立 flag）                              | `CONSOLE_PUBLIC_ORIGIN`                  | 可选。浏览器打开控制台所用的 origin，用于通行密钥和邮件链接；未设置时 compose 取 `https://<OPENFLARE_CONSOLE_HOST>`。须为不带路径的 `https://` 域名                                                                                                                                                                                                                  |

公网 TCP 默认值只作用于全新安装：`--reconfigure`、`--disable-standalone-containers` 和 updater 升级都不会静默打开它。若探测/指定的公网 IPv4 不在本机接口上，只有当操作者显式提供 `--public-ipv4`（即确认 NAT / 端口转发）时才用作对外地址，否则保持关闭并打印原因。安装摘要与 `doctor` 会打印公网 TCP 的地址、端口池和防火墙放行提醒；控制台的 Public TCP 提示会给出 `install.sh --reconfigure --standalone-public-tcp-address <address>` 命令。

overlay 内容与权限边界：

- 新增 `of-container-runner`（与 `of-container-agent` 同一镜像，uid/gid 10001，宿主机网络命名空间，只读 rootfs）。**只有** agent 和 runner 挂载 `/var/run/docker.sock` 并持有 `NET_ADMIN`；runner 不开 TCP 监听、不发布任何宿主机端口。
- 投递目录 `/run/openflare/standalone`（`cell-standalone` volume，0700）由 cell-controller 写 `assignment.json`、runner 写 `status.json`；cell-init 仅在启用时给 `cell-controller.toml` 追加 `[standalone] dir = "/run/openflare/standalone"`，cell-controller 据此上报 `capabilities.standaloneContainers`。
- 运行时目录 `/run/openflare/containers`（`cell-standalone-sockets` volume，0750）存放 runner 创建的每端口 unix socket，以只读方式挂进 of-host 和 of-tcp-ingress（与 of-host 默认 `runtime_dir` 一致，三者同为 OF_UID:OF_GID，组可读写 socket；挂载本身无需可写）。
- runner 只读挂载 `cell-run`（`/run/of/render-inputs`）读取容器 secret 与 registry 凭据。

preflight 在启用时按 trust tier 判定 runtime 与磁盘配额：

- `single-owner` 适合整机只由一个运营者控制的宿主。默认优先使用 `runsc`；如果 operator 没有显式传 `--standalone-runtime` 且 dockerd 未注册 `runsc`，installer 会明确警告“无沙箱”，回退到 `runc` 并继续。Docker data root 不在带 project quota（`pquota`/`prjquota`）的 XFS 上时也会继续，但警告租户 `diskMb` 不会强制执行；检测到支持时持久化 `OF_STANDALONE_ENFORCE_DISK_QUOTA=1`，runner 才传 `--enforce-disk-quota`。
- `shared` 适合同机承载不可信或多租户负载的宿主。`runsc` 必须已经注册，`--standalone-runtime runc` 在 validation 阶段即被拒绝；磁盘配额强制执行同样是硬门槛，Docker data root 不是带 `pquota`/`prjquota` 的 XFS 时 preflight fail closed。这个 tier 防的是租户镜像逃逸/资源抢占被静默降级，而不是替代 Containers 既有的 egress interceptor、digest pin、seccomp/capability 边界。
- 显式 `--standalone-runtime` 仍是专家 override；但在 `shared` 下不能用它把 runtime 改成 `runc`。
- `.env` 中的 `OPENFLARE_TRUST_MODE`、runtime 与配额证明在 `--reconfigure` 和升级中保留。updater 在变更 checkout/compose 前检查 shared tier：env 被削弱为 `runc`、缺少配额证明，或 live dockerd 没有 `runsc` 时，升级在 preflight 失败。目标 release 缺少 standalone overlay 时也会拒绝升级（不动 checkout）。
- `ofctl doctor` 会打印 trust mode 和有效 runner flags（例如 `--runtime runsc --enforce-disk-quota`）；Standalone 启用时还核对 runtime、live `runsc` 注册和配额执行状态。`single-owner` 下缺失沙箱/配额是 `WARN`，`shared` 下是 `FAIL`。

切换 tier 使用 `--reconfigure --trust-mode <tier>`。切换前 installer 先按目标 tier 做完整 preflight；失败时退出且不写 `.env`。因为 runner 把 runtime 与磁盘配额 flag 哈希进每个实例规格，有效 flags 改变时下一次 reconcile 会重建所有 Standalone app：无 volume 的 app 蓝绿替换，有 volume 的 app 会短暂停止后重启，可写层丢弃但 volume 保留。无论收紧还是放宽，安装器都会先说明这些后果并要求确认：交互终端输入 `yes`，非交互运行必须显式传 `--yes`。

`single-owner -> shared` 是收紧：preflight 必须先证明 `runsc` 已注册且磁盘配额可执行，镜像若依赖 gVisor 不支持的 kernel 特性可能在切换后无法启动。`shared -> single-owner` 是放宽安全的显式降级，summary 会警告该宿主不再适合不可信部署者；如果 `runsc` 仍注册且配额仍可执行，有效 runner flags 不变，output 会明确说明不会因这次切换重启 app。相同 tier 的 reconfigure 是 no-op，不改变 runner flags，也不重建 app。

关闭 Standalone 时 installer 定向移除残留的 `of-container-runner` 容器。

#### 宿主级变更前的 Standalone 卷备份

改变 `of-container-runner` 的派生 flags（`--standalone-runtime`、`--allow-runc-single-owner`、`--enforce-disk-quota`）会让 runner 重建每个 Standalone 容器。`--reconfigure` 在派生 flags 与 `.env` 中现有值不同时，先对 cell 上每个存活的 Standalone 卷各做一次备份，成功后才写 `.env` 并重启 runner；flags 没变的 reconfigure 不会触发备份。

- 备份通过 `docker compose exec` 在 plane 容器内执行，复用已有的卷备份 mint/wait 路径和 `PLANE_PRE_DEPLOY_BACKUP_TIMEOUT_MS` 超时语义；不使用网络 API，也不需要新凭据。
- 每个卷恰好一份备份，不受该卷的备份策略影响；备份完成后标记为 `protected`，保留策略永不删除，审计日志记录 `host-change` 原因和本次 flags 变更摘要。
- 默认 `--host-change-backup stop`：先短暂停止应用，让数据库在静止状态下备份；这次变更本来也会重启应用。希望不额外停机时用 `--host-change-backup live`。
- 备份失败、超时、没有配置 `OPENFLARE_BACKUP_AGE_RECIPIENTS`（卷备份从来不会以明文写入）、空间不足或被拒绝时，installer 直接中止：`.env` 和正在运行的容器保持原样。
- `--skip-host-change-backup` 显式跳过；交互模式需要输入 `yes` 确认，非交互模式还需要 `--yes`，并在最终 summary 中以 `HOST_CHANGE_BACKUP_SKIPPED=1` 标出。
- 成功的备份会以 `HOST_CHANGE_BACKUP volume=… backup=… status=DONE bytes=… sha256=…` 列入 summary。恢复仍是显式运维动作：从 console Backups → Apps 取得下载链接，或用 `scripts/restore-volume.sh` 配合 summary 中的 volume id 和 sha256 执行 `--prepare`，再 `--apply --confirm`。

兼容性要求：

- 保留现有 `OF_TLS_EMAIL` 作为 deprecated alias；
- `WORKERS_DOMAIN` 继续作为 compose 内部变量；
- `.env` 中应写最终 compose 变量，而不是要求 compose 理解所有 installer 变量；
- installer 渲染 `.env` 后必须执行 `docker compose --env-file "$OPENFLARE_ENV_FILE" config` 验证无空值、tag 正确、host 正确。

## 11. 一键安装器规格

### 11.1 发布方式

`ofctl` 必须按 release versioning，不能只依赖 `main` 分支脚本。

推荐方式：

1. release workflow 上传自包含的 `ofctl` 和兼容 shim `install.sh`；
2. 同时上传两者的 `.sha256` 与 `.sigstore.json`；
3. 固定入口是一个很小的 bootstrap `install`：解析版本、下载对应 `ofctl` asset、校验 sha256，并用内嵌 pin 校验的 cosign 验证 `ofctl.sigstore.json`（exact release-workflow identity，失败即终止）、安装到 `/usr/local/bin/ofctl`，再执行 `ofctl install`。

推荐的一行安装：

```sh
curl -fsSL https://github.com/becoolme/openflare-control/releases/latest/download/install | sudo -E sh
```

必须通过 `sudo -E` 运行 bootstrap：它需要 root 才能写入 `/usr/local/bin/ofctl` 并通过 `ofctl install` 的 root preflight，`-E` 则保留导出的环境变量（例如 Cloudflare API token）。bootstrap 默认把 `ofctl` 安装到 `/usr/local/bin/ofctl`；设置 `OPENFLARE_OFCTL_INSTALL_DIR`（需导出，让 `sudo -E` 保留它）可改用其他安装目录。

必须写清的一行安装信任边界：上述管道是 trust-on-first-use（TOFU）——bootstrap 脚本在任何签名校验运行之前就已通过到 GitHub 的 TLS 执行，因为执行校验的代码本身就是被执行的载荷，且 `latest` 会随新 release 发布而变化。bootstrap 运行后会对下载的 `ofctl` 做 sha256 与 sigstore 校验（内嵌 pin 的 cosign、exact release-workflow identity），但这不能回溯证明 bootstrap 脚本本身可信。已验证路径是先固定 tag、下载 bootstrap 及其 sha256/sigstore 资产、用独立来源的 cosign 在执行前完成校验、再运行，与 `install.sh` 的先下载后校验流程相同：

```sh
tag=vX.Y.Z
base="https://github.com/becoolme/openflare-control/releases/download/$tag"
curl -fsSLO "$base/install" "$base/install.sha256" "$base/install.sigstore.json"
sha256sum -c install.sha256
cosign verify-blob --bundle install.sigstore.json \
  --certificate-identity https://github.com/becoolme/openflare-control/.github/workflows/release-images.yml@refs/heads/main \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  install
OPENFLARE_VERSION=$tag sudo -E sh install
```

sha256 只证明字节与发布的校验和一致（传输完整性），sigstore 校验才证明 release workflow 签了这些确切字节，两步都必须在 `sh install` 之前通过。bootstrap 的信任根环境变量与 installer/updater 保持同一套不变量：`OPENFLARE_RELEASE_REPO` 只接受 canonical 值 `becoolme/openflare-control`，其他仓库在任何下载前被拒绝（除非 operator 显式设置 `OPENFLARE_ALLOW_MIRROR_RELEASE_REPO=1` 进入镜像模式，此时 sigstore identity 跟随镜像仓库）；`OPENFLARE_COSIGN_SHA256` 必须与 `OPENFLARE_COSIGN_URL`/`OPENFLARE_COSIGN_BIN` 配对出现，URL 与 BIN 互斥。泄漏到 CI/`sudo -E` 环境的变量不能静默替换 signer 或 verifier。

兼容入口仍然可用：

```sh
OPENFLARE_VERSION=vX.Y.Z sudo -E bash install.sh
```

供应链边界必须写清：

- sha256 只能检测下载损坏和与 release asset 不一致，不能证明 release 本身可信；
- installer/updater 会下载同一 release tag 的 `image-digests.txt`，在 pull 后逐项比较 first-party release train 的 Docker `RepoDigests`，缺失、截断、格式错误或不匹配都 fail closed；
- 第三方 compose 镜像直接在 compose surface 用 digest pin 固定；实际拉取证据会记录所有 `RepoDigests` alias，而不是只记录第一个；
- cosign/Sigstore 不能在 installer 内部循环自证。签名验证已端到端实现：operator 可以先用独立安装的 cosign 验证 `ofctl` 或 `install.sh`（外部信任引导）；一行 bootstrap 也会对 `ofctl` 执行同样的 sigstore 验证（内嵌 sha256 pin 的 cosign、exact tag identity、失败即终止，逃生舱口为 `OPENFLARE_ALLOW_UNSIGNED_RELEASE_ASSETS=1`）；此后 installer/updater 用同一 pin 的 cosign 验证 `image-digests.txt` 的 keyless 签名与 commit 绑定，失败即致命。完整信任链与逃生舱口语义见 `docs/image-pinning.md` 的 “Signature verification”。

### 11.2 安装目录

默认：

```text
/opt/openflare
```

性质：

- exact release tag 的 git checkout；
- updater 继续使用这个 checkout；
- installer 不在 checkout 内写生成 Traefik 配置；
- `.env` 和生成的 Traefik 配置都在 `/var/lib/openflare`，受 §9.3 约束。

如果目录已存在：

- 必须是同一 repo 的 git checkout；
- fetch tags；
- 校验目标 tag `rev-parse`；
- 不允许覆盖有 tracked local modifications 的 checkout；
- untracked installer artifact 不应误判为 dirty，但 secrets/config 不应依赖 untracked 状态；
- 私有仓库/镜像 registry 不作为第一版支持目标。

### 11.3 配置方式

TTY 下可以交互询问；非 TTY 下必须能完全通过环境变量运行。

flags 优先于环境变量；非交互模式缺必填项时 fail fast。

`--reconfigure` 只允许更新非 secret 配置，例如域名、ACME email、公开 IP、proxy mode。默认不得轮换：

- `PLANE_ADMIN_TOKEN`
- `PLANE_SIGNING_SECRET`
- `PLANE_SECRETS_KEY`
- `CONSOLE_AUTH_PASSWORD`
- Postgres/Redis passwords
- updater token

### 11.3.1 重复安装语义

受支持的重复执行方式只有一种：

```sh
sudo ofctl install --reconfigure [需要变更的 flags]
```

语义必须准确理解：

- `--reconfigure` 从既有 `/var/lib/openflare/.env` 重新加载所有非 secret 设置（域名、edge mode、builder 资源、`OPENFLARE_ENABLE_UPDATER`/`OPENFLARE_ENABLE_GIT_DEPLOY`、scale-to-zero 等）；显式传入的 flag/环境变量优先于已存值；
- **不带 `--reconfigure` 重跑 installer 不是增量操作**：可选功能输入回落到默认值。只传必填值重跑会把 updater/gitdeploy 重置为关闭（`COMPOSE_PROFILES` 掉回 `tls`）、把 builder egress/资源/`OPENFLARE_API_HOST` 等重置为默认。要保留已启用功能，必须每次显式传全量输入，或用 `--reconfigure`；
- secret 行为与 `--reconfigure` 无关：无论哪种模式，`.env` 中已存在的 secret 一律保留，缺失的按新安装规则生成，绝不自动轮换；
- 任何模式都不允许变更 release 版本：只要既有 `.env` 存有 `OPENFLARE_IMAGE_TAG`/`OPENFLARE_VERSION`，installer 请求不同版本即 fail closed（`E_RELEASE_UPGRADE_BYPASS`），因为那会绕过 updater 的备份、staged rollout、digest 记录和 rollback。升级走 updater 的 release train（§14），不走 installer；没有 `--force-reinstall` 逃生门，灾难恢复必须先备份，再由 operator 明确移走/删除旧 env 后全新安装；
- `.env` 中未知 key、同一 secret 在 legacy/外部 env 中不一致等情况 fail closed，installer 不会静默丢弃或替 operator 选择。

### 11.4 preflight

#### 系统检查

- Linux；
- root 或 sudo；
- `uname -m`；
- 内存、磁盘；
- 80/443 以及固定 loopback 发布端口是否空闲——plane 8787、console 8788、of-host `$OF_PORT`（默认 8080）、worker-dns `$WORKERS_DNS_PORT`（默认 15353，tcp+udp）。若端口已被 openflare-all-in-one compose project 自己占用（重复安装/reconfigure），不算冲突；被其他进程或无关容器占用则 fail closed 并显示占用者。`PLANE_BIND`/`CONSOLE_BIND`/`OF_BIND` 只改 bind 地址，不改端口；
- git/curl/openssl/ca-certificates 是否存在；
- 系统时钟是否明显偏移；
- 是否能访问 GitHub/GHCR/Cloudflare API/Let’s Encrypt；
- 是否在 LXC/container 中运行；
- 防火墙/安全组是否允许入站 80/443；
- 动态 IP 和 NAT 环境必须有显式 override；IPv6-only 环境明确不支持（见 §7.1）。

支持 `linux/amd64` 与 `linux/arm64`。在最开始检测 `uname -m`；其他架构直接退出，不能装到一半才失败。

#### Docker 检查

- Docker 已安装：检查 Engine v23+（compose `create_host_path: false` 正确语义所需）和 compose plugin v2.20+；
- 未安装且系统是受支持 Debian/Ubuntu：可以自动安装；Docker APT 仓库 key 只有在解析出**恰好一个 primary key**、且 primary fingerprint 等于 pinned 值 `9DC858229FC7DD38854AE2D88D81803C0EBFCD88` 时才会写入 keyring，subkey fingerprint 不能替代 primary key，匹配失败时不会写 keyring 或添加仓库；
- 其他发行版：退出并显示手动要求；
- 不静默修改未知系统。

#### 公网 IP 探测

使用多个 HTTPS endpoint 探测并投票。用户可以显式覆盖：

```env
OPENFLARE_PUBLIC_IPV4=...
```

NAT/split-horizon 环境必须允许手动指定。

#### Cloudflare 检查

使用 token 验证：

- token 有效；
- zone active；
- 两个 token 合起来对每个相关 zone 具备 §7.4 的四项权限：`Zone Read`、`DNS Write/Edit`、`SSL and Certificates Read`、`Zone Settings Read`；
- 用一次性随机 TXT create+delete probe 实证 DNS Write 权限，而不是只看 token policy 名称或等到 ACME；
- wildcard 记录；
- console/api 精确记录（如适用）；启用 gitdeploy 时 webhook host 也必须已有 operator 准备的 exact `A` 记录或明确由 worker wildcard 覆盖，`--create-dns` 不会创建它；
- CAA；
- Universal SSL enabled 且 certificate pack active（限承载 proxied record 的 zone）；新 zone 的 Universal SSL issuance 可能需要数分钟；
- SSL/TLS mode 为 `Full (strict)`（当前对每个已配置 base/worker zone 检查，见 §7.4）；
- API rate limit/429 需要退避重试。

#### DNS 检查

- 随机 wildcard probe；
- console/api 精确 host probe；
- proxied 模式以 Cloudflare API 为权威；
- DNS-only 模式检查解析值等于公网 IP；
- split-horizon/内网测试可显式 `--skip-dns-check`，但结果必须标记为 `DNS_CHECK_SKIPPED`。

`--preflight-only` 不应用承载流量的 wildcard 变更：即使传入 `--create-dns`，也不会在此 stage 创建/修正目标 `*` A 记录（DNS Write 权限 probe 仍会创建并立即删除不承载流量的随机 TXT）。若 wildcard 已正确存在，preflight 会完整执行传播 probe；若它只是 planned create/update，preflight 会明确跳过依赖该记录的传播 probe（已经存在的独立 exact host 仍会检查），因为传播只能在后续 install stage 真正 mutation 后证明。

### 11.5 安装流程

1. 参数解析和 validation（包括 `OF_PORT`/`WORKERS_DNS_PORT`、`COMPOSE_WAIT_TIMEOUT_SECONDS`、edge post-check retry knobs、`OPENFLARE_UPDATE_CHANNEL` 等 env-only knobs 的范围检查）。
2. 系统/Docker/network preflight。
3. 公网 IP 探测。
4. Cloudflare token、zone、record desired-state read-only planning、DNS Write create+delete probe、exact host/CAA/SSL mode 检查。
5. clone/fetch exact release tag（tag 不存在时在任何 wildcard mutation 前失败）。
6. 生成或更新 `/var/lib/openflare/.env`。
7. 写入 Cloudflare token secret 文件；启用 gitdeploy 时复制/生成 GitHub App secret 文件。
8. 渲染 Traefik static/dynamic config。
9. 运行 `docker compose --env-file /var/lib/openflare/.env config` 静态验证。
10. 拉取镜像并记录 digest（镜像不可拉取时在任何 wildcard mutation 前失败）。
11. 重新读取 wildcard 状态，然后才执行已确认的可选创建/修正；proxied 状态并发漂移会 fail closed。
12. wildcard、console/api propagation probe。
13. 启动前先定向移除已禁用功能的残留容器（`updater`/`git-runner` 关闭时；Containers 关闭时的 agent/ingress-loopback；Standalone 关闭时的 `of-container-runner`），然后：

    ```sh
    docker compose --env-file /var/lib/openflare/.env -f docker-compose.all-in-one.yml --profile tls up -d
    ```

14. 显式等待状态机（不使用 `--wait`）：one-shot 任务（`cell-init`/`silo-init`）必须 exit 0，常驻服务必须 healthy/running，异常退出立即失败；`--wait` 对已退出 one-shot container 的语义依赖具体 compose 版本，不能依赖。Traefik 静态配置内容变化时定向 force-recreate edge 容器（单文件 bind mount 的 inode 语义，与 updater reconcile 一致）。

15. post-check。
16. 输出结果。

失败时必须打印相关 service logs 的尾部和下一步，不得只输出 generic failure。

### 11.6 post-check

分两层验证。

#### 服务层

- postgres healthy；
- plane healthy；
- `cell-init` completed successfully；
- of-host healthy；
- console healthy；
- Traefik running；
- ACME storage 已创建。

#### 边缘层

- 外部访问 console HTTPS 可达；
- 创建随机 probe worker；
- `https://<probe>.<worker-base-domain>` 返回预期响应；
- unknown subdomain 不触发新证书，并返回 404/502；
- `api.<base>/api/v1/*` 不可达；
- 当前 `gitdeploy` end-to-end 仍 fail-closed，因此 hooks 验证不是可执行安装 post-check；M6 目标行为是 `hooks.<base>` 只接受 webhook path 的 POST，错误签名返回 401/403，其他 path 不可达；
- proxied 模式下，源站直连检查：

  ```sh
  openssl s_client -connect <origin-ip>:443 -servername console.example.com
  ```

  或使用 `curl --resolve` 断言源站证书 issuer/SAN/有效期。

验证完成后删除 probe worker。若删除失败，安装结果必须提示残留资源，不得静默。

### 11.7 输出

只输出必要信息：

```text
Console: https://console.example.com
User: admin
Password variable: CONSOLE_AUTH_PASSWORD in /var/lib/openflare/.env
Worker base: *.example.com
```

如果 DNS 或证书还未就绪，明确输出状态和下一步，不得打印“安装成功”。

### 11.8 安装后自检：`ofctl doctor`

安装完成后，可随时运行只读自检（`--doctor` 为等价写法）：

```sh
sudo ofctl doctor
```

历史入口 `install.sh doctor` 通过兼容 shim 转发。它读取权威 env 文件，逐项输出 `PASS` / `WARN` / `FAIL`，每个 `WARN` / `FAIL` 后附一行 `->` 修复提示。检查项：

- DNS：console / api / webhook 主机名和 worker 泛域名探测名解析到本机。
- TLS：证书有效，且距到期不少于 14 天。
- 链路：edge → cell、cell → plane（publication ACK）、backup-runner / git-runner → plane。
- 备份：备份任务近况、`/backups` 可写、offsite 目标最近一次上传结果。
- 主机：时钟偏差（对比 HTTPS `Date` 头）、磁盘、内存、容器健康状态。
- Standalone trust tier：`OPENFLARE_TRUST_MODE` 是 `single-owner` 还是 `shared`；启用 Standalone 时同时核对 runtime 沙箱与磁盘配额执行状态。
- Standalone：启用时公网 TCP 是否开启、对外地址与端口池，以及防火墙放行提醒。

任何 `FAIL` 都会让退出码为 1，可直接用于 cron 或监控。doctor 不加安装锁，不写任何文件，不创建 plane 资源，也不重启容器；输出中的密钥值一律打码。各项阈值详见 [operations.md](operations.md#post-install-doctor-docker-all-in-one)。

## 12. plane 改动

### 12.1 默认 worker hostname

保留：

```text
<worker>.<PLANE_DEFAULT_WORKER_DOMAIN>
```

但补齐：

- hostname normalization；
- 单级 invariant；
- reserved label；
- 全局唯一约束；
- 冲突 409；
- base domain 规范化；
- worker base domain 非空。

### 12.2 hostname schema

第一阶段必须先完成唯一性迁移。

为第二阶段 custom domain 预留字段：

```text
verification_error text
verified_at timestamptz
last_checked_at timestamptz
```

状态机后续为：

```text
PENDING_DNS → VERIFIED → CERT_PENDING → ACTIVE
             ↘ DNS_ERROR
                              ↘ CERT_ERROR
```

需要 CHECK constraint 或等价 migration guard；现有数据需要 backfill，不能假设全部合法。

### 12.3 配置输入

新增或明确：

```env
PLANE_DEFAULT_WORKER_DOMAIN=example.com
PLANE_RESERVED_WORKER_LABELS=console,api,www,...
```

`PLANE_DEFAULT_WORKER_DOMAIN` 继续作为内部配置名，避免大规模 rename；`.env` 层使用 `OPENFLARE_WORKER_BASE_DOMAIN` 派生。

## 13. console 改动

### 13.1 worker settings

显示：

- worker URL；
- copy 按钮；
- hostname 状态；
- 冲突错误；
- GitHub repository binding；
- latest deployment 状态；
- Redeploy / Disconnect。

UI 文案只显示必要内容。

### 13.2 Settings / Installation 页面

可以增加只读信息：

- Base domain；
- Worker base domain；
- DNS mode；
- Certificate mode；
- Updater status；
- 本地 all-in-one cell 的 tenant scale-to-zero 状态与开关。默认开启，env 合同为 `OPENFLARE_SCALE_TO_ZERO=1|0` 和 `OPENFLARE_SCALE_TO_ZERO_IDLE_MS`（默认 `600000`）；console 通过 updater job 原子写 env、重渲染 `of-host.toml` 并重建 runtime chain，切换期间 tenant traffic 会短暂中断。该开关不控制远端 worker node。

不要在 console 中显示 Cloudflare token 或 secrets。

## 14. updater 兼容和 reconcile

安装器不能破坏现有 updater 假设：

- `/opt/openflare` 是 exact release tag；
- tracked files 不得有本地修改；
- generated config 放在 checkout 外；
- `.env` 更新必须 atomic；
- 升级时不得覆盖用户域名配置；
- checkout 新版本后，必须补齐新增 env/template。

当前 updater 只做 checkout + pin `OPENFLARE_IMAGE_TAG`。如果新 release 引入新的必填 env 或模板，升级后 compose 可能直接失败。第一版必须新增一个受控 reconcile 机制：

1. target release 内声明 required env/config manifest；
2. updater preflight 在 checkout 前通过 `git show` 检查新版本的 manifest；
3. 如果缺必填 env，升级前 fail closed，并提示运行受控命令；
4. checkout 后调用 `scripts/all-in-one-reconcile.mjs`；
5. reconcile 只补非 rotating 配置，重新渲染模板，绝不覆盖 secrets；
6. 静态 Traefik 配置内容变化时，reconcile 在同一 hook 内 force-recreate `traefik` 服务；升级和 rollback 都会经过该 hook，dynamic-only 变化不重建；
7. reconcile 失败则触发原有 rollback。

`scripts/all-in-one-setup.mjs --upgrade-env` 可以继续存在，但不能只是文档建议；updater 必须强制检查。

## 15. custom domain 第二阶段设计预留

第一版不实现完整 custom domain，但架构必须留出路径。

第二阶段流程：

1. 用户绑定 `api.customer.com`；
2. plane 创建 hostname，状态 `PENDING_DNS`；
3. plane 验证 DNS 指向当前 edge；
4. 验证成功后进入 desired；
5. `edge-sync` 生成 exact-host route：

   ```yaml
   rule: 'Host(`api.customer.com`)'
   tls:
     certResolver: le
   ```

6. Traefik 为该 exact host 签发证书；
7. TLS probe 成功后标记 `ACTIVE`。

还需要：

- ownership 验证，优先 TXT 或 CNAME target；
- takeover 防护；
- hostname 删除时删除 route，证书清理/不续期；
- per-team/per-IP/per-domain rate-limit guard；
- custom domain 与 wildcard base domain 重叠时的 router priority 测试。

不能在第一版用任意 catch-all 预先承接 custom domain。

## 16. GitHub push 自动部署（Docker 单机）

### 16.1 目标边界

目标：用户在 console 中把 worker 绑定到一个 GitHub repository/branch；该分支发生 push 后，服务器自动 checkout、build、deploy，并把结果回写到 console 和 GitHub commit status。

第一版只支持：

- Docker Compose all-in-one 单机；
- GitHub App；
- push event；
- 一个 worker 绑定一个 repository + branch + root directory；
- 已绑定分支的 production deployment。

第一版不支持：

- Kubernetes job；
- PR preview；
- monorepo 一次 push 自动部署多个 worker；
- GitHub Enterprise Server；
- GitLab/Bitbucket；
- repository dispatch / schedule / release 等事件。

### 16.2 组件划分

```text
GitHub push
   │
   ▼ webhook
hooks.example.com  ──exact route──▶ plane webhook endpoint
                                      │
                                      ▼
                              Postgres deployment queue
                                      │
                                      ▼
                                git-runner（私有）
                                      │
                                      ├─ clone exact commit
                                      ├─ docker run ephemeral build container
                                      ├─ validate artifact
                                      ├─ upload/deploy through plane
                                      └─ write GitHub commit status
```

职责：

- plane 是 integration、repo binding、deployment job 的权威；
- `git-runner` 是执行器，不暴露公网 ingress；
- ephemeral build container 只跑用户仓库的 install/build；
- Traefik 只把 `hooks.<base-domain>` 的固定 webhook path 暴露给 plane；
- plane `/api/v1` 仍然不得公开。

### 16.3 webhook 入口

新增可选 hostname：

```text
hooks.example.com
```

它在默认同 zone 布局下仍是一级子域名，因此一条 `*.example.com` DNS 记录和现有证书模型可以覆盖；base domain 与 worker base domain 拆成两个 zone 时没有这种覆盖，`hooks.<base-domain>` 必须按 §7.1 预先准备 exact `A` 记录。第一版按 console/api 一样使用 exact certificate。启用 GitHub ingress preparation 时，installer 在 Traefik dynamic directory 中单独生成 `github-webhook.yml`：

```yaml
rule: 'Host(`hooks.example.com`) && Path(`/api/integrations/github/webhook`) && Method(`POST`)'
# GitLab / Gitea 自托管连接：每个 connection 一个 path，用锚定正则固定 connection id 形状
rule: 'Host(`hooks.example.com`) && PathRegexp(`^/api/integrations/gitlab/webhook/gc[a-z0-9]{24}$`) && Method(`POST`)'
rule: 'Host(`hooks.example.com`) && PathRegexp(`^/api/integrations/gitea/webhook/gc[a-z0-9]{24}$`) && Method(`POST`)'
```

要求：

- 未启用 GitHub integration 时不生成该 router 或 `github-webhook.yml`；
- 其他 path 一律不可达，plane 管理 API 不得暴露；
- 必须使用 raw body 校验 `X-Hub-Signature-256`；
- `X-GitHub-Delivery` 作为 idempotency key 唯一存储；
- webhook endpoint 不依赖 console Basic Auth，但也不能泄露 plane admin token；
- webhook secret 使用 file-backed secret，不写入日志。

### 16.4 GitHub App 认证

第一版使用 GitHub App，不使用长期 PAT 作为主路径。

需要的权限保持最小：

- Contents: Read；
- Metadata: Read；
- Commit statuses: Read/Write；
- Webhooks: Read/Write（或创建 App 时集中配置 webhook）；
- Deployments: Read/Write 可选，后续用于 GitHub Deployment UI。

private key 使用（仅旧版 installer 配置；新安装可在控制台创建 App，无需提供 App id、private key 或 webhook secret）：

```env
GITHUB_APP_PRIVATE_KEY_FILE=/run/secrets/github_app_private_key
GITHUB_WEBHOOK_SECRET_FILE=/run/secrets/github_webhook_secret
```

当前 compose 实现中，Docker Compose 不能按 profile 条件化 always-on plane 的 secret mount；禁用时 source 是零字节占位文件且上述变量为空，启用时 installer 才把 source 指到 `$OPENFLARE_CONFIG_ROOT/secrets` 下的外部文件。secret 内容不进入 `.env` 或 `docker compose config` 输出。安装器仍要求公开 webhook host，并写入 `PLANE_GITHUB_WEBHOOK_URL` 供控制台创建 App 时填写 manifest。

控制台在 **Settings → GitHub App** 创建或连接 App，凭据使用 `PLANE_SECRETS_KEY` 加密保存，API 不返回。plane 用 App private key mint 短期 installation token；新版 runner 在 claim 时向 plane 换取按仓库和最小权限限定的 token，不再需要挂载 key。plane 自身也用同一个 key 完成 detection preview、push compare fallback 和绑定时仓库检查。token 只交给 `git-runner` 做 clone/status，不进入 build container，不持久化到 job 日志。详见 [在控制台创建并安装 GitHub App](github-app.md)。

PAT/GitHub Actions 外部部署可以作为以后的 fallback，但不是 managed auto-deploy 的第一版主路径。

### 16.5 数据模型

plane Postgres 新增类似表：

```text
plane_github_installations
plane_git_repositories
plane_git_deployments
plane_git_deployment_events
```

核心字段：

- installation：GitHub installation id、account、app id、状态；
- repository binding：worker id、repo owner/name、branch、root directory、build config、webhook 状态；
- deployment：delivery id、commit sha、ref、actor、status、artifact digest、version id、错误码；
- event/log：step、时间、truncated log reference。

约束：

- `(worker_id)` 第一版最多一个 active repository binding；
- `(repo_full_name, branch, root_directory)` 不应静默绑定到多个 worker；
- `delivery_id` 唯一；
- commit + worker 的 queued deployment 可去重。

单凭据不变量（single-credential invariant）：所有 `ACTIVE` installation 必须共享同一个 `(app_id, private_key_secret_ref, webhook_secret_ref)` 三元组——任何一个字段不同，该 installation 与另一行的认证就会互相矛盾。upsert 在 `SHARE ROW EXCLUSIVE` 表锁内串行检查；激活（含重新激活）一个与现役 fleet 三元组不一致的 installation 返回：

```text
409 OF_GITHUB_INSTALLATION_CREDENTIAL_CONFLICT
```

错误不泄露 secret ref。`SUSPENDED`/`REMOVED` 行可以保留历史三元组，不参与检查。轮换流程：先把其余 ACTIVE installation 挂起（`SUSPENDED`），对唯一 ACTIVE 行 upsert 新三元组，再把其余行以新三元组重新激活——直接在多 ACTIVE 行之间部分轮换会被 409 拒绝。

### 16.6 deployment 状态机

```text
QUEUED → CLONING → BUILDING → UPLOADING → DEPLOYING → VERIFYING → SUCCEEDED
   │         │          │           │           │           │
   └─────────┴──────────┴───────────┴───────────┴───────────┴→ FAILED

QUEUED → SUPERSEDED
任意非终态 → CANCELED（仅显式操作）
```

语义：

- 同一 worker 同时最多一个 active deployment；
- 新 push 到来时，仍在 queue 的旧 commit 标记 `SUPERSEDED`；
- 已经开始 build 的旧 commit 默认跑完，不隐式杀死；
- 每个 deployment 记录 concise error code，log 只允许查看尾部并做 secret redaction；
- plane deploy API 的 version id 和 revision 必须回写 job。

activation 基线栅栏：runner claim job（QUEUED→CLONING）时 plane 在同一原子更新里记录该 worker 当时的 `active_version_id` 作为 baseline（首次部署的 NULL 是合法基线）。到达 DEPLOYING 激活时，若 worker 当前 active version 与 baseline 不一致——即部署在途期间有人（operator 手动部署、console 操作或另一条管线）改过激活版本——激活 fail closed：

```text
409 OF_GIT_DEPLOYMENT_ACTIVE_VERSION_CHANGED
```

过时的 git deployment 绝不覆盖较新的激活状态。恢复方式不是重试原 job：先检查 worker 当前激活版本是否符合预期，再通过 console Redeploy 或新的 push 发起一次明确的重新部署。

资源供给语义：UPLOADING/DEPLOYING 阶段 runner 调用 plane 的 resource resolution 端点，把 artifact 中的逻辑引用翻译为 plane 资源 id。KV namespace、R2 bucket、D1 database、queue 缺失时在 job 的 team/cell 作用域内**自动创建**；这些是普通的 team 资源，deployment 失败也不会回收（同一作用域内按名称重试会复用已有记录，KV 和 R2 删除后同名重建会获得新的存储标识）。反向边界同样 fail closed：形似 server-minted id（26 位小写字母数字）的引用缺失时不创建、直接报错；service/tail 目标 worker、secrets-store secret、worker 级 secret 必须已存在，绝不自动供给；不支持的 binding 族（hyperdrive/pg/k2/assets/vectorize 等）直接拒绝。

### 16.7 repo binding 配置

console 中每个 worker 保存：

```text
repository: owner/repo
branch: main
rootDirectory: .
installCommand: pnpm install --frozen-lockfile   # 可选
buildCommand: pnpm build                          # 可选
```

install/build command 在不可信 build container 内执行。默认 egress 是 `internal`——**零外部出口**（§16.9），需要访问 npm registry 的 install command 会失败。逃生门是 operator 侧显式配置 `OPENFLARE_GIT_BUILDER_EGRESS=bridge`（持久化 key `GIT_BUILDER_EGRESS`，见 §10.2）：runner 先在 per-job bridge 上启动可信 network-policy holder、安装并读回校验 nftables default-drop policy，build 容器随后加入 holder 的 network namespace，而不是直接使用未过滤 bridge。该 policy 只允许公网 TCP 80/443 与固定公网 DNS，拒绝 link-local/cloud metadata、bridge gateway、RFC1918/CGNAT/ULA 以及 operator 追加的 platform CIDR；它不提供按域名 allowlist，repo 中的恶意代码仍能访问公网 80/443 服务，repo write access 仍等价于在出网环境中执行代码。不要把 `bridge` 当默认或无风险行为。

worker 代码仍以 `wrangler.toml` / `wrangler.json` 为输入。需要 monorepo 时，`rootDirectory` 指向具体 worker 目录；第一版不做自动 workspace 探测。

可选增加 `.openflare/deploy.toml` 保存非密钥 build override，但不得在 repo 中保存 plane token 或 runtime secret。

### 16.8 build artifact 契约

现有 `of deploy` 已经能解析 worker 项目、调用 `of-bundler`、收集 bindings/assets 并部署到 control plane。managed build 不能简单在不可信 build container 里直接执行带凭据的 `of deploy`，因此需要把 CLI 拆出 artifact 模式：

```sh
of build --format openflare-artifact --output <job-workspace>/out/artifact /worker
```

artifact 至少包含：

- schema version；
- worker metadata；
- modules；
- asset manifest/object references；
- bindings/vars/compatibility metadata；
- 每部分 digest；
- producer 版本和 `of` CLI revision。

`git-runner` 在 build container 外读取 artifact，并验证：

- schema version；
- digest；
- size/count limit；
- manifest 引用完整性；
- artifact 与实际 job 的 worker/commit 匹配。

验证通过后，runner 使用 plane 的 narrow deploy credential 上传 asset objects、manifest、bundle，并调用现有 deploy/deploy-source 管线的受控等价接口。plane 仍然执行最终 validation，不能因为 artifact 来自 runner 就跳过。

### 16.9 build container 隔离

`git-runner` 通过 Docker API 启动一次性 build container。该 container：

- 不挂 `/var/run/docker.sock`；
- 不持有 plane admin token；
- 不持有 GitHub App private key/installation token；
- 不挂载 `/opt/openflare` 或 `/var/lib/openflare`；
- 不挂载任何宿主机路径；可信 runner 只在 build 前把 checkout 复制进本次 job 的内核限额 tmpfs workspace volume，并在 build 后把 artifact 从只读 scanner 视图复制回宿主机；
- 使用 per-job isolated Docker network，不加入 compose 的 backend/default service network；
- 设置 CPU、memory、pids、timeout、输出字节限制；唯一可写 workspace 是 per-job tmpfs volume，其字节与 inode 上限分别来自 `GIT_BUILDER_WORKSPACE_LIMIT_BYTES`（默认 2 GiB）和 `GIT_BUILDER_WORKSPACE_LIMIT_ENTRIES`（默认 250000）。tmpfs 在内核层记账，即使 build 打开文件后 unlink 并继续写入，占用也不能绕过限额，也不再依赖 build 期间的目录采样；artifact 在复制回宿主机前还会按 logical/allocated 两者较大值重新测量，防止 sparse 输出在宿主机上超预算展开，并要求目标文件系统在复制后仍保留至少一个 workspace budget 的空闲字节与 inode 安全余量。tmpfs 是 memory-backed，写入的字节计入 build 容器的 memory cgroup，因此 build 容器的 `--memory` 上限为 `GIT_BUILDER_MEMORY`（只给 build 进程）加上 workspace、`/tmp`（128 MiB）与 `/dev/shm`（64 MiB）的大小：workspace 写满时得到的是 tmpfs 的 ENOSPC，而不是 OOM kill；该预算同时要求宿主机有足够的 memory/swap headroom，而不是普通 runner disk 空间；被 SIGKILL（退出码 137）的 build 会在错误里提示提高 `GIT_BUILDER_MEMORY`；build 脚本还会设置不可提升的单文件 `RLIMIT_FSIZE` 硬上限作为纵深防御；
- 以非 root 的数字 `uid:gid` 运行（`GIT_BUILDER_USER`，默认 `1000:1000`，即 builder 镜像的 `node` 用户），并带 `--cap-drop=ALL`、`--security-opt=no-new-privileges`、只读 rootfs；runner（node，uid 1000；默认 `GIT_BUILDER_USER=1000:1000` 与该用户一致）在复制输入前用 `lchown`（不跟随 symlink）把本次 job 的 repo checkout 交给该 uid；自定义 `GIT_BUILDER_USER` 需要显式用 compose 覆盖为 root，`HOME=/tmp` 是 128 MiB、mode 1777 的 tmpfs，`/dev/shm` 固定为 64 MiB。`0:0` 只作为显式、不推荐的逃生门；
- 默认**零外部出站**：`GIT_BUILDER_EGRESS=internal` 时 job network 是 Docker internal network（`docker network create --internal`），完全无外部出口，`pnpm install` 这类需要访问 registry 的命令在默认配置下会失败。唯一逃生门是 operator 显式配置 `bridge`：此时 build 容器加入已验证 nftables policy 的 holder namespace，只能访问公网 TCP 80/443 和固定公网 DNS；metadata、link-local、host gateway、RFC1918/CGNAT/ULA 与 operator 追加 platform CIDR 均被拒绝，且没有按域名 allowlist；
- 结束后强制删除，workspace 清理或短期保留用于 debugging。

必须明确安全假设：repository write access 等价于在 builder 中执行代码。隔离的目标是保护控制面、secrets 和其他 worker，不是阻止 repo 作者构建恶意 worker。

### 16.10 plane deploy 凭据

runner 不使用 `PLANE_ADMIN_TOKEN` 作为长期执行凭据。新增窄权限 credential，例如：

```text
scope: git-deploy
allow: upload artifact / create version / activate / publish / write job result
deny: secrets read/write、worker delete、team admin、schema admin
```

如果第一版实现上暂时复用 internal service token，也必须满足：

- 只在内部网络使用；
- 不进入 build container；
- 不出现在 log；
- 可独立轮换；
- API 层把 endpoint 限制到 git deployment 所需最小集合。

### 16.11 console/API 状态

console 只显示必要元素：

- Connect GitHub；
- repository、branch、root directory、build command；
- Latest deployment：status、commit、time；
- Deployments：status、commit、created/finished；
- Redeploy / Disconnect。

GitHub commit status：

- queued/building → `pending`；
- success → `success`；
- failed/canceled → `failure/error`；
- target URL 指向 console 中该 deployment 的只读详情页。

### 16.12 compose 和 release train

新增 opt-in profile：

```env
COMPOSE_PROFILES=tls,update,gitdeploy
```

目标服务/镜像：

```text
openflare-git-runner    # job executor
openflare-git-builder   # ephemeral build image
```

当前 compose 已包含 `git-runner` 服务；`git-builder` 不是 compose 服务，而是由 runner 为每个 job 启动的短生命周期镜像。实际架构：

- plane 与 runner 共享同一个 file-backed scoped token：plane 读 `PLANE_GIT_RUNNER_TOKEN_FILE`，runner 读 `GIT_RUNNER_TOKEN_FILE`，两者都指向 `/run/secrets/git_runner_token`。plane 只接受该 scoped token；raw token 不进入 `.env`、日志或 compose model。
- token 文件由 installer 在 `$OPENFLARE_CONFIG_ROOT/secrets/git_runner_token` 生成/复用（至少 32 字符、`0640`（组 `10002`）、非 symlink、非空）。自动 rotation 不支持；已存在但内容不同即 `E_SECRET_ROTATION`。GitHub App private key/webhook secret 同样采用宿主机输入文件 → config root `0640`（组 `10002`）副本 → compose file secret 的模式。
- runner 无发布端口，只加入私有 `gitdeploy` network 轮询 plane；它不监听公共 HTTP API。runner 是 gitdeploy 中唯一挂载 `/var/run/docker.sock` 的服务。updater 是另一个独立、显式 opt-in 的高权限服务；二者不是同一个信任域，也不因启用 gitdeploy 自动启用 updater。
- installer 创建 `OPENFLARE_GIT_RUNNER_WORKSPACE_SOURCE`（默认 `/var/lib/openflare-gitrunner/workspace`，mode `0700`，owner uid `1000`），compose 把同一绝对路径绑定到 runner 内的 `GIT_RUNNER_WORKSPACE_ROOT`；runner 再用同一路径为每个 job 创建 `repo/`、`artifact/`、`home/`。这些目录只是可信 runner 的输入/输出暂存区，绝不再以可写形式进入 untrusted build container。
- runner 为每个 job 创建独立 Docker network、容器和带字节/inode 限额的 tmpfs workspace volume。build 容器不挂载宿主路径；可信 runner 用 `docker cp` 把 checkout 复制进 volume，untrusted build 结束后先让只读 scanner 持有同一 volume、强删 build 容器以终止后台写入，再测量并复制 artifact 回宿主机。容器环境只剩 `CI/HOME/OPENFLARE_ROOT_DIRECTORY`；没有 Docker socket、plane token/admin token、GitHub App key 或 runner 控制面凭据。容器使用只读 rootfs、`--cap-drop=ALL`、no-new-privileges、CPU/memory/pids/输出/超时限制。
- `GIT_BUILDER_EGRESS=internal` 是默认：job network 是 Docker internal network，无外部出口。`bridge` 只在 operator 明确配置时启用；它不是普通未过滤 bridge，而是 trusted holder + nftables default-drop policy，允许公网 TCP 80/443 与固定公网 DNS，拒绝 metadata/link-local、host gateway、RFC1918/CGNAT/ULA 和 operator 追加 platform CIDR。当前没有按域名 allowlist。不要把 `bridge` 描述成默认或无风险行为。
- artifact verify 只在可信 runner 内执行，由 runner 镜像自带的 `/usr/local/bin/of` 以无 shell argv 调用；builder 或 artifact 中的可执行文件永远不被信任。
- 两份镜像都从 `scripts/release/openflare-cli-lock.env` 记录的 exact commit 构建 `of`/`of-bundler`。当前 pin 是 `dbd8df01db143e5320ed2aa613bf51cc7012886e`（upstream `main`；artifact-capable lineage 是其可达祖先，且包含 `vrt` → `of` 重命名后的 `of-local` 包）且标记 `upstream-fetchable`；若 pin 回退到 pending 或不可获取状态，release train 必须失败，不能用 latest、分支头或公开旧版二进制替代。
- updater 的 release image intersection 覆盖完整十二镜像 train，包括 `openflare-git-runner` 与 `openflare-git-builder`。builder 不作为常驻 compose service rollout；updater 在启用 `gitdeploy` 时直接 pull 该镜像，并把 builder/runner digest 一并写入 target/converged/canonical `image-digests.txt` evidence。

启用要求：

- `gitdeploy` 默认关闭；只有显式传入 `OPENFLARE_ENABLE_GIT_DEPLOY=1` 才配置 GitHub integration；启用但缺 App ID/private key/webhook secret 时 fail closed。
- builder 资源输入只允许有界正数；workspace 必须在 `/opt/openflare` 与 `/var/lib/openflare` 之外，避免把 release checkout 或控制面配置根直接暴露给 job。

### 16.12.1 builds profile（第一方构建 registry 与 build-runner）

镜像构建流水线（`docs/image-build-pipeline.md` §7、§17）的 all-in-one 落地是 opt-in profile `builds`；默认 profile 不变，以下服务都不会启动：

- `build-registry-upstream`：digest 固定的 Distribution 3.0.0（`distribution/distribution:3.0.0@sha256:4ba3adf47f5c866e9a29288c758c5328ef03396cb8f5f6454463655fa8bc83e2`）。不发布端口，只加入内部网络 `builds-registry`；blob 存放在专用 volume `build-registry-data`。
- `build-registry`：第一方 auth shim（plane 镜像的 `buildRegistryProxy` 入口）。提供 Distribution token 流程，按 `<teamId>/` 前缀强制 per-team 仓库 ACL 与 per-team 存储配额，终止 TLS，并把请求代理到 upstream（不转发客户端 `Authorization`）。它通过 plane 的窄范围认证内部端点查询隐藏凭据的当前 revision，因此 revision 递增会立即淘汰旧密码，同时 shim 不挂载控制面数据库凭据。默认只绑定 loopback（`BUILD_REGISTRY_BIND` 可调）。
- `build-runner`：pull-model 镜像构建执行器（plane 镜像之外的独立 release 镜像），只持有专用的 build-runner token，build 容器看不到 Docker socket 或该 token；compose 的 `stop_grace_period` 为 45s，必须大于 runner 的默认关闭宽限（30s）加 lease 释放请求。

启用 `builds` 前必须在 env 文件中显式设置（完整表格见 `docs/operations.md` 的 “First-party build registry (builds profile)” 一节，`ofctl doctor` 的 `builds` 检查会逐项验证）：`COMPOSE_PROFILES` 包含 `builds`、`PLANE_IMAGE_BUILDS=1`、`PLANE_BUILD_REGISTRY_HOST`（例如 `registry.example.com`）、`PLANE_BUILD_REGISTRY_CREDENTIAL_SECRET_FILE=/run/secrets/build_registry_credential_secret`，以及四个 file-backed secret 源文件（build-runner token、registry credential secret、TLS cert/key，均至少 32 字符、mode `0640`（组 `10002`），放在 config root 的 `secrets/` 下）。未启用时这些源默认指向仓库内的零字节 placeholder，每个消费者都会 fail closed，存量安装无需任何操作。TLS cert/key 缺失时 shim 拒绝启动，除非显式设置 `BUILD_REGISTRY_ALLOW_INSECURE_HTTP=1`（仅限本地开发，doctor 会 WARN）。

注意：plane 会按 team 签发并隐藏保存 pull 凭据（HMAC 派生，见设计文档 §7.3 契约），claim 时派生 push 凭据；旋转通过 revision 递增并重新发布 cell 完成。shim 每次验证都向 plane 查询当前 revision，所以旧 revision 的密码与轮换前签发的 bearer token 都会立即失效。镜像 GC 仍是后续工作。

### 16.13 与域名/证书的关系

GitHub 自动部署不改变 worker hostname 模型：

- worker 仍使用 `<worker>.<worker-base-domain>`；
- `hooks.<base-domain>` 是一级 reserved label；
- DNS 仍只需一条 wildcard 记录；
- webhook hostname 使用 exact certificate；
- push deployment 不触发新证书申请；
- worker URL 在 deployment 成功前已经存在，post-deploy verification 使用 HTTPS probe。
- probe 默认走公网 HTTPS（`public`）；NAT/hairpin 受限主机可由 operator 显式设为 `off`（installer 输入 `OPENFLARE_GIT_VERIFY_PROBE`，持久化/容器 key `GIT_RUNNER_VERIFY_PROBE`，见 §10.2），此时 job 仍如实完成，verification metadata 明确记录 probe disabled 而不伪造可达性；失败证据按 dns/connect/tls/timeout 粗分类记录，不复制 syscall 细节。

## 17. release 工程改动

### 17.1 release assets

release workflow 需要额外上传：

```text
ofctl
ofctl.sha256
ofctl.sigstore.json
install
install.sha256
install.sigstore.json
install.sh
install.sh.sha256
install.sh.sigstore.json
```

`ofctl` 是主要运维入口；`install.sh` 是兼容 shim，转发已识别的子命令，纯 flag 调用仍执行安装。必须发布每个 release train image 的 build-time digest 记录 `image-digests.txt`；stable 与 strict rc tag 都要发布该 asset（rc 不发布 stable installer bundle）。installer/updater 把它作为 pull 后 admission evidence；同一 tag 的 installer 与 release workflow 要求完整的十三镜像 train（含 build-only 的 `openflare-build-runner`），updater 在 release discovery 时确认 exact-tag asset 存在、可解析且覆盖其部署的十二个运行时镜像，额外条目（如 build-runner）被接受；不满足时该版本只报告 incomplete/不可见，绝不作为可升级版本提供。stable 与 rc 还发布 `openflare-compose.tar.gz`；发布流程把它的精确 sha256 写进同一个 `image-digests.txt` 的 `# compose-sha256:` 绑定行，供直接 Compose 快速开始校验。cosign/Sigstore 签名已按 `docs/image-pinning.md` 实施：stable 与 rc 都必须发布 `image-digests.txt.sigstore.json`（stable 另有 `ofctl.sigstore.json`、`install.sigstore.json`、`install.sh.sigstore.json`），缺少 bundle 的 release 在 updater discovery 中视为不完整而不可见。

### 17.2 image architecture

支持 `linux/amd64` 与 `linux/arm64`。release train 的每个镜像都发布 multi-arch manifest list，installer/updater 按运行平台选择并校验对应的 platform digest；缺失或不匹配时 fail closed。

### 17.3 版本一致性

`ofctl`、`install.sh`、compose file、image tag、updater 预期必须来自同一个 release tag。不能让 latest installer 安装一个和它不兼容的旧 compose 结构。

## 18. 文件级实施清单

| 文件/目录                                                   | 改动                                                                                                                                         |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `scripts/ofctl`                                             | 新增 release-aware operator CLI 入口                                                                                                         |
| `scripts/install-bootstrap.sh`                              | 新增加密传输、sha256 校验与安装后执行 `ofctl install` 的一行 bootstrap                                                                       |
| `scripts/install.sh`                                        | 保留为兼容 shim，转发 operator 子命令                                                                                                        |
| `scripts/all-in-one-setup.mjs`                              | 支持域名/ACME/config root 参数，保留 secrets                                                                                                 |
| `scripts/all-in-one-reconcile.mjs`                          | 新增 updater/升级后的受控配置 reconcile                                                                                                      |
| `deploy/docker/all-in-one/traefik/traefik.template.yml`     | 新增静态配置模板                                                                                                                             |
| `deploy/docker/all-in-one/traefik/edge-routes.template.yml` | 新增 file-provider 路由模板                                                                                                                  |
| `docker-compose.all-in-one.yml`                             | 改为挂载生成的 static/dynamic config；移除 Traefik Docker provider/socket-proxy 依赖；传入 Cloudflare file secrets；updater 挂载 config root |
| `apps/plane/src/admin/context.ts`                           | hostname/base domain normalization 和 validation helper                                                                                      |
| `apps/plane/src/admin/workers.ts`                           | managed hostname claim、reserved label、冲突 409                                                                                             |
| `apps/plane/src/admin/config.ts`                            | custom hostname 使用统一 claim/validation                                                                                                    |
| `apps/plane/src/schema.sql`                                 | hostname 全局唯一索引、custom-domain 预留字段、GitHub integration/deployment 表                                                              |
| `apps/plane/src/applySchema.ts` / migration scripts         | 显式迁移、重复数据检测、失败诊断                                                                                                             |
| `apps/console/app/pages/workers/[name]/settings.vue`        | 展示 worker URL、hostname 状态、GitHub connection 和 deployments 状态                                                                        |
| `apps/console` settings                                     | 展示安装/域名/证书只读状态                                                                                                                   |
| `apps/plane/src/admin/githubIntegrations.ts`                | GitHub App/webhook/repo binding/job API                                                                                                      |
| `apps/git-runner/`                                          | 新增 job executor，负责 clone、build container、artifact 验证、deploy、status 回写                                                           |
| `images/git-builder/` 或 `apps/git-builder/`                | 新增包含 `of`/`of-bundler` 和 Node 工具链的 ephemeral build image                                                                            |
| `.github/workflows/release-images.yml`                      | 上传 installer assets，记录 digest，可选 multi-arch；新增 git-runner/git-builder 镜像                                                        |
| `apps/updater`                                              | required-config manifest preflight，checkout 后 reconcile；`OPENFLARE_ENV_FILE` 参数化和外部 env migration；识别 gitdeploy profile 和新镜像  |
| `scripts/updater-drill.sh`                                  | 覆盖新增 env/template 的升级/rollback 场景                                                                                                   |
| `docs/`                                                     | 更新安装、DNS、TLS、升级文档                                                                                                                 |

## 19. 测试计划

### 19.1 单元测试

- worker hostname normalization；
- 单级 hostname invariant；
- reserved label 拒绝；
- hostname 冲突返回 409；
- 并发创建同名 worker 只有一个成功；
- duplicate hostname migration detector；
- Traefik 模板渲染结果；
- installer 参数优先级；
- installer → compose env 映射；
- 外部 `.env` idempotent/atomic 写入；
- reserved labels 全部进入 tenant exclusion。

### 19.2 compose/edge 静态校验

- `docker compose --env-file "$OPENFLARE_ENV_FILE" config` 无空变量；
- tls profile 下 static/dynamic config 路径存在；
- 不存在 placeholder；
- 不存在 `api.invalid` / `localhost` + `certResolver`；
- plane `/api/v1` 不被公开；
- tenant router 不包含 `PathPrefix('/')` catch-all；
- Traefik command 不包含旧 CLI provider/resolver flags；
- Traefik 无 Docker socket mount；
- `gitdeploy` 未启用时不存在 git-runner/builder service；启用时 gitdeploy 组件内只有 git-runner 接触 Docker socket（updater 是独立 opt-in 例外）。

### 19.3 ACME 集成测试

CI 中不依赖真实 Let’s Encrypt，使用 Pebble 或等价 ACME test CA：

1. 启动 Pebble；
2. 通过 `--acme-ca-server`/`--acme-ca-certificates` 传入宿主机 PEM 路径，验证 installer 复制、渲染和 `/acme-ca` 挂载链路（见 §10.1）；
3. 注入测试 DNS provider/validation hook；
4. 启动 all-in-one；
5. 创建 probe worker；
6. 访问 `https://<probe>.test`；
7. 断言证书 SAN 是 wildcard；
8. 断言未知 subdomain 不触发额外证书请求；
9. 断言 console exact cert 行为符合第一版设计；
10. 分别测试干净 ACME storage 和已有 wildcard 两种启动顺序；
11. 负路径：缺失/畸形/含私钥的 PEM fail closed，渲染配置只出现 `/acme-ca/ca-N.pem` 托管路径。

真实 Cloudflare + Let’s Encrypt staging 作为手动 release verification。

### 19.4 Cloudflare/proxied 测试

- DNS-only record 正确/错误；
- proxied record 正确/错误；
- SSL mode Flexible 时 fail closed；
- Universal SSL pending 时提示等待；
- Cloudflare API 429 退避；
- 源站直连证书检查；
- Cloudflare IP ranges 渲染后 XFF/`CF-Connecting-IP` 行为；
- partial/CNAME setup 明确不支持。

### 19.5 installer 端到端测试

在 VM 或 nested Docker 环境中：

1. 运行 install；
2. 断言 `/opt/openflare` 是 exact tag；
3. 断言 tracked files clean；
4. 断言 `/var/lib/openflare/.env` mode/owner 正确；
5. 断言 generated config 不在 git checkout 中；
6. 断言 console/worker HTTPS 可访问；
7. 重复运行 installer，验证 idempotent；
8. 模拟端口占用、DNS 错误、token 无权限、CAA 拒绝、SSL mode 错误，验证错误信息；
9. 模拟目录已存在、tag 不存在、registry 不可达。

### 19.6 GitHub auto-deploy 测试

- webhook HMAC 正确/错误、重放 delivery id；
- 非绑定 branch push 被忽略；
- 同 worker 连续 push 时旧 queued job 变为 `SUPERSEDED`；
- installation token 不进入 build container 环境、日志或 artifact；
- build container 无 Docker socket、无 plane token、无 `/opt/openflare`/`/var/lib/openflare` mount；
- build timeout、OOM、超大 artifact、digest mismatch、缺失 manifest；
- artifact schema/digest/module/assets validation；
- deploy API failure 后 job 进入 `FAILED`，GitHub commit status 回写；
- worker HTTPS verification 成功后 job 进入 `SUCCEEDED`；
- runner 重启后 non-terminal job 能恢复或明确标记 interrupted；
- gitdeploy profile 升级/rollback 覆盖新增镜像。

### 19.7 升级测试

- vN 安装后升级到 vN+1；
- generated config 不丢失；
- secrets 不旋转；
- wildcard cert 不重新签发；
- 新增 required env 时 preflight fail closed；
- reconcile 成功后升级继续；
- reconcile 失败触发 rollback；
- updater-drill 覆盖该场景；
- 真实上一版本（N-1/N-2）带数据升级到候选版本，数据、凭据、密钥、绑定、审计与回滚点全部存活（`scripts/e2e-upgrade.mjs`，见 [upgrades.md](upgrades.md#previous-release-upgrade-e2e)）。

## 20. 负路径设计

| 场景                                      | 行为                                                                                                           |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| wildcard DNS 不存在                       | 安装器停止，打印需要添加的 `A` 记录；只有显式 `--create-dns` 时才 reconcile 这一条 wildcard                    |
| 管理面 exact host DNS 不存在              | console/API preflight 以 `E_CLOUDFLARE_DNS` 失败；`--create-dns` 不创建非 wildcard exact record                |
| wildcard/精确 host 存在 `AAAA` 记录       | `E_IPV6_UNSUPPORTED` 明确失败，提示先删除记录（第一版 IPv4-only）                                              |
| DNS 指向错误 IP                           | 安装器停止或等待，不启动假成功状态                                                                             |
| Cloudflare token 无权限                   | preflight fail fast，报 `E_CLOUDFLARE_PERMISSION`（常见 Cloudflare 错误码 9109），并指出失败 endpoint 所需权限 |
| Cloudflare API 429/5xx/网络失败           | GET 有界指数退避；歧义变更先重读记录状态再决定安全重试，耗尽后给出明确错误                                     |
| SSL/TLS mode 不是 Full (strict)           | `E_CLOUDFLARE_SSL` fail closed；operator 在 dashboard 手工改为 `Full (strict)` 后重跑                          |
| Universal SSL 未启用或证书 pack 未 active | 承载 proxied record 的 zone fail closed；新 zone 等待 issuance 完成后重跑                                      |
| partial/CNAME setup                       | 明确不支持 proxied wildcard                                                                                    |
| CAA 不允许 Let’s Encrypt                  | 安装前提示/失败                                                                                                |
| 80/443 被占用                             | 安装前失败，显示占用进程；重复安装时端口若已被 openflare-all-in-one compose project 自己占用则不算冲突         |
| worker 名称是保留 label                   | plane 返回 400/409，不创建 worker                                                                              |
| worker hostname 冲突                      | plane 返回 409，不覆盖已有 hostname                                                                            |
| ACME 失败                                 | Traefik 日志可见，安装器不宣称 HTTPS ready                                                                     |
| unknown worker host                       | 返回 404/502，不签发新证书                                                                                     |
| `.env` 已存在                             | 不覆盖 secrets，除非显式 reconfigure                                                                           |
| checkout 有 tracked modifications         | installer/updater 拒绝自动操作，提示人工处理                                                                   |
| updater reconcile 缺新必填 env            | 升级前 fail closed                                                                                             |
| probe worker 删除失败                     | 安装结果明确提示残留资源                                                                                       |
| GitHub webhook secret 错误                | endpoint 返回 401/403，不入队                                                                                  |
| GitHub delivery 重放                      | 幂等返回，不重复 deployment                                                                                    |
| 非绑定 branch push                        | 记录/忽略，不触发 build                                                                                        |
| build container 逃逸性输入或恶意命令      | 只影响 ephemeral workspace，不接触 plane/GitHub 凭据                                                           |
| build 超时/超限                           | job 标记 `FAILED`，container 强制删除                                                                          |
| artifact digest/schema 不匹配             | runner 拒绝上传，job 标记 `FAILED`                                                                             |
| plane deploy 失败                         | job 标记 `FAILED` 并回写 GitHub status                                                                         |
| git-runner 重启                           | non-terminal job 恢复或标记 interrupted，不得静默重复部署                                                      |
| hairpin NAT 不可用                        | 源站内部 post-check 使用直连/IP 方式，不依赖公网 hairpin                                                       |

## 21. 里程碑

### M0：修正错误文档和 TLS 假设

- 删除/改写 “per-SNI first handshake” 描述；
- 标记当前 TLS profile 的 tenant 部分不可用；
- 增加本文档中的目标设计链接。

### M1：hostname correctness

- 全局唯一索引设计；
- 重复数据检测/migration；
- `claimHostname()`；
- normalization/validation/reserved labels；
- 并发测试。

### M2：installer 基础闭环

- `install.sh`；
- preflight；
- exact release checkout；
- 外部 `.env` 生成；
- env 映射测试；
- compose 启动和诊断；
- amd64/arm64 明确支持矩阵。

### M3：file-provider Traefik + Cloudflare DNS-01

- static/dynamic template；
- 移除 Docker provider/socket-proxy 依赖；
- Cloudflare `_FILE` secret；
- wildcard cert；
- tenant wildcard router；
- probe worker HTTPS 验证。

### M4：Cloudflare proxied 产品化

- SSL mode/Universal SSL 校验；
- Cloudflare IP ranges/XFF；
- 源站直连 post-check；
- DNS/CAA/rate-limit 负路径。

### M5：updater/release 集成

- installer 作为 release asset；
- required-config manifest；
- reconcile hook；
- 升级/rollback e2e；
- digest 记录；
- 可选 multi-arch。

**升级路径方向决策（2026-12-02，实机验证期间讨论）**：installer
驱动的升级应当实现，并与 updater 后台 reconcile **共享同一个升级核心**（版本
差分 + 迁移矩阵 + 按序重启 + 健康验证）。两个入口各有结构性适用场景：

- updater 后台 reconcile：日常小版本，无需操作员在场；
- installer `--upgrade`：大版本跳跃/灾难恢复/操作员驱动，且天然免疫自举问题
  （运行中的旧 updater 替换自身需要精细交接；installer 在被升级系统之外运行，
  不存在这个问题）。

实现顺序约束：迁移矩阵目前为空，所谓"installer 升级"若现在开放本质上只是
"侥幸成功的重装"，第一次真实 schema migration 出现时会产生半迁移状态。正确
顺序是先让 updater reconcile 在 stable 通道完成自我证明，再把同一核心暴露给
installer 入口。在此之前 installer 对版本变更保持 fail-closed（现状正确）。

### M6：GitHub push auto-deploy

- GitHub App/webhook 数据模型；
- hooks exact route；
- job queue/state machine；
- `of build` artifact contract；
- git-runner + isolated build container；
- console deployment 状态；
- updater/release train 覆盖 gitdeploy profile。

### M7：custom domains

- DNS 验证状态机；
- edge-sync exact-host routes；
- cert observer/probe；
- ownership/takeover/delete lifecycle；
- rate-limit guard。

## 22. 待确认问题

以下问题在动手前应明确：

1. 支持矩阵是否限定为 `linux/amd64` 与 `linux/arm64`；
2. updater 是否在交互安装中默认启用；
3. 是否允许 installer 在 `--create-dns` 下自动写 Cloudflare DNS；
4. 单团队默认体验是否接受 worker 名全局唯一；
5. 是否需要同时支持非 Cloudflare DNS provider 的 generic lego env 透传；
6. 正式文档中使用哪个固定安装入口域名；
7. 是否未来支持 apex→console redirect；
8. console/api 是否在后续版本复用 wildcard certificate；
9. 不可信多租户是否强制拆 worker 根域；
10. 第一版是否支持 IPv6-only / 动态公网 IP（已决定：不支持——第一版 IPv4-only，已有 `AAAA` 记录按 §7.1 fail closed，双栈留待后续单独设计）；
11. 是否允许 installer 自动修改 Cloudflare SSL/TLS mode（已决定：不允许；operator 在 dashboard 手工设置 `Full (strict)`，installer 只读校验）；
12. 是否使用 Cloudflare Origin CA 作为 proxied-only 替代路径；
13. 是否需要保留 hello worker，还是完全改用随机 probe worker；
14. GitHub auto-deploy 是否默认随 installer 关闭（建议关闭）；
15. webhook 使用独立 `hooks` 子域还是 console 固定 path（本文选择独立子域）；
16. build artifact 的准确文件格式和大小上限；
17. 第一版是否允许用户自定义 install/build command；
18. 是否第一版就实现 GitHub Deployment API，还是只写 commit status；
19. runner 使用 Docker socket 是否必须二次确认启用；
20. build container 的默认网络 egress 策略。

除这些问题外，本文档中的核心架构不再建议反复改动：先完成 hostname correctness、installer、file-provider Traefik、单级泛域名证书闭环，再扩展 GitHub auto-deploy、custom domain 和更多 DNS provider。
