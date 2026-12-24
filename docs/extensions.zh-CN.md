# 扩展

> 翻译占位：本页是 [extensions.md](extensions.md) 的简体中文摘要。两者不一致时以英文版为准。

扩展是运行在控制面（plane）进程之外的控制器。它作为独立服务运行、按自己的节奏发布，并通过绑定到单一扩展 ID 的凭据经 HTTP 与控制面通信。控制面从不加载扩展代码，扩展也从不直接写入控制面数据库；扩展崩溃或行为异常时只会停止工作，不会破坏控制面状态，也不会影响正在运行的 Worker 与容器。

当前协议版本为 `extensionApi: 1`。

## 要点

- **凭据**：安装所有者通过 `POST /api/v1/system/extensions/{id}/credentials` 签发绑定到某个扩展 ID 的 `ofk_` 凭据，令牌只返回一次。扩展通道只接受此类凭据，扩展 ID 始终取自凭据本身。
- **注册与心跳**：扩展向 `POST /api/internal/extensions/register` 提交 v1 清单（严格校验，未知字段返回 `400`），之后至少每 90 秒向 `POST /api/internal/extensions/heartbeat` 报告一次健康状态（`healthy`、`degraded`、`unhealthy`、`offline`）。超过 90 秒没有心跳即视为 `offline`。
- **功能**：清单中声明的 `beta` 或 `labs` 功能以 `ext.<扩展ID>.<名称>` 加入功能注册表，默认关闭；名称与描述支持多语言（如 `en`、`zh-CN`）。只有所有者开启且扩展处于 `healthy` 或 `degraded` 时功能才为 `on`，否则开启的功能显示为 `unavailable`（`extension_missing`）。扩展通过 `GET /api/internal/extensions/features` 读取自身功能状态。
- **配置**：所有者通过 `PUT /api/v1/system/extensions/{id}/config/{key}` 写入不透明配置（单值最大 64 KiB，静态加密）。扩展通过 `GET /api/internal/extensions/config` 读取解密后的值；读取其他扩展的配置返回 `403 OF_EXTENSION_CONFIG_FORBIDDEN`。
- **事件**：拥有 `events:read` 作用域的扩展凭据可以使用 `GET /api/v1/watch` 游标事件流。
- **界面**：清单可以声明 `navItems`、`consoleRoutes` 和 `ui.basePath`。本版本的控制台尚不渲染扩展页面，扩展在自己的 HTTP 服务上提供页面。
- **版本**：超出控制面支持范围的 `extensionApi` 返回 `409 OF_EXTENSION_API_UNSUPPORTED`，并在 `details.supportedRange` 中给出支持范围。同一主版本内控制面只做向后兼容的增量变更。
- **注销**：`DELETE /api/v1/system/extensions/{id}` 删除注册记录并一次性吊销该扩展的全部凭据；已存储的配置会保留，需由所有者单独删除。

## 类型与参考实现

v1 清单 schema 与端点类型由 `openflare-control` 包的 `openflare-control/extension-api` 子路径发布，控制面本身也使用同一份 schema 校验请求。参考实现位于 [`contrib/extension-hello`](../contrib/extension-hello)，契约测试 `apps/plane/src/extensionApiContract.e2e.test.ts` 在常规 CI 中让它对接真实控制面与 Postgres 运行。
