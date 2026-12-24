# 快速开始

[English console docs](console.md) | [English README](../README.md) | [简体中文 README](../README.zh-CN.md)

> 英文最新版（含 loopback-only 新流程与 hello 验证步骤）在文档站：
> https://docs.openflare.app/getting-started/quickstart/
> 本中文版为简要版，内容变化时以英文版为准。

本文帮助你在几分钟内启动 OpenFlare：控制面、一个真实的 workerd 单元，以及 Web 控制台。
更完整的安装、备份、升级和排障说明见
[一键安装指南](one-click-installation.zh-CN.md)。

## 前置条件

- 一台可运行 Docker 的 Linux 或 macOS 主机（单机即可）。
- Docker Compose v2。
- Node.js 20 或更高版本，用于运行初始化脚本。
- `cosign`，用于验证签名发布证据。

## 启动整套平台

先选择一个已发布版本，并安装 `cosign`。直接 Compose 启动使用由签名发布证据固定哈希的 compose 包：
镜像 digest 只有在镜像构建完成后才存在，不可能提前写进 git tag，因此发布流程会把
`image-digests.txt` 中的 digest 烧录进这个 compose 包，并把压缩包的精确 sha256
写回同一个签名记录。下载后先验证 `image-digests.txt` 签名与 commit 绑定，再核对
compose 包哈希，最后才解压到检出旁边的目录中：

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

node scripts/all-in-one-setup.mjs
compose_file=$release_dir/compose/docker-compose.all-in-one.yml
docker compose --project-directory . -f "$compose_file" up -d
```

解压后的文件留在 git 检出之外；`--project-directory .` 让 Compose 在读取 digest 烧录版
compose 文件时，仍从 checkout 解析相对辅助文件和 `.env`。first-party 镜像引用同时携带精确
release tag 和 `sha256` digest；这些 digest 与 installer/updater 验证的签名
`image-digests.txt` 证据来自同一发布记录；压缩包字节也由该记录中的
`# compose-sha256:` 行固定。不要在这个 checkout 中把 `OPENFLARE_IMAGE_TAG` 指向其他
release：验证过的 compose 包里的 tag 是版本坐标，digest 才是实际拉取的内容。之后在这个
直接 Compose checkout 中执行 Compose 命令时，都要使用相同的 `--project-directory .`
与 `-f` 参数。

`all-in-one-setup.mjs` 只写一次 `.env`，并生成数据库、签名和会话所需的随机密钥。
`cell-init` 随后创建单元、签发拉取令牌、渲染配置并写入共享密钥，重复运行是安全的。

检查状态：

```sh
docker compose --project-directory . -f "$compose_file" ps -a
```

`-a` 会同时列出已停止的一次性服务，因此可以看到 `cell-init` 状态为 `Exited (0)`。

控制台默认通过 Compose 暴露的端口访问：[http://127.0.0.1:8788](http://127.0.0.1:8788)。
管理 API 在 `127.0.0.1:8787`，Worker 入口默认在 `127.0.0.1:8080`。管理员使用
`admin` 和控制台密码登录；密码由 `all-in-one-setup.mjs` 生成并写入 `.env` 的
`CONSOLE_AUTH_PASSWORD`：

```sh
grep '^CONSOLE_AUTH_PASSWORD=' .env
```

团队成员使用各自成员账号。控制台右上角可以在 English 和简体中文之间切换。

## 访问 Worker 主机名

本机开发时，可以安装一次本地解析器，让 `*.workers.local` 指向本机：

```sh
node scripts/all-in-one-local-dns.mjs
```

macOS 需要 `sudo`。该脚本只处理 `workers.local` 后缀，不会修改其他域名解析。

## 验证部署

```sh
node scripts/hello-all-in-one.mjs
```

脚本会在控制面内创建团队、Worker 和主机名，上传真实 bundle，部署并发布，等待单元应用
签名快照，然后通过租户入口调用 Worker。成功时输出：

```
worker response: hello from openflare: one click works
```

## 下一步

- [架构说明](architecture.md)
- [控制台说明](console.md)
- [控制台本地化](console-i18n.md)
- [Kubernetes 部署](kubernetes.md)
- [运维与 ofctl](operations.md)
- [升级](upgrades.md)
