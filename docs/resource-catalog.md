# 统一资源目录

资源入口是 [`contract/resources.v1.json`](../contract/resources.v1.json)。它维护资源 ID、责任归属及引用关系；字段类型、必填、默认值、边界、枚举仍由现有 Schema 维护。生成结果在 [`contract/generated/resources.json`](../contract/generated/resources.json)。

## 权威来源

| 内容                       | 权威来源                                                                                         | 目录的关联方式                                                                                        |
| -------------------------- | ------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------- |
| 管理 API                   | 实际 Hono 路由表、OpenAPI registry 引用的生产 Zod 对象                                           | 精确 `METHOD /path/{parameter}`，没有通配兜底                                                         |
| binding 字段               | `apps/plane/src/admin/bindingSchema.ts#bindingRecordSchema`                                      | discriminated union 的 `type`                                                                         |
| Runtime binding            | Runtime `compute_desired` 模块（根文件及其 `compute_desired/*.rs` 子模块）的 `BindingDesired`    | Rust variant，自动解析其 payload struct                                                               |
| Runtime 其他资源           | 根文件中的 public struct，以及它用 `pub use crate::…` 或 `pub use <子模块>::…` 重新导出的 struct | struct 名称；包括 Worker、Workflow、Cache、Container、租户、删除等协议                                |
| binding 基础使用义务       | Runtime `contract/binding-inventory.v1.json`                                                     | inventory ID，保留原 smoke 状态及原因                                                                 |
| 统计                       | `contract/metrics.v1.json`、`scripts/lib/metric-endpoints.mjs`                                   | API 归属自动带出端点、字段、状态和 scenario；不另写统计字段列表                                       |
| Control / Runtime 测试定义 | 两仓库 `contract/definitions/*.json`                                                             | definition ID，可关联多个资源                                                                         |
| 实际使用场景               | Control definition 的 `binding`、Runtime `conformance/cases/*/*/case.json` 的 `binding`          | 自动关联资源及现有 case，不复制 recipe、步骤或断言                                                    |
| 自动派生测试               | 现有 Zod 矩阵 `bindingType` / `operationKey`                                                     | 自动关联 parser case ID；字段增改继续走原派生生成器                                                   |
| 错误码                     | `contract/error-codes.v1.json`、`apps/**` 与 `packages/**` 中的 `OF_*` 字符串字面量              | 新增字面量必须在注册表中登记 `meaning` 与 `stability`；注册表检查随 `pnpm check:contract-matrix` 运行 |

目录中的数组为空表示该资源当前没有该层引用，不能理解为该层已通过测试。API 的 `typed: false` 表示路由存在，但未在现有类型化 registry 中声明；本次仅建立其资源归属，不提升既有覆盖状态。共享 definition 只表示测试定义涉及该资源，不等价于所有字段都已覆盖。

binding inventory 描述运行时能力面，其中的 family 不总是独立管理资源。WebSocket 这类 Worker `fetch` 固有能力不单独占用资源条目；其 inventory family 归 `workers`，smoke / conformance 证据仍保留在原 inventory ID 下。只有独立管理对象、binding 类型或协议结构才应新增资源条目，避免空占位。

当前目录连接 49 个资源、302 个 API、23 类 Control binding、25 个 Runtime binding variant、55 个 Runtime struct（25 个 binding payload 自动解析，30 个显式资源引用）、28 类基础使用义务、16 个统计端点 / 200 个字段、15 个统计场景、9 个 Control 和 4 个 Runtime 测试定义，以及 21 个 conformance case 定义。资源中包含管理功能，因此资源数不等于 binding 数。

## 生成和遗漏检查

```sh
# Runtime 可以是邻接工作目录，也可以是 CI checkout 的固定 revision。
export OPENFLARE_RUNTIME_DIR=/absolute/path/to/openflare
pnpm contract:matrix:generate
pnpm check:contract-matrix
pnpm test:scripts
```

生成器直接读取生产发现器结果和指定 Runtime 源码，不从历史实测报告补齐关系。Runtime 来源沿用 `OPENFLARE_CONTRACT_REV` 校验与 CI 固定 checkout；这次不修改 Runtime 实现或 pin。

[`contract/lib/resources.mjs`](../contract/lib/resources.mjs) 对发现结果与目录做双向校验：

- 新增 API、Control binding、Runtime variant / struct、inventory family 或测试 definition 没有资源归属，失败。
- 删除或改名后留下引用、同一引用有多个资源归属、未知资源 ID，失败。
- binding 场景未关联其 definition 所声明的资源、conformance case 的 binding 未登记、inventory 引用不存在的 conformance case，失败。
- 统计端点没有 API 资源归属、scenario / 端点别名失效、统计场景没有关联端点，失败。统计字段遗漏、断言与 recipe 不一致继续由原有 `checkMetricObligations` 和 surface 检查负责。
- Runtime enum 解析遇到未支持的新形态，失败并要求更新发现器，不静默跳过。
- 目录资源出现字段规则等未知属性，失败，要求引用 Schema。
- 生成的资源索引或引用矩阵过期，失败。
- 新出现的 `OF_*` 字面量未写入 `contract/error-codes.v1.json`，或非历史遗留条目缺少 `meaning`，失败；同一资源族同时使用 `*_UNKNOWN` 与 `*_NOT_FOUND` 时给出警告。

生成的 [`resource-matrix.json`](../contract/generated/resource-matrix.json) 为每个资源建立一条引用完整性检查，共 49 条；同一 gate 执行目录校验并校验此文件。它与当前 2196 条行为/结构矩阵分别计数，`discovery-report.json.resources` 报告引用检查分母，不把引用完整性加入实测覆盖分子。

CI `quality` 的 **Contract matrix and resource catalog** 步骤运行 `pnpm check:contract-matrix`，任何目录遗漏或生成差异都会阻断；脚本测试 job 运行反例测试。生成文件应审阅后随源码提交，生成命令不执行 commit。

日常 CI（PR、main push、merge queue）保留上述快速检查和现有单元/其他回归。完整真实 binding、统计、R2/用量矩阵、all-in-one 回归及 D1 failover 已移至 `.github/workflows/release-matrix.yml`。它接受 `workflow_call`（由 `release-security.yml` 调用）和独立的 `workflow_dispatch`；镜像发布（从 `main` 手动分发并指定待发布的 `v*` tag，tag 推送本身不触发发布）和 npm 手动发布都必须等待整个 release gate 成功，才会构建发布流程或发布产物。矩阵失败会阻断发布，不在发布完成后补跑。实际执行仍使用发布时校验的精确 source commit（镜像发布为 tag 在 `main` 上解析到的提交）与该版本 `OPENFLARE_CONTRACT_REV`，保留镜像身份、报告及清理步骤；不缓存“上次通过”的实测结果。

此前完整 CI 约 44 分钟主要来自该长任务；拆分后日常不再等待这条串行实测链路。具体日常耗时以新的 CI 结果为准。

## 手动运行完整测试（不发布）

合并到默认分支后，在 GitHub **Actions → Release resource matrix → Run workflow** 中选择分支并运行。分支或 tag 均可通过 CLI 指定：

```sh
# 分支
gh workflow run release-matrix.yml --repo becoolme/openflare-control --ref main
# tag：替换成包含该 workflow_dispatch 定义的实际版本 tag
gh workflow run release-matrix.yml --repo becoolme/openflare-control --ref vX.Y.Z
```

使用 GitHub 原生 ref，不另外输入一个与 workflow 版本不同的源码 ref。所选分支/tag 必须包含支持手动运行的 workflow 和对应测试定义。默认 checkout 会读取该 ref 的源码，再从其 `OPENFLARE_CONTRACT_REV` 检出 Runtime；发布调用仍使用调用方的版本。手动运行不会触发镜像/npm 发布、创建 release 或推送 tag；token 仅有 `contents: read`，没有发布凭据。完整 binding、统计、R2/用量、all-in-one、D1 failover 及前置结构检查都会运行，并上传 `contract-matrix-real` 报告。失败会令该次测试运行失败。

手动按钮需要 workflow 文件存在于默认分支；不要通过手动运行 `Release images` 或 npm 发布 workflow 来代替独立测试入口。参见 [GitHub 手动触发说明](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/manually-run-a-workflow)。

## 新增资源、字段或测试

1. 在原生产 Schema / Runtime 协议中定义字段；在原测试 definition 中定义行为预期或使用场景。
2. 新资源在目录新增稳定 ID / owner，将实际 API、binding、Runtime、inventory 引用归入对应资源；新 definition 加入 `testDefinitions.control` / `runtime` 的资源关系。现有资源增加字段不用修改目录。
3. 运行生成器，审阅原矩阵与资源索引 diff，再运行 gate。跨仓变更应先提供包含对应定义的 Runtime revision，然后按原流程更新 pin；不能用未提交的本地 Runtime 定义替代 CI pin。

不增加另一份 `fields`、类型、枚举或校验上限表。生成输出可展示现有统计字段及 case ID，修改必须回到权威来源。

## 验证与边界

新增反例覆盖新增/删除/改名、重复归属、断链、未知统计别名、孤立场景、复制字段定义、Runtime enum 不支持语法、conformance 引用失效，以及字段/case 自动投影不需要改目录。

本次仅改变资源索引和检查，不重新宣称已有实际使用场景通过。Container 的 7 项真实指标仍保留本地 gVisor / standaloneContainers 环境阻塞；其字段与执行义务保留在原统计定义中。基础使用与指标实测证据仍见 [Runtime 真实统计](runtime-live-statistics.md)。

本地验证结果：24 个目录测试通过；完整脚本测试 279/279、0 skip（同时设置 `OPENFLARE_DIR` 与 `OPENFLARE_RUNTIME_DIR`）；现有结构回放 2140/2140、矩阵敏感性反例 9/9；全仓 lint、format 检查通过。另从 Git archive 提取 CI 固定 Runtime `2659cb7af96e539805cae4d8427ba8addad276fe` 的定义重新编译目录，49 条资源引用检查通过，两份生成文件与当前输出逐字节一致。

发布触发策略另有 18 个测试：覆盖日常快速检查保留、完整实测通过 release gate 或独立手动入口运行，以及移除/条件跳过 gate、发布绕过依赖、删除真实测试、误加 PR 触发等反例。迁移验证还对比了原 CI job 与新 release job：除移除日常 `needs: quality` 并增加发布结构预检外，所有实测、报告、镜像身份及清理步骤一致。

同步主干 Container 公网 TCP 后，当前 Runtime pin 为 `d7dbbc9827ed39b43b1e19d301bd346d9dad9783`，同时包含公网 TCP 和此前六项真实统计实现。新增 5 个 API 与 `ContainerPublicTcpDesired` 已归属 Container；字段测试引用原 Zod，旧基线只删除过时字段。根 union 的各分支 Schema 也纳入发现与审阅快照，Container 的原始 spec / 模板分支分别自动生成字段测试，声明式 fixture 补充跨分支拒绝场景。CIDR pipeline 的合法样例使用 CIDR 数组。未知根 union 缺少声明式 fixture、fixture 重复或断链都会失败。

此前六项指标的完整实测报告仍对应原实现 pin `2659cb7af96e539805cae4d8427ba8addad276fe`；它们不是新集成 pin 的新实测结果。三个指标实现源文件在此次 Runtime 主干合并中没有变化；新 pin 的完整实测由合并后的手动入口或发布 gate 重新执行。本机剩余磁盘空间约 2 GiB，此轮未重建本地 Rust/Docker 栈；编译和集成检查交由两仓库 CI 验证。

合并后首次 `main` 手动运行的预检检出 D1 CSV 导入 API 未登记（该 API 在合并前由另一条主干提交引入）。已补 `d1-csv-import-asset` 定义和 D1 资源归属，并重新生成表面快照、资源索引和 Console client。CSV 是原始流式请求，定义引用现有 `createD1CsvSqlStream`、handler query validator、`d1CsvImport.test.ts` 与 `d1Transfer.e2e.test.ts`，不复制 CSV 字段约束或伪装成 JSON body Schema。路由源检查同时修正为支持任意 `{parameter}`，不再只识别 cellId/queueId。

CSV 查询参数现在从 handler 的原校验对象导出为 `d1CsvImportQuery`，由 handler 和 OpenAPI registry 共用，边界不变。矩阵自动派生查询字段测试；流式 CSV body 继续由原解析器及 13 个解析测试验证，opaque artifact 响应由既有真实 HTTP 测试验证。修复提交 `5d24e582` 的 main CI Plane lane 已通过 3125 项测试，包含 13 项 CSV 解析和 7 项 D1 transfer HTTP 测试。

合并后的 main 手动实测 [47868095505](https://github.com/becoolme/openflare-control/actions/runs/47868095505) 使用 Control `5d24e5828da11ef416f9f59260aeec0c59f50ed0` 与 Runtime `d7dbbc9827ed39b43b1e19d301bd346d9dad9783`。该次 `contract-matrix-real` artifact 已记录：binding 18/18；统计 14 passed、0 failed、1 Container prerequisite blocked，249 项字段断言通过；R2/用量 2/2。三个报告记录同一组实际镜像 SHA，binding/统计 harness 未在运行中变化。Container 的 7 项字段仍未实测通过；这些报告证明矩阵阶段结果，完整 job 的全栈回归及 D1 failover 状态以链接中的步骤为准。

main CI 还检出旧 Console 浏览器测试仍把 Cells 当作顶层链接，因而超时；当前导航已将其放入 Settings 菜单。测试已改为真实点击 Settings → Cells，验证菜单关闭、Settings 选中、重新打开后 Cells 的唯一 `aria-current`，再返回 Workers；保留原断言与超时限制。本地真实 PostgreSQL/Chromium 已复现旧测试失败，修复后 Shell 浏览器和导航组件 20/20 通过。

同一次完整 job 在 Workflow 生命周期回归检出第二个旧预期：六项真实统计实现已使持久化 sleep 期间的状态正确为 `waiting`，旧脚本却在 create/resume 后期待 `running`。脚本改为通过真实 `WF_GET` 明确等待 pause 前及 resume 后的 `waiting`，不再把异步 create 的瞬时回读当作稳定状态；测试 sleep 窗口改为 10 分钟以覆盖控制链延迟，随后仍立即验证 pause、terminate、durable delete 和 not-found，不等待这 10 分钟自然结束。完整 job 必须在新提交上重跑，前述矩阵阶段通过不代表该失败 job 整体通过。
