# OpenFlare 一键安装分支代码审查

> 归档说明：作为当前安装参考，本文已由 [one-click-installation.zh-CN.md](../one-click-installation.zh-CN.md) 取代；保留 2026-12-01 的时点审查历史。

**结论：建议暂缓合并。** 默认快速启动会因数据库凭据配置与预构建镜像不兼容而失败。即使换成新镜像，启用 Git 自动部署后，Linux 上的 plane 也会因为读不到启动凭据而退出。安装器还可能把正常完成的一次性任务判为启动失败。

审查日期为 2026-12-01，分支为 `feat/one-click-install`。比较范围是本地 `origin/main`（`47ca24f`）至 `a5e7c9e`，共 193 个文件变更。以下位置以 `a5e7c9e` 为准。

## P1 · 安装与部署

### 1. 默认 plane 镜像读不到数据库连接配置

按 README 快速启动时，Compose 默认拉取 `v0.7.4`。该版本的 plane 入口要求 `DATABASE_URL`，分支里的 Compose 却只传入 `DATABASE_URL_FILE`。即使安装脚本已正确生成凭据文件，plane 也会在连接数据库前退出。现有 all-in-one CI 从源码构建镜像，覆盖不到这个版本组合。[Compose 配置，第 59、79 行](../../docker-compose.all-in-one.yml#L79) · [v0.7.4 的 plane 入口](https://github.com/becoolme/openflare-control/blob/v0.7.4/apps/plane/src/main.ts#L26)

**修复与验收。** 将默认镜像更新为已发布且支持文件凭据的版本。在空配置目录按 README 拉取预构建镜像，验证 plane 健康并完成一次 Worker 调用。

### 2. 成功退出的 silo-init 可能使整栈启动报错

安装器对整个项目运行 `docker compose up -d --wait`。`silo-init` 完成对象存储初始化后正常退出，但没有服务通过 `service_completed_successfully` 依赖它。在安装器支持的 Compose v2.39.4 上，若等待逻辑检查时该容器已经退出，即便退出码为 0，安装器也会报 `E_COMPOSE_UP`。[启动命令，第 206 行](../../scripts/install/lib/compose.sh#L206) · [silo-init 定义](../../docker-compose.all-in-one.yml#L547) · [Docker Compose 等待条件实现](https://github.com/docker/compose/blob/v2.39.4/pkg/compose/start.go#L96-L108)

**修复与验收。** 明确检查一次性任务的退出码，以及常驻服务的健康状态。分别覆盖 `silo-init` 在健康检查前以 0 退出和以非零状态退出两种情况。

### 3. 开启 Git 部署后，plane 无权读取两份启动凭据

安装器以 root 身份写入 `git_runner_token` 和 `github_webhook_secret`，权限均为 `0600`。Linux 上的文件绑定挂载保留宿主机属主，plane 以 UID 1000 启动，读取任一文件失败都会退出。分支末次提交已修复 `database_url` 的属主，这两个文件仍存在同样的问题。[runner token 写入，第 986 行](../../scripts/install/lib/config.sh#L986) · [webhook secret 写入，第 1032 行](../../scripts/install/lib/config.sh#L1032) · [plane 启动读取凭据](../../apps/plane/src/main.ts#L53)

**修复与验收。** 为 plane 需要的两个文件设置可读属主，保持 `0600`，GitHub App 私钥继续仅供 runner 使用。在 Linux 上由 root 安装并开启 `gitdeploy`，验证 plane 健康且 runner 可以认证。

### 4. 带静态资源的 Git 部署缺少可写的持久化目录

runner 会向 plane 上传静态文件和资源清单。all-in-one 只挂载了 bundles 卷，也没有设置 `PLANE_ASSET_DIR`。默认资源路径解析为 `/app/data/assets`，镜像中的 node 用户无法在 root 持有的 `/app` 下创建它，导致含静态文件的部署在上传阶段失败。[runner 上传路径](../../apps/git-runner/lib/artifactPipeline.mjs#L567) · [plane 默认资源目录](../../apps/plane/src/main.ts#L70) · [all-in-one 卷配置，第 107 行](../../docker-compose.all-in-one.yml#L107)

**修复与验收。** 为资源目录配置独立持久卷，并确保卷初始化后的属主允许 plane 写入。通过 Git 部署一个含静态文件的 Worker，重建 plane 后验证文件仍能读取。

## P1 · 重新配置与宿主机权限

### 5. 重新配置后，Traefik 可能继续使用旧静态配置

安装器原子替换静态配置文件，Traefik 容器单独挂载这个文件。只修改 ACME 邮箱等静态参数时，Compose 服务定义可以保持相同，普通 `up` 会复用原容器。容器仍持有旧文件的 inode，因此宿主机看到的新配置与实际运行配置可能不同。updater 的 reconcile 已处理相同情形。[安装器写入，第 559 行](../../scripts/install/lib/renderer.sh#L559) · [单文件挂载](../../docker-compose.all-in-one.yml#L609) · [updater 定向重建逻辑](../../scripts/all-in-one-reconcile.mjs#L947)

**修复与验收。** 在静态配置内容变化时定向重建 Traefik。用 `--reconfigure` 只修改一个静态参数，从运行中的容器核对新值；仅修改动态路由时验证其热加载。

### 6. 关闭 updater 或 gitdeploy 后，旧容器仍可持有 Docker socket

关闭功能时，安装器仅从下一次 `compose up` 中省略相应 profile。此前已经运行的 `updater` 或 `git-runner` 不会因此停止，仍可访问宿主机 Docker socket。操作员看到的关闭状态与实际权限不符。[profile 选择，第 54–63 行](../../scripts/install/lib/compose.sh#L54) · [runner 挂载](../../docker-compose.all-in-one.yml#L194) · [updater 挂载](../../docker-compose.all-in-one.yml#L233)

**修复与验收。** 在同一 Compose 项目内，定向停止并移除已禁用的服务。分别验证两个功能从启用切换为关闭后，对应容器已移除，保留的服务仍健康。

### 7. 指定已有共享目录时，安装器会直接收紧宿主机权限

操作员指定 runner 工作目录后，安装器对已存在的目录也执行 `chmod 0700`。如果路径误指向共享目录，root 安装过程会立即撤销其他用户的访问权限。runner 自身已有拒绝不合规目录的检查，但安装器先修改了目录模式。[安装器权限修改，第 849–851 行](../../scripts/install/lib/config.sh#L849) · [runner 目录校验](../../packages/runner-core/src/workspace.mjs#L25)

**修复与验收。** 仅在新建专用目录时设置权限。对已有目录校验属主和模式，不合格时退出，并验证原目录权限保持原值。

## P2 · 预演与并发

### 8. root 执行 dry-run 时仍会调用 chown

`--dry-run` 跳过 `database_url` 文件写入，但后续 root 分支仍调用 `chown`。首次安装时文件不存在，预演会报 `E_SECRET`；若文件已存在，预演可能实际改变属主。本地模拟 root 的检查确认了对尚未创建文件的调用。[凭据写入与 chown，第 908–921 行](../../scripts/install/lib/config.sh#L908)

**修复与验收。** 让属主变更服从 dry-run 开关，分别验证全新安装和已有凭据两种预演，检查退出状态及文件元数据。

### 9. 两个安装器同时启动时，活跃锁可能被当成陈旧锁回收

获取锁分两步进行：先创建目录，再写入 PID。第二个进程若在两步之间检查，会读到空 PID 并进入陈旧锁回收分支，两个进程随后可能同时修改环境文件和 Compose 项目。现有测试覆盖活跃 PID 与陈旧 PID，未覆盖所有者信息尚未写入的窗口。[加锁与回收，第 65–79 行](../../scripts/install/lib/flow.sh#L65)

**修复与验收。** 在支持的 Linux 主机使用 `flock`，或让锁和所有者标识原子发布。增加可控并发测试，让第二个安装器恰好在第一个创建锁目录后进入，验证最多一个进程能开始写配置。

## 发布前置条件

实际执行 `node scripts/release/resolve-openflare-cli-pin.mjs --require-fetchable` 返回失败。锁文件将 CLI 提交 `6603ab91f6fb7be1d837f460c243abd57cdf669a` 标记为 `pending-upstream-merge`。镜像工作流在构建前无条件执行该检查，按当前状态打 tag 会在发布任何镜像之前停止。发布前需从上游核实精确提交可获取，再更新锁文件并重跑检查。[CLI 锁文件](../../scripts/release/openflare-cli-lock.env#L15) · [镜像发布工作流](../../.github/workflows/release-images.yml#L81)

## 验证记录

| 检查                               | 审查时的结果                                                                      |
| ---------------------------------- | --------------------------------------------------------------------------------- |
| 安装器 Shell 测试                  | 47 项通过                                                                         |
| updater、git-runner 与相关脚本测试 | 359 项通过                                                                        |
| plane，独立 PostgreSQL 16          | 302 项通过                                                                        |
| Console 单元测试                   | 141 项通过                                                                        |
| Console 后端 E2E                   | 复用 plane 测试库时 2 项失败；换用空库后 7 项全部通过                             |
| `pnpm lint`                        | 通过                                                                              |
| `pnpm format:check`                | 失败，涉及 [scripts/all-in-one-setup.mjs](../../scripts/all-in-one-setup.mjs#L12) |

本次审查未运行浏览器 E2E 或真实 Linux 主机的全栈安装。上文的 Linux 挂载权限、容器重建和 Compose 等待行为依据仓库代码及对应 Compose 实现判断，建议用同一条 Linux 安装路径完成合并前验收。
