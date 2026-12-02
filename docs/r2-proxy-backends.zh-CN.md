# R2 建桶时选择代理后端

状态：已记录，待实现。适用于控制台、管理 API 和目标 cell。

创建 OpenFlare R2 桶时，管理员可以沿用 cell 默认存储，或为这个逻辑桶指定 **Cloudflare R2** 或 **Amazon S3** 作为代理后端。同一 cell 内的两个桶可以选择不同后端。Worker 仍然通过 `env.BUCKET` 读写，控制台对象浏览器和 CLI 也使用这个逻辑桶。远端故障时操作返回错误，避免静默写到默认存储后产生两份数据。

## 已验证的前置条件

在本分支新建默认后端桶时，plane 为桶分配独立物理 ID，并把按桶名声明的 Worker 绑定固定到该 ID。内置 Silo 已通过管理端与真实 Worker 的双向二进制和元数据测试。逐桶代理仍待 openflare provider 接入。代理实现应以该物理 ID 作为挂载键，供对象浏览器、Worker 和统计共用。升级前的桶可能分别在逻辑名和物理 ID 下存有对象，管理员确认并完成迁移后才能接管这类数据。[实测记录](workers-parity.zh-CN.md) · [旧数据迁移方案](workers-api-parity.zh-CN.md#6-需要上游配合的实施方案)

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

- 管理 API 的创建请求增加可选的后端类型、目标位置、前缀和写入专用凭据字段。查询接口仅返回非敏感配置、凭据是否已设置、探测结果和当前生效版本。凭据按团队隔离、加密存储；日志、审计事件、Worker 环境和公开部署制品均不得包含密钥。
- Cloudflare R2 使用目标桶对应管辖区的 endpoint。Amazon S3 列举对象所需的权限授权到桶，读、写、删对象的权限限定到挂载前缀；分片上传涉及的列举和中止权限按实际调用单列。连接测试分别记录列举成功和读写成功，页面可区分两者。[Cloudflare R2 数据位置](https://developers.cloudflare.com/r2/reference/data-location/) · [S3 操作与权限对照](https://docs.aws.amazon.com/AmazonS3/latest/userguide/using-with-s3-policy-actions.html)
- 上线后可轮换凭据。目标 cell 验证新凭据并确认已应用，再切换活跃版本。失败时保留原配置。账户、远端桶、区域和前缀固定；迁移数据作为独立操作，避免编辑设置后旧数据突然不可见。
- 解除代理挂载只移除 OpenFlare 的映射，保留远端桶及其中的数据。仍有 Worker 引用时先提示解除绑定。通过对象浏览器或 Worker 显式删除某个对象仍会删除远端对应对象。创建及解除挂载无需远端建桶、删桶权限。

分片上传和已入队的对象操作绑定到创建时的挂载 ID。解除挂载后，旧 upload ID 或延迟到达的重试不能访问同名新桶。若仍有分片上传，控制台列出未完成数量，让管理员先完成或中止，再解除挂载。凭据轮换保留挂载 ID，未完成上传可以使用新凭据继续。

解除挂载后保留挂载 ID、原团队和远端前缀的归属记录，移除访问凭据。建桶表单默认给新桶分配新前缀。选择已有前缀时，目标 cell 先检查其中是否已有对象；有内容且无已知归属的前缀进入独立的数据导入流程。原团队重新接入时选择历史挂载、提交新凭据并重新探测。验证时用两个团队和同一个远端桶，确认前一团队解除挂载后，后一团队无法通过新建逻辑桶看到保留的对象。

## 管理 API 草案

沿用 `POST /api/v1/cells/{cellId}/r2/buckets`。现有请求传 `teamId` 和 `bucketName`。以下为**拟新增**的 S3 请求字段示例，凭据值仅作占位。Cloudflare R2 使用 `type: "cloudflare-r2"`，将 `region` 换为 `accountId` 和可选的 `jurisdiction`。[现有建桶接口](../apps/plane/src/admin/services/r2.ts)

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

同名创建遇到同一映射时返回已有配置及其状态。若远端桶、前缀或后端发生变化，返回冲突。重送创建请求不能更新凭据，凭据轮换单独提交。返回值包含逻辑桶 ID、后端类型、目标位置、配置版本及应用状态；cell 离线时显示“等待应用”，失败时显示上次探测时间和脱敏原因。

默认前缀包含独立挂载 ID。删除后以同名重建，会分配新的默认前缀。使用者如希望重新接入保留的数据，需要明确选择原挂载并通过归属校验。并发创建在数据库中按远端桶串行校验前缀，覆盖同一安装内的所有团队和 cell。轮换后的凭据仍指向同一映射；不能用 Access Key ID 区分两个物理桶。Cloudflare R2 按账户、管辖区和桶名识别目标；Amazon S3 按 AWS 分区和桶名识别目标，并用指定 Region 建立连接。冲突响应只说明目标前缀已被占用。[Amazon S3 桶命名空间](https://docs.aws.amazon.com/AmazonS3/latest/userguide/bucketnamingrules.html) · [Cloudflare R2 管辖区 endpoint](https://developers.cloudflare.com/r2/reference/data-location/)

## 实施位置

1. **openflare-control** 在桶记录中保存代理映射、密文引用及版本，补创建表单、详情、测试连接和凭据轮换。控制面按 team、cell 和桶的稳定标识下发配置，分别记录探测结果与 cell 应用状态。旧 cell 若不支持逐桶映射应拒绝激活该配置。
2. **openflare** 在 R2 provider 增加逐桶 backend 解析，用同一映射处理 Worker binding、管理 op、统计扫描及 multipart 全生命周期。现有 S3 适配器按配置使用物理桶、拼接内部前缀，并从专有元数据恢复 R2 对象。需抽出寻址与前缀转换，保留默认后端的既有格式，确保 list 游标、范围读取及分片恢复使用原映射。[锁定版本的 S3 适配器](https://github.com/becoolme/openflare/blob/6e63a106b4e9bf5851386b6ced62686fb428b1a5/vrt-provider/src/r2/s3.rs)
3. **workerd** 初版沿用现有 R2 binding 协议。若实测某后端无法兑现条件写、校验和或分片语义，应在能力表标注限制，并返回明确错误，避免向应用报告虚假成功。

## 验收

- 在一个 cell 中分别挂载真实 Cloudflare R2 和 Amazon S3。对相同逻辑 key 写入不同字节，经 Worker、控制台和 CLI 交叉读回，并从两个远端核对物理位置、摘要及隔离。
- 两种后端分别验证二进制、空对象、head、range、list 分页、元数据、条件写、分片完成和中止。保留每个后端实际支持的结果。
- 验证错误区域、拒绝访问、前缀冲突、凭据轮换失败和 cell 离线。确认没有静默回退、越界枚举或密钥回显。解除挂载后从远端确认数据还在。
- 在分片上传中途轮换凭据并完成上传；另一次上传显式中止后解除挂载，用同名新桶重放旧请求，确认新桶内容保持原样。
- cell 离线时创建代理桶，核对 API 与页面均显示等待应用。此时尝试绑定并发布 Worker、上传对象，确认默认存储无写入；cell 恢复后复用原挂载完成首次读写。
- 升级已有安装并通过旧客户端建桶，验证默认后端的旧对象仍可读取。

关联对照：[控制台功能差异](workers-parity.zh-CN.md) · [Worker 与绑定 API 差异](workers-api-parity.zh-CN.md)。
