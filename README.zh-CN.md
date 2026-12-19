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

中文安装与运维说明见
[一键安装指南](docs/one-click-installation.zh-CN.md) 和
[快速开始](docs/quickstart.zh-CN.md)。英文入口见
[README.md](README.md)。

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
