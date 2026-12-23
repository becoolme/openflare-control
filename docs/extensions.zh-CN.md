# 扩展（简体中文摘要）

> 完整、最新的英文文档见 [extensions.md](extensions.md)；本文件是翻译占位摘要，内容变化时以英文版为准。

扩展是运行在控制面进程之外的控制器。它使用绑定到单一扩展 ID 的受限 API Key
注册到控制面、定时发送心跳、在清单中声明可选功能（`beta` 或 `labs`，默认关闭）、
读取安装管理员写入的不透明配置，并通过游标接口监听脱敏后的事件流。控制面从不
在自身进程或镜像中加载扩展代码，也不允许扩展直接写入数据库；所有扩展请求都以
`extension` 身份记录审计。

当前支持的 API 版本为 `v1`。清单与端点类型由 `openflare-control` 包发布，参考实现
位于 [`contrib/extension-hello`](../contrib/extension-hello)，真实控制面契约测试位于
`apps/plane/src/extensionsContract.e2e.test.ts`。
