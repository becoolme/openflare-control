# openflare-control

[English](README.md) | 简体中文

[![Docs](https://img.shields.io/badge/docs-docs.openflare.app-f38020)](https://docs.openflare.app)

**文档：[docs.openflare.app](https://docs.openflare.app)** — 安装指南、部署、运维和
管理 API。文档源码位于本仓库的 [`docs-site/`](docs-site/)。

可自托管的 [OpenFlare](https://github.com/becoolme/openflare) 控制平面，基于开源
`workerd` 运行时，可部署在 Kubernetes 或 Docker Compose 上。

OpenFlare 运行 Workers；本仓库是围绕它们的一切：

- **可移植的控制面包**：签名后的 `compute.desired` 契约、期望状态构建器与签名器、
  publish/ACK 状态机、存储端口，以及任何存储实现都必须通过的 conformance 测试。
- **参考控制面**：一个小型 HTTP 服务，带 Postgres 存储、文件系统 bundle 存储和
  deploy/publish 命令行。
- **Kubernetes 部署层**：面向单个单元（`host` + `provider` + `cell-controller` +
  `sql`）的 kustomize base、components 和示例 overlay。

控制面从不在租户请求路径上。单元拉取签名快照、按快照提供流量，并在快照过期前持续
使用最后一次接受的快照（最长 24 小时）。

## 快速开始

在单台 Docker 主机上运行整个平台 —— 控制面 **和** 一个真实的 workerd 单元，直接拉取
已发布的镜像（无需 Rust 构建、无需拉取 workerd、无需第二个仓库）。发布镜像的 compose
文件必须从签名发布证据固定哈希的 compose 包中取得，不能直接使用 git 检出里的可变 tag
默认值（先安装 `cosign`，它是发布证据的外部信任起点）：

```sh
tag=vX.Y.Z   # 替换为已发布版本 tag
git clone --depth 1 --branch "$tag" https://github.com/becoolme/openflare-control
cd openflare-control
release_dir=../openflare-release-$tag
mkdir -p "$release_dir/compose"
cd "$release_dir"

base="https://github.com/becoolme/openflare-control/releases/download/$tag"
curl -fsSLO "$base/image-digests.txt" "$base/image-digests.txt.sigstore.json" "$base/openflare-compose.tar.gz"
cosign verify-blob --bundle image-digests.txt.sigstore.json \
  --certificate-identity https://github.com/becoolme/openflare-control/.github/workflows/release-images.yml@refs/heads/main \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  image-digests.txt
commit_count=$(grep -c '^# commit: ' image-digests.txt || true)
[ "$commit_count" -eq 1 ] || { echo 'image-digests.txt 必须恰好包含一条 commit 绑定' >&2; exit 1; }
commit=$(sed -n 's/^# commit: //p' image-digests.txt)
printf '%s\n' "$commit" | grep -Eq '^[0-9a-f]{40}$' || { echo 'image-digests.txt 的 commit 绑定格式错误' >&2; exit 1; }
[ "$(git -C ../openflare-control rev-parse HEAD)" = "$commit" ] || { echo 'release commit 绑定不匹配' >&2; exit 1; }
compose_count=$(grep -c '^# compose-sha256: ' image-digests.txt || true)
[ "$compose_count" -eq 1 ] || { echo 'image-digests.txt 必须恰好包含一条 compose 包哈希' >&2; exit 1; }
compose_sha256=$(sed -n 's/^# compose-sha256: //p' image-digests.txt)
printf '%s\n' "$compose_sha256" | grep -Eq '^[0-9a-f]{64}$' || { echo 'image-digests.txt 的 compose 包哈希格式错误' >&2; exit 1; }
actual=$(node -e 'const c=require("crypto"),f=require("fs");process.stdout.write(c.createHash("sha256").update(f.readFileSync("openflare-compose.tar.gz")).digest("hex"))')
[ "$actual" = "$compose_sha256" ] || { echo 'compose 包 sha256 不匹配' >&2; exit 1; }
tar -xzf openflare-compose.tar.gz -C compose
cd ../openflare-control
compose_file=$release_dir/compose/docker-compose.all-in-one.yml

node scripts/all-in-one-setup.mjs    # 首次运行生成 .env 与密钥
docker compose --project-directory . -f "$compose_file" up -d
```

验证过的 compose 包里的 tag 是版本坐标，digest 才是实际拉取的内容；不要用
`OPENFLARE_IMAGE_TAG` 把这份 checkout 指向其他 release。之后执行 Compose 命令时都要
使用相同的 `--project-directory .` 与 `-f "$compose_file"` 参数。

`cell-init` 会以幂等方式创建单元、签发拉取令牌、渲染所有配置并写入共享密钥。栈启动
后，如果希望不逐个修改 `/etc/hosts` 就能访问 Worker 主机名，可以安装本机解析器：

```sh
node scripts/all-in-one-local-dns.mjs   # macOS 需要 sudo；只处理 *.workers.local
```

两到三分钟后运行：

```sh
node scripts/hello-all-in-one.mjs
```

它会在控制面镜像内创建团队、Worker 和主机名，上传真实 bundle，部署并发布，等待单元
应用签名快照，然后通过租户入口调用 Worker。最后应看到：

```
worker response: hello from openflare: one click works
```

控制台在 [http://127.0.0.1:8788](http://127.0.0.1:8788)（使用 `admin` 和
`.env` 中的 `CONSOLE_AUTH_PASSWORD` 登录）；管理 API 在 `127.0.0.1:8787`，
Worker 入口默认在 `127.0.0.1:8080`。读取控制台密码：

```sh
grep '^CONSOLE_AUTH_PASSWORD=' .env
```

执行同一条 Compose 命令并加上 `down -v` 可删除包括卷在内的全部数据。

中文安装与运维说明见
[一键安装指南](docs/one-click-installation.zh-CN.md) 和
[快速开始](docs/quickstart.zh-CN.md)。英文入口见
[README.md](README.md)。

## 开发者 CLI 与运维 CLI（ofctl）

`of`（位于 [becoolme/openflare](https://github.com/becoolme/openflare)）是开发者
CLI。它在本地笔记本上运行，内嵌本地运行时并部署 Worker，不用于驱动生产服务器。

`ofctl` 是面向自托管 Docker all-in-one 服务器的运维 CLI。它由本仓库发布，使用与
镜像相同的 release tag 和签名，并以 root 身份在受管服务器上运行：安装整套栈、查看
状态、启停服务、输出日志、读取和修改非 secret 配置、备份与恢复、把升级和回滚委托给
updater，以及卸载整套栈：

```sh
curl -fsSL https://github.com/becoolme/openflare-control/releases/latest/download/install | sudo -E sh   # 安装 ofctl，然后执行 ofctl install
sudo ofctl status
sudo ofctl upgrade
sudo ofctl rollback
```

请通过 `sudo -E` 运行 bootstrap：它需要 root 才能写入 `/usr/local/bin/ofctl` 并通过
`ofctl install` 的 root preflight，`-E` 则保留已导出的环境变量（例如 Cloudflare API
token）。bootstrap 默认把 `ofctl` 安装到 `/usr/local/bin/ofctl`；设置
`OPENFLARE_OFCTL_INSTALL_DIR`（需导出，让 `sudo -E` 保留它）可改用其他安装目录。

一行安装是 trust-on-first-use（TOFU）：它在任何签名校验运行之前就已通过到 GitHub 的
TLS 执行 bootstrap 脚本，因为执行校验的代码本身就是被执行的载荷，且 `latest` 会随新
release 发布而变化。bootstrap 运行后会对下载的 `ofctl` 做校验（sha256，以及使用内嵌
pin 的 cosign 和 exact release-workflow identity 验证的 sigstore bundle），通过后才
安装。已验证路径先固定 tag，下载 bootstrap 及其校验和与签名资产，在执行前完成校验，
然后再运行：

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

请使用独立于 bootstrap 脚本获得的 `cosign`：sha256 校验只证明传输完整性，sigstore
校验才证明 release workflow 签了这些确切字节。bootstrap 环境变量不变量见
[运维文档](docs/operations.md#operator-cli-ofctl)。

历史 `install.sh` 资产仍作为兼容 shim 保留：它把 `install`、`status`、`doctor`、
`start`、`stop`、`restart`、`logs`、`upgrade`、`rollback`、`config`、`backup`、
`restore`、`repair-updater` 和 `uninstall` 转发给 `ofctl`，只传 flag 的调用仍执行
安装流程。另见 [运维文档](docs/operations.md#operator-cli-ofctl) 和
[升级文档](docs/upgrades.md#terminal-upgrades-with-ofctl)。

## 在 Kubernetes 上部署

前置条件：带共享 ingress 和泛域名 DNS 的 K3s/Kubernetes 集群、兼容 S3 的存储、
Kvrocks、Postgres，以及位于 `../openflare` 或 `$OPENFLARE_DIR` 的 OpenFlare 检出
（未经修改的上游版本）。

```sh
# 1. 控制面数据库与服务（集群外或集群内）
export DATABASE_URL=postgresql://user:pass@host/openflare_plane
export PLANE_ADMIN_TOKEN="$(openssl rand -hex 32)"
export PLANE_SIGNING_SECRET="$(openssl rand -hex 32)"
export PLANE_SECRETS_KEY="$(openssl rand -hex 32)"
export PLANE_BUNDLE_DIR=/var/lib/openflare/bundles
pnpm --filter openflare-plane start        # 打印 keyId 和 publicKey

# 2. 从固定的 workerd fork 构建并推送单元镜像（以及可选的 container-agent）
OF_REGISTRY=ghcr.io/your-org \
WORKERD_SHA256=$(node scripts/of-fetch-workerd.mjs --arch linux-x64 | sed -n 's/^WORKERD_SHA256=//p') \
  ./scripts/of-build-images.sh --push --tag openflare-$(date +%Y%m%d)

# 3. 填写 overlay 并应用
$EDITOR deploy/k8s/overlays/example       # 所有 REPLACE_ME_* 以及镜像 digest
OPENFLARE_DIR=../openflare node scripts/of-k8s-check.mjs deploy/k8s/overlays/example
kubectl apply -k deploy/k8s/overlays/example
```

示例 overlay 记录了每个占位符：控制面 URL、受信任公钥、单元 ID、泛域名 TLS secret、
storage class、S3/Kvrocks 端点以及 `of-secrets` 中的 key。渲染门禁会拒绝残留占位符、
仅带 tag 的镜像，以及暴露 `:8080` 以外端口的 ingress。

网络、镜像发布和 rollout/rollback 见 [docs/kubernetes.md](docs/kubernetes.md)。

## 安全模型

- **单一受信任运营者**，与 OpenFlare 的 standalone 模式相同。它不是面向敌意多租户的
  边界；每个信任域运行一个控制面，并把它放在私有网络上。
- 每个单元端点都需要该单元自己的 pull token，并以常量时间比较。凭据由管理 API 按
  单元签发，只保存其 sha256，因此泄漏的 token 无法读取其他单元或管理 API。
- 管理 API 需要单独的至少 32 字符的 `PLANE_ADMIN_TOKEN`，绝不会退回到单元 token，
  因此泄漏的单元凭据无法变成管理凭据。
- 浏览器在控制台 `/sign-in` 登录：安装管理员使用 `admin` 和 `CONSOLE_AUTH_PASSWORD`
  （至少 16 字符），成员使用各自账号和个人凭据（在 Settings → Team members 中签发）。
  plane 校验凭据并签发可撤销会话；控制台把会话保存在 HttpOnly、`SameSite=Strict`
  的 cookie 中（HTTPS 下为 `__Host-of_session`）并转发给 plane，plane 在每个请求上
  应用该主体的权限。失败登录有限流，会话在空闲 12 小时或 7 天后过期，退出登录或撤销
  立即生效。健康检查是公开的。详见
  [docs/console.md](docs/console.md#sign-in-and-sessions)。
- 期望状态快照使用 Ed25519 对 canonical JSON v2 签名；密钥由
  `PLANE_SIGNING_SECRET` 派生，其公钥必须列在每个组件的 `trustedKeys` 中。单元会拒绝
  重放、篡改、越权作用域或过期的信封，并 fail closed。
- secret 从不出现在期望状态文档中，只出现引用。它们使用独立的
  `PLANE_SECRETS_KEY` 以 AES-256-GCM 加密存储；轮换签名密钥不会影响它们。
- bundle 字节只对被保留发布引用的 digest 提供（不提供存在性探测），并限制大小。
- 部署清单不包含私有地址或凭据（由 `pnpm run check:sanitized` 强制检查）。

各项保证、明确的非保证、信任边界以及支撑每项声明的测试见
[docs/security/assurance-case.md](docs/security/assurance-case.md)。签名密钥轮换、
保留、备份与失败模式见 [docs/operations.md](docs/operations.md)。

## 仓库结构

| 路径               | 作用                                                                                    |
| ------------------ | --------------------------------------------------------------------------------------- |
| `packages/control` | 可移植控制面：wire schema、期望状态构建器、签名器、端口、存储 conformance 套件          |
| `apps/plane`       | 参考控制面：Hono 服务、Postgres 存储、文件系统 bundle 存储、migrate/seed/maintain CLI   |
| `apps/console`     | Web 控制台：生成的 Nuxt SPA，以及同源 API 代理（见 [docs/console.md](docs/console.md)） |
| `deploy/k8s`       | 针对单个单元的 kustomize base、components 和示例 overlay                                |
| `scripts`          | 渲染/不变量检查、镜像构建、workerd 拉取、清理与同步检查                                 |
| `integrations`     | 轻量 agent 插件清单（远程 MCP 端点和元数据）                                            |
| `docs`             | 架构、Kubernetes、API、运维、conformance 与迁移说明                                     |
| `docs-site`        | 文档站点源码（Astro/Starlight）                                                         |

## 控制台语言

控制台支持 English 和简体中文。右上角的语言选择器会保存选择，并在首次访问时跟随浏览器
语言。新增语言或修改文案前，请阅读
[控制台本地化说明](docs/console-i18n.md)。

## 许可

[MIT](LICENSE)
