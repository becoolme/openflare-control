# 备份与恢复

OpenFlare 的备份覆盖**控制面全部状态**：postgres 数据库（worker/cell/令牌/发布/资源配置的全部记录）、content-addressed 的 worker bundle/asset 存储、以及安装器状态（`.env`、签名密钥、各类令牌——安装的密码学身份）。恢复这些等于完整重建管理面。

**不在备份范围内**：cell 本地状态（KV/D1/R2/queue/DO 数据）。这是设计决策而非遗漏——控制面备份必须小、快、一致，而 cell 数据量无界且多机后分散。恢复后 worker 的配置会重新发布，但其 cell 侧数据从空开始。需要 cell 数据备份的场景应使用应用层自身的持久化方案。

## 架构

pull 模型，与 cell/git-runner 一致：plane 拥有 `plane_backup_jobs` 队列，`backup-runner` 服务轮询领取执行。备份是串行基础设施操作——任何时刻最多一个 job 活跃，并发触发得到 409。

```
console/API 手动触发 ─┐
定时 cadence(默认24h) ─┼→ plane_backup_jobs 队列 → backup-runner 领取
console 升级前快照   ─┘                            ├─ pg_dump -Fc（单事务一致快照）
                                                   ├─ bundles/ assets/ state/ 归档
                                                   ├─ tar.gz（配置收件人时流式 age 加密）→ 本地 backup-data 卷
                                                   ├─ 可选 S3 sigv4 上传（异地副本）
                                                   └─ 保留策略裁剪（默认14份）
```

产物：`openflare-backup-<时间>-<kind>-<id>.tar.gz`（加密时为 `.tar.gz.age`），内含 `plane.pgdump` + `bundles/` + `assets/` + `state/` + `manifest.json`。

## 触发方式

| 方式       | 路径                                                                  |
| ---------- | --------------------------------------------------------------------- |
| 定时自动   | `OPENFLARE_BACKUP_SCHEDULE_HOURS`（默认 24），首次备份在启动 1 分钟后 |
| 手动       | console Backups 页「Back up now」或 `POST /api/v1/backups`            |
| 升级前快照 | console 驱动的升级自动先备份，失败则阻止升级（fail-closed）           |

## 异地副本（可选，数据库动态配置）

目的地不是环境变量——它们是 plane 数据库里的行，通过 console Backups 页或 `POST /api/v1/backup-destinations` 管理：

- **可多个**：每次备份并发上传到所有 enabled 目的地，逐目的地独立汇报成败（一个目标失败不阻塞也不掩盖其他）
- **动态生效**：runner 每次执行时新鲜拉取目的地列表，增删改不需要重启任何服务
- **加密存储**：secretKey 以 AES-256-GCM 加密存库（密钥由 `PLANE_SECRETS_KEY` 经 HKDF 派生，与 worker secrets 同一机制）；admin API 永不回传 secretKey（write-only）；唯一明文读路径是 runner 的 scoped internal 通道——与数据库本身同一信任域
- **诚实语义**：本地产物决定 job 成败；目的地上传失败在该 job 的 uploads 里标红可见，但不会让一个备份「假装不存在」
- path-style 寻址的手写 SigV4，AWS/R2/MinIO/Backblaze 兼容

## 加密（强烈建议开启）

归档里的 `state/.env` 含 `PLANE_SECRETS_KEY`、签名密钥和 admin token，数据库里的密文配上这把密钥即可全部解开。**未加密的备份一旦泄露（本地卷、S3 桶、运维笔记本），等于整套实例沦陷。**runner 和 console Backups 页都会对未加密备份给出告警。

开启方式是 [age](https://age-encryption.org) 公钥加密：主机上只放**公钥**，私钥（identity）离线保存。

```bash
# 1. 在主机之外（运维笔记本 / 密码管理器 / 硬件密钥）生成 identity
age-keygen -o openflare-backup.agekey      # 输出里的 "Public key: age1..." 是收件人
# 2. 把公钥交给安装器（可逗号分隔多个，或用 ssh-ed25519 / ssh-rsa 公钥）
sudo ./scripts/install.sh --reconfigure --backup-age-recipients age1...
#    或直接在 .env 设置 OPENFLARE_BACKUP_AGE_RECIPIENTS='age1...'（单引号：ssh 公钥含空格）后重启 backup-runner
```

- 加密在 runner 内流式完成（`tar | age`），磁盘上从不出现明文归档文件；S3 副本上传的就是密文。打包前的输入（pg_dump、state 副本）在 backup-data 卷上的 0700 暂存目录 `.work-<id>` 里，任务结束即删除，runner 被强杀遗留的暂存目录在下次启动时清理
- 配置了收件人但 age 不可用 / 收件人无效时 runner **启动即失败**，绝不静默回退到明文
- 安装器拒绝把 identity（`AGE-SECRET-KEY-...`）写进配置；也不要把 identity 放进 `state/`——它本身就在备份里
- 建议至少两个收件人（例如一把日常 key + 一把锁在保险柜里的 break-glass key），丢失全部 identity 意味着加密备份无法恢复
- 开启前产生的旧备份仍是明文（console 会提示数量），按保留策略自然淘汰，或在 Backups 页手动删除；已上传到 S3 的旧明文对象需在桶里自行删除
- **同样覆盖** updater 升级前的数据库快照：配置了 `OPENFLARE_BACKUP_AGE_RECIPIENTS` 时，updater 把 `pg_dump` 直接流式送进 `age`（`pg_dump | age -r … -o <job>-postgres.sql.age.partial`，成功后原子改名并设为 0600），updater 卷上从不出现明文 dump；收件人无效、identity 被误填或 age 失败时升级在 preflight / backup 阶段（任何变更之前）失败，绝不回退到明文。自动回滚只回退镜像、checkout 和 `.env` 版本钉，从不读取这份 dump，所以 updater 不需要也不持有 identity。未配置收件人时仍写明文 `<job>-postgres.sql`（0600，目录 0700，job 日志给出 WARNING）；明文与加密 dump 共用一个保留数（最近 5 份），开启加密前的明文 dump 会随后续升级轮转掉，也可手动删除。恢复：`age -d -i openflare-backup.agekey <job>-postgres.sql.age | docker compose exec -T postgres psql -U vrt vrt_plane`（只恢复到同版本、一致的数据库）

## 恢复

```bash
# 加密备份：提供离线 identity（或设置 OPENFLARE_BACKUP_AGE_IDENTITY）
sudo ./scripts/restore.sh /path/to/openflare-backup-....tar.gz.age --identity ./openflare-backup.agekey
# 旧的明文备份：照常恢复，脚本会给出 WARNING
sudo ./scripts/restore.sh /path/to/openflare-backup-....tar.gz
```

**完整性校验**：backup-runner 为每个归档在旁边写一个 `sha256sum` 格式的 `<归档名>.sha256`（同时上传到每个 S3 目的地，随保留策略一起裁剪），console/API 的 `artifactSha256` 是同一个值。restore.sh 在 root/docker 检查、解密和解包**之前**先校验 sha256：

- 期望值来自 `--sha256 HEX`（例如从 console 复制的 `artifactSha256`），否则来自归档旁的 `<归档>.sha256`；只取摘要，不比对文件名（重命名/下载后的文件仍可校验）
- 不匹配一律拒绝，`--skip-verify` 也不能绕过
- 没有任何校验值时默认拒绝；只有在引入校验前产生的旧归档才应使用 `--skip-verify`（或 `OPENFLARE_RESTORE_SKIP_VERIFY=1`），脚本会打印醒目的 WARNING
- `--verify-only` 只做校验后退出（不需要 root/docker），可用于定期抽查异地副本

```bash
sudo ./scripts/restore.sh /path/to/openflare-backup-....tar.gz.age --identity ./key.agekey   # 自动读取同目录的 .sha256
./scripts/restore.sh /path/to/openflare-backup-....tar.gz.age --verify-only --sha256 <artifactSha256>
```

校验值和归档存放在同一位置，因此它防的是截断、位腐烂和拿错文件，而不是能同时改写两者的攻击者；对抗篡改依赖 age 加密（AEAD）以及从 console/API 独立获取的 `artifactSha256`。

restore.sh 按文件头（`age-encryption.org/v1`）而不是文件名判断是否加密；解密优先用主机上的 `age`，没有则用一次性的 `alpine` 容器（identity 只读挂载）。口令保护的 identity 需要交互输入，请在主机上安装 `age`；容器回退需要能拉取镜像并 `apk add age`，离线 / 隔离环境的灾备机请预先装好 `age`。解密产物只写进 0700 的临时目录（遵循 `TMPDIR`，大实例请指向有足够空间的磁盘目录）。

restore.sh 在全新机器上执行线性流程：解包 → 恢复安装器状态 → 单起 postgres → pg_restore → 重建 bundle/asset 卷 → 起全栈。脚本拒绝覆盖非空安装目录。恢复后需验证：console 登录、cell 重连（签名密钥随备份恢复，cell 无需重新登记）、手动触发一次新备份。

## 数据库卷 / 配置根目录不一致

`state/.env` 中的 `POSTGRES_PASSWORD` 与 postgres 数据卷是同一组状态：postgres 只在**第一次初始化空卷**时读取该密码，之后重装或重启都不会按新密码更新数据库角色。若配置根目录丢失但已初始化的 `openflare-all-in-one_plane-db` 卷仍存在，直接重新安装会生成一个数据库永远不会接受的新密码。安装器会检查 Docker 报告的卷挂载点中的 `PG_VERSION`：可验证为空的首装卷仍允许使用；已初始化卷在写出替代状态前以 `E_POSTGRES_VOLUME_ORPHAN` 失败关闭，无法判断时以 `E_POSTGRES_VOLUME_UNKNOWN` 失败关闭。它不会自动轮换数据库密码，也不会删除数据卷。

推荐顺序：

1. 有备份时使用 `scripts/restore.sh` 恢复；备份同时包含安装器状态、数据库 dump 和 bundle/asset 内容。
2. 若离线保存了原始 `.env` / `secrets/`，按原绝对路径恢复后再运行安装器。
3. 若确知数据库密码，手工创建配置根目录和 `.env` 并写入精确的 `POSTGRES_PASSWORD=...` 后再运行安装器。若不知道但数据重要，可参考 `docs/operations.md#disaster-recovery` 的离线 postgres 角色密码重置流程；这属于灾备操作，不会找回其他 installer secret。
4. 若数据库可丢弃，先停止 `openflare-all-in-one` compose 项目，再显式执行 `docker volume rm openflare-all-in-one_plane-db`。bundle/asset 卷与 postgres 认证无关，除非确实要清空全部数据，否则不要删除。

同时注意：配置根目录必须是专用目录。安装器和 updater reconcile 只对自己新建目录执行 chmod；对已存在目录只验证“真实目录、非 symlink、属主正确、权限精确匹配”，绝不把 `/var/lib`、`/etc` 这类共享系统目录 chmod 成 installer 权限。

## 关键边界

- **保留裁剪同时删除文件和行**——备份历史 exactly 等于现存恢复点集合
- admin 删除备份行不删文件（plane 只读挂载是设计），孤儿文件由保留策略最终清理
- 失败行不自动裁剪（元数据体积小且是重要审计信息）
- 归档内部含全部密钥（`state/.env`）——未开启 age 加密时**备份文件本身即是最高机密**，保护等级应等同于生产数据库；开启后机密性转移到离线 identity，丢失 identity 即丢失全部加密备份
- 直接调用 updater API 绕过升级前快照（该保证覆盖官方 console 路径）
