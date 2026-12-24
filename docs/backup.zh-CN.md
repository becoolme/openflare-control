# 备份与恢复

OpenFlare 的备份覆盖**控制面全部状态**：postgres 数据库（worker/cell/令牌/发布/资源配置的全部记录）、content-addressed 的 worker bundle/asset 存储、以及安装器状态（`.env`、签名密钥、各类令牌——安装的密码学身份）。恢复这些等于完整重建管理面。

**不在备份范围内**：cell 本地状态（KV/D1/R2/queue/DO 数据）。这是设计决策而非遗漏——控制面备份必须小、快、一致，而 cell 数据量无界且多机后分散。恢复后 worker 的配置会重新发布，但其 cell 侧数据从空开始。需要 cell 数据备份的场景应使用应用层自身的持久化方案。独立容器的**卷**另有按卷的备份（console Backups →「Apps」，见下文[应用数据（容器卷）](#应用数据容器卷)），不属于系统备份。

## 架构

pull 模型，与 cell/git-runner 一致：plane 拥有 `plane_backup_jobs` 队列，`backup-runner` 服务轮询领取执行。备份是串行基础设施操作——任何时刻最多一个 job 活跃，并发触发得到 409。

```
console/API 手动触发 ─┐
定时 cadence(默认24h) ─┼→ plane_backup_jobs 队列 → backup-runner 领取
console 升级前快照   ─┘                            ├─ pg_dump -Fc（单事务一致快照）
                                                   ├─ bundles/ assets/ state/ 归档
                                                   ├─ tar.gz（收件人必填，流式 age 加密）→ 本地 backup-data 卷
                                                   ├─ 可选 S3 sigv4 上传（异地副本）
                                                   └─ 保留策略裁剪（默认14份）
```

产物：`openflare-backup-<时间>-<kind>-<id>.tar.gz`（加密时为 `.tar.gz.age`），内含 `plane.pgdump` + `bundles/` + `assets/` + `state/` + `manifest.json`。

## 触发方式

| 方式       | 路径                                                                                                            |
| ---------- | --------------------------------------------------------------------------------------------------------------- |
| 定时自动   | 每 N 小时（console 设置优先，否则 `OPENFLARE_BACKUP_SCHEDULE_HOURS`，默认 24；0 关闭），首次备份在启动 1 分钟后 |
| 手动       | console Backups 页「Back up now」或 `POST /api/v1/backups`                                                      |
| 升级前快照 | console 驱动的升级自动先备份，失败则阻止升级（fail-closed）                                                     |

## 计划与保留（console 设置）

console Backups →「System」的 _Schedule and retention_ 卡片保存到 plane（`GET/PUT /api/v1/backups/settings`），backup-runner 每分钟读取一次，**plane 设置优先，环境变量是默认值**；某项留空即沿用环境变量，plane 不可达时整体回退到环境变量：

| 设置                       | 环境变量默认                             | 说明                   |
| -------------------------- | ---------------------------------------- | ---------------------- |
| 间隔（小时，0 = 关闭定时） | `OPENFLARE_BACKUP_SCHEDULE_HOURS`（24）  | 修改无需重启 runner    |
| 保留份数                   | `OPENFLARE_BACKUP_RETENTION_COUNT`（14） | 超出份数的旧备份被删除 |
| 保留天数（0 = 不按天数）   | `OPENFLARE_BACKUP_RETENTION_DAYS`（0）   | 早于该天数的备份被删除 |

两条规则任一命中即删除，删除同时作用于本地文件与各异地目的地上的副本（含 `.sha256` 旁文件）；**最新一份成功备份永远不删**。

在 Backups 页手动删除一条备份同样传播：plane 把 job 行标记为删除墓碑（操作面即刻不可见、不可下载），backup-runner 在下一次保留扫描时消费墓碑——删除本地工件与 `.sha256` 旁文件、删除各异地目的地上的副本，然后才丢弃墓碑行。runner 离线期间墓碑保留，传播在 runner 恢复后补做；plane 永不回答时什么都不删。无工件的失败任务没有可传播的内容，立即硬删除。

异地删除按**上传时记录的对象键与目标（endpoint/bucket）**执行，而不是按目的地当前配置重算：前缀改了，旧副本仍按记录的键删除；同一 endpoint 下只改了 bucket，副本仍从记录的旧 bucket 删除。目的地被删除、被禁用，或其 endpoint 被改指后，旧副本无法再通过该目的地行管理：runner 在保留扫描时会明确告警（记录的 bucket、endpoint 与对象键），卷备份则在审计中记录 `backup.volume.orphaned_copy` 事件——这些副本不会被静默删除，必须由 operator 手动清空对应的旧 bucket。未配置 age 加密时这些归档是明文，包含全部控制面凭据。

## 本地执行超时与取消（部署配置）

`pg_dump` 与 tar/age 打包子进程都有有限的防卡死截止时间，避免一个挂死的子进程永久占住串行 backup-runner。它们是部署级安全边界而不是 console 动态策略：`OPENFLARE_BACKUP_PG_DUMP_TIMEOUT_MS` 默认 3,600,000 ms（1 小时），`OPENFLARE_BACKUP_ARCHIVE_TIMEOUT_MS` 默认 21,600,000 ms（6 小时），允许范围都是 1 秒到 24 小时。

连接与锁等待另有独立的快速失败预算，因为这两类卡住绝不等于「数据量大所以慢」：`OPENFLARE_BACKUP_PG_CONNECT_TIMEOUT_MS` 默认 30,000 ms（30 秒，允许范围 1 秒到 10 分钟，换算成秒传给 libpq 的 `PGCONNECT_TIMEOUT`），`OPENFLARE_BACKUP_PG_LOCK_TIMEOUT_MS` 默认 300,000 ms（5 分钟，允许范围 1 秒到 24 小时，传给 pg_dump 的 `--lock-wait-timeout`）。连不上通常是网络故障，锁等待超时说明另一个事务持有 schema 锁；两者都应该尽快报错，而不是耗尽整个转储预算。

整条本地备份流水线（从 pg_dump 开始到工件校验发布，不含之后的异地上传）还有一个总预算 `OPENFLARE_BACKUP_JOB_TIMEOUT_MS`，默认 28,800,000 ms（8 小时，允许范围 1 分钟到 7 天）。默认值按各阶段默认预算之和（1 小时转储 + 6 小时打包）再加余量选取，所以在默认配置下它永远不会截断健康的备份；它兜底的是自身没有预算的阶段（校验和、发布），同时也是运维者可以下调的总闸门。调大某个阶段预算超过这个总预算时，必须同步调大它。

无论是超时还是 plane 确认回收租约（心跳返回 404，意味着 completion 必定被拒），runner 都会取消整条本地流水线：先 SIGTERM，宽限期内不退出的子进程再 SIGKILL，等子进程退出得到确认之后才删除暂存文件。失败原因会附带「最后一次流水线进度距今多少毫秒」——这个进度时钟只统计字节级的真实进展，与心跳时间严格分离：挂死的任务心跳完全正常，只有进度时钟能说明工作何时停止。

确实需要更长时间的超大型安装可以在 `.env` 中调大；修改后必须通过 Compose 重新创建 `backup-runner` 容器才生效，普通 `restart` 不会刷新容器环境变量。

## 异地副本（可选，数据库动态配置）

目的地不是环境变量——它们是 plane 数据库里的行，通过 console Backups 页或 `POST /api/v1/backup-destinations` 管理：

- **可多个**：每次备份并发上传到所有 enabled 目的地，逐目的地独立汇报成败（一个目标失败不阻塞也不掩盖其他）
- **动态生效**：runner 每次执行时新鲜拉取目的地列表，增删改不需要重启任何服务
- **加密存储**：secretKey 以 AES-256-GCM 加密存库（密钥由 `PLANE_SECRETS_KEY` 经 HKDF 派生，与 worker secrets 同一机制）；admin API 永不回传 secretKey（write-only）；唯一明文读路径是 runner 的 scoped internal 通道——与数据库本身同一信任域
- **诚实语义**：本地产物决定 job 成败；目的地上传失败在该 job 的 uploads 里标红可见，但不会让一个备份「假装不存在」
- path-style 寻址的手写 SigV4，AWS/R2/MinIO/Backblaze 兼容
- **连接时校验**：目的地注册时 plane 只同步检查主机名（回环、链路本地、云元数据字面量直接拒绝，DNS 名不解析）；runner 对每次签名请求（含重试与 multipart 的每个分片）在建立连接时重新解析 DNS，并对实际拨号的地址套用同一私有网络策略——回环、169.254/fe80 链路本地、云元数据地址（包括注册后才改答的 DNS）一律拒绝。RFC 1918 / IPv6 ULA 仍允许，自建 MinIO 不受影响

## 加密（默认必需，除非显式接受明文）

归档里的 `state/.env` 含 `PLANE_SECRETS_KEY`、签名密钥和 admin token，数据库里的密文配上这把密钥即可全部解开。**未加密的备份一旦泄露（本地卷、S3 桶、运维笔记本），等于整套实例沦陷。**因此加密是默认且必需的行为：没有配置收件人时 `backup-runner` 会让每个备份任务在暂存或写盘之前直接失败（console Backups 页和 `ofctl doctor` 可见，runner 日志打印原因），绝不会悄悄写出一份明文归档。runner 进程本身保持运行，所以全新安装和面板升级不会因为还没配置密钥而失败。只有在显式设置 `OPENFLARE_BACKUP_ALLOW_PLAINTEXT=1`（容器内为 `BACKUP_ALLOW_PLAINTEXT=1`）时，runner 才会接受明文产物并打印 WARNING；这个开关只用于明确接受风险的诊断或一次性迁移，不要留在生产环境。

开启方式是 [age](https://age-encryption.org) 公钥加密：主机上只放**公钥**，私钥（identity）离线保存。

```bash
# 1. 在主机之外（运维笔记本 / 密码管理器 / 硬件密钥）生成 identity
age-keygen -o openflare-backup.agekey      # 输出里的 "Public key: age1..." 是收件人
# 2. 把公钥交给安装器（可逗号分隔多个，或用 ssh-ed25519 / ssh-rsa 公钥）
sudo ./scripts/install.sh --reconfigure --backup-age-recipients age1...
#    或直接在 .env 设置 OPENFLARE_BACKUP_AGE_RECIPIENTS='age1...'（单引号：ssh 公钥含空格）后重启 backup-runner
```

- 加密在 runner 内流式完成（`tar | age`），磁盘上从不出现明文归档文件；S3 副本上传的就是密文。打包前的输入（pg_dump、state 副本）在 backup-data 卷上的 0700 暂存目录 `.work-<id>` 里，任务结束即删除，runner 被强杀遗留的暂存目录在下次启动时清理
- 没有收件人（且没有显式 `BACKUP_ALLOW_PLAINTEXT=1`）时每个备份任务**直接失败**、不写任何产物；配置了收件人但 age 不可用 / 收件人无效时 runner **启动即失败**，绝不静默回退到明文
- 安装器拒绝把 identity（`AGE-SECRET-KEY-...`）写进配置；也不要把 identity 放进 `state/`——它本身就在备份里
- 建议至少两个收件人（例如一把日常 key + 一把锁在保险柜里的 break-glass key），丢失全部 identity 意味着加密备份无法恢复
- 开启前产生的旧备份仍是明文（console 会提示数量），按保留策略自然淘汰，或在 Backups 页手动删除；手动删除现在会传播到各地异地目的地（见上文），只有删除传播之前遗留的极旧对象才需在桶里自行清理
- **同样覆盖** updater 升级前的数据库快照：配置了 `OPENFLARE_BACKUP_AGE_RECIPIENTS` 时，updater 把 `pg_dump` 直接流式送进 `age`（`pg_dump | age -r … -o <job>-postgres.sql.age.partial`，成功后原子改名并设为 0600），updater 卷上从不出现明文 dump；收件人无效、identity 被误填或 age 失败时升级在 preflight / backup 阶段（任何变更之前）失败，绝不回退到明文。自动回滚只回退镜像、checkout 和 `.env` 版本钉，从不读取这份 dump，所以 updater 不需要也不持有 identity。未配置收件人时仍写明文 `<job>-postgres.sql`（0600，目录 0700，job 日志给出 WARNING，`ofctl status` 也会显示 `backups: WARNING - unencrypted`）；明文与加密 dump 共用一个保留数（最近 5 份），开启加密前的明文 dump 会随后续升级轮转掉，也可手动删除。恢复：`age -d -i openflare-backup.agekey <job>-postgres.sql.age | docker compose exec -T postgres psql -U of of_plane`（只恢复到同版本、一致的数据库）

## 恢复

```bash
# 加密备份：提供离线 identity（或设置 OPENFLARE_BACKUP_AGE_IDENTITY）和 console/API 独立记录的 artifactSha256
sudo ./scripts/restore.sh /path/to/openflare-backup-....tar.gz.age \
  --sha256 <artifactSha256> --identity ./openflare-backup.agekey
# 旧的明文备份：照常恢复，脚本会给出 WARNING
sudo ./scripts/restore.sh /path/to/openflare-backup-....tar.gz --sha256 <artifactSha256>
```

**完整性校验**：backup-runner 为每个归档在旁边写一个 `sha256sum` 格式的 `<归档名>.sha256`（同时上传到每个 S3 目的地，随保留策略一起裁剪），console/API 的 `artifactSha256` 是同一个值。restore.sh 在 root/docker 检查、解密和解包**之前**先校验 sha256：

- 真正执行 root 恢复时必须显式传入 `--sha256 HEX`（从 console/API 独立复制的 `artifactSha256`）；归档旁的 `<归档>.sha256` 与归档处于同一信任域（异地副本也与归档共用同一组 S3 凭据和前缀），只用于腐坏检测，不能授权恢复
- 不匹配一律拒绝；`--verify-only` 可以使用显式 `--sha256` 抽查副本，也可以在运维明确接受“仅腐坏检测”时加 `--trust-adjacent-sidecar` 使用同目录 sidecar
- `--skip-verify`（或 `OPENFLARE_RESTORE_SKIP_VERIFY=1`）只允许 `--verify-only` 检查引入校验前产生的旧归档；它永远不能进入解密、解包或恢复路径，也不授权信任 sidecar
- `--verify-only` 只做校验后退出（不需要 root/docker），可用于定期抽查异地副本

```bash
sudo ./scripts/restore.sh /path/to/openflare-backup-....tar.gz.age \
  --sha256 <artifactSha256> --identity ./key.agekey
./scripts/restore.sh /path/to/openflare-backup-....tar.gz.age --verify-only --sha256 <artifactSha256>
./scripts/restore.sh /path/to/openflare-backup-....tar.gz.age --verify-only --trust-adjacent-sidecar   # 仅腐坏检测（不认证归档来源）
```

校验值和归档存放在同一位置，因此 sidecar 防的是截断、位腐烂和拿错文件，而不是能同时改写两者的攻击者；恢复授权依赖从 console/API 独立获取的 `artifactSha256`（灾备前应离线保存），机密性依赖 age 加密（AEAD）。

解包前 restore.sh 还会用不写入文件系统的解析器检查完整 tar 成员表：只允许 `manifest.json`、`plane.pgdump`、`bundles/`、`assets/`、`state/` 下的普通文件和目录，拒绝绝对路径、`..`、symlink、hard link、设备节点和 FIFO。成员表同时有上限，避免以 root 解包时被成员数量或解压膨胀耗尽磁盘：默认最多 100,000 个原始归档成员表项或解包文件系统项、单成员 64 GiB、展开后总计 256 GiB，并且按成员负载和每文件系统项开销估算后，解包文件系统必须至少保留 1 GiB 可用空间。校验本身限制在 1 GiB 内存内，默认最长 1,800 秒（校验要解压整个归档；备份更大或磁盘较慢时可用 `OPENFLARE_RESTORE_VALIDATION_TIMEOUT_SECONDS` 调高，上限 86,400 秒），成员名和规范化路径最长 1,024 字符，规范化路径最深 64 层，每个 pax/GNU long-name 元数据头最大 1 MiB。sparse 成员表示会在解析其可变长度稀疏映射前被拒绝。确实更大的控制面备份可用 `OPENFLARE_RESTORE_MAX_MEMBERS`、`OPENFLARE_RESTORE_MAX_MEMBER_BYTES`、`OPENFLARE_RESTORE_MAX_TOTAL_BYTES`、`OPENFLARE_RESTORE_MIN_FREE_BYTES` 显式调整（旧名 `RESTORE_ARCHIVE_MAX_MEMBERS` / `RESTORE_ARCHIVE_MAX_BYTES` 仍作为成员数与总字节数的别名生效）；成员数、单成员字节数和总字节数分别有 1,000,000、1 TiB、4 TiB 的硬上限，超过上限会失败关闭而不是变相取消资源约束；`OPENFLARE_RESTORE_MIN_FREE_BYTES` 限制在有符号 64 位整数范围内。解包使用 `--no-same-owner` 与 `--no-same-permissions`，随后重新推导安装器要求的 secret ownership/mode，而不是信任归档里的 uid/gid。该检查需要主机上有 `python3`。

恢复流程不会执行归档里的 `state/docker-compose.yml`；该文件即使存在也会被忽略并从暂存区删除。Compose 输入始终来自运行 restore.sh 的完整 release checkout 中的 `docker-compose.all-in-one.yml`（以及 `.env` 选择的 containers/standalone overlay），归档只提供状态与秘密材料。

restore.sh 按文件头（`age-encryption.org/v1`）而不是文件名判断是否加密；解密优先用主机上的 `age`，没有则用一次性的 `alpine` 容器（identity 只读挂载）。口令保护的 identity 需要交互输入，请在主机上安装 `age`；容器回退需要能拉取镜像并 `apk add age`，离线 / 隔离环境的灾备机请预先装好 `age`。解密产物只写进 0700 的临时目录（遵循 `TMPDIR`，大实例请指向有足够空间的磁盘目录）。所有一次性容器都使用 `alpine:3.22@sha256:…` 摘要固定镜像而不是可变 tag；重建 bundle/asset 卷的复制容器另外禁用网络并使用只读根文件系统，只有目标卷可写。

restore.sh 在全新机器上执行线性流程：解包 → 恢复安装器状态 → 单起 postgres → pg_restore → 重建 bundle/asset 卷 → 起全栈。脚本拒绝覆盖非空安装目录。恢复后需验证：console 登录、cell 重连（签名密钥随备份恢复，cell 无需重新登记）、手动触发一次新备份。

## 数据库卷 / 配置根目录不一致

`state/.env` 中的 `POSTGRES_PASSWORD` 与 postgres 数据卷是同一组状态：postgres 只在**第一次初始化空卷**时读取该密码，之后重装或重启都不会按新密码更新数据库角色。若配置根目录丢失但已初始化的 `openflare-all-in-one_plane-db` 卷仍存在，直接重新安装会生成一个数据库永远不会接受的新密码。安装器会检查 Docker 报告的卷挂载点中的 `PG_VERSION`：可验证为空的首装卷仍允许使用；已初始化卷在写出替代状态前以 `E_POSTGRES_VOLUME_ORPHAN` 失败关闭，无法判断时以 `E_POSTGRES_VOLUME_UNKNOWN` 失败关闭。它不会自动轮换数据库密码，也不会删除数据卷。

推荐顺序：

1. 有备份时使用 `scripts/restore.sh` 恢复；备份同时包含安装器状态、数据库 dump 和 bundle/asset 内容。
2. 若离线保存了原始 `.env` / `secrets/`，按原绝对路径恢复后再运行安装器。
3. 若确知数据库密码，手工创建配置根目录和 `.env` 并写入精确的 `POSTGRES_PASSWORD=...` 后再运行安装器。若不知道但数据重要，可参考 `docs/operations.md#disaster-recovery` 的离线 postgres 角色密码重置流程；这属于灾备操作，不会找回其他 installer secret。
4. 若数据库可丢弃，先停止 `openflare-all-in-one` compose 项目，再显式执行 `docker volume rm openflare-all-in-one_plane-db`。bundle/asset 卷与 postgres 认证无关，除非确实要清空全部数据，否则不要删除。

同时注意：配置根目录必须是专用目录。安装器和 updater reconcile 只对自己新建目录执行 chmod；对已存在目录只验证“真实目录、非 symlink、属主正确、权限精确匹配”，绝不把 `/var/lib`、`/etc` 这类共享系统目录 chmod 成 installer 权限。

## 应用数据（容器卷）

独立容器（standalone containers）的数据卷按卷备份，与系统备份分开管理：console Backups →「Apps」。

**流程**：plane 按策略或手动「Run now」铸造 `CONTAINER_VOLUME_BACKUP` cell op → cell 上的 runner 通过 Docker archive API 读取卷的挂载路径（可选先停止容器）→ `tar | zstd | age` 加密到 `OPENFLARE_BACKUP_AGE_RECIPIENTS` 的 `age1…` 公钥 → 分片**直传**到 S3 目的地。S3 凭据只在 plane：cell 每个分片向 plane 申请短时（15 分钟）预签名 URL，op 载荷里不含任何凭据或 URL。完成时 plane 强制 complete 与 start 时申报的 bytes/sha256/分片数一致，并在 CompleteMultipartUpload 后独立测量对象（HeadObject 的 ContentLength 与分片复合 ETag 必须等于申报值，且 plane 流式读取对象计算 SHA-256 并与申报摘要比对），不一致的对象会被删除且备份判为失败——cell 自报的任何单一字段都不足以让备份标记为 DONE。

**前提**（通用项缺失时页面会给出横幅并禁用操作；停止状态的附加要求在执行时由 plane 强制）：

- 至少一个启用的 S3 目的地（System 标签页 → Offsite destinations）；
- plane 配置了 `OPENFLARE_BACKUP_AGE_RECIPIENTS`（与系统备份同一变量；卷备份只使用原生 `age1…` 收件人，ssh-ed25519/ssh-rsa 收件人只用于系统备份，会被跳过并记录日志）；
- cell 声明 `containerVolumeBackup` 能力（cell-init 写入 `[standalone] volume_backup = true`）；
- 若容器已处于停止状态，cell 还必须声明 `containerStoppedVolumeArchive` 能力；否则 plane 会在创建备份前拒绝，因为旧 runtime 只能通过仍在运行的容器实例读取卷。

**策略**（勾选多个卷后「Set backup policy」批量设置）：

- 每 N 小时，或每天 UTC 某个整点；
- **停止容器**：数据库在复制期间仍在写，归档可能不一致；停止容器能得到一致副本，代价是短暂停机。postgres/redis 模板默认开启，其它默认关闭；
- **部署前备份**：可选「每次部署前」或「仅镜像主版本变化时」先备份，部署请求会等待备份完成（默认超时 15 分钟，`PLANE_PRE_DEPLOY_BACKUP_TIMEOUT_MS`）；备份失败、被拒绝或超时会**阻止部署**，已完成的备份记录在该部署的 history 里；
- 保留份数 + 保留天数（0 = 不按天数），任一命中即删除 S3 对象，**最新一份成功备份永远不删**，**受保护的备份永远不会被保留策略删除**，**restore prepare 待定或进行中的来源备份同样不会被裁剪**（prepare 成功、失败或过期后保留策略照常生效；若保留策略已先删除归档，restore 创建会返回 404 而不是接受一个没有来源的请求）；保护/取消保护都会写审计日志；
- 目的地：指定一个，或使用第一个启用的目的地。

**对象布局**：`<prefix>/volumes/<teamId>/<volumeId>/<时间>-<backupId>.tar.zst.age`。卷被删除后其备份仍保留并标注「Volume deleted」，直到保留策略清理。

**失败**：历史抽屉显示错误码与信息——cell 侧为 `E_VOLUME_BACKUP_*`（如 `E_VOLUME_BACKUP_NO_SPACE`），plane 侧拒绝为 `OF_VOLUME_BACKUP_*`（`BUSY`、`UNSUPPORTED`、`STOPPED_UNSUPPORTED`、`NO_ENCRYPTION`、`NO_DESTINATION`、`NOT_MOUNTED`）。卡住的任务 6 小时后过期并中止未完成的 multipart 上传。失败和过期会触发 `backup.failed` 通知。

**API**（master token 或带 `backups:read` / `backups:write` 的 API key）：

| 方法与路径                                                           | 作用                                                                                        |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `GET /api/v1/backups/volumes`                                        | 卷列表、策略、最近备份与就绪状态                                                            |
| `PUT /api/v1/backups/volumes/policies`                               | 批量设置策略（含部署前备份）                                                                |
| `DELETE /api/v1/backups/volumes/policies`                            | 批量删除策略（已有备份保留）                                                                |
| `POST /api/v1/backups/volumes/:volumeId/run`                         | 立即备份                                                                                    |
| `GET /api/v1/backups/volumes/:volumeId/history`                      | 历史（`limit`/`cursor` 分页、`filter=recoverable\|protected`，每页含 1 小时有效的下载链接） |
| `POST /api/v1/backups/volumes/:volumeId/backups/:backupId/restore`   | 在目标 cell prepare 一个 staged 恢复                                                        |
| `GET /api/v1/backups/volumes/:volumeId/restores`                     | 恢复列表                                                                                    |
| `GET /api/v1/backups/volumes/:volumeId/restores/:restoreId`          | 恢复状态/验证证据                                                                           |
| `POST /api/v1/backups/volumes/:volumeId/restores/:restoreId/apply`   | 显式确认后 apply staged 恢复                                                                |
| `PUT /api/v1/backups/volumes/:volumeId/backups/:backupId/protection` | 保护/取消保护一个成功备份（审计）                                                           |

### 恢复一个卷

恢复分两步，由**目标 cell**执行；第一步不会改动线上卷。常规控制面路径不再要求操作员登录宿主机运行 `restore-volume.sh`（该脚本仍可作为离线/灾难恢复后备路径）。cell 必须报告 `containerVolumeRestore` 能力；没有该能力时 plane 会拒绝创建恢复。

1. `POST /api/v1/backups/volumes/:volumeId/backups/:backupId/restore` 创建 prepare。请求包含 `recipientPublicKey`（age X25519 公钥；对应私钥必须由运维或迁移流程带外提供给目标 runner，plane 永远不保存或下发私钥），可选 `targetCellId`、`applyMode`（默认 `swap-existing`）和 `preRestoreGraceDays`（默认 7，范围 1–30）。
2. 目标 cell 拉到的 prepare op 只包含对象身份、字节数、sha256、payload 类型、验证方式和上述公开参数，**不包含** S3 凭据、预签名 URL 或解密私钥。cell 通过自己的内部认证通道临时索取一条短时下载 URL，先验证字节数和 sha256（不匹配即拒绝，任何字节都不会被解密），再解密、解包到独立的临时 Docker 卷并校验载荷；检测到 PostgreSQL 数据目录时按 PostgreSQL 布局校验。目标卷此时完全未被写入。
3. 用 `GET /api/v1/backups/volumes/:volumeId/restores/:restoreId` 轮询。prepare 成功后状态为 `READY`，响应给出 `stageId` 与验证证据。
4. 停止目标容器后，`POST /api/v1/backups/volumes/:volumeId/restores/:restoreId/apply`，body 必须是 `{"confirm":true,"stageId":"<当前 stageId>"}`。要求回显确切 `stageId` 是为了把确认绑定到已验证的那份暂存内容，而不是一个裸布尔值。plane 此时才创建 apply op；如果暂存内容尚未就绪、确认过期、同一卷已有活动恢复、同一容器已有活动 apply，或 plane 已看到目标容器仍在运行，会返回 409。

apply 在 cell 上重新检查目标卷归属、运行中的写者、暂存卷标签和排他性。它先把当前内容复制到带 `openflare.prerestore.*` 标签的恢复前备份卷（按 `preRestoreGraceDays` 保留），再清空目标并把暂存内容换入；复制失败会回滚到恢复前备份。成功后 apply 结果记录恢复前备份卷名，目标容器可以重新启动。未知归属、无标签或所有权冲突的卷永远是冲突，不会被当作“可清理对象”。

离线后备脚本 `restore-volume.sh` 的限制比 cell 恢复路径更严格：

- 宿主机需要 `docker` 和 `python3`；缺少 `age` 或 `zstd` 时会用一次性容器补齐，私钥不会挂载进联网的步骤。
- 归档只能包含普通文件和目录。含符号链接、硬链接、设备或 FIFO 的归档会被整体拒绝，目标卷不受影响；这类卷请使用上面的 cell 恢复路径。
- 恢复后的文件和目录属主统一为 `root:root`，setuid/setgid 位会被清除。容器以非 root 用户运行时，启动前需要自行 `chown` 卷内容。

状态读取接口还有 `GET /api/v1/backups/volumes/:volumeId/restores`。这些接口使用 `backups:read` / `backups:write`；prepare/apply 都是 step-up 操作，apply 为 critical。失败状态保留 `E_VOLUME_RESTORE_*`（cell）或 `OF_VOLUME_RESTORE_*`（plane）错误码；prepare/apply 操作卡住会随过期清扫进入 `EXPIRED`。

## 关键边界

- **保留裁剪同时删除文件、异地副本和行**——备份历史 exactly 等于现存恢复点集合；受保护的恢复点除外
- 没有策略的卷上的手动备份不会被自动清理
- admin 删除备份行不删文件（plane 只读挂载是设计），孤儿文件由保留策略最终清理
- 失败行不自动裁剪（元数据体积小且是重要审计信息）
- 归档内部含全部密钥（`state/.env`）——未开启 age 加密时**备份文件本身即是最高机密**，保护等级应等同于生产数据库；开启后机密性转移到离线 identity，丢失 identity 即丢失全部加密备份
- 直接调用 updater API 绕过升级前快照（该保证覆盖官方 console 路径）
