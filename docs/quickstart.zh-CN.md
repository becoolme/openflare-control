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

## 一条命令启动整套平台

```sh
git clone https://github.com/becoolme/openflare-control
cd openflare-control

node scripts/all-in-one-setup.mjs
docker compose -f docker-compose.all-in-one.yml up -d
```

`all-in-one-setup.mjs` 只写一次 `.env`，并生成数据库、签名和会话所需的随机密钥。
`cell-init` 随后创建单元、签发拉取令牌、渲染配置并写入共享密钥，重复运行是安全的。

检查状态：

```sh
docker compose -f docker-compose.all-in-one.yml ps
```

控制台默认通过 Compose 暴露的端口访问。管理员使用 `admin` 和控制台密码登录；团队成员
使用各自成员账号。控制台右上角可以在 English 和简体中文之间切换。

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
