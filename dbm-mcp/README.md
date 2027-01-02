# DBM MCP 0.2.0

本机个人试用版。单用户、单企业、单权威库，提供四个 stdio 工具和离线维护命令。Node 24 原生 TypeScript 与 `node:sqlite`，无第三方依赖。产品依据见 [V2.0 §7](../Smart-DBM-Assistant产品方案-V2.0正式定稿-面向企业经营持续改善的经营智能专业插件.md#s7)、[§8](../Smart-DBM-Assistant产品方案-V2.0正式定稿-面向企业经营持续改善的经营智能专业插件.md#s8)、[§12](../Smart-DBM-Assistant产品方案-V2.0正式定稿-面向企业经营持续改善的经营智能专业插件.md#s12) 与[开发规范](../docs/开发规范.md)。

## 创建与启动

以下命令在 `dbm-mcp/` 下运行。先指定获准的本机绝对路径，示例只使用虚构企业 `qa-dbm` 和空间 `synthetic-v2`。实际资产应由企业单独保管，不放入插件或仓库。目录须为当前用户所有，权限 0700。新目录由命令创建，父目录须已存在。拒绝路径中的符号链接、库文件或元数据的硬链接、预置 SQLite 伴随文件和非空目标。

```sh
ROOT="<获准的绝对路径>/model"
node src/maintenance.ts init --root "$ROOT" --space-id synthetic-v2 --enterprise-id qa-dbm
DBM_MCP_ROOT="$ROOT" DBM_MCP_SPACE_ID=synthetic-v2 node src/formal.ts
```

- `init` 仅执行一次，创建空权威库。已有库直接启动。`npm start` 同样使用 `src/formal.ts`。stdio 客户端的 command 指向 Node 24，args 为正式入口的绝对路径，env 只需上述两项。其他 `DBM_MCP_*` 变量（包括 `DBM_MCP_SESSION_ID`）均拒绝启动。勿把合成夹具入口 `src/server.ts` 配成正式服务。
- 启动、`initialize` 和 `tools/list` 仅检查绑定、文件身份和权限，不读业务记录，不弹窗。请求前核对绑定，获准后再核对库内企业、空间、实例及模式。身份不一致时不返回记录。替换或恢复后应先核对权威副本，再重启重新绑定。
- 生产使用固定 macOS 系统对话框 **DBM MCP 本机确认**，显示企业、目标空间、操作及 UTC 截止时间。只授权当前请求。查询选“仅查”，保存选“允许维护”。在维护请求上点“仅查”即拒绝本次操作。默认拒绝，取消、超时、对话框不可用或撤权也拒绝。120 秒未选择即放弃，期限从发起确认时起算，查询为 30 分钟，维护为 15 分钟。等待确认计入总时限。没有跨请求授权缓存或环境免确认开关。
- 生产需图形登录环境和可用的 `/usr/bin/osascript`。确认期间保持 stdio 连接，MCP 取消通知或连接断开会取消在途授权。结束进程或移除登记即可停用服务，企业目录保留。宿主负责限制谁可直接访问本地文件和启动程序，同一操作系统账号下有直接文件权限的进程不受 MCP 确认机制隔离。

## 四个工具

| 工具 | 参数和结果 |
| --- | --- |
| `dbm_search` | 必填 `query`，可选 `category`、`status`、`limit`（1～50，默认 20）。当前版字面匹配，返回摘要、命中字段、限用提示、总量及是否截断 |
| `dbm_read` | 必填 `id`，可选 `version`。省略时取当前版。返回准确版本、当前版本号、状态、正文、理由、基准、证据引用及出向关系 |
| `dbm_save` | 必填 `requestId` 和 `op`。新建 `create` 需 `title`、`category`、`body`，可指定 `id`。修订 `revise`、限用 `limit`、失效 `invalidate` 和补证 `add_evidence` 需 `id`、`baseVersion`、`reason`。补证只增补 `evidenceRefs` 或 `relations`。限用和失效只需变更理由 |
| `dbm_relations` | 必填 `id`，可选准确 `version` 和 `direction`（`in`、`out`、`both`）。区分一般参考 `reference`、实际采用 `adopted`、支持 `supports` 和反驳 `rebuts`，分别标记端点存在与当前性 |

保存示例。关系项目须给出目标 `id`、准确 `version`、`kind`，可附 `note`。外部证据仅作引用标签，不读取路径。工具不接受调用方指定的企业、空间、路径或权限。工具列举提供完整字段与枚举。

```json
{"requestId":"qa-1","op":"create","id":"A1","title":"合成观察","category":"证据","body":"目前只有一批数据，不能据此判断净增量。","evidenceRefs":["合成批次01"]}
```

每次保存将新版本、当前指针、关系和请求去重结果置于同一事务。修订继承基准关系，未提供新引用时保留旧引用。基准过期返回 `VERSION_CONFLICT`，重读后再合并。相同请求号和内容重试返回原版本，内容变化返回 `REQUEST_ID_CONFLICT`。目标版本缺失或同一关系有相互冲突的说明时整体拒绝。查不到不代表原端不存在，保存不证明经营办理成功。

保存开始时以非阻塞方式取得 SQLite 排他锁。遇到读锁或提交锁占用返回 `DB_BUSY`，本次未写入。核实占用结束后再用同一请求号和内容重试。写前、提交前和返回前重核授权。若收到 `REVOKED_AFTER_COMMIT`，本次已提交。收到 `SAVE_OUTCOME_UNKNOWN` 或丢失响应时，先核实实际状态，必要时用相同请求号和内容重试。不得盲目换号重发。

## 本机维护

除紧急撤权外，先停服再维护。导出、备份和恢复目的地须分别为全新或已有空私有目录，与来源不能互相嵌套。维护命令独立运行，不增加 MCP 工具。

```sh
node src/maintenance.ts verify --root "$ROOT"
node src/maintenance.ts export --root "$ROOT" --out "$EXPORT"
node src/maintenance.ts backup --root "$ROOT" --out "$BACKUP"
node src/maintenance.ts restore --backup "$BACKUP" --root "$COPY"
node src/maintenance.ts verify --root "$COPY"
node src/maintenance.ts revoke --root "$ROOT"
```

- `init` 与 `revoke` 由本机操作者执行，无业务读取，不弹窗。撤权与最终核权、实际提交共用进程间互斥锁。撤权成功会使原服务绑定失效，包括尚未提交的写请求。重新启用须重启并重新确认。
- 若提交或其他撤权占用锁，`revoke` 返回退出码 2、`SPACE_BUSY` 和 `revoked: false`，本次撤权未生效。核实在途操作已结束后立即重试，并复查其提交结果。若 `.dbm-commit.lock` 一直存在，请停服、保全现场并交由有权维护者核查。程序不会自动清理残留锁，勿删除或绕过。
- `verify` 选“仅查”，检查库完整性、版本、关系、去重结果和计数。`export`、`backup`、`restore` 均需选择“允许维护”。整库导出包括 `records.md`、`records.json`、`manifest.json`。保管者须按敏感业务资料保护这些输出。
- `backup` 生成 SQLite 一致快照和 `backup.json`，重新开库核验，不含授权。恢复前核对受信备份的企业和空间。程序校验摘要、库内身份、结构和计数，用新实例恢复至空目标，默认非权威且只读。恢复后复查备份时点以来的变更、撤权和在途事项。本版无自动转为权威库或合并功能。摘要可检出文件变化，不能证明备份来源可信。
- 成功返回 JSON 和退出码 0，失败返回固定错误码和退出码 2，不回显路径或原始异常。中途失败可能留下未完成的输出，请隔离核实，不用作有效备份，不覆盖重试。发现残留日志或不一致的库应停用、保全并核查，勿手工删除日志强行启动。

## 自测与边界

```sh
node --test test/*.test.ts
```

`test/server.test.ts` 保留阶段一的只读合成包回归。`test/formal.test.ts` 使用独立合成目录、真实 SQLite、stdio 子进程和注入确认替身，覆盖请求分派、取消、授权失效、换库、事务、历史、断链、导出与恢复。测试不启动真实对话框，不接触宿主配置、企业原件或网络。正式运行时仅 stdout 输出协议，stderr 回执保留事件、工具名、状态、序号、时点和必要版本，不记录原文、请求标识或路径。

基线 `7e2b78d32d55665389a692ea2822eaad9011ad8d`。工程自测使用确认替身。后续 PMA 已复核并在获准的 WorkBuddy 环境中完成合成实测，包括本机确认、保存与拒写。详见[0.2.0 工程与验收归档](../docs/WorkBuddy个人版0.2.0工程与验收归档.md)。未验证真实经营收益、同账号任意进程隔离、崩溃恢复或跨机接续。
