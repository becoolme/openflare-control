# R2 建桶时选择代理后端

控制台、plane、cell-controller 和 vrt-provider 已接通。当前实现需要配套构建两个仓库；公开发行镜像仍使用既有版本。

创建 OpenFlare R2 桶时，管理员可以沿用 cell 默认存储，或为这个逻辑桶指定 **Cloudflare R2** 或 **Amazon S3** 作为代理后端。同一 cell 内的两个桶可以选择不同后端。Worker 仍然通过 `env.BUCKET` 读写，控制台对象浏览器和 CLI 也使用这个逻辑桶。远端故障时操作返回错误，避免静默写到默认存储后产生两份数据。

## 已验证的前置条件

在本分支新建默认后端桶时，plane 为桶分配独立物理 ID，并把按桶名声明的 Worker 绑定固定到该 ID。内置 Silo 已通过管理端与真实 Worker 的双向二进制和元数据测试。新代理桶使用独立的 `ofp-` 物理 ID。provider 和 cell-controller 按该 ID 与团队解析同一份映射，供对象浏览器、Worker 和统计共用。升级前的桶可能分别在逻辑名和物理 ID 下存有对象，管理员确认并完成迁移后才能接管这类数据。[实测记录](workers-parity.zh-CN.md) · [旧数据迁移方案](workers-api-parity.zh-CN.md#6-需要上游配合的实施方案)

## 创建体验

| 选择          | 创建时填写                                                                                 | 行为                                                                                                                                                                                                                   |
| ------------- | ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cell 默认     | 逻辑桶名称                                                                                 | 沿用现有行为。旧 API 客户端省略后端字段、既有桶升级，都走这条路径。                                                                                                                                                    |
| Cloudflare R2 | 逻辑桶名称、账户 ID、远端桶名、管辖区（默认或指定）、R2 Access Key ID 和 Secret Access Key | 从账户和管辖区推导 S3 API endpoint，签名区域用 `auto`。支持授权到指定桶的对象读写凭据。[R2 认证](https://developers.cloudflare.com/r2/api/tokens/) · [S3 API 兼容表](https://developers.cloudflare.com/r2/api/s3/api/) |
| Amazon S3     | 逻辑桶名称、远端桶名、AWS Region、Access Key ID 和 Secret Access Key                       | 从 region 推导 AWS endpoint，首版支持通用 S3 桶。若扩展到 MinIO 等兼容服务，再开放由安装管理员配置的自定义 endpoint 和寻址方式，并单独验收。                                                                           |

首版挂载**已有远端桶**。每个逻辑桶占用一个独立对象前缀，创建时展示最终映射。默认分配专用前缀，也允许管理员指定空闲前缀。相同后端和远端桶上的前缀不能与已有挂载相同或相互包含。首版管理由 OpenFlare 写入的对象；接管远端历史文件需另行设计导入和元数据映射。前缀以完整的 `/` 边界区分，例如 `shop/` 与 `shop-archive/` 可共存，`shop/` 与 `shop/a/` 冲突。校验映射后的物理 key 字节数；超出后端上限时在写入前向调用方返回明确错误。[S3 前缀与 key 长度](https://docs.aws.amazon.com/AmazonS3/latest/userguide/using-prefixes.html)

目标 cell 在保存前提供“测试连接”，以同一身份列举配置的前缀，显示测试时间和只读探测结果。允许创建后重试暂时失败的连接，在 cell 接受配置且探测成功后显示“已连接”。写入能力通过显式读写测试验证，仅在专用测试 key 写入、读回并清理；清理失败时返回该 key。单靠 HeadBucket 无法确认前缀写入权限，某些失败也不能区分桶不存在和无权访问。[AWS HeadBucket](https://docs.aws.amazon.com/AmazonS3/latest/API/API_HeadBucket.html)

控制面已保存配置、cell 已经能用它访问对象，是两个独立状态。首次挂载在等待应用或探测失败时，管理员可以查看目标、修正凭据、重试连接或解除挂载。此时 Worker 不能激活对该桶的新绑定，对象浏览器和 CLI 的数据操作返回桶尚未就绪。恢复连接后重试应使用原挂载 ID 和前缀，避免多次点击创建出多个目标。

## 配置、凭据和数据寿命

- 管理 API 的创建请求增加可选的后端类型、目标位置、前缀和写入专用凭据字段。桶列表返回公开目标、状态、上次探测结果及时间。凭据按团队隔离、加密存储；日志、审计事件、Worker 环境和公开部署制品均不得包含密钥。
- Cloudflare R2 使用目标桶对应管辖区的 endpoint。Amazon S3 列举对象所需的权限授权到桶，读、写、删对象的权限限定到挂载前缀；分片上传涉及的列举和中止权限按实际调用单列。连接测试分别记录列举成功和读写成功，页面可区分两者。[Cloudflare R2 数据位置](https://developers.cloudflare.com/r2/reference/data-location/) · [S3 操作与权限对照](https://docs.aws.amazon.com/AmazonS3/latest/userguide/using-with-s3-policy-actions.html)
- 上线后可轮换凭据。目标 cell 验证新凭据并确认已应用，再切换活跃版本。失败时保留原配置。账户、远端桶、区域和前缀固定；迁移数据作为独立操作，避免编辑设置后旧数据突然不可见。
- 解除代理挂载只移除 OpenFlare 的映射，保留远端桶及其中的数据。仍有 Worker 引用时先提示解除绑定。通过对象浏览器或 Worker 显式删除某个对象仍会删除远端对应对象。创建及解除挂载无需远端建桶、删桶权限。

分片上传和已入队的对象操作绑定到创建时的挂载 ID。解除挂载后，旧 upload ID 或延迟到达的重试不能访问同名新桶。若发现未完成的分片上传，挂载恢复就绪，列表显示 `unfinished-uploads`；完成或中止上传后可以重试解除挂载。凭据轮换保留挂载 ID，未完成上传可以使用新凭据继续。

解除挂载后保留挂载 ID、原团队和远端前缀的归属记录，移除访问凭据。建桶表单默认给新桶分配新前缀。选择已有前缀时，目标 cell 先检查其中是否已有对象；已有内容的前缀会拒绝激活。当前版本保留已解除挂载的前缀；历史挂载重接与外部数据导入属于后续需求。验证时用两个团队和同一个远端桶，确认前一团队解除挂载后，后一团队无法通过新建逻辑桶看到保留的对象。

## 管理 API

沿用 `POST /api/v1/cells/{cellId}/r2/buckets`。现有请求传 `teamId` 和 `bucketName`。以下为 S3 建桶请求示例，凭据值仅作占位。Cloudflare R2 使用 `type: "cloudflare-r2"`，将 `region` 换为 `accountId` 和可选的 `jurisdiction`。[现有建桶接口](../apps/plane/src/admin/services/r2.ts)

```json
{
  "teamId": "storefront",
  "bucketName": "product-images",
  "backend": {
    "type": "s3",
    "bucket": "storefront-production",
    "region": "eu-west-1",
    "prefix": "openflare/product-images/",
    "credentials": {
      "accessKeyId": "<access-key-id>",
      "secretAccessKey": "<secret-access-key>"
    }
  }
}
```

同名创建遇到同一映射时返回已有配置及其状态。若远端桶、前缀或后端发生变化，返回冲突。重送创建请求不能更新凭据，凭据轮换单独提交。返回值包含桶 ID、后端类型、目标位置及状态；cell 离线时显示“等待应用”，失败时显示上次探测时间和脱敏原因。

默认前缀包含独立挂载 ID。删除后以同名重建，会分配新的默认前缀。保留的远端数据可通过原服务访问。并发创建在数据库中按远端桶串行校验前缀，覆盖同一安装内的所有团队和 cell。轮换后的凭据仍指向同一映射；不能用 Access Key ID 区分两个物理桶。Cloudflare R2 按账户、管辖区和桶名识别目标；Amazon S3 按 AWS 分区和桶名识别目标，并用指定 Region 建立连接。冲突响应只说明目标前缀已被占用。[Amazon S3 桶命名空间](https://docs.aws.amazon.com/AmazonS3/latest/userguide/bucketnamingrules.html) · [Cloudflare R2 管辖区 endpoint](https://developers.cloudflare.com/r2/reference/data-location/)

| 请求                            | 行为                                                                                                                                                        |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /r2/backend-tests`        | 请求体 `{teamId, backend, writeTest?}`。返回 `202 {data:{opId,prefix}}`。默认列举，显式读写测试会写入唯一对象、读回并删除。临时凭据限时十分钟，ACK 后清除。 |
| `GET /r2/buckets?teamId=…`      | 返回公开的 `backend`、`backend_state`、`last_probe`、`checked_at`。默认桶的后端字段为 null。                                                                |
| `POST /r2/buckets/{name}/probe` | 空对象发起重试；传 `{credentials:{accessKeyId,secretAccessKey}}` 轮换。新凭据通过读写探测后生效，失败时已连接的挂载继续使用原凭据。                         |
| `DELETE /r2/buckets/{name}`     | 活跃 Worker 引用返回 409；已连接的代理桶返回 202 和 opId。cell 检查该前缀未完成的上传，成功后移除映射并清除凭据，保留远端对象。                             |
| `GET /ops/{opId}?waitMs=10000`  | 获取 cell 任务的状态、结果及脱敏错误。解除挂载成功的结果含 `emptyUploads:true`。                                                                            |

以上路径均以 `/api/v1/cells/{cellId}` 开头。S3 需允许按前缀列举和对象读写删除。解除挂载时还需要列举该前缀的 multipart uploads。未能确认上传状态时保留挂载。运维在隔离环境为 S3 分支指定 `VRT_R2_MOUNT_S3_ENDPOINT` 时，cell 在内部按页列举上传、匹配前缀，兼容 Silo 的精确 key 过滤行为；预算内无法扫描完毕时保留挂载。

## 配套部署

在 all-in-one 开发环境中，把本次修改的 openflare checkout 放在控制台仓库旁边，或将 `OPENFLARE_DIR` 指向它。按开发 overlay 的说明准备对应架构的 workerd，用已有安装环境运行：

```sh
docker compose -f docker-compose.all-in-one.yml -f docker-compose.all-in-one.dev.yml up -d --build
```

运行时需要同时更新 plane、console、cell-controller 和 vrt-provider。后两者通过 `VRT_R2_MOUNTS_URL` 与 cell token 解析按团队隔离的挂载。cell-controller 通过 `VRT_R2_PROVIDER_READY_URLS` 检查目标 cell 中服务 Worker 的所有 provider 实例。自定义编排须配置相同的解析地址、token 文件及这些就绪探针。遇到远端或控制面不可达，代理操作返回错误。[开发 overlay](../docker-compose.all-in-one.dev.yml)

## 复跑端到端验证

在隔离 cell 中准备两个专用的已有桶、可写的前缀、Node 24、Playwright Chromium 和支持 `--aws-sigv4` 的 curl。将以下结构写入权限 0600 的本地 JSON。测试会创建团队和 Worker，并用每次运行独立的前缀核对远端对象。

```json
{
  "plane": "http://127.0.0.1:8787",
  "console": "http://127.0.0.1:8788",
  "ingress": "http://127.0.0.1:8080",
  "cell": "local",
  "admin": "<plane admin token>",
  "consolePassword": "<console password>",
  "targets": [
    {
      "type": "cloudflare-r2",
      "accountId": "<account-id>",
      "bucket": "<r2-test-bucket>",
      "directEndpoint": "https://<account-id>.r2.cloudflarestorage.com",
      "credentials": { "accessKeyId": "<id>", "secretAccessKey": "<secret>" }
    },
    {
      "type": "s3",
      "region": "us-east-1",
      "bucket": "<s3-test-bucket>",
      "directEndpoint": "https://s3.us-east-1.amazonaws.com",
      "credentials": { "accessKeyId": "<id>", "secretAccessKey": "<secret>" }
    }
  ]
}
```

```sh
node scripts/verify-r2-proxy.mjs /path/to/private-fixture.json
```

2026-12-02 的联调使用个人 Cloudflare 账户的真实 R2 和本地 Silo 的 S3 API。控制台建桶后，真实 Worker 向两个挂载中的相同 key 写入不同的二进制数据；管理 API 读回字节和元数据，独立 SigV4 请求直读远端。管理端写入后 Worker 也能读回。两端均已验证范围读取、读写连接探测、错误候选凭据保留原访问、轮换后完成分片上传、显式中止上传，以及解除挂载后保留远端对象。测试还在两个后端直接发起分片上传，确认解除挂载会被拦下；中止上传后再次解除挂载成功。Amazon 托管端点、各管辖区、独立 CLI 以及所有条件请求的兼容性仍需分项验收。[端到端脚本](../scripts/verify-r2-proxy.mjs)

## 后续验收

- 在 AWS 托管 S3 的通用桶重复同一套验收，并独立检查错误 Region、IAM 拒绝和 AWS 分区。
- 对两种后端补充空对象、分页、校验和、条件请求矩阵及旧 upload ID 重放；验证 CLI 与控制台对象浏览器。
- 完成历史挂载按团队重新接入及外部数据导入设计后，再验证跨团队隔离和已有数据迁移。
