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
                                                   ├─ tar.gz → 本地 backup-data 卷
                                                   ├─ 可选 S3 sigv4 上传（异地副本）
                                                   └─ 保留策略裁剪（默认14份）
```

产物：`openflare-backup-<时间>-<kind>-<id>.tar.gz`，内含 `plane.pgdump` + `bundles/` + `assets/` + `state/` + `manifest.json`。

## 触发方式

| 方式       | 路径                                                                  |
| ---------- | --------------------------------------------------------------------- |
| 定时自动   | `OPENFLARE_BACKUP_SCHEDULE_HOURS`（默认 24），首次备份在启动 1 分钟后 |
| 手动       | console Backups 页「Back up now」或 `POST /api/v1/backups`            |
| 升级前快照 | console 驱动的升级自动先备份，失败则阻止升级（fail-closed）           |

## 异地副本（可选）

设置以下环境变量后每次备份自动上传 S3 兼容存储（path-style 寻址，MinIO/R2/AWS 均可）：
`OPENFLARE_BACKUP_S3_ENDPOINT/BUCKET/ACCESS_KEY/SECRET_KEY`（+可选 `REGION`/`PREFIX`）。配置不完整会导致 runner 启动失败——半配置的异地备份比没有更危险。上传失败会让备份 job 本身失败：本地副本保留，但 operator 会看到诚实的不一致状态。

## 恢复

```bash
sudo ./scripts/restore.sh /path/to/openflare-backup-....tar.gz
```

restore.sh 在全新机器上执行线性流程：解包 → 恢复安装器状态 → 单起 postgres → pg_restore → 重建 bundle/asset 卷 → 起全栈。脚本拒绝覆盖非空安装目录。恢复后需验证：console 登录、cell 重连（签名密钥随备份恢复，cell 无需重新登记）、手动触发一次新备份。

## 关键边界

- **保留裁剪同时删除文件和行**——备份历史 exactly 等于现存恢复点集合
- admin 删除备份行不删文件（plane 只读挂载是设计），孤儿文件由保留策略最终清理
- 失败行不自动裁剪（元数据体积小且是重要审计信息）
- 备份含全部密钥明文——**备份文件本身即是最高机密**，其存储保护等级应等同于生产数据库
- 直接调用 updater API 绕过升级前快照（该保证覆盖官方 console 路径）
