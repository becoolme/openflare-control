# 控制面冗余（温备）

管理节点上运行着整个控制面：plane API、console、控制面 postgres 数据库，以及
bundle/asset 存储。这台机器丢失后，cell 会继续用最后一份已签名快照提供服务（见
[快照有效期](operations.md#snapshot-lifetime)），但在控制面恢复之前，无法部署、
变更或续期任何东西。

本页介绍如何搭建**温备**：第二台机器持续保存控制面数据库和 bundle/asset 存储的副本，
一条命令即可接管。它不需要额外暴露网络：备机只通过 SSH 访问主机，数据库端口依旧
只在 compose 内部网络上。

英文版见 [control-plane-redundancy.md](control-plane-redundancy.md)，以英文版为准。

## 覆盖范围

| 状态                                               | 如何到达备机                      | 切换时的损失                                                                                |
| -------------------------------------------------- | --------------------------------- | ------------------------------------------------------------------------------------------- |
| 控制面 postgres 数据库                             | `sync` 每分钟传送 WAL 段          | 旧主 postgres 仍在运行时无损失；否则最多约两分钟的写入（`archive_timeout` 60 秒加同步间隔） |
| worker bundle 与静态资源                           | `sync --blobs` 复制备机缺少的对象 | 最后一次同步之后的上传；重新发布这些 worker                                                 |
| 安装器状态（env、secret、配置）                    | 从备份恢复一次，轮转后重新复制    | 保持最新则无损失                                                                            |
| ACME 证书（`traefik-acme`）                        | 不复制                            | 切换后 Traefik 重新签发                                                                     |
| 内置 `local` cell 的数据（KV、D1、R2、队列、容器） | 不复制                            | 备机的 `local` cell 从空开始                                                                |

需要在管理节点丢失后继续存活的租户 workload，应放在独立的 [cell 节点](cells.md)上，
而不是管理节点内置的 `local` cell。cell 节点保留自己的数据，只需要控制面在快照过期前
以同一个 API 地址恢复。

同一时间只运行一个 plane。两个 plane 各连一个数据库会造成状态分裂。bundle 和静态资源
可以放在共享 bucket 里（见[对象存储](operations.md#bundle-and-asset-object-store)）；
两台机器都设置 `PLANE_OBJECT_STORE=s3` 时，`sync --blobs` 不需要再复制它们。plane 的其他
文件仍在本地，所以暂不支持两个 plane 共用一个数据库。

## 前提

- 两台机器：**A**（主）和 **B**（备），都装有 Docker。
- B 能通过 SSH 访问 A，且该用户能在 A 上运行 `docker`（`ssh A docker ps` 无需输入
  密码即可执行；非默认密钥用 `--ssh-option "-i /path/to/key"`）。
- API、console、edge 域名是可以在切换时改指向 B 的 DNS 名（或浮动 IP），TTL 尽量短
  （60–300 秒）。
- 两台机器的 OpenFlare 版本相同。

除特别说明外，以下命令都在 **B** 上执行。脚本是安装目录（默认 `/opt/openflare`）下的
`scripts/control-plane-standby.sh`，每个子命令都支持 `--dry-run`。

## 搭建备机

1. **把主机的安装器状态给 B。** 在 console 或 API 上为 A 做一次备份，在 B 上用
   [`scripts/restore.sh`](operations.md#disaster-recovery) 恢复。B 由此拥有与 A
   相同的 env 文件、secret、签名密钥和 `PLANE_SECRETS_KEY`。恢复会启动 B 的整套服务，
   没关系，下一步会替换它的数据库。

2. **在 A 上开启 WAL 归档。** 这会修改三项 postgres 设置，并重启一次 A 的 postgres
   （期间 plane 请求会失败几秒）：

   ```bash
   sudo scripts/control-plane-standby.sh primary-enable --primary admin@a.example.net --restart-postgres
   ```

   不加 `--restart-postgres` 时，脚本只打印重启命令，由你自己选择时机。

3. **初始化备机。** 停止 B 的服务，用 A 的基础备份替换 B 的数据库，然后只以备库模式
   启动 B 的 postgres：

   ```bash
   sudo scripts/control-plane-standby.sh standby-init --primary admin@a.example.net
   ```

   B 作为备机期间，不要在 B 上执行 `ofctl start`（或 `ofctl upgrade`），只有它的
   postgres 在运行。

4. **每分钟执行一次同步**，例如写进 B 的 root crontab：

   ```cron
   * * * * * /opt/openflare/scripts/control-plane-standby.sh sync --primary admin@a.example.net --blobs >>/var/log/openflare-standby.log 2>&1
   ```

   `sync` 把 A 上新的 WAL 段搬到 B，B 存好之后再从 A 上删除。加 `--blobs` 时还会复制
   新的 bundle 和 asset 对象；两个存储都是按内容寻址、只写一次，所以只复制缺少的对象。

5. **检查状态。**

   ```bash
   sudo scripts/control-plane-standby.sh status --primary admin@a.example.net
   ```

   `replay delay` 是备机最后应用的那次写入距今多久；安装比较空闲时它会在两次写入之间
   一直变大，这是正常的。真正要关注的是 `unshipped segments` 和 `archive failures`：
   `unshipped segments` 持续增长说明同步没在跑，WAL 正在 A 的数据卷里堆积。

**保持安装器状态最新。** 在 A 上轮转 secret、签名密钥或数据库密码之后，要重新把 A 的
配置根目录（`/var/lib/openflare`）复制到 B，或恢复一份新备份后重做第 3 步。

## 故障切换

1. **隔离旧主。** 停掉 A 的 plane，保证只有一个 plane 在写：在 A 上执行
   `ofctl stop plane`，或者关机，或者确认它已经宕机。如果 A 的 postgres 仍在运行，
   就让它继续运行，下一步会取走它最后的写入。

2. **提升 B。**

   ```bash
   sudo scripts/control-plane-standby.sh promote --primary admin@a.example.net --confirm-primary-fenced
   ```

   A 的 postgres 可达时，脚本会关闭 A 当前的 WAL 段、等待它归档完成并传过来，因此
   不会丢失已提交的写入。A 不可达时，用 B 已有的段直接提升。确定 A 已经没了，可以
   省略 `--primary`。

3. **启动 B 并切换流量。**

   ```bash
   sudo ofctl start
   curl -fsS http://127.0.0.1:8787/readyz
   ```

   `/readyz` 只在 plane 的内网端口上应答：all-in-one 的入口在 API 域名上只转发
   `/api/internal/`，所以 `https://api.example.net/readyz` 返回 404。请在本机探测（plane
   端口默认发布在 `127.0.0.1:8787`，见 `PLANE_BIND`），数据库可写后返回 `{"ok":true}`；
   或从 compose 网络内的监控访问 `http://plane:8787/readyz`。

   把 API、console、edge 域名（或浮动 IP）指向 B。cell 会重新连上同一个 API 地址并
   拿到新快照；plane 重启还会轮换路由 epoch，所有 cell 都会重新渲染路由。Traefik
   会重新申请证书：DNS-01 立即可用，HTTP-01 要等域名指向 B 之后。

4. **B 为主期间不要再启动 A 的服务。** A 的数据库已经落后，启动会造成状态分裂。

B 现在会归档自己的 WAL。在有备机从它同步之前，WAL 段会在它的数据卷里堆积：尽快
搭好新备机，或者用 `primary-disable --primary <B> --restart-postgres` 关闭归档。

## 回切或重建备机

在 **A** 上用同样的命令反向执行，把 A 变成 B 的备机：

```bash
sudo scripts/control-plane-standby.sh standby-init --primary admin@b.example.net
```

（B 已经继承了归档设置，无需再执行 `primary-enable`。）在 A 上配置同步定时任务。
之后要把主切回 A，就再做一次从 B 到 A 的故障切换。

## 演练

定期在测试安装上演练故障切换，并且每次升级 OpenFlare 或 postgres 之后都演练一次：

1. `status` 显示 `unshipped segments: 0` 且没有归档失败。
2. 在 A 上做一个容易辨认的变更（创建一个 worker 或 secret）。
3. 隔离 A（`ofctl stop plane`），提升 B，在 B 上执行 `ofctl start`。
4. 检查 B 的 `/readyz`（同第 3 步）、第 2 步的变更，以及 cell 节点对一次新发布报告 `APPLIED`。
5. 把 A 重建为备机（在 A 上执行 `standby-init`）并确认 `status`。

plane 停止之后，cell 只会服务到最后一份快照过期：默认大约 25–40 分钟（见
[快照有效期](operations.md#snapshot-lifetime)）。演练时记录耗时，如果一次切换会超过
这个窗口，就调大 `PLANE_SNAPSHOT_TTL_MS`。

## 关闭

```bash
sudo scripts/control-plane-standby.sh primary-disable --primary admin@a.example.net --restart-postgres
```

这会重置 A 上的三项归档设置、重启它的 postgres 并删除 WAL 归档目录。再删掉 B 上的
cron 条目；B 的服务会保持停止，直到你重新安装或恢复它。

## 限制

- 单实例服务仍然是单实例：一个 plane、一个 console、一个 updater、一套定时任务。
  这些在备机上是冷的，提升后才启动。
- 不支持两个 plane 同时运行（双活）。bundle 和静态资源可以使用共享的
  [对象存储](operations.md#bundle-and-asset-object-store)，但浏览器运行产物、D1 传输产物和
  容器上传仍只保存在一个 plane 的本地。
- 管理节点内置的 `local` cell 不复制。
- `--primary local` 在同一台机器上运行“远端”那一侧，只用于两个 compose project
  （`--project`、`--primary-project`）之间的演练，不是冗余方案。
