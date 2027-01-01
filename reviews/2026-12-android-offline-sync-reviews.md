> **归档位置说明（2027-01-01）**：本档案已从 `plans/reviews/` 移至根目录顶层 `reviews/` 目录；正文内提及的 `plans/reviews/...` 均为历史出处路径。

# ezBookkeeping 安卓离线记账与七牛云同步 · 方案审核总档案（合并版）

> 本文件由 `plans/reviews/` 下原 11 份分散审核报告**全文无损合并**而成，方便单文件查阅与检索。原 11 个分散文件已合并移除；所有历史版本均可在 git 提交历史（合并前 commit `9a7b8139` 及更早）中完整找回。
> **阅读指引**：历史轮次按时间先后排列。其中 review-v5 虽曾判“通过”，后续 review-v6 又指出了阻塞缺陷；review-v8 的“通过”也被后续 v10/v11 推翻。**当前有效结论以设计稿 `../2026-12-android-offline-sync.md`（设计稿 v11 定稿）及其 `v8 → v11 变更记录` 为准**，v10 与 v11 审核提出的问题均已在设计稿 v11 中闭环修复。

## 审核轮次与状态总览（点击跳转）

| 轮次 | 原文件名 | 被审设计稿版本 | 核心结论与后续去向 | 跳转 |
|---|---|---|---|---|
| 第 1 轮（初版审核） | `2026-12-android-offline-sync-review.md` | 设计稿 v1 | 指出 A1 ID 重分配/A2 期初余额/A3 非 WAL 与协议过重等，促成设计 v2 | [跳转](#review-v1) |
| 第 2 轮（v2 审核） | `2026-12-android-offline-sync-review-v2.md` | 设计稿 v2 | 提出 R1–R9（跳过顺序、in_flight、唯一索引、配额、概览降级等），促成设计 v3 | [跳转](#review-v2) |
| 第 3 轮（v3 审核） | `2026-12-android-offline-sync-review-v3.md` | 设计稿 v3 | 提出 V1–V4（id_map 误跳过、acks 清理、时间窗等），促成设计 v4 | [跳转](#review-v3) |
| 第 4 轮（v4 审核） | `2026-12-android-offline-sync-review-v4.md` | 设计稿 v4 | 提出 W1–W3（条件②与版本标签残留），促成设计 v5 | [跳转](#review-v4) |
| 第 5 轮（v5 外部终审） | `2026-12-android-offline-sync-review-v5.md` | 设计稿 v5 | 外部终审通过，认为 P1 可进入施工 | [跳转](#review-v5) |
| 第 6 轮（v6 复核） | `2026-12-android-offline-sync-review-v6.md` | 设计稿 v5 | 重开审核：B1 软删不 bump updated_unix_time 等 B1–B4/M1–M3，促成设计 v6 | [跳转](#review-v6) |
| 第 7 轮（v7 审核） | `2026-12-android-offline-sync-review-v7.md` | 设计稿 v6 | V7-1 deferred 提前删、V7-2 指纹先落库、V7-3 batchSeq，促成设计 v7 | [跳转](#review-v7) |
| 第 8 轮（v8 定稿复核） | `2026-12-android-offline-sync-review-v8.md` | 设计稿 v7 | 复核通过 + §3 三条实现提示（后被 v9/v10 部分推翻），促成设计 v8 | [跳转](#review-v8) |
| 第 9 轮（v9 独立复核） | `2026-12-android-offline-sync-review-v9.md` | 设计稿 v7 | F1–F8（daemon 并发、seq 复用、键字典序、打标等），与设计 v8 一并落实 | [跳转](#review-v9) |
| 第 10 轮（v10 审核） | `2026-12-android-offline-sync-review-v10.md` | 设计稿 v8 | B1–B3、H1–H2 与 3 项待补充 → 已在设计 v11 全部修复 | [跳转](#review-v10) |
| 第 11 轮（v11 落实复核+独立审核） | `2026-12-android-offline-sync-review-v11.md` | 设计稿 v8 | 核实 v10 全部成立、v6–v9 部分被架空，新提 N1–N10 → 已在设计 v11 全部修复并定稿 | [跳转](#review-v11) |


---

<a id="review-v1"></a>

# 技术方案审核意见：ezBookkeeping 安卓离线记账 + 七牛云同步

> **档案来源**：原文件 `plans/reviews/2026-12-android-offline-sync-review.md`（已并入本总档案）  
> **对应审核轮次**：第 1 轮（初版审核） ｜ **被审对象**：设计稿 v1  
> **当前处理状态**：指出 A1 ID 重分配/A2 期初余额/A3 非 WAL 与协议过重等，促成设计 v2

> **本文是设计稿 [../2026-12-android-offline-sync.md](../2026-12-android-offline-sync.md)（v1，2026-12-28）的审核意见，不是新的设计稿。**
> 审核不修改原设计稿；采纳的修订请在原文档升版（v2）或按本文 §6 的对照表改写对应章节。

| 项 | 内容 |
|---|---|
| 审核对象 | `plans/2026-12-android-offline-sync.md`（设计稿 v1，日期 2026-12-28，分支 `android`） |
| 审核日期 | 2026-12-28 |
| 审核方式 | 只读核实本仓库代码（Go 后端 + Vue 前端）+ 查阅七牛云官方计费/免费额度文档；**未修改任何代码、配置或数据** |
| 总体结论 | 方向可行（local-first + 对象存储中转 + 后端零改动），但有 **3 个必须先修的硬伤**、**7 项事实/成本修正**、**4 项被低估的工作量**；建议 P1 先把同步协议降级 |

---

## 0. 结论摘要

| # | 问题 | 严重度 | 影响 | 详见 |
|---|---|---|---|---|
| A1 | 离线生成的 ID 无法端到端保留（服务端强制重新分配） | **阻塞** | 会产生重复记账、幂等与去重机制全部失效 | §1.1 |
| A2 | 余额重算的前提写错（无独立期初余额列） | **阻塞** | 重算口径与兜底校准需重新定义 | §1.2 |
| A3 | "直读 SQLite，WAL 模式不阻塞后端"不成立 | **阻塞** | 只读进程可能读失败或阻塞后端写 | §1.3 |
| B1 | 同步扫描算法与七牛计费/额度不匹配 | 高 | "长期成本≈0"不成立，需增量索引 | §2.1 |
| B2 | 七牛 S3 兼容细节（签名版本/条件写）未验证 | 高 | 可能需放弃自研签名或改用 V2 | §2.2 |
| B3 | schema 版本治理前提部分不成立（无版本表） | 中 | §12 的校验方式需改写 | §2.3 |
| B4 | 回放会撞 `UNIQUE(uid, transaction_time)` | 中 | 回放可能部分失败 | §2.4 |
| B5 | API Token 为全权限，"最小权限"在 API 侧做不到 | 中 | 安全边界需重新描述 | §2.5 |
| B6 | 图片附件路径走不通（图片接口禁用 API Token） | 低（P2） | P2 图片同步需另设路径 | §2.6 |
| B7 | 附录 A 多处行号偏差 | 低 | 证据索引需校正 | §2.7 |
| C1 | 前端改造面被低估（鉴权拦截、刷新队列、概览聚合、SW） | 中 | P1 工作量高于 §17 估计 | §3 |

---

## 1. 阻塞级问题（必须先改设计再开工）

### 1.1 A1：离线生成的 ID 无法端到端保留 —— 同步协议的根基断裂

**核实结论**：服务端在创建交易时**无条件覆盖**客户端传入的 ID，且创建请求体里根本没有 ID 字段。

- `pkg/services/transactions.go:599` — `transaction.TransactionId = transactionUuids[0]`（无任何"客户端已提供则保留"的分支）
- `pkg/services/transactions.go:602` — 转账时 `transaction.RelatedId = transactionUuids[1]`（第二条腿 ID 同样由服务端分配）
- `pkg/models/transaction.go:165-181` — `TransactionCreateRequest` 字段为 `type / categoryId / time / utcOffset / sourceAccountId / destinationAccountId / sourceAmount / destinationAmount / hideAmount / tagIds / pictureIds / comment / notes / geoLocation / clientSessionId`，**无 id / clientId**（修改请求才有 id）
- `pkg/services/transactions.go:607-608` — `CreatedUnixTime / UpdatedUnixTime` 也由服务端重写为当前秒

**为什么这是阻塞级**：设计稿 D6 决定 daemon 走 REST API 回放（保留业务规则）。于是手机本地 ID `X`、服务端落库 ID `Y`，daemon 再把 `Y` 推回七牛，手机拉下来当新记录 → **同一笔账出现两次**。同时下列设计全部落空：

- §7.3「outbox 重放、daemon 回放均以 `client_txn_id` 去重（daemon 侧查 `transaction` 表是否已存在该 ID）」——服务端不存在该 ID
- §8.5「同 ID PUT 覆盖天然幂等」——两端 ID 不同，覆盖会写出第二条
- §8.4 转账打包单元——服务端自行生成两条腿并互指 `RelatedId`，手机自造的两条腿 ID 全部作废

**修复方向（建议写进设计稿新增章节）**：

1. 本地建 `local_id ↔ server_id` 映射（outbox 增加 `server_id` 列），回放成功后本地 **re-key**：交易主键、转账两条腿的 `RelatedId` 互指、tag index、notes 引用一并替换。
2. 幂等键改用服务端已有的 `clientSessionId` 重复提交检测，而不是 ID。
3. 或放弃"手机预生成服务端同构 ID"，本地先用临时 ID（UUID / 负数），回放成功后替换。

**附带问题**：设计稿 §7.3 声称手机 ID 生成器"与服务端生成器同构（时间高位）"。实际服务端用的是自研生成器（`pkg/uuid/`，**不是 snowflake**）：63 bit = `unixTime(32) + uuidType(4) + uuidServerId(8) + seq(19)`。手机侧 `(unix_seconds << 22) | (device_slot << 12) | seq` 与之**位布局不同**，且没有 type / serverId 命名空间隔离 → 若将来任何路径保留客户端 ID，存在与服务端 ID 撞号风险。需要核对服务端 `uuidServerId` 的配置值，为手机预留不重叠的号段。

### 1.2 A2：余额重算的前提写错了

**核实结论**：账户表**没有独立的期初余额字段**，"期初余额"本身就是一条 `MODIFY_BALANCE` 流水。

- `pkg/models/account.go:89` — 账户只有 `Balance int64`；`Extend` 里只有对账时间/信用卡信息，无期初余额列
- `pkg/services/accounts.go:259-295` — 建账户时若 `Balance != 0`，自动生成一条 `TRANSACTION_DB_TYPE_MODIFY_BALANCE` 流水，`Amount = RelatedAccountAmount = Balance`
- `pkg/services/transactions.go:2959-2981` — 余额用原子增量 SQL 维护（`balance + delta`），带溢出保护
- `pkg/api/accounts.go:436-441`、`:686` — 修改账户时不允许直接改余额，余额被强制还原

**影响与修正**：

- 好消息：既然期初余额是一条流水，"期初余额 + Σ流水"实际等价于"Σ全部流水（含 MODIFY_BALANCE）"，设计稿 §7.4 的"P1 全量重算"方向可行。
- 必须镜像**全部**流水（含 MODIFY_BALANCE），不能只镜像"最近 N 笔"。
- 前端 `AccountInfoResponse` **拿不到 `balanceTime`**（`src/models/account.ts:744-764`；`Account.of()` 在 `:605` 显式传 `undefined`），所以做不了"基线余额 + 增量"，只能全量重算。
- 跨币种转账必须按 `RelatedAccountAmount` 分别计入两条腿；子账户/多币种账户（`parentId` / `subAccounts`）的聚合需本地实现。
- 服务端余额是增量维护的派生值，历史数据若有漂移，手机重算值会与服务端不一致 → 需要"以服务端 `balance` 为准做校准/告警"的兜底，而不是假定两者必然相等。
- 余额调整流水有额外约束（只能在账户无其他交易时新增、不允许插在其之前，`pkg/services/transactions.go:2737-2769`），手机侧不应允许离线创建该类型。

### 1.3 A3："直读 SQLite，WAL 模式不阻塞后端"不成立

**核实结论**：连接串未设置任何 PRAGMA，数据库实际运行在 rollback journal 模式。

- `pkg/datastore/datastore_container.go:146-148` — 连接串仅 `file:%s?cache=shared&mode=rwc`，无 `journal_mode` / `busy_timeout` / `_txlock` / `synchronous`
- 全仓检索 `journal_mode` / `PRAGMA` / `busy_timeout` / `_txlock`：后端代码中**零命中**（仅命中本设计稿自身）
- 驱动为 `github.com/mattn/go-sqlite3`（cgo），非 modernc

**风险**：外部只读进程在 rollback journal + synchronous=FULL 下会遇到——① 后端提交时短暂持有 EXCLUSIVE 锁，读者可能拿到 `SQLITE_BUSY`（应用侧未设 busy_timeout）；② 若存在 hot journal（后端崩溃残留 `-journal`），只读连接无法回滚，直接读失败；③ **读会阻塞写**：外部进程开长事务/长查询会卡住后端获取 EXCLUSIVE 锁。

**三个可选方案（需拍板）**：

1. 一次性对 db 文件执行 `PRAGMA journal_mode=WAL`（持久化、非代码改动，但改变了生产库行为；执行前必须备份）。
2. daemon 读方向也走 REST API 分页（7000 笔可行，但需处理 `trim_account/trim_category/trim_tag` 参数与 `nextTimeSequenceId` 分页，`src/lib/services.ts:572-581`、`src/stores/transaction.ts:1060`）。
3. 保持直读，但严格 `mode=ro` + 自行设 `busy_timeout` + 短查询 + 失败重试，绝不开长事务。

---

## 2. 需修正的事实与成本假设

### 2.1 B1：同步扫描算法与七牛计费/额度不匹配

设计稿 §8.5 的 PULL 写「LIST items/ 前缀 → 对每个对象：若 `对象.updatedUnixTime > last_pull_cursor`」。但对象存储的 LIST 只返回 key / LastModified / ETag，**不含信封内的 `updatedUnixTime`** → 要么每个对象都 GET 才能判断，要么改用 LastModified 做扫描游标。

七牛云官方口径（查阅官方计费文档，2026-12-28）：

| 计费项 | 免费额度 | 备注 |
|---|---|---|
| 标准存储空间 | 10 GB/月 | — |
| PUT/DELETE 请求（**含 LIST**） | 10 万次/月 | LIST 计入写请求 |
| GET 请求 | 100 万次/月 | — |
| CDN 回源流出流量 | 10 GB/月 | — |
| 外网流出流量 | **无免费额度**，约 0.26 元/GB | 官方两处文档口径不一致（"免费额度须知"写"标准存储数据读取无上限"，计费文档写"外网流出流量没有免费额度"），此处按保守口径 |

按设计稿写法（每次同步全量 GET 7000 个对象）估算：若每天同步 20 次 → 约 420 万 GET/月 + 数 GB 流出，**会超出免费额度**（金额为几元量级，可承受，但"长期运行成本≈0"的说法不成立）。

**修正建议**：§8.7 改为"必须做增量索引才≈0"，并给出二选一方案——① 每设备 append-only 变更日志对象（推荐，见 §4）；② 用 LIST 返回的 LastModified 作为扫描游标，只 GET 疑似变化的对象。

### 2.2 B2：七牛 S3 兼容细节未验证（存在资料冲突）

- 仓库现有 S3 实现用 `aws-sdk-go-v2`（`pkg/storage/s3_storage.go:11-16`），签名走 SDK 默认 **SigV4**（代码中无 signer 覆盖），region **必填**（`:34`），path-style 可配（`:60`，默认 false），endpoint 可配（`:62-64`）；另有 minio-go 实现（`pkg/storage/minio_storage.go`），同样只 SigV4。
- 启动副作用：会 `HeadBucket`，失败且非 NotFound/NoSuchBucket 直接启动失败；NotFound 时会 `CreateBucket` 并带 `LocationConstraint = region`（`pkg/storage/s3_storage.go:76-98`）——若用于同步桶需注意。
- 公开资料对 Kodo 签名要求**互相矛盾**：有资料称"Kodo 的 V4 签名与 AWS 略有差异、需强制 V2"，也有资料称"必须 s3v4"、端点形如 `s3-{region}.qiniucs.com` / `s3.{region}.qiniucs.com`。**本次未实测**。
- 设计稿还假定"Kodo 支持条件写则用 If-Match"（§8.5）——同样未验证。

**建议**：开工第一件事做连通性 spike（见 §5），实测签名版本、path-style、region、If-Match 条件写，再决定手机侧是否自研 `s3.ts`。

### 2.3 B3：schema 版本治理前提部分不成立

设计稿 §12 假定 daemon 启动时"校验 `user_version` / 关键列存在性"。核实：服务端**没有 schema 版本表或迁移版本号**，schema 演进完全依赖 xorm `Sync2` 增量加列/加索引（`pkg/datastore/database.go:92-93`、`cmd/database.go:45-201`），不会删列、不做数据迁移。全仓检索 `migration` / `schema_version` / `user_version` 仅命中本设计稿。

**修正**：daemon 只能做"关键表/列存在性探测 + 记录已知列集合"，不能依赖版本号；`PRAGMA user_version` 只适用于手机本地库。

### 2.4 B4：回放会撞唯一索引

- `pkg/models/transaction.go:129`、`:134` — `UNIQUE(UQE_transaction_uid_time)` = `(uid, transaction_time)`
- transaction_time 不是秒，而是"秒 × 1000 + 同秒内序号"（`pkg/utils/datetimes.go:520-532`），API 中以 `timeSequenceId` 暴露
- 转账第二条腿的时间 = 主腿时间 + 1（`pkg/services/transactions.go:2831-2847`）
- `pkg/services/transactions.go:605` — 写入前会把 `TransactionTime` 归一到"最小可用时间"

**影响**：daemon 批量回放时，同秒多笔或与既有记录撞时间可能被服务端拒绝。设计稿需补充"回放失败 → outbox 标记 failed + App 内提示人工处理"的完整路径（§10 只覆盖了"分类/账户被删"这一种失败）。

### 2.5 B5：API Token 是全权限，"最小权限"在 API 侧做不到

- API Token 类型为 `USER_TOKEN_TYPE_API`，scope 机制**只对 NORMAL token 生效**（`pkg/services/tokens.go:490-529`），API token 创建时不带任何 scope（`:132-158`）
- 写路由未限制 token 类型（`cmd/webserver.go:404` 的 `transactions/add.json`；`bindApi` 在 `cmd/webserver.go:569-585`，`CheckCurrentTokenType` 列表为空时直接放行，`pkg/middlewares/token_restriction.go:11-32`）
- 因此 daemon 持有的 token 等价于账号全权限（可增删改交易；仅 `data/clear/*`、2FA、外部认证等少数接口限定 NORMAL token）

**修正**：§11.2 的"最小权限"只能做到**桶级**（七牛侧），API 侧无法降权；缓解手段为 daemon 只监听 localhost、token 存 Keychain、可选 IP 白名单（`pkg/middlewares/api_token_ip_limit.go`）。

### 2.6 B6：图片附件路径走不通（P2）

`GET /pictures/:fileName` 明确**不允许 API Token**（`pkg/middlewares/authorization.go:28-30` 传 `allowedAPIToken=false`，`:168-172` 拒绝）；图片二进制走对象存储，DB 只存元数据（`pkg/models/transaction_picture_info.go:11-21`）。P2 的"图片离线暂存与直传"需要另设路径，P1 不涉及，先登记为风险。

### 2.7 B7：附录 A 行号偏差（需校正）

| 设计稿写法 | 实际 |
|---|---|
| `src/stores/account.ts:897-964` | `loadAllAccounts` 实际在 `:905-972` |
| `src/stores/transaction.ts:996-1094` | `loadTransactions` 实际在 `:1002-1100` |
| `vite.config.ts:181-242`（称 SW precache 配置） | `:179-215` 是 worker 压缩、`:217-242` 是静态压缩；**PWA/precache 配置在 `:297-361`** |
| `src/lib/services.ts:249-318`（拦截器） | 基本准确：请求拦截器 `:251-283`、响应拦截器 `:285-318` |

---

## 3. C1：前端改造面被低估

**支撑设计稿判断的好消息（已核实）**：

- `src/lib/services.ts` 确实是 `src/` 内唯一 axios 使用点（`src/lib/services.ts:1`；全仓无其他 `fetch` / `XMLHttpRequest` / `WebSocket` 调用），导出单一 default 对象约 150 个方法（`:320-1055`）→ "一处改动覆盖全部页面"成立
- 账户/分类 store 有内存缓存短路骨架（`src/stores/account.ts:910-914`、`src/stores/transactionCategory.ts:215-219`）
- SW 完全不缓存 `/api`（`src/sw.ts` 运行时路由只覆盖静态资源/图片/地图瓦片）

**被低估的部分**：

1. **鉴权与刷新链路必须整体绕开**：响应拦截器遇鉴权错误码会清 token 并 `location.reload()`（`src/lib/services.ts:300-315`）；token 刷新有阻塞队列（`:251-283`、`:394-425`）；启动即刷新（`src/MobileApp.vue:234-267`）；全仓**无任何** `navigator.onLine` / `online` / `offline` 感知。设计稿 §6.4 只写"离线模式跳过 refreshToken"，不够。
2. **交易列表无缓存短路**：`loadTransactions` 每次无条件请求（`src/stores/transaction.ts:1002-1100`），分页依赖 `nextTimeSequenceId`（`:1060`）；同类的 `loadMonthlyAllTransactions`（`:1102-1183`）也一样。本地仓储必须复刻分页语义。
3. **概览/统计全是服务端聚合**（`src/lib/services.ts:589-690`）。N4 说"离线不做复杂统计"，但移动端首页概览也需本地实现，否则飞行模式打开就是空白 —— 这部分工作量未计入 §17。
4. **SW 在 Capacitor 里应显式禁用**：precache 本就排除 html/js/css（`vite.config.ts:343-355`），移动端由 Framework7 注册 SW（`src/MobileApp.vue:68-71`）。设计稿未提。
5. 另需注意：`src/mobile.html:71` 通过 `<script src="./server_settings.js">` 加载服务端下发配置，APK 内需静态兜底（设计稿 §6.3 已提到）。

---

## 4. 建议：P1 先把同步协议降级为"双 append-only 日志"

既然 P1 离线**只新增、不改旧记录**，就不需要 item-per-record + LWW + hlc + manifest + conflict_copy 这整套。建议降级为：

```
手机 → 七牛：outbox/<deviceId>/<seq>.json     # seq 单调递增，一次一个对象
Mac  → 七牛：changes/<ts>-<seq>.json          # 按 UpdatedUnixTime 增量的信封列表
```

- daemon 顺序回放 outbox，ack 后删除对象；
- 手机只读拉取 `changes/`，**覆盖本地、不做合并**（因为手机离线不改旧记录，冲突面几乎为零）；
- 请求数从"每次 7000 GET"降到"每次几个对象"，成本与复杂度同时塌缩；
- LWW / hlc / conflict_copy / manifest 全部推迟到 P2。

**注意**：§1.1 的 ID 映射表**不因简化而消失**，仍是 P1 必做项。

---

## 5. 建议的开工顺序

1. 手动把 db 备份上传七牛（设计稿自己已提，零成本，先做）。
2. **连通性 + ID 回放 spike**（一次性验证 A1 与 B2）：
   - 用 API Token 手工 POST 一笔交易，确认返回 ID 行为与 `clientSessionId` 去重行为；
   - 用 aws cli / 仓库 S3 实现 / 一段 TS 分别测七牛 PUT / GET / LIST / 条件写（If-Match），确认签名版本、path-style、region。
3. 拍板 SQLite 读取方式（WAL / 走 API / 严格只读，见 §1.3）。
4. 按 §6 对照表修订设计稿，再按原 §17 任务分解开工。

---

## 6. 设计稿需要新增/改写的章节对照表

| 设计稿章节 | 需要的动作 |
|---|---|
| §3 决策记录 D6 | 补充"写走 API ⇒ 服务端重新分配 ID"的后果与映射方案 |
| §5 P1 范围 | 增加"ID 映射与本地 re-key"；明确"必须镜像全部流水含 MODIFY_BALANCE" |
| §6.4 前端侵入点 | 补充鉴权拦截器、刷新阻塞队列、首页概览本地实现、SW 禁用 |
| §7.3 离线 ID 生成 | 删除"与服务端生成器同构"表述；改为临时 ID + 回放后 re-key；核对 `pkg/uuid` serverId 号段 |
| §7.4 余额规则 | 改写为"Σ全部流水（含 MODIFY_BALANCE）"；补服务端 balance 校准兜底；跨币种与子账户口径 |
| §8.5 同步算法 | PULL 扫描改用 LastModified 或变更日志；补充回放失败处理 |
| §8.7 容量与成本 | 按 §2.1 的额度表重算，改为"需增量索引才≈0" |
| §9.2 读写策略 | 删除"WAL 模式不阻塞后端"；按 §1.3 三方案之一改写 |
| §9.3 / §12 | schema 校验改为列存在性探测（无版本表） |
| §11.2 凭据最小化 | 明确 API Token 为全权限，缓解手段改为 localhost + Keychain + IP 白名单 |
| §15 风险登记册 | 新增：ID 映射缺失导致重复记账、回放撞唯一索引、七牛签名兼容性、外网流出无免费额度 |
| 附录 A | 按 §2.7 校正行号；补充 `pkg/uuid`、`pkg/services/transactions.go:599`、`pkg/datastore/datastore_container.go:146-148` 等关键证据 |

---

## 附录：本次核实用到的关键代码证据

| 事实 | 证据 |
|---|---|
| 服务端强制覆盖交易 ID | `pkg/services/transactions.go:599`（主腿）、`:602`（转账相关腿） |
| 创建请求无 id 字段、有 clientSessionId | `pkg/models/transaction.go:165-181` |
| 服务端重写 Created/UpdatedUnixTime（秒） | `pkg/services/transactions.go:607-608` |
| 转账单次请求原子创建两条腿 | `pkg/services/transactions.go:581-603`、`:2215-2252`、`:2831-2847` |
| 无独立期初余额列，期初余额是一条流水 | `pkg/models/account.go:89`、`pkg/services/accounts.go:259-295` |
| 余额为原子增量 SQL 维护 | `pkg/services/transactions.go:2959-2981` |
| 余额调整流水的限制 | `pkg/services/transactions.go:2737-2769` |
| `UNIQUE(uid, transaction_time)` | `pkg/models/transaction.go:129`、`:134` |
| transaction_time = 秒×1000+序号 | `pkg/utils/datetimes.go:520-532` |
| SQLite 连接串无任何 PRAGMA | `pkg/datastore/datastore_container.go:146-148` |
| 无 schema 版本表，Sync2 自动建表 | `pkg/datastore/database.go:92-93`、`cmd/database.go:45-201` |
| S3 用 aws-sdk-go-v2（SigV4），region 必填、path-style 可配 | `pkg/storage/s3_storage.go:11-16`、`:34`、`:60`、`:62-64` |
| 启动时 HeadBucket / CreateBucket 副作用 | `pkg/storage/s3_storage.go:76-98` |
| API Token 全权限（scope 只对 NORMAL token 生效） | `pkg/services/tokens.go:132-158`、`:490-529`；`cmd/webserver.go:404`、`:569-585`；`pkg/middlewares/token_restriction.go:11-32` |
| 图片接口禁用 API Token | `pkg/middlewares/authorization.go:28-30`、`:168-172` |
| services.ts 是唯一 axios 出口 | `src/lib/services.ts:1`、`:320-1055` |
| 请求/响应拦截器与鉴权清态 | `src/lib/services.ts:251-283`、`:285-318`（清态+reload 在 `:300-315`） |
| token 刷新阻塞队列 | `src/lib/services.ts:394-425`；启动刷新 `src/MobileApp.vue:234-267` |
| 交易列表无缓存短路、分页依赖 timeSequenceId | `src/stores/transaction.ts:1002-1100`、`:1060` |
| 账户/分类有内存缓存短路 | `src/stores/account.ts:910-914`、`src/stores/transactionCategory.ts:215-219` |
| 前端拿不到 balanceTime | `src/models/account.ts:744-764`、`:605` |
| 概览/统计为服务端聚合 | `src/lib/services.ts:589-690` |
| SW 不缓存 /api；precache 排除 html/js/css | `src/sw.ts`（运行时路由仅静态资源）、`vite.config.ts:343-355` |
| 移动端 SW 由 Framework7 注册 | `src/MobileApp.vue:68-71` |
| 前端无 IndexedDB / 本地数据库 | 全仓检索 `indexedDB` / `dexie` / `localforage` / `sql.js` 零命中 |

**证据可靠性说明**：代码行号来自本次对仓库的只读检索与阅读；七牛云计费与免费额度来自其官方文档（免费额度两处口径不一致，已在 §2.1 标注）；七牛 S3 签名版本与条件写支持情况**存在资料冲突且未实测**，需按 §5 第 2 步验证后再定方案。


---

<a id="review-v2"></a>

# 技术方案审核意见（v2）：ezBookkeeping 安卓离线记账 + 七牛云同步

> **档案来源**：原文件 `plans/reviews/2026-12-android-offline-sync-review-v2.md`（已并入本总档案）  
> **对应审核轮次**：第 2 轮（v2 审核） ｜ **被审对象**：设计稿 v2  
> **当前处理状态**：提出 R1–R9（跳过顺序、in_flight、唯一索引、配额、概览降级等），促成设计 v3

> **本文是设计稿 [../2026-12-android-offline-sync.md](../2026-12-android-offline-sync.md)（**v2**，2026-12-28）的审核意见，不是新的设计稿。**
> 前一轮审核（针对 v1）：[./2026-12-android-offline-sync-review.md](#review-v1)
> 审核不修改原设计稿；采纳的修订请在原文档升版（v3）或按本文 §4 的对照表改写对应章节。

| 项 | 内容 |
|---|---|
| 审核对象 | `plans/2026-12-android-offline-sync.md`（设计稿 **v2**，2026-12-28，分支 `android`，已同步至 6f694f26） |
| 审核日期 | 2026-12-28 |
| 审核方式 | 只读核实本仓库代码（Go 后端 + Vue 前端），重点复核 v2 新增/反驳 v1 审核的技术断言；**未修改任何代码、配置或数据** |
| 总体结论 | v1 的 3 个阻塞问题均已正确修复，**可以进入 spike**；但新协议引入 **2 个会产生重复记账的窗口（R1/R2）**，另有 7 项需补齐（R3–R9） |

---

## 0. 结论摘要

| # | 问题 | 严重度 | 影响 | 详见 |
|---|---|---|---|---|
| R1 | changes 与 acks 的应用竞态 | **阻塞** | 手机端出现重复记录，re-key 时撞主键 | §2.1 |
| R2 | daemon 崩溃窗口（POST 成功、账本未写） | **阻塞** | 重启后重放产生重复记账 | §2.2 |
| R3 | 本地镜像唯一索引 + timeSequenceId 生成规则未定义 | 高 | 离线写入可能失败；"逐表 diff 为零"前提不成立 | §2.3 |
| R4 | 负数临时 ID 构造会撞号 | 中 | 同秒自增 >1000 时 ID 冲突 | §2.4 |
| R5 | LIST 配额与 cron 频率未换算 | 中 | cron 加密会逼近 10 万次/月写请求额度 | §2.5 |
| R6 | 首页概览离线降级范围大于 §6.4 描述 | 中 | 首页部分卡片离线报错 | §2.6 |
| R7 | Backup 快照方案需补 cgo 依赖与 busy_timeout 后果 | 中 | daemon 构建/运行前提与并发风险未写清 | §2.7 |
| R8 | acks 对象保留/清理策略未定义 | 低 | 对象无限累积 | §2.8 |
| R9 | ack 未携带服务端最终 `transaction_time` | 高 | 服务端会自动顺延时间，手机镜像与服务端不一致 | §2.9 |

**已核实通过**：A1（ID/re-key）、A2（余额口径）、A3（Backup 快照）修复方案成立；v2 对 v1 审核的修正成立（详见 §1）。

---

## 1. 核实通过的部分

### 1.1 v1 三个阻塞问题的修复方案成立

| v1 问题 | v2 方案 | 核实结论 |
|---|---|---|
| A1 ID 无法保留 | 本地负数临时 ID + 回放后原子 re-key + `id_map` | 成立。服务端 ID 恒正、创建请求无 id 字段（`pkg/models/transaction.go:165-181`），服务端无条件重分配（`pkg/services/transactions.go:599-608`）；负数 ID 与服务端 ID 天然不撞 |
| A2 余额口径 | 本地 = Σ 全部流水（含 MODIFY_BALANCE）+ 服务端 balance 校准 | 成立，且**校准兜底确实能触发**：账户余额变化会 bump `updated_unix_time`（`pkg/services/transactions.go:2964` 的 `Cols("updated_unix_time")`；调用点覆盖创建 `:2889/2902/2915/2928/2941`、修改 `:1294-1477`、删除 `:2037-2085`、移动交易 `:1912/1925`）→ daemon 按 `UpdatedUnixTime` 扫描一定能捕获账户对象 |
| A3 直读 SQLite | 改用 SQLite Online Backup API 快照 | 方向正确。生产库连接串零 PRAGMA（`pkg/datastore/datastore_container.go:146-148`）已复核，Backup API 只短暂持共享锁、快照可任意读，明显优于直读 |

### 1.2 v2 对 v1 审核的修正成立（含我方审核的不足）

1. **D9 修正成立**：v1 审核建议"用 `clientSessionId` 作幂等主键"不可靠，v2 改为 daemon 持久化回放账本是正确的。核实：
   - 去重受开关控制且要求 `ClientSessionId != ""`：`pkg/api/transactions.go:1387`
   - 命中时返回**已存在**的交易（ID 一致）：`pkg/api/transactions.go:1390-1415`
   - 备注写入内存 go-cache、带过期：`pkg/duplicatechecker/in_memory_duplicate_checker.go:23`、`:42`
   - 默认间隔 300 秒：`conf/ezbookkeeping.ini:497`、`pkg/settings/setting.go:194`、`:1071-1080`
   - **服务端不持久化 clientSessionId** → 事后无法按它查询
2. **D8 备选描述准确**：交易列表 API 只有 `max_time` / `min_time`（transaction_time 序），**没有 `updated_after` 过滤**（`pkg/models/transaction.go:240-241`、`:254-255`）→ "读走 API 分页笨重"成立。
3. **我方曾怀疑但被证伪的点**：v1 审核后我曾怀疑"账户余额变化不产生 changes 事件、导致 §7.4 校准兜底失效"——**该怀疑不成立**（见 §1.1 的 `updated_unix_time` 证据）。

### 1.3 附录新增行号抽查无误

`pkg/models/transaction_tag_index.go:12` 确有 `UpdatedUnixTime` → changes 扫描可覆盖标签索引；`pkg/settings/setting.go:1073`、`pkg/duplicatechecker/in_memory_duplicate_checker.go:42` 引用准确。

### 1.4 可直接从代码得出结论（可省掉一项 spike）

v2 §16 spike 第 8 项"回放撞唯一索引时服务端实际行为（拒绝 or 自动顺延时间）"**可由代码直接回答**：

- `pkg/services/transactions.go:2787-2829`：插入失败（注释即 `maybe another transaction has same time`）→ 回滚到 savepoint（`:2796`）→ 查同秒内最新一条（`:2807`）→ **以 `最新 + 1` 重试插入**（`:2819-2820`）
- 仅当同秒已接近写满（最新一条为 `maxTransactionTime - 1`，即序号 998）时返回 `ErrTooMuchTransactionInOneSecond`（`:2815-2816`）
- 转账第二腿固定为 `主腿 + 1`，跨秒则报 `ErrTooMuchTransactionInOneSecond`（`:2831-2836`）
- 服务端先把请求的秒级 `time` 归一为 `秒 × 1000`（`:605`；`pkg/utils/datetimes.go:520-532`）

**结论**：回放撞唯一索引时服务端**自动顺延时间**而非拒绝，只有同秒写满才失败。spike 仍可实测确认该分支确实被触发，但设计稿可直接据此定稿（并引出 R9）。

---

## 2. 仍需修的问题

### 2.1 R1（阻塞）：changes 与 acks 的应用竞态 → 手机端重复

**场景**：daemon 一个周期内 POST 回放（服务端分配 Y）→ 写账本 → PUT `acks/` → 推 `changes/`（其中包含刚回放的 Y）。§8.3 只写了手机"拉 acks → 拉 changes"的顺序，**没有规定"必须先应用完 acks 再应用 changes"**，也没有"应用 changes 时跳过已映射 ID"的规则；两个前缀可能落在不同同步周期（LIST 滞后、周期错开）。

**后果**：手机本地仍是 pending 的负数 X，changes 带来 Y → 插入 Y → 本地 X 与 Y 并存 = **手机端重复**；随后 ack 到达，re-key `X → Y` 直接撞主键。

**修复建议（写入 §8.3 要点 + §10 表）**：

1. 同一同步周期内**先拉并应用 acks，再应用 changes**；应用 changes 前重新查 `id_map` / `outbox.server_id`。
2. 应用 changes 时逐条判断：若记录 id 命中 `id_map.server_id` 或 `outbox.server_id` → **跳过**（同一记录）。
3. 更稳：daemon 给本周期刚回放的记录在 changes 批次里带 `origin: "replay" + local_id`，手机据此跳过。
4. 增加"乱序注入"验收项（见 §3）。

### 2.2 R2（阻塞）：daemon 崩溃窗口 → 重启后重复

**场景**：账本在 POST **之后**写（§8.3）。若 POST 成功、进程在写账本前被杀 → 无记录 → 下轮重放 → 重复。而 `clientSessionId` 只在内存、默认 300 秒过期、**不落库**，事后无法按它查询。

**修复建议**：

1. 回放**前**先写 `in_flight` 记录（clientSessionId + payload 摘要 + 提交时间）。
2. 恢复时对 `in_flight` 记录**不盲目重放**：
   - 距提交 < 去重间隔（默认 300 秒）：带同一 `clientSessionId` 重试 → 服务端命中去重并返回已存在交易（ID 一致），闭环成立；
   - 已超时：先用快照/API 按 (账户, 时间, 金额, 备注) 查是否已落库；命中则补账本 + 补 ack，未命中才重放；
   - 判不准则标 `failed` 交人工确认。
3. 写入 §15 风险登记册；§16 spike 增加"实测去重命中时返回体是否含完整 id 与字段"。

### 2.3 R3：本地镜像唯一索引 + timeSequenceId 生成规则未定义

- §7.1 写"镜像核心表（以 `pkg/models/*.go` XORM 定义为准）"。若连 `UNIQUE(uid, transaction_time)`（`pkg/models/transaction.go:129`、`:134`）一起照抄，**离线同秒多笔或转账两腿会本地写入失败** → 明确本地**不建**该唯一索引。
- §14 要求"逐表 diff 为零"，则本地 `transaction_time` 必须与 `pkg/utils/datetimes.go:520-532`（`秒 × 1000 + 序号`，序号 0–999）同规则生成，且转账第二腿 = 主腿 + 1（`pkg/services/transactions.go:2831-2836`）。v2 未定义本地生成规则，需补一节。
- 离线创建转账时主腿序号需 ≤ 998，否则回放会被服务端以 `ErrTooMuchTransactionInOneSecond` 拒绝。

### 2.4 R4：负数临时 ID 的构造会撞号

§7.3 的 `-(当前秒 × 1000 + 设备内自增)`：若同秒自增超过 1000，`(t, 1500)` 与 `(t+1, 500)` 得到同一个值 → **撞号**。建议加宽（如 `-(秒 × 10^6 + 自增)`）或明确自增上限与回绕策略。

### 2.5 R5：LIST 配额与 cron 频率未换算

LIST 计入 PUT/DELETE 配额（10 万次/月）。daemon cron 每 5 分钟 × 2 前缀 ≈ 1.7 万次/月；改成 1 分钟 ≈ 8.6 万次/月，**逼近上限**。§8.5 的"月成本几分钱以内"成立的前提是 **cron ≥ 5 分钟**，建议把换算写进文档并定为约束（同时给出手机侧触发频率的上限估算）。

### 2.6 R6：首页概览的离线降级范围大于 §6.4 描述

`src/stores/overview.ts:71` 引入 services，调用 7 类聚合接口：

| 调用 | 位置 |
|---|---|
| `getTransactionAmounts` | `src/stores/overview.ts:385` |
| `getUnreconciledTransactionCounts` | `:433` |
| `getTransactionStatistics` | `:500` |
| `getTransactionStatisticsAssetTrends` | `:550` |
| `getTransactions` | `:634` |
| `getAllTransactionsByMonth` | `:744` |
| `getTransactionDailyAmounts` | `:815` |

§6.4 只提"本月收支 / 近期交易 / 账户余额"。需逐个定离线策略（本地实现 / 隐藏卡片 / 显示"回家看"），否则首页会部分报错。

### 2.7 R7：Backup 快照方案需补两点

1. **cgo 依赖**：mattn/go-sqlite3 需要 cgo 编译环境。备选 `VACUUM INTO 'file'`（单语句、只读源、同样持读锁），可用纯 Go 驱动执行以避免 cgo —— 建议 spike 时两者对比。
2. **后端无 busy_timeout**：快照持共享锁的窗口内，后端并发提交会**直接返回 SQLITE_BUSY 报错**（不是等待重试）。窗口为毫秒级但非零。§16 第 7 项已含"锁行为、耗时、并发安全性"，建议把这条具体后果写进去。
3. 快照源连接若遇 hot journal（后端崩溃残留 `-journal`）仍会失败 → 需重试策略。

### 2.8 R8：acks 对象保留/清理策略未定义

outbox 对象回放后会被 DELETE，acks 会永久累积。建议：手机确认应用后由 daemon 清理，或按 seq 定期清理（§5 P2 的 compaction 只提了 changes）。

### 2.9 R9：ack 未携带服务端最终 `transaction_time`

由 §1.4 可知，服务端在同秒冲突时会**自动顺延** `transaction_time`（`pkg/services/transactions.go:2819-2820`），转账第二腿固定为主腿 + 1（`:2831-2836`）。因此**服务端落库的时间序号可能与手机本地生成的不同**。

v2 的 ack 只写了 `local_id → server_id` 映射（§7.3 第 3 步），**没有包含服务端最终的 `transaction_time`**。后果：

- 手机 re-key 后本地 `transaction_time` 与服务端不一致 → §14"逐表 diff 为零"必然失败；
- 手机列表分页依赖 `nextTimeSequenceId`（`src/stores/transaction.ts:1060`），时间序号错位会导致分页错乱；
- 后续 changes 覆盖时可能出现"同一条记录两个时间序号"的错位。

**修复**：ack 必须携带服务端最终 `transaction_time`（转账含两腿），手机 re-key 时一并更新本地记录与 `transaction_tag_index.TransactionTime`（服务端标签索引用的是主腿时间，`pkg/services/transactions.go:2855`）。

---

## 3. 建议补充的验收项（§5 P1 清单）

1. **乱序注入测试**：先应用 changes 再应用 acks，手机端不产生重复记录（对应 R1）。
2. **kill -9 恢复测试**：daemon 在 POST 成功后、写账本前被杀，恢复后不产生重复（对应 R2）。
3. **时间顺延对拍**：构造同秒多笔回放，验证手机侧最终 `transaction_time` 与服务端一致（对应 R9）。
4. 保留 v2 已新增的"重复回放测试""容器重启测试"。

---

## 4. 文档修改位置对照表

| 设计稿章节 | 需要的动作 |
|---|---|
| §7.1 表结构镜像 | 明确本地**不建** `UNIQUE(uid, transaction_time)` |
| §7.2 本地新增表 | `outbox` 增加 `in_flight` 相关字段（或独立表）；`acks` 清理策略 |
| §7.3 离线 ID 与 re-key | 修正负数 ID 位宽（R4）；ack 增加服务端最终 `transaction_time`（R9）；re-key 需同步更新 `transaction_tag_index.TransactionTime` |
| 新增小节（建议 §7.5） | 本地 `transaction_time` 生成规则（秒×1000+序号、转账第二腿 +1、主腿序号 ≤ 998） |
| §8.3 流程 | 明确"先 acks 后 changes"及 changes 应用时的 ID 跳过规则（R1）；ack 携带字段清单（R9） |
| §8.5 容量与成本 | 补 LIST 配额与 cron 频率换算，约束 cron ≥ 5 分钟（R5） |
| §9.1 / §9.2 | daemon `in_flight` 写入时机与崩溃恢复流程（R2）；Backup 的 cgo / `VACUUM INTO` 备选 / busy_timeout 后果 / hot journal 重试（R7） |
| §6.4 前端侵入点 | 概览 7 类聚合接口的逐项离线降级策略（R6） |
| §10 冲突与失败处理 | 新增"changes 先于 acks 到达""daemon 崩溃恢复""同秒写满 `ErrTooMuchTransactionInOneSecond`"三行 |
| §15 风险登记册 | 新增 R1、R2、R9 三条 |
| §16 spike 验证项 | 第 8 项可标注"已由代码得出结论（§1.4），仅需实测确认分支触发"；新增"去重命中返回体""本地时间序号规则"两项 |
| §5 P1 验收标准 | 补 §3 的 4 条中的前 3 条 |

---

## 附录 A：本次核实用到的代码证据

| 事实 | 证据 |
|---|---|
| 服务端无条件重分配 ID 与时间戳 | `pkg/services/transactions.go:599-608` |
| 创建请求无 id、有 clientSessionId | `pkg/models/transaction.go:165-181` |
| `transaction_time = 秒 × 1000 + 序号` | `pkg/utils/datetimes.go:520-532` |
| 服务端先把请求时间归一为 `秒 × 1000` | `pkg/services/transactions.go:605` |
| 插入冲突 → 同秒内 `最新 + 1` 重试 | `pkg/services/transactions.go:2787-2829`（回滚 `:2796`、查最新 `:2807`、重试 `:2819-2820`） |
| 同秒写满 → `ErrTooMuchTransactionInOneSecond` | `pkg/services/transactions.go:2815-2816` |
| 转账第二腿 = 主腿 + 1，跨秒报错 | `pkg/services/transactions.go:2831-2836` |
| 标签索引使用主腿时间 | `pkg/services/transactions.go:2855` |
| `UNIQUE(uid, transaction_time)` | `pkg/models/transaction.go:129`、`:134` |
| 账户余额变化会 bump `updated_unix_time` | `pkg/services/transactions.go:2964`；调用点 `:2889/2902/2915/2928/2941`（创建）、`:1294-1477`（修改）、`:2037-2085`（删除）、`:1912/1925`（移动） |
| 列表 API 只有 `max_time`/`min_time`，无 `updated_after` | `pkg/models/transaction.go:240-241`、`:254-255` |
| clientSessionId 去重：开关 + 内存 + 过期 + 不落库 | `pkg/api/transactions.go:1387`、`:1390-1415`、`:1429`；`pkg/duplicatechecker/in_memory_duplicate_checker.go:23`、`:42`；`pkg/settings/setting.go:194`、`:1071-1080`；`conf/ezbookkeeping.ini:497` |
| 标签索引表有 `UpdatedUnixTime` | `pkg/models/transaction_tag_index.go:12` |
| SQLite 连接串零 PRAGMA | `pkg/datastore/datastore_container.go:146-148` |
| 首页概览调用 7 类聚合接口 | `src/stores/overview.ts:71`、`:385`、`:433`、`:500`、`:550`、`:634`、`:744`、`:815` |
| 交易列表分页依赖 timeSequenceId | `src/stores/transaction.ts:1060` |

## 附录 B：证据可靠性说明

- **本人逐行复核**：`pkg/services/transactions.go`（599-608、2758-2847、2870-2949、2959-2981）、`pkg/models/transaction.go`（125-184、240-255）、`pkg/models/transaction_tag_index.go`、`pkg/api/transactions.go`（1380-1439）、`pkg/duplicatechecker/in_memory_duplicate_checker.go`、`pkg/datastore/datastore_container.go`（138-148）、`pkg/utils/datetimes.go`（512-541）、`src/stores/overview.ts`（导入与 services 调用点）。
- **检索定位（未逐行复核全文）**：`pkg/settings/setting.go` 的 194/1071-1080、`conf/ezbookkeeping.ini:497`、`pkg/storage/s3_storage.go`、`src/lib/services.ts`、`src/stores/transaction.ts` 等，结论与 v1 审核一致。
- **未本地验证**：mattn/go-sqlite3 的 Online Backup API 具体签名与行为（本机 Go module cache 不可读），以及七牛 Kodo 的 S3 签名版本/条件写支持 —— 两者均已在 v2 §16 列为 spike 项。


---

<a id="review-v3"></a>

# 技术方案审核意见（v3）：ezBookkeeping 安卓离线记账 + 七牛云同步

> **档案来源**：原文件 `plans/reviews/2026-12-android-offline-sync-review-v3.md`（已并入本总档案）  
> **对应审核轮次**：第 3 轮（v3 审核） ｜ **被审对象**：设计稿 v3  
> **当前处理状态**：提出 V1–V4（id_map 误跳过、acks 清理、时间窗等），促成设计 v4

> **本文是设计稿 [../2026-12-android-offline-sync.md](../2026-12-android-offline-sync.md)（**v3**，2026-12-28）的审核意见，不是新的设计稿。**
> 前两轮审核：[v1 审核](#review-v1) · [v2 审核](#review-v2)
> 审核不修改原设计稿；采纳的修订请在原文档升版（v4）或按本文 §4 对照表改写对应章节。

| 项 | 内容 |
|---|---|
| 审核对象 | `plans/2026-12-android-offline-sync.md`（设计稿 **v3**，2026-12-28，分支 `android`，已同步至 6f694f26） |
| 审核日期 | 2026-12-28 |
| 审核方式 | 通读 v3 全文，逐条比对 v2 审核 R1–R9 的落实情况；对新增规则做逻辑推演与代码复核；**未修改任何代码、配置或设计稿** |
| 总体结论 | v2 审核的 9 条意见**全部正确落实**，v2 原稿备份在案；但 changes 跳过规则存在 **1 个会导致镜像永久不一致的逻辑漏洞（V1，阻塞级，源自 v2 审核自身的建议）**，另有 3 项小缺口（V2–V4）。修复后可进入 spike |

---

## 0. 结论摘要

| # | 问题 | 严重度 | 影响 | 详见 |
|---|---|---|---|---|
| V1 | "命中 id_map/outbox.server_id 永久跳过"会吞掉回放记录的**后续一切在线编辑** | **阻塞** | 手机镜像与服务端永久不一致；`origin:"replay"` 标记须从可选升为必需 | §2.1 |
| V2 | acks 清理依赖"下一轮 outbox 推送"，无新账时清理永远不触发 | 中 | acks 对象无限累积 | §2.2 |
| V3 | §9.2.1 去重命中证据的文件前缀写错（services ↔ api） | 低 | 证据索引误导实现者 | §2.3 |
| V4 | in_flight 超时查证按精确时间匹配，服务端同秒顺延会导致漏配 | 中 | 崩溃恢复误判"未落库"→ 重放 → 重复记账 | §2.4 |

**已核实通过**：R1–R9 全部落实（§1）；v2 备份文件存在；验收清单新增三条硬测试到位。

---

## 1. v2 审核意见落实情况核对（逐条）

| v2 意见 | v3 落实位置 | 核对结论 |
|---|---|---|
| R1 先 acks 后 changes + 跳过规则 | D11、§8.3 两条要点、§10 新行、验收"乱序注入测试" | ✅ 顺序规则与测试到位；**但跳过规则本身有漏洞，见 V1** |
| R2 in_flight 崩溃恢复 | §9.1、§9.2.1 四步流程、§10 新行、验收"kill -9 恢复测试"、§15 | ✅ 流程完整；匹配键需修正，见 V4 |
| R3 本地不建唯一索引 + 时间序号规则 | §7.1 改普通索引、新增 §7.5（秒×1000+序号、主腿 ≤998、第二腿 +1 不跨秒、标签索引用主腿时间） | ✅ 完整 |
| R4 负数 ID 位宽 | §7.3 第 1 条加宽到 10^6 | ✅ 数学上成立（秒 ~1.8e9 × 1e6 ≈ 1.8e15，int64 范围内；同秒自增上限 10^6 远超实际） |
| R5 LIST 配额换算 | §8.5：cron 5 分钟 ≈1.7 万/月、1 分钟 ≈8.6 万/月、约束 cron ≥5 分钟、手机侧估算 | ✅ 换算正确，约束明确 |
| R6 概览 7 接口降级 | 新增 §6.5 逐项策略表 + 验收"首页无报错卡片" | ✅ 7 项全覆盖，策略合理（本地聚合/走仓储/隐藏+文案） |
| R7 Backup 补充 | §9.2 v3 补充：cgo、VACUUM INTO 备选、SQLITE_BUSY 直接报错后果、hot journal 重试 | ✅ 完整 |
| R8 acks 清理 | §8.3"手机下一轮 outbox 推送带 ackedSeqs" | ⚠️ 方向对但有空转死角，见 V2 |
| R9 ack 带服务端最终时间 | D12、§7.2 id_map 加两列、§7.3 第 3/4/6 条、§8.3 ack 载荷清单、§7.5、验收"时间顺延对拍" | ✅ 完整，re-key 同步更新标签索引时间已写明 |

其他核对：
- v2 → v3 变更记录 10 条与正文一致；`plans/2026-12-android-offline-sync.v2.bak.md` 已确认存在（未跟踪，用于回退）
- §16 spike 第 8 项已标注"代码已得出结论"，新增第 9/10 项（去重返回体、时间序号对拍）到位
- 附录 A 新增证据行（插入冲突重试、同秒写满、第二腿 +1、标签索引时间、余额 bump、去重命中、概览 7 接口）与此前代码核实一致

---

## 2. 新发现的问题

### 2.1 V1（阻塞）：永久跳过规则会吞掉回放记录的后续在线编辑

**v3 原文（§8.3）**：

> 记录 id 命中 `id_map.server_id` 或 `outbox.server_id` → **跳过**（同一记录的另一种来源）

此规则照抄自 v2 审核 R1 的修复建议 2，**审核建议本身有缺陷，v3 继承了这个缺陷**。

**反例场景**：

```
T0  手机离线记 X（负数临时ID）
T1  daemon 回放 → 服务端分配 Y → ack → 手机 re-key 完成
    id_map 永久保留 X→Y
T2  三个月后，用户在网页版编辑 Y（改金额/改分类）
T3  daemon 扫到 Y 的 UpdatedUnixTime 变化 → changes 推送新的 Y
T4  手机应用 changes：id=Y 命中 id_map.server_id → 跳过
    → 手机永远收不到这笔编辑，镜像与服务端永久不一致
    → §14"逐表 diff 为零"失败，余额校准持续告警
```

**根因分析**：

1. 跳过规则要防的只是 **ack 尚未应用的窗口期**（本地还是负数 X、changes 先带来 Y → 语义重复）。ack 应用完成后，本地记录已是 Y，changes 再带来 Y 只是**同 ID 幂等覆盖**，无害，不需要跳过
2. 更关键：**窗口期内手机根本不知道 Y 是谁**——ack 没到，`id_map` 和 `outbox.server_id` 都还是空的，按这两个表查**查不到**。也就是说 v3 的跳过规则在它唯一需要生效的时刻恰好失效，在不需要生效的时刻（ack 之后）反而永久生效
3. 唯一在窗口期内可靠的判据是 daemon 写入 changes 信封的 **`origin:"replay" + local_id`** 标记——daemon 回放时知道 local_id↔server_id 映射，手机拿 local_id 反查 outbox 即可判断

**修复方案（建议写入 v4）**：

1. `origin:"replay" + local_id` 从"便于识别的辅助标记"升级为**必需字段**：daemon 回放产生的记录，其**首次**进入 changes 批次时必须携带（后续在线编辑产生的变更不带此标记）
2. 手机应用 changes 的规则改为：
   - 记录带 `origin:"replay"` 且 `local_id` 在 outbox 中**尚未 acked** → 跳过（等 ack re-key）
   - 其余一律按 ID **upsert 覆盖**（含已 acked 记录的重投递、后续在线编辑）
3. **删除**"命中 id_map.server_id / outbox.server_id 永久跳过"规则；id_map 仅作审计与重建用途
4. §10 对应行、§15 风险行同步改写；验收"乱序注入测试"保留，另加一条：**"回放记录后续在线编辑可正常同步到手机"**（T2–T4 场景）

**连带影响**：D11 的表述需同步修正（"跳过已映射 ID"→"跳过未 ack 的 replay 标记记录"）。

### 2.2 V2（中）：acks 清理在无新账时空转

**v3 原文（§8.3）**：

> 手机应用 ack 后在下一轮 outbox 推送里带 `ackedSeqs`，daemon 据此删除对应 acks

**死角**：手机之后若**没有新账要推**（出远门回来、账已记完），就没有"下一轮 outbox 推送"，`ackedSeqs` 永远发不出去，acks 对象无限累积——R8 想解决的问题换了个形式存在。

**修复方案**：允许手机发送**空确认对象**：无 pending outbox 时，同步周期仍可 PUT `outbox/<deviceId>/confirm-<ts>.json`（仅含 `ackedSeqs`，无操作）；daemon 处理后删除。或者单独前缀 `confirm/<deviceId>/<ts>.json`。注意把该对象计入 §8.5 的请求数估算（量级不变）。

### 2.3 V3（低）：§9.2.1 证据文件前缀写错

**v3 原文（§9.2.1 第 3 条）**：

> 服务端命中去重并返回**已存在**交易（`transactions.go:1390-1415`）

该证据实际位于 **`pkg/api/transactions.go:1390-1415`**（API 层），而非 `pkg/services/transactions.go`（服务层，该文件 1390 行附近是修改交易逻辑）。附录 A 第 672 行写的是对的，正文与附录不一致。

**修复方案**：§9.2.1 第 3 条改为 `pkg/api/transactions.go:1390-1415`。

### 2.4 V4（中）：in_flight 超时查证的匹配键会被时间顺延击穿

**v3 原文（§9.2.1 第 3 条）**：

> 已超时：先用 Backup 快照 / API 按 (账户, 时间, 金额, 备注) 查是否已落库

**问题**：v3 自己在 §7.5/§8.3 已确认——服务端同秒冲突时会把 `transaction_time` **自动顺延**（`transactions.go:2819-2820`）。崩溃前 POST 成功的那笔，落库时间可能已不是请求时间。按**精确 transaction_time** 匹配会漏配 → 误判"未落库" → 重放 → **重复记账**（恰好击穿 R2 修复想堵的洞）。

**修复方案**：匹配键改为 **(账户, 秒级时间窗, 金额, 备注)**——时间按 `秒×1000 ~ 秒×1000+999` 范围匹配（转账按两腿分别匹配）；多候选或零候选且备注为空等判不准情形，维持 v3 已有的"标 failed 交人工确认"。另建议 outbox payload 强制带非空备注或专用标记字段（如 comment 末尾不可见标记），提高可匹配性——是否采用由实现者定，文档至少写明"判不准转人工"的兜底已覆盖此情形。

---

## 3. 建议补充的验收项（§5 P1 清单）

1. **回放记录的后续在线编辑同步测试**：离线记账 → 回放 ack 完成 → 网页版编辑该笔 → 手机能收到编辑（对应 V1）
2. **无新账时的 acks 清理测试**：ack 应用后不再记新账，acks 仍被清理（对应 V2）
3. **时间顺延后的崩溃恢复测试**：构造同秒冲突使服务端顺延时间，kill -9 后恢复不重放（对应 V4）

---

## 4. 文档修改位置对照表（供 v4 升版）

| 设计稿章节 | 需要的动作 |
|---|---|
| §3 D11 | "跳过已映射 ID"改为"跳过未 ack 的 replay 标记记录" |
| §8.3 跳过规则 | 删除 id_map/outbox.server_id 永久跳过；改为 origin 标记 + 未 ack 判定 + 其余 upsert（V1） |
| §8.3 / §8.2 | `origin:"replay"+local_id` 升为回放记录首次 changes 的必需字段（V1） |
| §8.3 acks 清理 | 增加空确认对象机制（V2） |
| §9.2.1 第 3 条 | 证据改 `pkg/api/transactions.go:1390-1415`（V3）；匹配键改秒级时间窗（V4） |
| §10 | "changes 先于 acks 到达"行按 V1 改写 |
| §15 | R1 对应风险行的缓解措施按 V1 改写；新增"回放记录后续编辑被吞"风险 |
| §5 验收 | 补 §3 三条 |
| 附录 A | 无需改动（V3 是正文笔误，附录正确） |

---

## 附录：本次审核依据

- v3 全文通读（674 行）；v2 审核 R1–R9 逐条比对
- 代码复核（此前已核实，本轮引用）：`pkg/services/transactions.go:599-608,2787-2829,2831-2836,2855,2964`、`pkg/api/transactions.go:1387-1429`、`pkg/models/transaction.go:129,134,165-181`、`pkg/utils/datetimes.go:520-532`、`src/stores/overview.ts:385,433,500,550,634,744,815`
- 逻辑推演：V1 反例场景（T0–T4）、V2 空转死角、V4 时间顺延击穿匹配键
- 文件核实：`plans/2026-12-android-offline-sync.v2.bak.md` 存在；`git status` 仅 `plans/` 未跟踪，无数据/密钥泄露

**证据可靠性说明**：V1/V2/V4 为协议逻辑推演结论，不依赖未验证的外部事实；V3 为文件级笔误核对。七牛 S3 兼容性与 Backup API 行为仍属 spike 项，本轮未涉及。


---

<a id="review-v4"></a>

# 技术方案审核意见（v4）：ezBookkeeping 安卓离线记账 + 七牛云同步

> **档案来源**：原文件 `plans/reviews/2026-12-android-offline-sync-review-v4.md`（已并入本总档案）  
> **对应审核轮次**：第 4 轮（v4 审核） ｜ **被审对象**：设计稿 v4  
> **当前处理状态**：提出 W1–W3（条件②与版本标签残留），促成设计 v5

> **本文是设计稿 [../2026-12-android-offline-sync.md](../2026-12-android-offline-sync.md)（**v4**，2026-12-28）的审核意见，不是新的设计稿。**
> 前三轮审核：[v1 审核](#review-v1) · [v2 审核](#review-v2) · [v3 审核](#review-v3)
> 审核不修改原设计稿；采纳的修订请在原文档升版（v5）或按本文 §3 对照表改写对应章节。

| 项 | 内容 |
|---|---|
| 审核对象 | `plans/2026-12-android-offline-sync.md`（设计稿 **v4**，2026-12-28，718 行，分支 `android`，已同步至 6f694f26） |
| 审核日期 | 2026-12-28 |
| 审核方式 | 通读 v4 全文，逐条核对 v3 审核 V1–V4 的落实；对 v4 自行补充的两处改进做代码复核；对跳过规则做边角场景推演；**未修改任何代码、配置或设计稿** |
| 总体结论 | v3 审核 4 条意见**全部正确落实**；v4 额外补充的 `TagIndexId` re-key 与 `deferred_replay` 补应用**经代码核实成立且必要**。剩余 **2 处小修（W1/W2）+ 1 处外观残留（W3）**，修掉后即可定稿进 spike，不建议继续纸面推演 |

---

## 0. 结论摘要

| # | 问题 | 严重度 | 影响 | 详见 |
|---|---|---|---|---|
| W1 | §16 第 9 项证据前缀笔误漏网（`transactions.go` ↔ `pkg/api/transactions.go`） | 低 | 证据索引误导实现者 | §2.1 |
| W2 | 未 ack 窗口内的"无 replay 标记后续编辑"仍会造成临时重复 + re-key 撞主键 | 中（低概率） | 重复记账的第五个窗口，修复成本一行判断 | §2.2 |
| W3 | §3/§15/§17 标题版本标签残留"v3" | 外观 | 无实质影响 | §2.3 |

**已核实通过**：V1–V4 修复全部到位（§1.1）；v4 两处自主补充成立（§1.2）。

---

## 1. 核实通过的部分

### 1.1 v3 审核意见落实核对（逐条）

| v3 意见 | v4 落实位置 | 核对结论 |
|---|---|---|
| V1 永久跳过吞编辑 | D11 改写；§8.3 跳过规则改为"仅 replay 标记且 outbox 未 acked"，其余一律 upsert；删除 id_map/outbox.server_id 永久跳过；§10 两行、§15 两行、验收"回放记录后续编辑同步测试" | ✅ 完整，T2–T4 反例场景已被覆盖 |
| V2 acks 清理空转 | 独立前缀 `confirm/<deviceId>/<ts>.json`（§8.2/§8.3）；不依赖新 outbox 推送；§8.5 成本重算含 confirm（约 3 万次/月）；特意注明 confirm 不混入 outbox/ 以免破坏 seq 顺序解析 | ✅ 完整，且比审核建议更周全 |
| V3 证据前缀笔误 | §9.2.1 第 3 条已改 `pkg/api/transactions.go:1390-1415` | ✅ 正文已改；**§16 第 9 项漏网，见 W1** |
| V4 精确时间匹配漏配 | §9.2.1 改"(账户, 秒级时间窗, 金额, 备注)"，`秒×1000 ~ +999` 范围匹配，用列表 API `max_time`/`min_time`；转账两腿分别匹配；判不准转人工 | ✅ 完整 |

### 1.2 v4 自主补充的两处改进（代码复核成立）

| 补充 | 代码证据 | 结论 |
|---|---|---|
| **re-key 覆盖 `transaction_tag_index.TagIndexId`**，ack 回传 `serverTagIndexIds` | `pkg/services/transactions.go:592-593`（`GenerateUuids(UUID_TYPE_TAG_INDEX, …)`）、`:610-622`（`TagIndexId: tagIndexUuids[i]`）——服务端创建交易时**新生成**标签索引 ID，本地离线建的索引行 ID 必然与服务端不同 | ✅ 成立且必要。不 re-key 则标签索引主键错位，"逐表 diff 为零"失败。daemon 可在回放后经 Backup 快照按 TransactionId 读回服务端 TagIndexId 列表放入 ack |
| **`deferred_replay` 表 + 补应用**（D13、§7.2、§7.3 第 7 条、§8.3） | 逻辑推演：daemon watermark 已推进 + ack 只带映射不带完整记录 → 被跳过的 replay 记录若不补应用，服务端侧字段（`CreatedUnixTime`/`UpdatedUnixTime`/`CreatedIp`/`ScheduledCreated`，`:607-608` 等）与标签索引行永久缺失 | ✅ 成立且必要。此缺口 v3 审核亦未指出，v4 自行补上，质量高 |

其他核对：v3→v4 变更记录 8 条与正文一致；`plans/2026-12-android-offline-sync.v3.bak.md` 备份声明在案；验收清单新增 3 条（后续编辑同步 / 无新账 acks 清理 / 顺延后崩溃恢复）到位；附录 A 新增证据行（tag index ID 生成、Created/Updated 写入、max_time/min_time）与代码一致。

---

## 2. 剩余问题

### 2.1 W1（低）：§16 第 9 项证据前缀笔误漏网

**v4 原文（§16 spike 第 9 项，654 行）**：

> `clientSessionId` 去重命中时返回体是否含完整 id 与字段（预期返回已存在交易，`transactions.go:1390-1415`）

应为 **`pkg/api/transactions.go:1390-1415`**。v3 审核 V3 指出的是 §9.2.1 的同一笔误，v4 改了正文却漏了这里；附录 A（713 行）写法正确。

**修复**：§16 第 9 项补全 `pkg/api/` 前缀。

### 2.2 W2（中，低概率）：未 ack 窗口内的无标记后续编辑 → 临时重复

**场景推演**：

```
T0  daemon 回放 X → 服务端 Y；changes 批次 N 带 origin:"replay"+local_id
T1  手机应用批次 N：Y 带标记且 outbox 未 acked → 跳过，写 deferred_replay(Y↔X)
T2  ack 因故未应用（对象丢失待补发 / re-key 失败待重试）
T3  网页版编辑 Y → 批次 N+1 的 Y 不带 replay 标记（daemon replay_marked 已置位）
T4  手机按"其余一律 upsert"插入 Y → 本地负数 X 仍 pending → X、Y 并存（临时重复）
T5  ack 到达，re-key X→Y 撞主键
```

**概率评估**：低。daemon 同周期先 PUT ack 后 PUT changes，正常时序下"先 acks 后 changes"规则已挡住；触发需要 ack 丢失/应用失败与在线编辑恰好交叠。但这是重复记账的**第五个窗口**，与 G6"任何同步路径不得产生重复记账"冲突，且修复极便宜。

**修复方案**：跳过条件追加一条——

> changes 记录的 `record_id` 已存在于 `deferred_replay` 且对应 outbox **尚未 acked** → 同样跳过（可更新 deferred 行指向最新批次 key）

`deferred_replay` 表已持有 `record_id ↔ local_id` 映射，一行判断即可闭环。re-key 完成后的补应用会拉到最新版本，无数据丢失。

**连带修改**：D11/D13 表述、§8.3 跳过规则、§10 加一行、§15 风险行并入 V1 条目；验收"乱序注入测试"扩展一个变体：**跳过记录在 ack 前收到无标记编辑版本，不产生重复**。

### 2.3 W3（外观）：版本标签残留

- §3 标题"决策记录（v3 修订版）"→ 应为 v4
- §15 标题"风险登记册（v3 扩充）"→ 应为 v4
- §17 标题"P1 实施任务分解（v3 重排）"→ 应为 v4

内容均已是 v4，仅标题未同步。

---

## 3. 文档修改位置对照表（供 v5 升版）

| 设计稿章节 | 需要的动作 |
|---|---|
| §16 第 9 项 | 证据补全 `pkg/api/` 前缀（W1） |
| §3 D11 / §8.3 跳过规则 | 追加"record_id 在 deferred_replay 且未 acked 亦跳过"（W2） |
| §10 | 新增"跳过记录在 ack 前收到无标记编辑"行（W2） |
| §15 | V1 风险行的缓解措施并入 W2 条件 |
| §5 验收 | 乱序注入测试扩展 W2 变体 |
| §3 / §15 / §17 标题 | 版本标签 v3 → v4（W3） |

---

## 4. 总体评价与放行建议

协议设计至此已闭环：**重复记账的四个已知窗口（乱序、崩溃、重放、跳过丢失）全部堵上**，W2 是第五个低概率窗口且修复成本一行判断；所有失败路径均有人工兜底；成本、配额、schema 治理、git 卫生均有明确约束。

**建议：修掉 W1/W2（W3 顺手）后定稿，进入 §17 任务 1（备份上七牛）与任务 2（spike）。** 剩余不确定性（七牛 S3 签名兼容性、Backup API 实际锁行为、去重返回体）已属实测范畴，继续纸面推演收益递减，应让 spike 说话。

---

## 附录：本次审核依据

- v4 全文通读（718 行）；v3 审核 V1–V4 逐条比对
- 代码复核：`pkg/services/transactions.go:592-593,607-608,610-622`（tag index ID 生成与时间戳写入，此前已读原文）；`pkg/api/transactions.go:1387-1429`（去重）；其余引用沿用前三轮已核实证据
- 逻辑推演：W2 场景 T0–T5；deferred_replay 补应用必要性推演
- 文件核实：v3 备份声明、变更记录与正文一致性、附录行号抽查

**证据可靠性说明**：W1/W3 为文本核对；W2 为协议逻辑推演，不依赖未验证的外部事实。七牛 S3 兼容性与 Backup API 行为仍属 spike 项，本轮未涉及。


---

<a id="review-v5"></a>

# 技术方案审核意见（v5 · 终审）：ezBookkeeping 安卓离线记账 + 七牛云同步

> **档案来源**：原文件 `plans/reviews/2026-12-android-offline-sync-review-v5.md`（已并入本总档案）  
> **对应审核轮次**：第 5 轮（v5 外部终审） ｜ **被审对象**：设计稿 v5  
> **当前处理状态**：外部终审通过，认为 P1 可进入施工

> **本文是设计稿 [../2026-12-android-offline-sync.md](../2026-12-android-offline-sync.md)（**v5**，2026-12-28）的审核意见，不是新的设计稿。**
> 前四轮审核：[v1](#review-v1) · [v2](#review-v2) · [v3](#review-v3) · [v4](#review-v4)
> 审核不修改原设计稿。

| 项 | 内容 |
|---|---|
| 审核对象 | `plans/2026-12-android-offline-sync.md`（设计稿 **v5**，2026-12-28，733 行，分支 `android`，基线 6f694f26） |
| 审核日期 | 2026-12-28 |
| 审核方式 | 逐条核对 v4 审核 W1–W3 的落实（grep 定位 + 段落阅读）；核查 git 提交内容隐私；对 v5 自主改进做逻辑推演；**未修改任何代码、配置或设计稿** |
| 总体结论 | **通过，建议定稿**。W1–W3 全部正确落实，无新增问题；v5 两处自主改进比审核建议更严谨。纸面设计无已知漏洞，进入 §17 任务 1（备份）与任务 2（spike） |

---

## 1. v4 审核意见落实核对（逐条）

| v4 意见 | v5 落实位置 | 核对结论 |
|---|---|---|
| W1 §16 第 9 项证据前缀笔误 | 669 行已补全 `pkg/api/transactions.go:1390-1415`；全文四处引用（§1.1、§9.2.1、§16、附录 A）一致 | ✅ |
| W2 未 ack 窗口内无标记编辑 → 临时重复 | D11 跳过条件②；§8.3 流程图与要点双处；§10 新增行（570 行）；§15 风险行并入（636 行）；§5 乱序注入测试扩展 W2 变体（240 行） | ✅ 一处不漏 |
| W3 版本标签残留 | §3"决策记录（v5 修订版）"、§15"风险登记册（v5 扩充）"、§17"P1 实施任务分解（v5 重排）" | ✅ |

## 2. v5 自主改进（优于审核建议，点名确认）

| 改进 | 评价 |
|---|---|
| 条件②表述为"**尚未完成 re-key**"而非审核建议的"未 acked" | 多覆盖"ack 已应用但 re-key 失败"的中间态，判定键更准确 |
| `deferred_replay.batch_key` 随跳过更新指向**最新批次**，补应用按最新批次拉取（D13、§7.3 第 7 条、§8.3） | 堵住审核未指出的一层：跳过期间到达更新编辑版本时，补应用若拉旧批次会把新编辑覆盖回去。成立且必要 |

## 3. 隐私与版本控制核查

- commit `42872e03`（"add android offline sync design doc and review notes"）仅含 `plans/` 下 4 个文档（设计稿 v4 + 三份审核，共 1335 行），**无任何数据/密钥/配置文件**
- `.git/info/exclude` 对 `docker-data/`、`docker-compose.yml`、`backup/` 等的本地忽略持续生效
- 待办：v5 改动与 review-v4/v5 文件尚未提交，建议 commit 留档（push 前复核 stat）

## 4. 终审结论

五轮迭代（v1→v5）后：

1. **重复记账的五个窗口全部闭环**：乱序（先 acks 后 changes + 条件①）、崩溃（in_flight + 秒级时间窗查证）、重放（持久化回放账本）、跳过丢失（deferred_replay 补应用）、无标记编辑交叠（条件②）
2. 三个 v1 阻塞问题（ID 重分配、余额口径、非 WAL 直读）修复方案经代码核实成立
3. 所有失败路径有人工兜底；成本/配额/schema 治理/git 卫生均有明确约束
4. 剩余不确定性（七牛 S3 签名兼容性、Backup API 实际锁行为、去重返回体、时间顺延分支触发）**已属实测范畴**，继续纸面推演收益递减

**放行：按 §17 顺序开工——任务 1 手动备份 db 上七牛 → 任务 2 spike（§16 第 5-10 项）→ 任务 3 按实测定稿 → 开发。**

---

## 附录：本次审核依据

- grep 定位核对：`pkg/api/transactions.go:1390` 四处引用、`deferred_replay` 全部 14 处出现点、版本标签三处、乱序注入测试变体（240 行）
- 段落阅读：v4→v5 变更记录、D11/D13、§8.3 流程（450-462 行）
- git 核查：`git show --stat 42872e03`（4 文件，仅 plans/）、`git status`（v5 改动与 review-v4 未提交）
- 逻辑推演：条件②中间态覆盖、batch_key 最新批次必要性

**证据可靠性说明**：本轮为落实核对与推演确认，未引入新的外部事实断言；实测项维持 v4 审核口径不变。


---

<a id="review-v6"></a>

# 技术方案审核意见（v6）：ezBookkeeping 安卓离线记账 + 七牛云同步

> **档案来源**：原文件 `plans/reviews/2026-12-android-offline-sync-review-v6.md`（已并入本总档案）  
> **对应审核轮次**：第 6 轮（v6 复核） ｜ **被审对象**：设计稿 v5  
> **当前处理状态**：重开审核：B1 软删不 bump updated_unix_time 等 B1–B4/M1–M3，促成设计 v6

> **本文是设计稿 [../2026-12-android-offline-sync.md](../2026-12-android-offline-sync.md)（**v5**，2026-12-28）的独立审核意见，不是新的设计稿。**
> 前五轮审核：[v1](#review-v1) · [v2](#review-v2) · [v3](#review-v3) · [v4](#review-v4) · [外部终审 v5](#review-v5)
> 审核不修改原设计稿，也不修改既有审核文件。

| 项 | 内容 |
|---|---|
| 审核对象 | `plans/2026-12-android-offline-sync.md`（设计稿 **v5**，733 行，基线 6f694f26） |
| 审核日期 | 2026-12-28 |
| 审核方式 | 通读 v5 全文；对 `plans/reviews/` 下已有的外部 `review-v5.md`（结论“通过、无新增问题”）做独立复核；**直接阅读后端 Go 源码核对 SQL 实际更新列、API 返回 VO 字段、时间单位与去重分支**；对跨表 changes / re-key / 补应用做端到端时序推演 |
| 总体结论 | **不予定稿，需 v6 小修协议核心 4 处（B1–B4）+ 3 处细节（M1–M3）后再进开发。** v5 对 W1–W3 的文字落实无误；外部 `review-v5.md` 的文本核对属实，但其“无新增问题、五个窗口全部闭环”结论下得太早——它漏查了后端删除语句不 bump `updated_unix_time`、创建返回体不含第二腿 ID/`TagIndexId`，也未推演第二腿/子表行在 changes 与 re-key 间的交互。好消息是：B1–B4 在 P1 数据量级下都有很简单的确定性修法（尤其“快照逐表 diff 替代时间戳游标扫描”可一并消掉多处隐患） |

---

## 0. 问题总览

| # | 问题 | 严重度 | 影响 | 详见 |
|---|---|---|---|---|
| B1 | 后端**所有软删除都不更新 `updated_unix_time`**，`UpdatedUnixTime > watermark` 扫描抓不到任何墓碑；秒级严格 `>` 水位线还会漏同秒写入 | **高（阻塞）** | 网页删账手机永不删；账户余额 bump 与本地流水不一致触发常驻告警；同秒编辑永久丢失 | §1.1 |
| B2 | ack 承诺的 `relatedServerId`、`serverTagIndexIds` **不在创建接口返回体中**，回放流程缺读回步骤；裸 `serverTagIndexIds` 数组无法可靠映射本地标签索引行 | **高（阻塞）** | daemon 拿不到 ack 必填字段；`TagIndexId` 错配/孤儿行 | §1.2 |
| B3 | 跳过/延迟规则只按单交易 `local_id`/`record_id` 描述，**未覆盖转账第二腿、`transaction_tag_index`、`transaction_notes` 行**；re-key 用 `UPDATE` 改主键会撞上已 upsert 的服务端行 | **高（阻塞）** | re-key 撞 PK 整体回滚、outbox 永久卡死；或第二腿/标签行重复残留 | §1.3 |
| B4 | 补应用排在当轮 changes 正常 upsert **之后**并按旧 `batch_key` 重拉，会把刚同步的新编辑**覆盖回旧版本**；`deferred_replay` 主键允许同 `record_id` 多批次残留 | **高** | 网页版后续编辑在手机端被旧版覆盖且游标已过、永久丢更新 | §1.4 |
| M1 | §9.2.1 超时查证窗口基准未指定（易误用 `submitted_at`，实际由 `req.Time` 秒决定）；`req.Time` 单位是 **Unix 秒**需写明；同秒同金额同备注多笔可能误配 | 中 | 崩溃恢复查错时间窗 → 误判未落库 → 重放重复 | §2.1 |
| M2 | “ack 丢失补发”依赖 daemon 再见 outbox 重传，但 daemon 已删 outbox、手机 `pushed` 状态不再重传，逻辑自相矛盾 | 中 | ack 对象异常缺失时手机 `pushed` 行永久卡死 | §2.2 |
| M3 | bootstrap 快照未内嵌对应的 changes 游标/watermark，“拉快照后记录当前游标”会丢中间增量 | 中 | 首次建库/灾难重建漏掉窗口期内的网页端变更 | §2.3 |

---

## 1. 阻塞项核实与场景推演（B1–B4）

### 1.1 B1（高）：`UpdatedUnixTime > watermark` 扫描抓不到软删墓碑，且秒级游标漏同秒更新

#### 源码证据（逐行核实）

后端几乎所有软删/子表删除 SQL 都只更新 `deleted, deleted_unix_time` 两列，**不碰 `updated_unix_time`**：

| 操作 | 代码位置 | 实际 `.Cols(...)` |
|---|---|---|
| 删除交易（主腿/第二腿） | `pkg/services/transactions.go:1995,2004` | `"deleted", "deleted_unix_time"` |
| 删除交易连带标签索引/图片/备注 | `pkg/services/transactions.go:2014,2021,2028` | 同上 |
| 编辑移除标签 / 移除图片 | `pkg/services/transactions.go:1191,1233` | 同上（且 `transaction_tag_index` 仅改时间时 `:1218` 也不更新 `updated_unix_time`） |
| 转账改为非转账，软删旧第二腿 | `pkg/services/transactions.go:1127` | 同上 |
| 账户侧批量软删流水 | `pkg/services/accounts.go:584,776,865` | 同上 |
| 删除分类 / 删除标签 / 删除标签组 / 删除模板 | `transaction_categories.go:406,440`、`transaction_tags.go:421,455`、`transaction_tag_groups.go:176,210`、`transaction_templates.go:251,277` | 同上 |

同时：
- `DeletedUnixTime` 字段**没有 xorm 索引**（如 `pkg/models/transaction.go:148`）。
- `UpdatedUnixTime` 由 `time.Now().Unix()` 写入，粒度为**整数秒**（`pkg/services/transactions.go:608`）。严格 `UpdatedUnixTime > watermark` 在“快照读取 → 推进 watermark”之间存在同秒盲区：watermark 推到 `100` 后，快照之后提交的 `UpdatedUnixTime = 100` 的更新永远不会再被 `> 100` 捞到。
- 反过来，删除交易时账户余额会扣减且 `account.updated_unix_time` **会** bump（`transactions.go:2037` 等，附录 A 第 727 行已正确引用此点，但漏了交易行本身 `updated_unix_time` 不变）。

#### 后果

§9.3 写的“网页版删除（软删）→ 快照扫描捕获墓碑 → changes → 手机软删”**在当前代码下不成立**。真实链路会变成：

1. 用户在网页版删一笔 ¥100 支出；
2. daemon 快照扫描：`transaction` 行 `updated_unix_time` 没变 → 不进 changes；`account` 行余额变了 → 账户行进 changes；
3. 手机应用账户行，按 §7.4 对比“本地 Σ全部流水（仍含这笔 ¥100）≠ 服务端 balance” → **以服务端余额显示 + 记告警**；
4. 结果：手机列表里这笔账永远还在，本地重算余额永久失真，告警一直挂着，只能等下次全量 bootstrap。

#### 修复建议（P1 强烈推荐：快照逐表 diff，彻底替代时间戳扫描）

daemon 每轮本来就要用 Backup API 生成全量快照（实测库仅约 2.7MB、7000 笔流水）。在 Go 内存里把本轮快照与上一轮快照按各表主键逐行比对（比对行内容哈希即可，7000 行毫秒级完成）：

- **变更行**（新增或任意列变化，包括 `Deleted` 变 true、`UpdatedUnixTime` 没动的 `tag_index` 时间变化）→ 写入本轮 changes 批次；
- **消失行**（若上游未来出现硬删）→ 写入硬删墓碑信封；
- watermark 只作为内部状态展示，不再承担正确性职责，天然消灭秒级同秒漏扫。

这样 B1 的两个根因一次清零，也让 B3 的打标更容易（见下）。

---

### 1.2 B2（高）：`relatedServerId` 与 `serverTagIndexIds` 不在 POST 返回体里；裸 ID 数组映射不可靠

#### 源码证据

1. **一次 API 创建转账生成两条腿**：`pkg/services/transactions.go:581-602` 生成 2 个 UUID（`[0]` 主腿 ID，`[1]` 赋给主腿 `RelatedId`），`doCreateTransaction` 通过 `GetRelatedTransferTransaction`（`:2215-2252`）构造第二腿并落库。
2. **但返回 VO 只含主腿，且不含第二腿 `relatedId` 和 `TagIndexId`**：`pkg/models/transaction.go:683-699` 的 `ToTransactionInfoResponse` 只返回：
   - `Id`（主腿 ID）、`TimeSequenceId`（主腿 `transaction_time`）、`Time`（`transaction_time / 1000`，单位秒，`:685,688`）、`SourceAccountId/DestinationAccountId/SourceAmount/DestinationAmount`（从 `RelatedAccountId/RelatedAccountAmount` 映射，`:663-672`）、`TagIds`；
   - **没有**第二腿 `relatedId`、**没有** `relatedServerTransactionTime` 独立字段（只能靠主腿 +1 推，但仍需读回确认）、**没有** `TagIndexId` 列表、**没有** `Notes`。
3. **去重命中返回体更少**：`pkg/api/transactions.go:1402` 同样只调 `ToTransactionInfoResponse(tagIds, ...)`，且 `tagIds` 取自本次请求的 `transactionCreateReq.TagIds`（`:1294`），不像正常创建分支 `:1431` 那样补 `transactionResp.Notes`（`:1402-1415` 全程未设 `Notes`）。
4. **标签索引只建在主腿上**：`CreateTransaction` 只为 `transaction.TransactionId`（主腿）生成 `transactionTagIndexes`（`pkg/services/transactions.go:610-621`），第二腿没有标签索引行。这与 §7.5“`TransactionTime` = 主腿时间”一致，但意味着 ack/re-key 里标签索引全部挂在主腿 ID 下，不要给第二腿生成/补应用标签索引。

#### 对协议的影响与修法

- §8.3 现在写的是 `POST API 回放 → 写账本（+服务端时间/tagIndexIds）→ PUT ack`，中间**少了“从服务端读回完整结果”这一步**。实现者只看 POST 响应根本填不出 `relatedServerId` 和 `serverTagIndexIds`，`serverTransactionTime` 若误取 JSON 的 `time`（秒）而不是 `timeSequenceId`（`transaction_time`）还会把本地时间改小 1000 倍。
- **修法**：
  1. daemon 按批回放：整批 POST 完成后**统一做一次 Backup 快照读回**（不要每笔各做一次快照），从快照用主腿 `Id` 查到主腿行拿 `RelatedId`（即第二腿 `serverId`）与两腿 `transaction_time`，并查出主腿下全部 `transaction_tag_index` **完整行**；写入回放账本。
  2. ack 里 `serverTransactionTime` 明确取快照主腿 `transaction_time`（或 POST 响应 `timeSequenceId`）；`serverTagIndexIds` 升级为 `serverTagIndexes: [{ tagIndexId, tagId, transactionId, transactionTime }]`（带 `tagId`，不靠数组下标猜对应关系）。
  3. 手机 re-key 时**不要逐行 `UPDATE` 本地 `tag_index` 的 `TagIndexId`**：在同一事务内先 `DELETE` 该交易（按旧临时 `TransactionId`）的本地 `transaction_tag_index` 行，再插入 ack 带回的服务端完整行（或删除本地临时行后由紧随的补应用/changes 完整行 upsert 写入）。`transaction_notes` 主键是 `TransactionId`（`pkg/models/transaction_notes.go:9`），直接随交易 re-key 改 `TransactionId` 即可，无 `TagIndexId` 问题。

---

### 1.3 B3（高）：跳过规则未覆盖第二腿与子表行；re-key 主键 UPDATE 撞已 upsert 行

#### 场景推演

回放一笔带标签的离线转账，服务端实际产生：
- `transaction` 2 行（主腿 `Y1`、第二腿 `Y2`）；
- `transaction_tag_index` k 行（`TagIndexId` 是服务端全新正数 ID，`TransactionId = Y1`）；
- `transaction_notes` 1 行（若有备注，`TransactionId = Y1`）；
- `account` 2 行 `updated_unix_time` bump。

这些行在同一批 changes 信封里是**独立的行记录**。v5 只规定了“记录带 `origin:"replay"` 且其 `local_id` 在 outbox 未 acked → 跳过”，但：

1. **第二腿关联键歧义**：`outbox` 表（§7.2）只有单列 `local_id`（主腿临时 ID `X1`），没有 `related_local_id` 列。若 daemon 给第二腿信封标的 `local_id` 是第二腿自己的本地临时 ID `X2`，手机按 `outbox.local_id` 查 `X2` 查不到 → **Y2 不满足条件①被直接 upsert**。即使 daemon 统一标 `X1`，这一点目前全文没有写死。
2. **子表行（`tag_index` / `notes`）根本没被跳过规则覆盖**：它们不是“交易记录”，信封若不显式打标，`tag_index` 行会带着服务端 PK 和 `TransactionId = Y1` 直接插进手机库，而本地旧行还是 `TransactionId = X1` + 本地临时 `TagIndexId`。
3. **re-key 撞主键**：等 ack 到了执行 §7.3 的“交易主键、`TagIndexId` 一并替换”（`UPDATE` 主键）：
   - `transaction.TransactionId` 是 PK（`pkg/models/transaction.go:128`），若 `Y2` 已在库里，`UPDATE ... SET TransactionId=Y2 WHERE TransactionId=X2` → **`SQLITE_CONSTRAINT_PRIMARYKEY`**；
   - `transaction_tag_index.TagIndexId` 也是 PK（`transaction_tag_index.go:5`），若服务端 tag_index 行已 upsert 进来，本地行再改 `TagIndexId` 过去 → **同样撞 PK**；
   - 而 §8.3 要求“原子 re-key” → 整个事务回滚，outbox 不能标 acked → 下轮重试还是撞 → **永久卡死**。

#### 修复建议（信封统一关联到 outbox 主键 `seq`，规则与表解耦）

- changes 行信封统一加：
  `table`、`recordId`、`origin?: "replay"`、`replayRef?: "<deviceId>:<seq>"`（直接用 outbox 主键 seq，不再用 `local_id` 做匹配键）、`data`。
- daemon 对一次回放产生的**所有交易侧行**（主腿、第二腿、全部 `tag_index`、`notes`）都打同一个 `replayRef = <deviceId>:<seq>` 和 `origin:"replay"`（用账本里记录的该 seq 产生的全部行 ID 集合来打标，快照 diff 时按 `recordId` 集合打标即可）。`account` 行不打 replay 标，正常 upsert。
- 手机端跳过条件 ① 改为：`origin == "replay"` 且其 `replayRef` 对应的 `outbox.seq` **未 acked 或未完成 re-key**（对信封里的**任何表**的行统一生效）。这样一次性把第二腿和所有子表行都纳入延迟集合，re-key 时库里绝不存在目标 server PK 的行，PK 冲突从根上消失。
- 条件②相应改为：`recordId`（或 `(table, recordId)`）在 `deferred_replay` 中且对应 `outbox` 尚未完成 re-key。

---

### 1.4 B4（高）：补应用顺序会把新编辑覆盖回旧版本（版本回退）

#### 场景推演

按 v5 §8.3 的字面顺序（先 acks → 应用 changes 批次 upsert → 最后“re-key 完成后按 `deferred_replay` 的 `batch_key` 重新 GET 并 upsert”）：

```
周期1: changes 批次 N 含 Y v1（带 replay 标记）先到，ack 未到
       → 跳过，deferred_replay 写入 (batch_key=N, record_id=Y)，last_changes_key 推进到 N
周期2: ① 拉 acks → 应用 ack → re-key X→Y 完成（deferred_replay 旧行尚未清理）
       ② 拉 changes 批次 M（含网页版对 Y 的在线编辑 Y v2，无 replay 标记）
          → 条件①不满足（outbox 已 acked），条件②不满足（已完成 re-key）
          → Y v2 被正常 upsert 覆盖本地
       ③ 执行末尾“补应用 deferred_replay（按 batch_key=N 重新 GET 并 upsert）”
          → 拉取批次 N 里的 Y v1 → 覆盖掉刚写入的 Y v2！
结果  : 手机端 Y 永久停留在 v1；游标 last_changes_key 已在批次 M 之后，v2 再也不会被拉取。
```

同样的问题也会发生在 `deferred_replay` 表结构上：主键是 `(batch_key, record_id)`（§7.2），并不保证一个 `record_id` 只有一行；若条件②的“指向最新批次”用 `INSERT OR REPLACE` 而不是先删旧 key，旧 `batch_key` 的行会残留，未来补应用时把旧版数据再刷回来。

#### 修复建议

1. **同一事务原子完成 ack + re-key + deferred 标记清理**，消除 v5 条件②括号里“ack 已应用但 re-key 失败”这一本不该存在的持久中间态（re-key 与 `outbox.status='acked'` 在同一个 SQLite 事务提交，失败就整体回滚下轮重来）。
2. **任何一次对 `(table, recordId)` 的正常 upsert 成功时，同事务删除该记录对应的 `deferred_replay` 行**；或更稳妥地：把“deferred 补应用”与“当轮 changes 新数据”先**合并到一个 map（按 `(table, recordId)` 去重，保留 `batch_key` 最新的一份数据）**，然后在一个事务里统一 upsert + 清空已覆盖的 deferred 行 + 重算余额 + 推进 `last_changes_key`。绝不允许旧 `batch_key` 的数据在新 `batch_key` upsert 之后再落库。
3. `deferred_replay` 主键改为 `(table, record_id)`（每行至多一条），更新 `batch_key` 用 UPSERT 覆盖单行；补应用后按 `(table, record_id)` 精确删除。

---

## 2. 中严重度问题（M1–M3）

### 2.1 M1：`in_flight` 超时查证窗口基准与 `payload.time` 单位

- **窗口基准必须是 `payload.time`（请求时间），不是 `submitted_at`**。源码：`createNewTransactionModel` 设 `TransactionTime = GetMinTransactionTimeFromUnixTime(req.Time)`（`pkg/api/transactions.go:3517`），`GetMinTransactionTimeFromUnixTime` 即 `unixTime * 1000`（`pkg/utils/datetimes.go:520-521`），`:605` 只是再归一到 `秒×1000`。所以离线 3 天前的账今天回放，落库在 **3 天前那一秒**。而 §9.2.1 `in_flight` 字段只列了 `submitted_at`，正文又没写清“哪个秒”，实现者极易拿 `submitted_at` 去查 `秒×1000~+999` → 查不到 → 重放重复。
  - 修法：明确写“时间窗 = `floor(payload.time / 1)` 秒（即请求 `time` 对应 Unix 秒的 `s×1000 ~ s×1000+999`）”，并在 `in_flight` 里显式冗余存 `req_time_sec`（整数秒）避免解析 payload。
- **`payload.time` 单位写死为 Unix 秒**：因 `api/transactions.go:3517` 会乘 1000，`outbox.payload.time` 必须存 `floor(local_transaction_time / 1000)`。若误把本地毫秒级 `transaction_time`（约 1.76×10¹⁵）塞进 `payload.time`，服务端会再乘 1000 得到 1.76×10¹⁸（约公元 5500 万年），且可能溢出/触发校验错误。§7.5 只说“服务端归一为秒×1000”引了 `transactions.go:605`，建议同时引用 `pkg/api/transactions.go:3517` 标明 `req.time` 入参单位是秒。
- **同秒多笔同特征交易的归属歧义**：同秒离线记了两笔相同账户、相同金额、相同备注（甚至备注为空）的交易，崩溃恢复时一个时间窗查出 2 行匹配。修法：候选集先**剔除账本中已绑定给其他 seq 的 serverId**，再要求“待恢复条目数与未认领候选数一一对应且特征唯一可配对”才自动补账本；只要出现多对多无法唯一配对，整组标 failed 交人工（§9.2.1 已有“判不准转人工”兜底，把这条判据写明即可）。

### 2.2 M2：ack 补发链条逻辑断环

- §8.3 流程：手机推 `pending` → 状态变 `pushed`；daemon 回放后 `PUT acks` → `DELETE outbox`。
- 同节“ack 丢失兜底”却写：“下次 daemon 见 outbox 重传时查账本命中，直接补发 ack”。但 outbox 对象已被 daemon 删掉、手机 `pushed` 行也不会再 PUT，**“outbox 重传”不会发生**。
- 正常流程 acks 会保留到 `confirm/` 才删，所以该兜底只在 acks 对象在桶里异常丢失/损坏时暴露；一旦发生，手机行永远停在 `pushed`。
- **修法**：回放账本里直接持久化完整 ack 响应体和 `confirmed` 布尔位；daemon 每轮对 `confirmed = false` 的账本项检查 `acks/<dev>/<seq>.json` 是否仍在（本轮 LIST acks 结果即可判断，零额外请求），不在则用账本里存的响应体重新 PUT。收到 `confirm/` 后将 `confirmed` 置 true。不依赖 outbox 对象或重传。

### 2.3 M3：bootstrap 游标未绑定快照水位

- §8.4 手机“拉快照建库 → 记录游标”，§7.2 游标是 `last_changes_key`。若手机记的是拉取时刻 LIST 到的最新 changes key，而快照备份时刻早于该 key，则快照之后、最新 changes key 之前的变更会被直接跳过。
- **修法**：daemon 生成 bootstrap 快照时，把**该快照数据对应的 changes 游标/watermark（或内嵌一个 `snapshotSeq` / `lastChangesKey`）写进快照 JSON 信封内**；手机建库后 `last_changes_key` 只从快照信封里读取，绝不取当前最新 LIST key。若采用 B1 的快照 diff 方案，则每个快照文件天然对应一个递增快照序号，手机记录“已应用到的快照序号/changes key”即可无缝衔接增量批次。

---

## 3. 对既有外部 `review-v5.md` 的复核结论

| 外部 `review-v5.md` 断言 | 本次复核 |
|---|---|
| W1–W3 已按 v4 审核落实 | ✅ 属实（行号与正文一致） |
| `deferred_replay.batch_key` 更新为最新批次、条件②用“尚未完成 re-key”是合理改进 | 方向合理，但未发现 `batch_key` 旧行回盖新版的顺序 bug（B4）与中间态本可通过单事务消除（B3） |
| “通过，建议定稿，无新增问题；重复记账的五个窗口全部闭环” | ❌ **不成立**。未核对软删 SQL 列（漏 B1）、未核对 `ToTransactionInfoResponse` 字段（漏 B2）、未把第二腿与子表行纳入 changes/re-key 交互推演（漏 B3/B4） |
| 剩余不确定性已全属实测范畴，继续纸面推演收益递减 | 部分同意：七牛签名/锁行为/去重开关属实测项；但 B1–B4 是**代码可证的设计缺陷**，不需要等真机 spike 就能确认，应先修进 v6 再定稿，避免带着错误协议进开发 |

---

## 4. 建议的 v6 最小改动清单（供修订方案时对照）

| 章节 | 改动 |
|---|---|
| §8.3 changes 生成、§9.3 墓碑、D8/§9.2 | 用“Backup 快照与上一轮快照逐表按主键 diff（含 `Deleted` 变化与内容哈希变化）”替代 `UpdatedUnixTime > watermark` 扫描；删除“网页软删会自然被 watermark 捕获”的未核实假设 |
| §8.2 changes 信封、§8.3 跳过规则、D11 | 信封改为 `{table, recordId, origin?, replayRef?: "<dev>:<seq>", data}`；条件①对 `replayRef` 关联的所有表的行生效（含第二腿、tag_index、notes）；条件②匹配 `(table, recordId)` |
| §7.3 re-key、§8.3 ack 载荷与流程、D13 | ack 改为带 `relatedServerId`、`serverTagIndexes[{tagIndexId,tagId,transactionId,transactionTime}]`；daemon 流程补“整批 POST 后统一做一次快照读回再写账本/发 ack”；re-key 改为“同事务删除本地临时 tag_index 行 + 插入服务端完整行 + 改交易/notes 主键与时间 + outbox 置 acked + 清理 deferred”单事务 |
| §7.2 `deferred_replay`、§8.3 补应用 | 主键改 `(table, record_id)`；补应用与当轮 changes 按 `(table, recordId)` 合并去重取最新 `batch_key` 后统一 upsert；正常 upsert 命中即删 deferred 行 |
| §9.2.1、§7.5 / §7.2 `payload` | 写明 `payload.time` 为 Unix 秒（`local_transaction_time / 1000`）；`in_flight` 增存 `req_time_sec`，窗口按 `req_time_sec` 而非 `submitted_at`；补多候选不可唯一配对时整组转人工 |
| §8.3 ack 补发 | daemon 账本存完整 ack 响应体 + `confirmed` 标志；未 confirm 且桶内 ack 对象缺失时直接从账本补发，不依赖 outbox 重传 |
| §8.4 bootstrap | 快照信封内嵌对应的 changes 游标/watermark，手机 `last_changes_key` 从快照内读取；灾难重建前保留未回放 outbox |
| §5 / §14 验收 | 新增 4 条：① 网页版删除交易/移除标签 → 手机同步软删且余额重算一致；② 带标签离线转账 changes 先于 ack 到达 → 第二腿与子表行不提前落库、re-key 不撞 PK；③ B4 回归：deferred 期间到达含新编辑的批次 M，手机最终为 v2 而非 v1；④ `in_flight` 跨天回放超时恢复按 `req_time_sec` 命中 |
| 附录 A | 补软删不更新 `updated_unix_time` 的证据行、`ToTransactionInfoResponse` 无 `relatedId`/`TagIndexId`（`pkg/models/transaction.go:683-699`）、`req.Time` 秒转毫秒（`pkg/api/transactions.go:3517`）、去重返回体缺 `Notes`（`pkg/api/transactions.go:1402` vs `:1431`） |

修完上述 B1–B4 与 M1–M3（预计改动集中在 §7.2/§7.3/§8.2–8.4/§9.2–9.3，约 60–90 行文字，不需要推翻整体架构），即可定稿进入 §17 任务 1（备份）与任务 2（spike）。

---

## 附录：本轮审核证据说明

- 本轮所有代码断言均直接读取当前仓库 `6f694f26` 工作区源码核实，未修改任何代码、配置或设计稿。
- 重点阅读文件与行号：
  - `pkg/services/transactions.go:581-622`（一次创建两腿/标签索引只挂主腿）、`:605-608`（时间归一/秒级时间戳）、`:610-621`（tagIndexId 生成）、`:885-905`（Modify `updateCols` 含 `updated_unix_time`）、`:1080-1233`（编辑/子表软删列）、`:1941-2040`（DeleteTransaction 软删列与账户时间 bump）、`:2110-2174`、`:2215-2252`（第二腿构造）、`:2737-2864`（MODIFY_BALANCE 约束与顺延/第二腿时间）；
  - `pkg/services/accounts.go:584,673-735,776,865`，`transaction_categories.go:362-440`，`transaction_tags.go:378-455`，`transaction_templates.go:251,277`，`transaction_tag_groups.go:176,210`（软删均不含 `updated_unix_time`）；
  - `pkg/api/transactions.go:1280-1444`（`tagIds` 来源、去重返回体与 `Notes` 差异）、`:3500-3537`（`req.Time * 1000`）；
  - `pkg/models/transaction.go:126-149,165-181,683-699`（PK/索引/请求体/返回 VO）、`:240-263`（`max_time`/`min_time`）、`transaction_tag_index.go:4-14`、`transaction_notes.go:7-13`；
  - `pkg/utils/datetimes.go:519-532`（毫秒时间换算函数）。
- 逻辑推演：B3 跨表行 re-key 撞 PK、B4 旧批次补应用覆盖新编辑、M1 跨天回放窗口错配、M2 补发断环、M3 bootstrap 游标错配。


---

<a id="review-v7"></a>

# 技术方案审核意见（v7）：ezBookkeeping 安卓离线记账 + 七牛云同步

> **档案来源**：原文件 `plans/reviews/2026-12-android-offline-sync-review-v7.md`（已并入本总档案）  
> **对应审核轮次**：第 7 轮（v7 审核） ｜ **被审对象**：设计稿 v6  
> **当前处理状态**：V7-1 deferred 提前删、V7-2 指纹先落库、V7-3 batchSeq，促成设计 v7

> **本文是设计稿 [../2026-12-android-offline-sync.md](../2026-12-android-offline-sync.md)（**v6**，2026-12-28）的复核意见，不是新的设计稿。**
> 前序审核：[v1](#review-v1) · [v2](#review-v2) · [v3](#review-v3) · [v4](#review-v4) · [外部 v5](#review-v5) · [v6](#review-v6)
> 审核不修改原设计稿，也不修改既有审核文件。

| 项 | 内容 |
|---|---|
| 审核对象 | `plans/2026-12-android-offline-sync.md`（设计稿 **v6**，795 行，基线 6f694f26） |
| 审核日期 | 2026-12-28 |
| 审核方式 | 逐条核对 review-v6 的 B1–B4、M1–M3 在 v6 正文/决策表/流程/验收/附录中的落实；抽查新增代码证据；对 v6 新引入的“快照 diff + `replayRef` + 单事务 re-key + 合并补应用”组合流程做正常时序与乱序时序推演 |
| 总体结论 | **非常接近定稿：review-v6 的 7 条意见主体全部正确落实**（快照 diff、整批快照读回 + `serverTagIndexes` 完整行、`replayRef` 跨表覆盖、`deferred_replay` 主键收窄、`req_time_sec`、账本驱动 ack 补发、bootstrap 内嵌游标均到位）。但 v6 把 re-key 与 deferred 清理合并成单事务后，**新引入 1 个逻辑衔接漏洞（V7-1）**：re-key 第⑤步删掉了尚未补应用的 deferred 行，导致“changes 先于 ack 到达”的乱序路径下，交易主腿/第二腿/notes 的服务端完整行永远补不回来。另建议写死 2 条实现级顺序/比较规则（V7-2 快照指纹先 PUT 后落库；V7-3 `batchSeq` 数值比较）。**修掉 V7-1 并补写 V7-2/V7-3（共约 15–20 行文字）即可定稿，进入任务 1/2，无需再动架构。** |

---

## 1. review-v6 意见落实核对（逐条）

| review-v6 意见 | v6 落实位置 | 核对结论 |
|---|---|---|
| **B1** 快照逐表 diff 替代时间戳扫描 | D8（153 行）、§1.1（108 行）、§8.2/§8.3（469, 486–487, 501 行）、§9.1–9.3（552, 559, 573–574, 591 行）、§8.6（543 行）、§14、§15、§16 第 11 项、附录 A（787–789 行） | ✅ 落实到位。新增证据“软删全仓 0 例外”本轮复核属实：`accounts.go:757` 账户自身软删（`"balance","deleted","deleted_unix_time"`）同样不 bump `updated_unix_time`；`pkg/services/` 无 `sess.Delete` 硬删调用 |
| **B2** 整批 POST 后统一快照读回；ack 带 `relatedServerId` 与完整 `serverTagIndexes` | D14（159 行）、§7.3 第 3 条（424 行）、§8.2/§8.3（467, 481, 509 行）、§1.1（109–110 行）、§17 任务 10 | ✅ 落实到位。明确 `serverTagIndexes[{tagIndexId,tagId,transactionId,transactionTime}]`、`serverTransactionTime` 取快照 `transaction_time` 或 `timeSequenceId` 而非 `time`（秒） |
| **B3** `replayRef` 跨表打标 + 单事务 re-key 消除撞 PK | D11/D13（156, 158 行）、§7.2 `outbox.related_local_id`（383 行）、§7.3 第 4 条（425 行）、§8.2/§8.3（470–472, 488–492, 505–507 行）、§10/§15/§17 | ⚠️ **打标与 re-key 冲突处理正确落实**（第二腿/`tag_index`/`notes` 统一用 `replayRef` 延迟；先删本地临时 `tag_index` 再插服务端完整行避免 PK 冲突）；**但 re-key 第⑤步删 deferred 与第 7 步补应用冲突，见 V7-1** |
| **B4** deferred 合并去重取最新 `batch_key`；主键 `(table_name, record_id)` | D13（158 行）、§7.2（403–410 行）、§7.3 第 7 条（428 行）、§8.3（490, 494, 506, 508 行）、§10/§14/§15 | ⚠️ 表结构与合并去重原则正确落实；但受 V7-1 影响（deferred 行在 re-key 已被删，轮不到第 7 步合并）；另需规定 `batch_key` 新旧比较方式，见 V7-3 |
| **M1** `req_time_sec` 窗口基准、Unix 秒单位、多候选整组转人工 | §7.2（384–385 行）、§7.5（447 行）、§9.2.1（580, 584–585 行） | ✅ 落实到位（`outbox` 与 `in_flight` 均存 `req_time_sec`，窗口 `req_time_sec×1000 ~ +999` 明确，候选剔除已认领 serverId 与整组转人工判据清晰） |
| **M2** 账本驱动 ack 补发（`ack_body` + `confirmed`） | D15（160 行）、§7.3 幂等段（430 行）、§8.3（503 行）、§10（607 行） | ✅ 落实到位，不再依赖 outbox 重传 |
| **M3** bootstrap 内嵌 `lastChangesKey`；重建保留未回放 outbox | D16（161 行）、§8.4（515–517 行）、§10（616 行） | ✅ 落实到位；小补充：灾难重建恢复 outbox 时需连同原 `device_id` 与原 `seq` 一起保留（见 §4 小项） |

---

## 2. 需要修订的问题（V7-1 ~ V7-3）

### 2.1 V7-1（中-高）：re-key ⑤ 删光了尚未补应用的 deferred 行，乱序路径下服务端完整行永久缺失

**文本冲突位置**（同一文件内部自相矛盾）：

- D13（158 行）/ §7.3 第 4 步⑤（425 行）/ §8.3 流程（483 行）规定：单事务 re-key 的最后一步是 **“清理该 `replay_ref` 的 `deferred_replay` 行”**；
- 但 §7.3 第 7 步（428 行）、§8.3（494, 508 行）与 §10（610 行）又规定：**“把 `deferred_replay` 中的记录与本轮新批次合并去重、保留最新 `batch_key`，再统一 upsert”**，用于补齐服务端侧字段（`CreatedUnixTime`/`UpdatedUnixTime`/`CreatedIp`/`ScheduledCreated` 等）。

而 `deferred_replay` 表（§7.2，403–410 行）**只存 `(table_name, record_id, batch_key, replay_ref, created_at)`，不存行 `data` 内容**。完整行数据必须事后按 `batch_key` 去七牛 GET 对应 changes 对象才能拿到。

#### 触发场景（乱序路径，正是 `deferred_replay` 存在的意义）

```
周期1: 手机收到 changes 批次 N（含回放产生的主腿 Y1、第二腿 Y2、tag_index、notes 服务端完整行，
       均带 origin:"replay" + replayRef）→ ack 尚未拉到 → 全部按条件①跳过
       → deferred_replay 写入 (transaction, Y1, batch_key=N)、(transaction, Y2, N)、(transaction_notes, Y1, N)、(tag_index, …, N)
       → last_changes_key 推进到 N（批次 N 已被消费）
周期2: ① 手机先拉 acks → 执行单事务 re-key：
         - 本地临时 X1 行 UPDATE 主键为 Y1，只更新了 transaction_time（§7.3 ④）；
         - 第二腿 X2 同理改为 Y2；
         - tag_index 走“删本地临时行 + 插 ack 的 serverTagIndexes”（①②，已拿到服务端行）；
         - notes 只 UPDATE 了 TransactionId（③）；
         - ⑤ 按 replay_ref 把上面所有 deferred_replay 行全部删除！
       ② 手机再应用 changes：合并补应用遍历 deferred_replay → 该 replay_ref 的行已全被删掉，无事可做；
         而批次 N 的 key ≤ last_changes_key，不会再被拉取；
         未来 daemon 快照 diff 只在服务端行“再次变化”时才发新批次，Y1/Y2/notes 若无人再编辑就再也不会出现。
结果  : 本地 Y1/Y2 的 CreatedUnixTime / UpdatedUnixTime 停留在手机离线时刻，CreatedIp 为 ""（服务端为 daemon 的 ClientIP）；
        §14“逐表 diff 为零”永久不成立。而正常顺序（ack 先到、批次 N 未跳过）反而没这个问题——恰好只在乱序补偿路径出错。
```

#### 修法（二选一写进 §7.3 第 4/7 条、D13、§8.3）

- **方案甲（最小改动，推荐）**：
  - re-key ⑤ 改为：**只清理本次 re-key 已用服务端完整数据覆盖的 deferred 行（即 `transaction_tag_index` 行）**；
  - `transaction`（两腿）与 `transaction_notes` 对应的 deferred 行**保留在 `deferred_replay` 中**，交给紧随的 changes 阶段合并补应用：按各行 `batch_key`（或合并后选中的最新 `batch_key`）GET 批次信封，取出对应 `data` 完整行 upsert 成功后，**在同一事务里删除这些 deferred 行**。
  - 同时补一句：补应用遍历的是**当前 `deferred_replay` 中全部剩余行**，不要求它们满足条件②（条件②只管“收到新批次行时要不要跳过”，不管“补应用时要不要处理”）。否则 re-key 已完成时，若剩余 deferred 行因条件②不满足而未进合并集合，又会卡住。
- **方案乙（更彻底，少一次旧对象 GET）**：
  - ack 载荷直接带上快照读回的主腿/第二腿 `transaction` 完整行与 `notes` 完整行（D14 读快照时本来就能一起查出）；
  - re-key 单事务内：删除本地临时 X1/X2 对应行 → upsert 两腿服务端完整行 → 删临时 tag_index 插服务端行 → 改/插 notes → `outbox` acked → 清理该 `replay_ref` 的全部 deferred 行。
  - 这样第⑤步删 deferred 是安全的（所有服务端字段已在 re-key 内写全），后续 changes 拉到批次 N 再 upsert 也是相同值，拉到批次 M（更新）upsert 也是更新值。

---

### 2.2 V7-2（中）：daemon 侧“上一轮快照行指纹”的持久化必须先于手机可见，顺序写反会永久漏批

v6 新增了 state.db 里的**“上一轮快照的行指纹”**（§9.1 第 552 行、§9.2 第 573 行），diff 依赖它。文档没有规定这个指纹与 `PUT changes/<key>.json` 的提交先后顺序：

- **若实现者先更新 state.db 指纹再 PUT changes**：一旦 PUT 失败或进程在两者之间崩溃，下一轮拿新快照去 diff“已经被推进到本轮的上一轮快照”，这批差异**永远不会再生成 changes 对象**，手机端游标正常推进却永远收不到这批变更（包括软删墓碑）。这与之前 watermark 提前推进是同构的数据丢失。
- **正确顺序（at-least-once 投递 + 幂等消费）**：`diff(S_{n-1}, S_n)` → **先 PUT changes 到七牛成功** → **再更新 state.db 的上一轮快照指纹（及 `lastChangesKey` / 回放打标状态）**。
- 若 PUT 成功但更新 state.db 前崩溃：下一轮用旧指纹重新 diff 会把同一批变更**重发成一个新的 changes key**；因为手机端按 `(table, recordId)` 幂等 upsert、deferred 也是单行 UPSERT（§7.2 主键唯一），重发只会被幂等覆盖，**安全**（重发批次里的 replay 行仍应带 `replayRef`——只要账本里该 `replayRef` 对应 outbox 在重发时尚未确认/未完成，或由手机端按 `replayRef` 对应 outbox 状态判断即可；实际上手机端跳过条件①看的是手机本地 outbox 状态，重发带 `replayRef` 完全无害）。
- 建议把这段 3 行顺序规则写进 §9.2 的“v6 补充（审核 B1）”列表和 §8.3 daemon PUSH changes 流程末尾。

---

### 2.3 V7-3（低-中）：`batch_key` 新旧比较与“按 key 序应用”依赖字符串排序，需统一单调数值序号

v6 多处依赖 `batch_key` 或对象 key 判断“最新”与顺序：
- 手机“按 key 序应用新批次”（§8.3 第 489 行）；
- deferred 合并“保留 `batch_key` 最新的一份”（§7.3 第 7 条、§8.3 第 494/508 行）；
- key 格式为 `changes/<ts>-<seq>.json`（§8.2 第 469 行），未规定 `<ts>` 定长格式与 `<seq>` 零填充位数。

若 `<seq>` 是普通十进制字符串（如 `...-9.json` 与 `...-10.json` 字典序为 `10 < 9`），或者 `<ts>` 秒级时间戳下同一秒内生成两批，**字符串字典序不等于生成先后顺序**，会导致旧 `batch_key` 被判成“最新”重新引入版本回退（B4 换皮复发），或游标比较漏 key。

**修法**：行信封外层（批次信封）加单调递增整数 `batchSeq`（存 daemon state.db 持久化自增），changes key 用定长格式（如 `changes/<13位毫秒ts>-<8位零填充seq>.json`）；手机端推进 `last_changes_key`、比较 deferred 行的“最新”统一比较 `batchSeq`（或定长零填充后的 key 字典序）。`deferred_replay` 可加 `batch_seq INTEGER NOT NULL` 列与 `batch_key` 并存，合并时直接 `MAX(batch_seq)`，实现最直观。

---

## 3. 抽查确认无误的部分（供放心）

- `TagIndexId` 与第二腿处理：v6 正确写明标签索引/备注/图片只挂主腿（§1.1 第 110 行、附录 A 第 793 行），抽查 `pkg/services/transactions.go:610-621,2851-2878` 与 `:2229-2249` 属实。
- 去重命中分支差异：`api/transactions.go:1402` 不补 `Notes`、`:1431` 补 `Notes`（附录 A 第 791 行）属实。
- `req.Time` 换算：`api/transactions.go:3517` `GetMinTransactionTimeFromUnixTime(transactionCreateReq.Time)` 即 `×1000`（`utils/datetimes.go:520-521`），§7.5 第 447 行“误传毫秒会再乘 1000”的提醒准确。
- `deferred_replay` 主键 `(table_name, record_id)`（§7.2 第 409 行）与条件②更新 `batch_key` 的 UPSERT 写法（§8.3 第 506 行）消除了 v5 的多行残留隐患。
- 附录 A 新增的 8 条证据行（787–794 行）全部逐条核对无误。

---

## 4. 不阻塞定稿的小项（顺手改即可，可并入 §17 任务 3“必要时微调本稿”）

1. **灾难重建保留 outbox 时保留原 `device_id` 和 `seq`**（§8.4 第 517 行）：`replayRef` 格式是 `<deviceId>:<seq>`。若重建后换了新 `device_id` 或让 `outbox.seq` 重新从 1 自增，手机端 deferred 的 `replayRef` 就和桶里尚存的 `outbox/<旧dev>/<旧seq>.json` 以及 daemon 账本对不上了。建议明确“重建前导出未回放 outbox 行（含原 `device_id`、原 `seq`），重建后原样导回并先重推 outbox”。
2. **bootstrap 内嵌 `lastChangesKey` 的取值口径**（§8.4 第 515 行）：写明它等于“导出该快照 S_boot 时所依据的那一轮快照 diff 对应的最后一个 changes 批次序号/key（`batchSeq`）”，确保其后的增量能把 S_boot 无遗漏地追到最新（宁可因重叠而幂等重放几条，不能跳过）。
3. **硬删墓碑信封定义**（§9.2 第 573 行提到“行消失 → 硬删墓碑信封”，但 §8.2 信封只有 `data` 字段、无 `op`）：建议批次内行信封加一个 `op: "upsert" | "delete"`（默认 `upsert`）。P1 服务端全是软删用不到 `delete`，写一句避免将来实现者把空 `data` upsert 成空行。
4. **文字与配额小残留**：
   - §4.1 时序图（232 行）`D->>Q: 增量扫描生产库` → 改为“快照 diff 生成增量”；
   - §5 验收倒数第 4 条（273 行）“回放失败（如撞唯一索引）” → 改为“回放失败（如同秒写满 ErrTooMuchTransactionInOneSecond）”（§8.3/§10 已正确说明撞索引会自动顺延）；
   - §8.5 LIST 配额（535–539 行）：D15 新增 daemon 每轮 LIST `acks/` 检查补发（约 `288 × 30 ≈ 0.86 万次/月`），文档合计仍写约 3 万次/月；计入后约 **4 万次/月**，依然在 10 万次/月免费额度内，成本结论不变。

---

## 5. 定稿建议

1. 只需处理 **V7-1（二选一，推荐方案甲或乙写进 D13/§7.3/§8.3）**、**V7-2（指纹先 PUT 后落库）**、**V7-3（`batchSeq` 数值比较）** 三处，约 15–25 行改动；§4 的小项顺手带上即可，不必再为此单开一轮大改版。
2. 这三处都是文字级收口，改完即可把文档状态从“设计稿 v6/v7（未实施）”定为定稿，按 §17 顺序执行：**任务 1（手动备份 db 上七牛）→ 任务 2（spike：七牛签名/条件写、API 去重开关与返回体、Backup 锁行为）→ 任务 3 按 spike 实测微调 → 正式开发**。
3. 开工前仍记得 §16 列出的 4 个待拍板项：七牛桶名/区域/子账号密钥、P1 范围确认（离线只新增）、daemon 用 Go、文档是否提交公开 fork。

---

## 附录：本轮审核依据

- 通读 v6 全文（795 行），逐段比对 review-v6 §4 最小改动清单与 v6 变更记录 9 条。
- 代码复核：`pkg/services/accounts.go:757`（账户自身软删列）、`grep -rn 'sess\.Delete' pkg/services/`（0 命中）、`pkg/services/transactions.go:610-621,2229-2249,2851-2878`（子表只挂主腿）、`pkg/api/transactions.go:1402,1431,3517`、`pkg/utils/datetimes.go:520-521`、`pkg/models/transaction.go:683-699`。
- 时序推演：乱序路径下 `last_changes_key` 已越过批次 N + re-key ⑤ 删除 deferred → 补应用空转（V7-1）；state.db 快照指纹与 S3 PUT 崩溃窗口（V7-2）；`<seq>` 未零填充字符串字典序（V7-3）。
- 未修改任何代码、配置或设计稿。


---

<a id="review-v8"></a>

# 技术方案审核意见（v8 · 定稿复核）：ezBookkeeping 安卓离线记账 + 七牛云同步

> **档案来源**：原文件 `plans/reviews/2026-12-android-offline-sync-review-v8.md`（已并入本总档案）  
> **对应审核轮次**：第 8 轮（v8 定稿复核） ｜ **被审对象**：设计稿 v7  
> **当前处理状态**：复核通过 + §3 三条实现提示（后被 v9/v10 部分推翻），促成设计 v8

> **本文是设计稿 [../2026-12-android-offline-sync.md](../2026-12-android-offline-sync.md)（**v7**，2026-12-28，828 行）的复核意见，不是新的设计稿。**
> 前序审核：[v1](#review-v1) · [v2](#review-v2) · [v3](#review-v3) · [v4](#review-v4) · [外部 v5](#review-v5) · [v6](#review-v6) · [v7](#review-v7)
> 审核不修改原设计稿，也不修改既有审核文件。

| 项 | 内容 |
|---|---|
| 审核对象 | `plans/2026-12-android-offline-sync.md`（设计稿 **v7**，828 行，基线 6f694f26） |
| 审核日期 | 2026-12-28 |
| 审核方式 | 逐条核对 review-v7 的 V7-1～V7-3 与 §4 四项小改的落实；对所选“方案甲”（re-key 不删 deferred、补应用统一处理全部剩余 deferred 行）做正常/乱序/中途断网重试三种时序推演；用全量正则 `\.Delete\(` 复核全服务硬删分布 |
| 总体结论 | **通过，建议定稿。** V7-1（采用方案甲）、V7-2、V7-3 及 4 项小改全部正确落实；时序推演无已知重复、卡死、版本回退或服务端字段丢失路径。v7 对 review-v7 中一处代码检索不严谨的纠正**经核实成立**（见 §2）。仅剩 3 个非阻塞的 1–2 行实现提示（§3），可在开发时直接带上，**无需再单开一轮审核**。按 §17 顺序开工：任务 1（备份 db 上七牛）→ 任务 2（spike）→ 任务 3 按实测微调 → 开发。 |

---

## 1. review-v7 意见落实核对

| review-v7 意见 | v7 落实位置 | 结论 |
|---|---|---|
| **V7-1** re-key 不删 deferred，补应用统一处理剩余 deferred 行 | D13（172 行）、§7.3 第 4/7 步（441, 444 行）、§8.3（501, 513–514, 528 行）、§10（635, 642 行）、§14/§15/§17 任务 8 | ✅ 已按方案甲完整落实，且 §7.3 第 7 步与 §8.3 第 528 行明确写出“遍历全部剩余行、不受条件②约束、同事务删行” |
| **V7-2** 先 PUT changes 成功，再更新 state.db 指纹 | §8.3 流程（507 行）与要点（529 行）、§9.2（598 行）、§10（643 行）、§15（719 行）、§17 任务 10 | ✅ 顺序明确；崩溃重发与幂等消费闭环解释自洽 |
| **V7-3** `batchSeq` 数值比较 + 定长零填充 key | §7.2 `deferred_replay.batch_seq`（422 行）、§7.3 第 7 步（444 行）、§8.2（485–490 行）、§8.3（508, 519, 526, 530 行）、§9.1（575 行） | ✅ 落实 |
| **小项 1–4**（`op` 信封字段、灾难重建保留原 `device_id`/`seq`、bootstrap `lastChangesKey` 口径、文字与 LIST 配额修正） | §8.2（486–487 行）、§8.4（537–539 行）、§8.5（561–562 行）、§9.2（599 行）、§4.1（246 行）、§5（288 行） | ✅ 全部落实（daemon 4 前缀 LIST ≈ 3.46 万/月 + 手机 LIST/confirm PUT ≈ 0.36 万/月 → 约 4 万次/月，计算正确） |

---

## 2. 对 v7 纠正意见的核实（关于硬删调用）

v7 变更记录第 89 行指出：review-v7 所称“`pkg/services/` 无 `sess.Delete` 硬删调用”不成立，硬删存在于非镜像表，但镜像表无硬删。

**复核结果：v7 的纠正完全正确，我方上一轮的检索方式有误。**
- 上一轮我用的 grep 模式是字面 `sess\.Delete`，而后端代码是链式写法 `sess.Where(...).Delete(...)`，`sess` 与 `.Delete` 之间隔着 `Where` 子句，因此 0 命中是检索模式漏配，不是代码里没有。
- 本轮改用正则 `\.Delete\(` 搜索 `pkg/services/`，共 11 处硬删，逐一核对：
  - `twofactor_authorizations.go:144`（`models.TwoFactor`）、`:217,243`（`TwoFactorRecoveryCode`）
  - `user_external_auths.go:113`（`UserExternalAuth`）
  - `user_app_cloud_settings.go:95`（`UserApplicationCloudSetting`）
  - `tokens.go:280,301,336,348,360,372`（`TokenRecord`）
- 这些模型**全部不在 §7.1 的 10 张镜像表之列**；且 `accounts.go:845` 子账户自身软删同样为 `.Cols("balance", "deleted", "deleted_unix_time")`（附录 A 第 826 行已补，行号准确）。
- 因此结论“**镜像表无硬删、且快照逐表 diff 也能兜住未来硬删（`op:"delete"`）**”成立。附录 A 第 826–827 行证据准确。

---

## 3. 非阻塞实现提示（不需再改稿走审核，开发/任务 3 时顺手带上即可）

1. **`sync_state` 表补一列 `last_batch_seq INTEGER NOT NULL DEFAULT 0`**（§7.2，386–392 行）：目前 `sync_state` 只有 `last_changes_key TEXT`，但全文筛选新批次、推进游标都要求按数值 `batchSeq` 比较。存一列数值游标最直接（`last_changes_key` 保留作调试/审计对照即可）。相应地，§8.4 第 2 步“`last_changes_key` 只从快照信封读取”实现时同步从快照信封初始化 `last_batch_seq` 与 `last_changes_key` 两者。
2. **§8.3 ASCII 流程块（512–514 行）与要点（528 行）的执行粒度统一为“一次合并、一个事务”**：ASCII 块第 512 行先写“其余记录一律 upsert → 重算余额”，第 513–514 行再写合并 deferred upsert。虽然两种顺序最终结果一致（正常 upsert 命中会删对应 deferred 行），但按第 444/528 行的口径实现更干净——**先把本轮新批次里未被跳过的行收集起来，与全部剩余 deferred 行按 `(table_name, record_id)` 合并取 `batch_seq` 最大者，在同一个 SQLite 事务里统一 upsert + 删除已覆盖 deferred 行 + 重算一次余额 + 推进游标**，避免重复 upsert 和中途部分落库。
3. 个别汇总表里还写着“取最新 `batch_key`”（§10 第 638 行、§15 第 714 行）：含义已被上下文 `batch_seq` 覆盖，实现时按 `batch_seq` 理解即可，下次改文档顺手替换文字即可。

---

## 4. 时序抽查记录（方案甲复核通过的关键路径）

- **正常顺序（ack 先到）**：re-key 插服务端 `tag_index`、改主键/时间、置 outbox acked（此时 deferred 为空）→ 随后 changes 批次 N 到达，条件①（已 acked）②（deferred 无此行）均不满足 → 服务端完整行正常 upsert 覆盖本地 re-key 行，字段齐全。✅
- **乱序顺序（批次 N 先到）**：批次 N 全行按条件①跳过并写 deferred（游标推进过 N）→ 下轮 re-key 完成（deferred 保留）→ 补应用遍历剩余 deferred 行，GET 批次 N 完整行 upsert（tag_index 行同 PK 幂等覆盖、transaction/notes 补齐服务端字段）→ 同事务删 deferred → 重算余额。✅
- **乱序 + 期间有网页版新编辑（批次 M，batchSeq 更大）**：无论走“正常 upsert 命中即删 deferred”还是“合并取最大 `batch_seq`”，Y1 最终落地的都是批次 M 的 `data`；deferred 残留行不会把 v2 盖回 v1。✅
- **补应用中途断网 / GET 失败**：re-key 已提交但 deferred 行尚未删 → 下轮靠“遍历全部剩余行（不受条件②约束）”重新 GET 旧 `batch_key` 补齐并删除，不依赖 ack 对象仍在桶里。✅

---

## 5. 放行与开工提醒

1. **定稿放行**：纸面协议已闭环。剩余不确定性属于 §16 列出的实机 spike 范畴（七牛 SigV4/path-style/region/条件写、API 去重开关与命中返回体实测、Backup API 对生产库的锁窗口）。
2. **建议先 commit 留档**：当前 `git status` 显示 v5→v7 方案改动与 review-v4～v8 均未提交（上一次提交还是 `42872e03` 的设计稿 v4）。提交前用 `git show --stat` 或 `git status` 复核只含 `plans/` 下文档，无 `docker-data/`、`docker-compose.yml`、`backup/` 等敏感文件。是否 push 到公开 fork 见 §16 待拍板第 4 项。
3. **§16 开工前 4 个待拍板项**仍需你确认：七牛桶名/区域/子账号密钥、P1 范围（离线只新增）、daemon 用 Go、文档是否提交公开 fork。

---

## 附录：本轮审核依据

- 通读 v7 变更部分及全文关键章节（共 828 行），对照 review-v7 §4/§5。
- 代码核查：`functions.grep` 正则 `\.Delete\(` 检索 `pkg/services/`（11 处命中，均非镜像模型）；`pkg/services/accounts.go:845`（子账户软删列）。
- 未修改任何代码、配置或设计稿。


---

<a id="review-v9"></a>

# 技术方案审核意见（v9 · 独立复核）：ezBookkeeping 安卓离线记账 + 七牛云同步

> **档案来源**：原文件 `plans/reviews/2026-12-android-offline-sync-review-v9.md`（已并入本总档案）  
> **对应审核轮次**：第 9 轮（v9 独立复核） ｜ **被审对象**：设计稿 v7  
> **当前处理状态**：F1–F8（daemon 并发、seq 复用、键字典序、打标等），与设计 v8 一并落实

> **本文是设计稿 [../2026-12-android-offline-sync.md](../2026-12-android-offline-sync.md)（v7，2026-12-28，828 行）的独立复核意见，不是新的设计稿，也不修改原稿。**
> 前序审核：[v1](#review-v1) · [v2](#review-v2) · [v3](#review-v3) · [v4](#review-v4) · [外部 v5](#review-v5) · [v6](#review-v6) · [v7](#review-v7) · [v8](#review-v8)

| 项 | 内容 |
|---|---|
| 审核对象 | `plans/2026-12-android-offline-sync.md`（设计稿 **v7**，828 行，基线 `6f694f26`） |
| 审核日期 | 2026-12-28 |
| 审核方式 | 通读 v7 全文并对照 v8 结论；重点从「多进程并发 / 灾难重建 / S3 LIST 顺序 / 服务端时间语义」四个角度独立推演；逐条对照后端源码验证关键断言 |
| 总体结论 | **同意 v8「方案通过、无需再推翻重做」的方向性结论**，但发现 **2 条高优先级实现约束（F1、F2）** 与 **6 条中低优先级口径修正（F3–F8）** 为 v8 未覆盖。建议开工前把 F1/F2/F3 补进 §5/§8/§9 与验收清单，F4–F7 顺手修正表述，之后按 §17 顺序开工；**无需再单开一轮方案审核**。 |

---

## 1. 已核实成立的关键前提

| 断言 | 源码证据 | 结论 |
|---|---|---|
| 服务端强制重分配 ID / 时间戳，创建请求无 id | `pkg/services/transactions.go:599-608`、`pkg/models/transaction.go:165-181` | ✅ 负数临时 ID + re-key 路线成立 |
| 软删不 bump `updated_unix_time` | `pkg/services/` 全仓软删 `.Cols("deleted","deleted_unix_time")`，0 例外（v6/v7 已逐条列举） | ✅ 快照逐表 diff 是必需而非优化 |
| `clientSessionId` 去重为配置开关 + 内存缓存 + 300s 过期 | `pkg/api/transactions.go:1387-1429`、`pkg/settings/setting.go:1073`、`conf/ezbookkeeping.ini:497`、`pkg/duplicatechecker/in_memory_duplicate_checker.go:23,42` | ✅ 默认开启，但不能作为幂等主键（D9 成立） |
| 请求 `time`（Unix 秒）归一为 `秒×1000` | `pkg/api/transactions.go:3517`、`pkg/services/transactions.go:605`、`pkg/utils/datetimes.go:520-526` | ✅ 但推翻了 §7.5 关于本地序号的因果（见 F4） |
| 同秒冲突自动顺延、写满报错 | `pkg/services/transactions.go:2787-2829`、`:2831-2836` | ✅ 顺延逻辑成立，容量口径见 F4 |
| 成本换算 | §8.5：daemon 4 前缀 × 288 天次 ≈ 3.5 万/月 + 手机 ≈ 0.4 万/月 ≈ 4 万/月 | ✅ 在 10 万次/月免费额度内 |

---

## 2. 新发现问题

### F1（高）daemon 缺单实例互斥与 `in_flight` 原子认领

- **位置**：§9.1:574、§9.2.1:603-611、§10:631
- **事实**：P1 用 cron 每 5 分钟触发，未定义进程锁；`in_flight` 只有字段清单（§9.1:575），无唯一约束或原子 INSERT 认领。一次同步耗时超过 5 分钟（Backup 快照慢、outbox 积压多）即出现两个 daemon 并发。
- **源码依据**：服务端去重在 `pkg/api/transactions.go:1387-1429` 是 `GetSubmissionRemark` → `CreateTransaction` → `SetSubmissionRemarkIfEnable` 两步；`pkg/duplicatechecker/in_memory_duplicate_checker.go:30-43` 这两个方法**未加锁**（只有 `GetOrSetSubmissionRemarkWithCustomExpiration:51-64` 有 `mutex`），即两次并发 POST 即使用同一 `clientSessionId` 也会双穿；若两个 daemon 各自生成不同 `clientSessionId` 则完全不去重。此外两进程还会争抢 `batchSeq` 自增计数、对同一指纹各发一次 changes。
- **影响**：直接违反 G6「任何同步路径不得产生重复记账」。
- **建议**：cron 入口加 `flock` 单实例锁；`in_flight` 以 `(device_id, seq)` 为主键做原子 `INSERT` 认领（插入失败即跳过该 seq），两者双保险。

### F2（高）灾难重建后 outbox seq 复用 → 账本命中旧记录

- **位置**：§8.4:539、§7.2:386-392、§7.2:395、§10:631
- **事实**：§8.4 第 3 步只要求「重建前导出**未回放** outbox 行并连同原 `device_id` 与原 `seq` 一起保留」；但 `sync_state` 没有持久化已分配的最大 seq，`outbox.seq INTEGER PRIMARY KEY AUTOINCREMENT` 在换机/库损坏重建后从 1 重新开始。新记的账会复用此前**已回放过**的 seq。
- **影响**：daemon 回放账本主键 `(device_id, seq)` 命中 → 按 §10:631「跳过回放、补发 ack」→ 手机把新交易 re-key 到旧 `server_id`（或触发主键冲突 / 映射错乱），属于静默丢账路径。
- **建议**：`sync_state` 增 `max_issued_seq`（或 `next_outbox_seq`），重建时从 daemon 账本与桶内历史最大 seq 恢复，之后严格单调分配，与 outbox 行是否已删除解耦。

### F3（中）outbox/acks 对象 key 未定长零填充，LIST 字典序 ≠ 数值序

- **位置**：§8.2:482-483、§8.3:519；对照 §8.2:485、§8.3:530（changes key 已零填充）
- **事实**：`outbox/<deviceId>/<seq>.json`、`acks/<deviceId>/<seq>.json` 的 seq 无零填充；S3 LIST 按字典序返回，`seq=10` 排在 `seq=2` 前。§8.3:519 要求「outbox 按 seq 顺序回放」，但未写明在 LIST 后做数值排序。
- **影响**：Mac 关机期间攒够 ≥10 笔后回放顺序错乱，破坏时间顺序与 `in_flight` 多候选配对的一致性；手机应用 acks 同理。
- **建议**：daemon LIST outbox 后、手机 LIST acks 后**一律按数值 seq 排序**；更稳妥是把两者 key 一并改成定长零填充（与 changes key 统一）。

### F4（中）§7.5 关于本地序号导致服务端拒绝的因果不成立

- **位置**：§7.5:459、§7.5:463、§10:646
- **事实**：§7.5:459 称「同一秒内序号必须 ≤ 998（转账第二腿需占 +1），否则回放会被服务端以 `ErrTooMuchTransactionInOneSecond` 拒绝」。但源码 `pkg/api/transactions.go:3517` 设 `TransactionTime = GetMinTransactionTimeFromUnixTime(req.Time)`（即 `秒×1000`），`pkg/services/transactions.go:605` 又归一一次；手机上传的 `outbox.payload.time` 是 Unix 秒（§7.5:463），**本地生成的 `秒×1000+序号` 的序号位根本不上传**。服务端从 `秒×1000` 起按同秒已有行逐个 +1 重新分配（`transactions.go:2787-2829`）。
- **影响**：本地序号 ≤ 998 作为本地展示/排序纪律无害，但「不这么做会被服务端拒绝」的因果错误会误导回放失败测试构造。真实的同秒槽位上限是：**普通交易最多 999 槽（0–998，`transactions.go:2815` 在 `max-1` 即 +998 时返回 `ErrTooMuchTransactionInOneSecond`）；转账主腿必须 ≤ +997**，否则第二腿 `+1` 跨秒触发 `transactions.go:2834-2836` 报错。
- **建议**：改写 §7.5 与 §10:646 的因果说明，并明确「同秒写满」验收项应按**服务端同秒槽位**构造（同一 `req_time_sec` 连续回放足够多笔），而非调本地序号。

### F5（中）§7.4 余额存在两套真值，漂移时界面会来回跳

- **位置**：§7.4:448-453、§1.1:117、附录 A:805
- **事实**：第 1 条定义「本地余额 = Σ 全部未删除流水」；第 3 条又说服务端 balance 有历史漂移时「以服务端为准显示 + 记录告警（不静默改写流水）」。由于前端拿不到 `balanceTime`（`src/models/account.ts:605,744-764`），P1 做不了「基线 + 增量」。
- **影响**：一旦出现漂移，显示服务端值后，下一次本地记账或拉到 changes 重算余额会跳回本地 Σ，余额在两套值之间来回跳。
- **建议**：明确单一口径——**P1 恒显示本地 Σ，漂移仅告警并提示人工核对**；或持久化一个固定校准偏移量 `balance_offset`，每次重算后叠加，保证显示稳定。

### F6（中）V7-2「打标状态」的来源需写死，避免崩溃重发丢 replay 标记

- **位置**：§8.3:507、§8.3:527、§8.3:529、§9.1:575
- **事实**：§8.3:527 规定 replay 行「首次进入 changes 批次时必须携带 `origin:"replay"` + `replayRef`」，§8.3:529 规定「先 PUT changes 成功，再更新 state.db 指纹 / `lastChangesKey` / 打标状态」。若实现时把「打标」理解为一次性消费标志（PUT 成功后置位、重发时不再打标），则会与 V7-2 的崩溃重发路径冲突：PUT 成功但状态未更新 → 下一轮用旧指纹重 diff → 同一批 replay 行**不带** `origin:"replay"` 发出 → 手机在 ack 到达前直接 upsert 服务端行 → re-key 撞 PK / 重复。
- **建议**：写明打标判定始终由账本中已持久化的「该 seq 产生的行 ID 集合」推导；重发窗口内保持打标不变，只有确认该行已被后续在线编辑改写（或 ack 已 confirm 且非回放行）才去标。

### F7（低）条件②「且 re-key 未完成」缺可执行判定

- **位置**：§8.3:511、§8.3:525、§3 D13:172、§10:636
- **事实**：D13 明确 re-key 阶段**不删** `deferred_replay` 行，因此「deferred 行存在」与「re-key 未完成」不再等价。§8.3:511/525 的条件②表述为「`(table, recordId)` 已在 `deferred_replay` 且 re-key 未完成」，但未给出「re-key 未完成」的判定方法。
- **建议**：明确定义为「该 deferred 行的 `replay_ref` 对应 `outbox.seq` 未 acked / `id_map` 无映射」；补应用路径仍按 V7-1 遍历全部剩余行、不受条件②约束（此点已写清，无需改）。

### F8（低）两处范围与模式口径澄清

1. **离线查看图片附件未定义**（§2 N5:151、§6.5:355-369、§15:734）：N5 只写「附件图片离线上传（P2）」，但 `GET /pictures/*` 禁 API Token 且本地未镜像图片二进制，P1 离线时**已有账目的图片同样无法加载**。建议补一条离线图片降级文案，或把 N5 明确扩为「离线上传与查看图片附件」。
2. **避免双写路径**（§6.4:341-353）：表格写「离线模式整体绕开鉴权链路」，易被实现为「在线走 REST、离线走本地」两条写路径；一旦在线写绕过 outbox/daemon 账本，临时 ID、re-key、回放账本全部失效。§4 架构图已表明手机始终经七牛与 daemon 交互，建议文字明确 **P1 手机端恒为本地库 + outbox（无论在线离线）**，鉴权链路仅在配置导入/首启等场景使用。

---

## 3. 与 v8 §3 实现提示的重合项（认同，不再展开）

1. `sync_state` 补 `last_batch_seq INTEGER NOT NULL DEFAULT 0`，bootstrap 时与 `last_changes_key` 一同从快照信封初始化；
2. §8.3:512-514 ASCII 流程与 §8.3:528 要点统一为「先合并、一个事务」（收集本轮未跳过行 + 全部剩余 deferred 行 → 按 `batch_seq` 取最大 → 一次 upsert + 删 deferred + 重算余额 + 推进游标）；
3. §10:638、§15:714 的「取最新 `batch_key`」按 `batch_seq` 理解，下次改稿顺手替换文字。

---

## 4. 放行与开工建议

1. **无需再改方案骨架**：临时负数 ID + 持久化回放账本 + 单事务 re-key + 快照逐表 diff + `replayRef`/deferred 补应用 + `batchSeq` 数值游标的闭环经复核成立；v8 的时序抽查结论（正常 / 乱序 / 乱序+新编辑 / 补应用中途断网）依然有效。
2. **开工前改动清单（建议合并为一次 v8 修订）**：F1/F2/F3 补进 §7.2、§8.2、§8.3、§9.1/§9.2.1 及 §5 验收（新增「daemon 并发/重叠运行」「灾难重建后 seq 不复用」「outbox ≥10 笔数值排序回放」三项）；F4–F8 顺手修正表述。
3. **按 §17 顺序开工**：任务 1 备份 db 上七牛 → 任务 2 spike（七牛 S3 签名/path-style/条件写、API ID 与去重开关、Backup 锁窗口）→ 任务 3 按实测微调 → 开发。开工前仍需拍板 §16 的 4 项（桶名/区域/子账号密钥、P1 离线只新增范围、daemon 用 Go、文档是否提交公开 fork）。

---

## 附录：本轮审核依据

- 通读 `plans/2026-12-android-offline-sync.md`（v7，828 行）与 `plans/reviews/2026-12-android-offline-sync-review-v8.md`（72 行）。
- 源码核查：`pkg/api/transactions.go:1387-1429,3517`；`pkg/duplicatechecker/in_memory_duplicate_checker.go:23,30-43,51-64`；`pkg/services/transactions.go:599-608,2787-2836`；`pkg/utils/datetimes.go:520-532`；`pkg/settings/setting.go:1073`；`conf/ezbookkeeping.ini:497`。
- 未修改设计稿、既有审核文件、代码或配置。


---

<a id="review-v10"></a>

# 安卓离线记账与七牛云同步方案评审（v10）

> **档案来源**：原文件 `plans/reviews/2026-12-android-offline-sync-review-v10.md`（已并入本总档案）  
> **对应审核轮次**：第 10 轮（v10 审核） ｜ **被审对象**：设计稿 v8  
> **当前处理状态**：B1–B3、H1–H2 与 3 项待补充 → 已在设计 v11 全部修复

评审对象：[技术方案 v8](../2026-12-android-offline-sync.md)

## 评审结论

暂不建议进入 P1 正式开发。整体架构可以保留，当前有 3 个阻塞问题和 2 个高优先级问题，主要影响账目一致性、崩溃恢复及同步游标的正确性。

## 阻塞问题

### B1. deferred 在 re-key 前被补应用

涉及 §7.3、§8.3。方案要求遍历全部 `deferred_replay`，但补应用时未要求对应 outbox 已完成 re-key。若 changes 先到、ack 尚未到达，下一轮可能直接插入服务端交易，与本地临时交易同时存在，随后 re-key 还可能撞主键。

建议仅补应用对应 re-key 已成功的记录。尚未完成或失败的记录保留在 deferred 中，并继续更新其最新批次。补应用和删除 deferred 仍须在同一事务内完成。

### B2. 崩溃恢复无法保证幂等

涉及 §9.2.1。POST 成功后、账本写入前存在崩溃窗口。重试依赖服务端内存去重，容器重启、去重关闭或原请求仍在执行时均无法保证只创建一笔。按业务字段匹配，即使只有一个候选，也可能匹配到另一笔真实交易。

建议将结果不确定的请求标为 `unknown`，保留请求与查证信息。无法可靠确认时转人工处理，禁止自动重放。需要自动恢复时，应先具备可持久关联请求与服务端交易的机制。

### B3. bootstrap 快照与 changes 游标可能不一致

涉及 §8.4。若上轮已发布状态为 A，引导快照读到 B，下轮数据库又变回 A，快照 diff 不产生变更，手机会一直保留 B。

建议从同一份已发布快照生成 bootstrap，并绑定该快照对应的 changes 游标。明确快照及游标的生成和发布顺序。

## 高优先级问题

### H1. 超时查证窗口可能漏掉跨秒交易

涉及 §7.5、§9.2.1。服务端可能将主腿顺延到下一秒的 `+1000`，而查证仅覆盖请求秒的 `0–999`，可能将已成功写入的交易误判为未写入。

建议查证范围覆盖实际顺延行为。即使扩大范围，未查到也不足以证明原请求失败，应结合 B2 的未知状态处理。

### H2. 多设备 replay 判定可能误命中

涉及 §8.3。`isReplayPending` 描述为解析 seq 后查询本地 outbox。设备 A、B 都有 seq=1 时，A 可能把 B 的记录当作自己的待映射记录。

建议先校验 `replayRef.deviceId == sync_state.device_id`，再查询 seq。其他设备的记录按正常 changes 处理。

## 其他待补充项

- **灾难恢复**：§8.4 仅描述恢复 outbox，需说明如何重建本地临时交易、转账两腿、标签和备注，以及如何处理服务端已回放但本地尚未确认的记录。仅恢复 outbox 可能导致 ack 无法 re-key。
- **临时 ID 分配**：§7.3 未明确计数器持久化、时钟回拨和重启规则。建议在 SQLite 事务内持久化分配负数 ID。
- **账本与确认顺序**：§8.3 需明确账本写入、删除 `in_flight` 和 ack 重发的本地事务边界，确保中途崩溃后有明确的恢复状态。

## 建议验收场景

1. changes 先到，ack 长期未到，验证本地无双账且 deferred 保留。
2. POST 成功后、账本写入前崩溃，并重启服务端，验证不会自动重复记账。
3. bootstrap 期间数据发生 A → B → A，验证最终与服务端一致。
4. 两设备使用相同 seq，验证 replay 判定仅作用于对应设备。
5. 服务端将交易时间顺延至下一秒后崩溃，验证查证不会据此盲目重放。

先解决 B1–B3，再补齐 H1、H2 的反例验收。交易创建、时间顺延和内存去重行为已对照仓库实现核对。


---

<a id="review-v11"></a>

# 技术方案审核意见（v11 · 落实复核 + 独立审核）：ezBookkeeping 安卓离线记账 + 七牛云同步

> **档案来源**：原文件 `plans/reviews/2026-12-android-offline-sync-review-v11.md`（已并入本总档案）  
> **对应审核轮次**：第 11 轮（v11 落实复核+独立审核） ｜ **被审对象**：设计稿 v8  
> **当前处理状态**：核实 v10 全部成立、v6–v9 部分被架空，新提 N1–N10 → 已在设计 v11 全部修复并定稿

> **本文是设计稿 [../2026-12-android-offline-sync.md](../2026-12-android-offline-sync.md)（设计稿 **v8**，882 行）的复核与独立审核意见，不是新的设计稿。**
> 关联审核：[v6](#review-v6) · [v7](#review-v7) · [v8](#review-v8) · [v9](#review-v9) · [v10](#review-v10)
> 审核不修改原设计稿，也不修改既有审核文件。

| 项 | 内容 |
|---|---|
| 审核对象 | `plans/2026-12-android-offline-sync.md`（设计稿 **v8**，882 行，2026-12-28 修改） |
| 代码基线 | `6f694f26`（当前分支 HEAD `72896376` 相对 `6f694f26` 仅新增 `plans/` 下文档，业务代码零改动，行号完全适用） |
| 审核日期 | 2026-12-30 |
| 审核方式 | 通读 v8 全文；逐条核对 review v6/v7/v8/v9 的问题在 v8 中的落实；对 review v10（写于 v8 之后、评审 v8）的 B1–B3、H1–H2 及 3 项待补充逐条对照源码核实真伪并独立推演；再从后端时间/余额/业务约束 SQL、daemon HTTP 请求契约、S3 LIST 分页与对象生命周期、前端真实加载路径做独立排查 |
| 总体结论 | **暂不定稿、暂不进入 P1 正式开发（整体架构与主路线无需推翻）。** ① review v6/v7/v8/v9 的问题在 v8 **文本层面基本都已写入**，其中 V7-2、V7-3、F1/F2/F3/F6 及 v8 对 v9-F4 的“核实修正”经代码复核成立；② 但 v7→v8 为修 V7-1 写的“补应用遍历全部剩余 deferred、不受条件②约束”**矫枉过正**，使跳过机制在落库层面形同虚设（即 v10-B1，且实际比 v10 描述的更严重）；③ **review v10 的 5 个问题与 3 项待补充全部成立，方案 v8 均未修正**（v10 本就是在 v8 之后评审 v8 的，且经核实无误报）；④ 本轮另发现 **v6–v10 均未覆盖的新问题**，其中包括 daemon POST 漏带时区请求头必被服务端拒绝、普通交易早于账户既有 `MODIFY_BALANCE` 必被拒两条代码级硬约束/阻塞，以及 S3 LIST 分页与 `confirm/` 对象堆积导致超 1000 对象后静默停摆、Σ 余额公式列引用错误、失败重试撞旧账本空转、ack 重收二次 re-key 撞 PK 等，建议一并修入方案 v9 后再定稿 |

---

## 0. 结论速查表

| 审核来源 | 条目 | 方案 v8 是否已修 | 本轮复核结论 |
|---|---|---|---|
| review v6（审 v5） | B1、B2 | ✅ 已修 | 快照逐表 diff、整批快照读回 + `serverTagIndexes` 已落实，路线经代码核实成立 |
| review v6 | B3、B4 | ⚠️ 文本已写但**实际被架空** | `replayRef` 跨表打标、单事务 re-key、`(table_name, record_id)` 主键与按 `batch_seq` 合并都写了，但紧接的无条件补应用把刚跳过的行当轮就落库并删 deferred（见 §2.1） |
| review v6 | M1 | ⚠️ 部分 | `req_time_sec` 与 `payload.time` Unix 秒、多候选判据已写；窗口漏跨秒（H1）且“列表 API 分别匹配两腿”不可行（§2.4） |
| review v6 | M2 | ✅ 已修 | 账本 `ack_body` + `confirmed` 补发链路成立（与失败重试的冲突见 §3-N5） |
| review v6 | M3 | ⚠️ 部分 | 内嵌游标已写，但游标与快照内容未绑定同一快照状态（v10-B3） |
| review v7（审 v6） | V7-1 | ⚠️ **修法过度引入新缺陷** | “re-key 不删 deferred”正确；但“补应用全部剩余行、不受条件②约束”把**尚未 re-key** 的行也一并落库，直接造成 B1（§2.1） |
| review v7 | V7-2、V7-3 | ✅ 已修 | 先 PUT changes 再更新指纹、`batchSeq` 先落库跳号不复用、按数值 `batchSeq` 比较均已落实；changes key 把 `<ts>` 放在 `batchSeq` 前与 LIST 分页/`start-after` 冲突（见 §3-N3） |
| review v7 | §4 小项 1–4 | ⚠️ 1/3/4 ✅，2 ⚠️ | 保留原 `device_id`/`seq`、`op` 字段、时序图/失败文案/LIST 配额均已改；小项 2 的 bootstrap 游标取值口径有误（v10-B3） |
| review v8（审 v7） | §3 实现提示 1–3 | ✅ 文本已写 | `last_batch_seq`、单事务合并、清理“取最新 `batch_key`”残留文字均已写；第 2 条统一流程块时固化了无条件补应用缺陷。review-v8“通过、无已知卡死路径”的结论不成立 |
| review v9（审 v7） | F1、F2、F3、F6 | ✅ 已修 | flock、`in_flight` 原子认领、无并发同 seq POST、`max_issued_seq` 高水位、12 位零填充 key + 数值排序、纯账本推导打标均已落实（F1 挡不住“服务端仍在执行的旧 POST”，属 v10-B2；`device_state` 小补强见 §3-N8） |
| review v9 | F4 | ✅ 已修且修正准确 | v8 对 v9-F4 的纠偏（主腿可到 `+998`、第二腿 `+999` 同秒成功、`+999` 已占则主腿跳下一秒而非跨秒报错）**经源码复核正确**；另补 3 处细节（见 §1.2） |
| review v9 | F5、F7、F8 | ⚠️ 部分 | F5 显示单一口径已修但 §7.4 的 Σ 公式列引用有误（N4）；F7 谓词已给但缺 `deviceId` 校验与未命中分支（H2）且被 B1 绕过；F8 文字已写但 `<img>` 直连与适配落点有偏差（N7/N9） |
| **review v10（审 v8）** | **B1、B2、B3（阻塞）** | ❌ **均未修** | **三条全部核实成立**；B1 比 v10 描述更严重（同一轮即被消费，非下一轮） |
| **review v10（审 v8）** | **H1、H2（高）** | ❌ **均未修** | **两条全部核实成立**；H1 附带证明方案“列表 API 分别匹配两腿”不成立 |
| **review v10（审 v8）** | **其他待补充 3 项** | ❌ **均未修** | **3 项全部成立**；临时 ID 之外还漏了本地临时 `TagIndexId` 的生成规则 |
| 本轮独立新增 | N1–N10 | — | 见 §3（N1 时区头、N2 `MODIFY_BALANCE` 时间反向约束、N3 LIST 分页/`confirm/` 清理、N4 Σ 公式、N5 失败重试状态机、N6 ack 幂等、N7 在线编辑冲突与返回契约、N8 `state.db` 灾备、N9 前端适配与敏感列、N10 精度小项） |

---

## 1. review v6–v9 落实情况的代码复核补充

只列需要补充源码细节或纠偏的点；其余已在 §0 表中标注。

### 1.1 软删 / 硬删复核
- 本轮用 `\.Delete\(` 全量检索 `pkg/`，服务端业务硬删仍只在 4 类非镜像模型：`user_external_auths.go:113`、`twofactor_authorizations.go:144,217,243`、`user_app_cloud_settings.go:95`、`tokens.go:280,301,336,348,360,372`。§7.1 的 10 张镜像表无硬删，且按行内容哈希 diff 对硬删也有 `op:"delete"` 兜底，D8 路线成立。
- §1.1:139 写“所有软删/子表删除 SQL 一律 `.Cols("deleted","deleted_unix_time")`”不够精确：账户自身/子账户软删是 `.Cols("balance","deleted","deleted_unix_time")`（`accounts.go:564,756,845`，同时把 `balance` 清零，附录 A:880 已写对）。核心结论“软删均不更新 `updated_unix_time`”成立，建议 §1.1 统一表述为“均不含 `updated_unix_time`”。

### 1.2 F4（同秒槽位与顺延边界）v8 的核实修正经复核正确
对照 `pkg/services/transactions.go:2787-2847` 与 `pkg/utils/datetimes.go:520-532`：
- `GetMaxTransactionTimeFromUnixTime(s) = s*1000 + 999`，故 `:2815` 的 `maxTransactionTime-1` 即 `s*1000 + 998`（`+998`）。
- 首插位置固定为 `s*1000`（`api/transactions.go:3517` × 1000 + `transactions.go:605` 再归一）；仅当首插失败（任意 err 或 `createdRows < 1`，`:2789` 不区分错误类型）才进入顺延分支。
- `sameSecondLatest == +998` → `ErrTooMuchTransactionInOneSecond`（`:2815-2816`）。典型顺序填满下普通交易最多占 `+0..+998` 共 **999 行**。
- `sameSecondLatest == +997` → 主腿重试落 `+998`；若为转账，第二腿 `:2832` 落 `+999`，`:2834` 比较 `GetUnixTimeFromTransactionTime`（整数除 1000，`:530-532`）两者同为 `s` → **同秒成功，确实可占满 1000 槽**。故 v8 对 review-v9“主腿必须 ≤+997 否则跨秒报错”的纠偏成立。
- `sameSecondLatest == +999`（前一笔转账第二腿占用）时 `≠ +998`，主腿重试落 `+1000`（下一秒序号 0）；若下一秒首槽空闲则主腿落下一秒 `+0`、第二腿落下一秒 `+1`，同样不触发 `:2834` 跨秒分支。v8 写“跳到下一秒而非跨秒报错”成立。

**补充 3 处细节（建议顺手写进 §7.5 / 附录 A）**：
1. `:2807` 查询 `sameSecondLatest` 的条件是 `uid=? AND transaction_time>=? AND transaction_time<=?`，**没有 `deleted=false` 过滤**——已软删的同秒交易也占槽位（这与 UNIQUE 索引语义一致，是正确行为）。§5 的“同秒槽位边界构造测试”（:312）若靠软删行来清理槽位会构造失败，应写明槽位按物理行计算。
2. §7.5:492 只写了主腿二次插入撞行报 DB 错（`:2822-2824`）；实际上主腿在下一秒 `+0` 插入成功后，**第二腿 `sess.Insert(relatedTransaction)`（`:2838`）同样没有重试循环**，若下一秒 `+1` 已被占，会在 `:2840-2845` 直接返回 DB 错误并回滚整个事务。建议一并写入 §7.5。
3. 附录 A:862 仍写“转账第二腿 = 主腿 + 1，**跨秒报错**”。如上推演，主腿只会落在 `+0`（首插）、`sameSecondLatest+1`（`sameSecondLatest ≤ +997` → 主腿 `≤ +998`）或下一秒 `+0`，**主腿永远不会落在 `+999`**，因此第二腿 `main+1` 正常新建路径下不会跨秒，`:2835` 跨秒分支实际不可达。建议改为“第二腿 = 主腿 + 1（无插入冲突重试）”。

### 1.3 F5 的显示口径已修，但 Σ 公式本身有误 → 见 §3-N4
D5 / §7.4:481 把显示统一为恒本地 Σ、漂移仅告警，消除了两套真值跳变（这一点 ✅）。但 §7.4:479 的公式文字按字面实现会算错余额（见 N4）。

---

## 2. review v10 逐条核实（结论：全部成立，方案 v8 均未修正）

review-v10 是针对设计稿 v8 写的审核（v10 文件时间 2026-12-30，方案 v8 文件时间 2026-12-28），因此“方案 v8 是否已修 v10”答案天然是**全部未修**。更重要的是核实 v10 的断言本身是否成立、修法是否正确。本轮逐条对照源码与 v8 文本推演，结论是 **B1–B3、H1–H2 与 3 项待补充全部属实，没有误报**；v10 末尾“交易创建、时间顺延和内存去重行为已对照仓库实现核对”的自述属实。

### 2.1 B1（deferred 在 re-key 前被补应用）——成立（阻塞），且比 v10 描述的更严重

**v10 说“下一轮可能直接插入服务端交易”。实际按 v8 字面流程，在跳过它们的同一轮 changes 事务里就会被立即落库并删出 deferred。**

v8 原文三处互相冲突：
- §8.3:547–549 与 D11:187：满足条件①（`origin=="replay"` 且 `isReplayPending(replayRef)`）或条件②的行“跳过”并写/更新 `deferred_replay`。
- §7.3:473 与 §8.3:550–552、:566：紧接着“单事务合并一次落库”收集“本轮未跳过的行 + **全部剩余 deferred 行（不受条件②约束）**”，GET 批次信封取 `data` 后在**同一事务**里 upsert、删除已覆盖的 deferred 行并推进游标。
- 补应用没有任何“该 deferred 行的 `replay_ref` 已完成 re-key”过滤。

**确定性故障推演（changes 批次 N 先于 ack 到达，离线记 1 笔带标签有备注的转账）：**

```
周期1（本地 outbox seq=1 状态为 'pushed'，ack 尚未拉到）：
  1. PULL changes 拉到批次 N：主腿 Y1、第二腿 Y2、tag_index 行、notes 行均带 origin:"replay" + replayRef="devA:1"
     → isReplayPending 为 true → 条件①命中，不当轮直接收集，写入 deferred_replay（含 Y1、Y2、tag_index、notes）
  2. 同一流程末尾的合并落库：收集“全部剩余 deferred 行（不受条件②约束）”
     → 刚写入的行全部在集合里！按 batch_key=N GET 批次 N → 全部 upsert 进本地 SQLite → 同事务从 deferred_replay 删除并提交
  结果：本地 transaction 表同时存在临时 X1、X2 与服务端 Y1、Y2；tag_index 同时存在临时行与服务端行；
        notes 同时存在 (X1, ...) 与 (Y1, ...)；本地 Σ 余额把这笔钱算了两遍；deferred 已被清空；游标已越过批次 N。

周期2（ack 到达，手机执行 re-key）：
  - 有标签时：① 按 TransactionId=X1 删临时 tag_index（删不到已落库的 TransactionId=Y1 服务端行）
              → ② 插入 ack 的 serverTagIndexes，TagIndexId 与库里已有行主键冲突 → SQLITE_CONSTRAINT_PRIMARYKEY
  - 无标签时：③ UPDATE transaction SET transaction_id=Y1 WHERE transaction_id=X1 → Y1 已存在，撞 transaction PK
  → re-key 事务整体回滚（§7.3:470 规定任一步失败整体回滚、下轮重来）→ outbox.status 永远停在 'pushed'
  → 每一轮都重复失败；而 deferred 行早在周期1就删了，无法通过补应用补救。
```

**结论**：在 v8 当前文字下，正常顺序（ack 先到）能工作；**乱序（changes 先到）100% 产生永久双账 + re-key 永久卡死 + 本地余额翻倍**，条件①、条件②、`isReplayPending`、`deferred_replay` 整套机制在落库效果上形同虚设。§5 现有的“乱序注入测试”（:296）与“带标签离线转账乱序测试”（:304）一旦真跑就会失败。review-v8 §4 之所以漏判，是因为它默认了“跳过的行会留在 deferred 里等下轮 re-key 完成后再补”，没有逐行走完 v6/v7 加的“合并全部剩余 deferred”这一句。

**建议修法（比 v10 的建议再精确一步，写进 D11/D13、§7.3 第 7 条、§8.3 流程与要点、§10、§17 任务 8）**：
- `isReplayPending(replayRef)`（完整伪代码见 §2.5 H2）表示“本设备对应 outbox 尚未完成 re-key”。
- **补应用只处理满足 `!isReplayPending(r.replay_ref)` 的 deferred 行**——这正是 V7-1 真正想覆盖的集合：早先被跳过、后来本行对应的 re-key 已经完成、因而条件②（`在 deferred 且 isReplayPending`）已为 false 的遗留 deferred 行。
- `isReplayPending(r.replay_ref)` 仍为 true 的 deferred 行**继续留在 `deferred_replay`**，不在本轮 upsert，也不删；后续收到含该行的更新批次时仍由条件①/②把 `batch_key` / `batch_seq` 刷新为最新值（每条 `(table_name, record_id)` 至多一行，UPSERT 单行）。
- 收集“本轮未跳过的新批次行（每行携带其所属批次的 `batchSeq` 与 `batchKey`）+ 上述过滤后的 deferred 行”，按 `(table_name, record_id)` 合并取 `batch_seq` 最大者；**先在 SQLite 事务外按 `batch_key` 分组 GET 齐所有需要的批次信封**（任一 GET 失败则本轮整体中止、不写库、不推进 `last_batch_seq`/`last_changes_key`，避免跨网络请求长持写事务，也避免部分落库），再开一个短事务统一 upsert（`op=="delete"` 走删除，正常 upsert 顺带清理同 `(table_name, record_id)` 已落库的 deferred 行）+ 重算余额一次 + 推进 `last_batch_seq` 与 `last_changes_key`。
- re-key（D13）仍然**不删** deferred 行，deferred 行只由上述补应用事务在真正落库后删除（V7-1 不回归）。
- 验收对应 v10 场景 1 强化版：**changes 先到、ack 跨 3 个以上同步周期未到 → 本地只有临时 `X1/X2`，无 `Y1/Y2` 行、deferred 行持续保留且 `batch_seq` 随新批次刷新；ack 到达后 re-key 成功，补应用同事务落库删 deferred，最终与服务端逐字段一致、无 X/Y 并存。**

### 2.2 B2（崩溃恢复无法保证幂等）——成立（阻塞）

§9.2.1:652–654 的两条自动恢复路径都不满足 G6“任何同步路径不得产生重复记账”：

1. **“距 `submitted_at` < 去重间隔（默认 300s）带同一 `clientSessionId` 重试 → 命中去重、ID 一致、闭环成立”（:652）过度保证。**
   - 代码事实：服务端 `GetSubmissionRemark`（`api/transactions.go:1388`）→ `CreateTransaction`（`:1420`，内部 `DoTransaction` 在 `services/transactions.go:644-646` 提交）→ `SetSubmissionRemarkIfEnable`（`api/transactions.go:1429`，**建账提交成功后才写缓存**）。缓存是 go-cache 内存（`in_memory_duplicate_checker.go:23,42`），过期时长取 `DuplicateSubmissionsIntervalDuration`（`setting.go:1071-1080`，`duplicate_submissions_interval` 默认 300，`conf/ezbookkeeping.ini:497`）。
   - **反例 a（原请求仍在服务端执行）**：daemon 进程被 `kill -9` 或重启，只终止了 HTTP 客户端，**Docker 容器里的 Go handler goroutine 仍在跑 `CreateTransaction`**。新 daemon 起来发现遗留 `in_flight` 且 `<300s` → 立刻带同 `clientSessionId` 重发 → 服务端缓存还没写入（第一笔尚未执行到 `:1429`）→ 第二个 `CreateTransaction` 并发执行 → **双账**。`flock` 与进程内“在途 POST 集合”（D17、§9.2:643）完全挡不住，因为第一笔 POST 是上一个进程发的，服务端 goroutine 不在新进程锁内。
   - **反例 b（容器重启 / 缓存被清空）**：即便在 300s 内，ezbookkeeping 容器一重启内存缓存即空，重试直接再建一笔（方案 §5:295 有“容器重启不重复”验收项，但 §9.2.1 的 `<300s` 自动重试恰好会在该场景制造重复）。
   - **反例 c（去重开关关闭）**：`EnableDuplicateSubmissionsCheck = (duplicate_submissions_interval > 0)`（`setting.go:1073`）。若配为 0，`:1387` 分支整体跳过 → 必双账。§7.3:475 虽写“需确认已启用——spike 验证项”，§9.2.1:652 却把自动重试无条件写成了“闭环成立”。
2. **“已超时按字段匹配…命中则补账本、未命中才重放”（:653）与“唯一配对自动补账本”（:654）仍有双向误判。**
   - “只有 1 个候选” ≠ “就是本请求建的那笔”：同一秒内用户用网页版手工记了一笔同账户、同金额、空备注（或同备注）的真实账目，完全可能恰好只有 1 个候选 → 把别人的交易绑定给这个 outbox。
   - “未命中” ≠ “未落库”：跨秒顺延（H1）、匹配字段口径偏差（`comment` vs `notes`、时区、金额正负）都会导致查不到已落库交易 → 自动重放造成重复。

**建议修法（采纳 v10 的 `unknown` 方案并对齐 G6，写进 §9.2.1 全节、D9/D17、§7.3 幂等段、§10:692、§15:774、§5 与 §14）**：
- **取消所有“自动重 POST 恢复”分支**（包括 `<300s` 带 `clientSessionId` 自动重试与超时未命中自动重放）。凡已发出 POST 但 daemon 未在本地提交回执账本的 `in_flight`，重启后统一转 **`unknown`（结果不确定）**；`clientSessionId` 仅作为只读排查线索，不作自动重放依据。
- `unknown` 恢复只做**只读查证**：用 Backup 快照在较宽窗口内查出候选交易（含两腿 ID、时间、账户、金额、`comment`、`created_unix_time` 等），持久化候选清单，并在 App/同步状态页提示人工确认（P1 单人使用，确认一次成本极低）。
- 人工确认“服务端已有对应交易（选定具体 serverId）” → 在**同一 `state.db` 事务**里写账本（用选定 serverId 走 D14 补齐 `relatedServerId`/`serverTagIndexes` 与完整 `ack_body`、`confirmed=false`）+ 删除 `in_flight`，然后正常发 ack 让手机完成 re-key（若手机本地临时行已不存在则按 §3-N6 / §2.6 幂等规则处理）。
- 只有人工明确确认“服务端没有这笔”后，才允许重新 POST（重放前立即再做一次快照确认窗口内无新增候选；重 POST 后若结果再次不确定仍回 `unknown` 走人工）。
- §5:297 的 `kill -9 恢复测试` 预期从“自动恢复且不重复”改为“**未确认前不自动产生第二笔 POST、不重复记账；人工确认已落库后正确补账本与 ack 并完成 re-key**”；同时补“容器重启后 `<300s` 不自动重 POST”与“杀 daemon 但服务端 goroutine 延迟完成”两个用例。

### 2.3 B3（bootstrap 快照与 changes 游标可能不一致）——成立（阻塞）

§8.4:575 写：
> Backup 快照 → 全量导出 `snapshot/bootstrap-<ts>.json.gz`，信封内嵌该快照对应的 `lastChangesKey` 与 `batchSeq`（取值 = 导出该快照所依据的那一轮快照状态对应的已发出最大 `batchSeq`…）

问题在“先单独 `Backup 快照` 导出一份新状态 B，再内嵌**已发出**批次的最大 `batchSeq`（对应上一轮快照状态 A 的批次 k）”：
- **反例 1（v10 的 A→B→A）**：bootstrap 内容含状态 B（某行 `row_B`），游标却是批次 k（对应旧快照 A 的已发最大 `batchSeq`）。若某行满足 `row_B ≠ row_A`，而下轮数据库又变回 A（`row_C == row_A`），下一轮 daemon 拿指纹 A 去 diff `S_{n+1}`（内容=A）时该行 diff 为空、不进批次；手机游标 k 也不会再去重拉批次 k 之前的批次 → **手机永远保留 B**。（补充说明：手机合并是整行 upsert，所以只要该行后来再次出现在任意 `>k` 的批次里就会被纠正；真正永久错的就是“后续批次不再包含它”的 A→B→A，或 B 中多出来而 A、C 中都不存在的硬删幽灵行。）
- **反例 2（不依赖 A→B→A，坑其他老手机）**：若 daemon 导出 bootstrap(B) 时把本地指纹推进为 B 且不发布 diff(A→B) 批次，那么游标停在 `< k` 的**既有手机**永远收不到 A→B 的差异，后续只收到 diff(B, C)，本地状态就变成 A 与 C 的混合体。

**建议修法（采纳 v10“从同一份已发布快照生成 bootstrap 并绑定对应游标”，并写死同轮发布顺序）**：
在持 `flock` 的同一轮里，**bootstrap 直接序列化本轮用于 diff 的那一份快照 `S_n`（严禁另做一次独立 Backup）**，顺序固定为：
1. `diff(S_{n-1}, S_n)`（基于当前已提交指纹 `S_{n-1}`）。
2. 若 diff 非空：在 `state.db` 分配并落库 `batchSeq = k`（单调自增）→ `PUT changes/<批次k>` 成功；若 diff 为空：不新建 changes 对象，`k` 取当前已发出的最大 `batchSeq`（`lastChangesKey` 同理）。
3. 用同一份 `S_n` 生成 bootstrap，信封内嵌 `batchSeq = k` 与 `lastChangesKey = 批次k的key` → `PUT snapshot/bootstrap-<ts>.json.gz` 成功。
4. 最后在 `state.db` 同一事务里把指纹更新为 `S_n`、记录已发布 `lastChangesKey` / 最大已发布 `batchSeq = k`。

不变式：`S_boot` 的内容 == 游标 k 对应的已发布快照状态 `S_n`。因此：
- 新手机导入 `S_boot`、游标置 k 后，拉 `batchSeq > k` 即无遗漏衔接 `S_{n+1}`；
- 老手机游标 `< k` 时会正常拉到批次 k（diff `S_{n-1}→S_n`）并幂等 upsert 到 `S_n`，两边都收敛，不需要其他设备停下来配合。
- §8.4 首跑流程、D16 与 §14 测试同步改成此口径。

### 2.4 H1（超时查证窗口漏跨秒交易）——成立（高），且“列表 API 分别匹配两腿”不成立

1. **跨秒漏窗成立**：`transactions.go:2807` 只在请求秒 `[s*1000, s*1000+999]` 内找 `sameSecondLatest`；当 `+999` 已被占时 `:2819` 把主腿设为 `s*1000 + 1000`（下一秒 `+0`），第二腿 `:2832` 为 `(s+1)*1000 + 1`。§9.2.1:653 的查证窗口 `s*1000 ~ s*1000+999` 完全不含这两条已提交记录。修法：查证窗口放宽（例如至少 `[s*1000 - 2000, s*1000 + 2999]`，或直接按账户 + 金额 + 近端时间区间在快照中筛），但按 B2 原则**窗口扩大也只用于生成给人工确认的候选，绝不作为自动重放依据**。
2. **方案核实补充：§9.2.1:653“列表 API 有 `max_time`/`min_time` 可直接做范围查询…转账两腿分别匹配”按源码不成立。**
   - **单位与边界**：`min_time`/`max_time` 注释为 `Transaction time sequence id`（`models/transaction.go:240-241,254-255`），SQL 条件是 `transaction_time <= ?` 和 `transaction_time >= ?`（`services/transactions.go:3073-3081`，**闭区间**，单位是 `transaction_time` 序列值而非 Unix 秒）。方案写的 `s*1000` 与 `s*1000+999` 数值恰好可作为序列值使用，但正文必须写明传的是 `transaction_time` 序列值（不能传 Unix 秒 `s`），并注意 `count` 上限 50（`models/transaction.go:257`）需分页。
   - **第二腿拿不到**：`TransactionListHandler` 调 `GetTransactionsByMaxTime` 固定传 `noDuplicated=true`（`api/transactions.go:186`）。`buildTransactionQueryCondition` 在 `type=0` 且未传账户时只查 `type IN (1,2,3,4)`（排除 `TRANSFER_IN=5`，`services/transactions.go:3113-3119`）；即便指定恰好 1 个账户（`:3120-3121` 不加类型限制）查出了 `TRANSFER_IN` 行，`getTransactionResponseListResult` 也会对 `TRANSFER_IN` 调 `GetRelatedTransferTransaction` **翻转成主腿视角**（`api/transactions.go:3413-3415`）：返回的 `Id` 是主腿 ID、时间是主腿时间（`services/transactions.go:2230,2235`）。并且 `TransactionInfoResponse`（`models/transaction.go:429-451`）**根本没有第二腿 ID 字段**。所以“用列表 API 把两腿分别匹配出来”做不到。
   - **建议**：`in_flight` 查证统一走 daemon 自己的 **Backup 快照**（本来就有，且零 VO 变形、含两腿原始行、无 50 条分页），一次拿到 `transaction` 两腿的 `transaction_id, related_id, type, account_id, related_account_id, amount, related_account_amount, comment, category_id, transaction_time, created_unix_time` 与 `transaction_notes.content` 做候选筛选；把“备注”明确区分 `comment`（`transaction.comment`）与 `notes`（`transaction_notes.content`），并把 `category_id`、`utc_offset` 纳入候选特征展示给人工核对。附录 A:868 同步注明 `max_time`/`min_time` 为闭区间 `transaction_time` 序列值且列表接口会合并/隐藏第二腿。

### 2.5 H2（多设备 replay 判定可能误命中）——成立（高/中）

- v8 D11:187、§8.3:563 写的是“从 `replay_ref` 解析 `seq` 查本地 `outbox`”，确实只取了 `seq` 丢了 `deviceId`。`replay_ref` 格式虽为 `<deviceId>:<seq>`，但 `deviceId` 没参与判断。
- v10 反例成立：设备 A、B 都有 `seq=1` 时，B 回放行的 `replayRef="<B>:1"` 会被 A 解析出 `seq=1` 查到 A 自己的 `outbox` 行；若 A 的 `seq=1` 未 ack（`status != 'acked'`），A 会把 B 的回放交易当成自己未完成的回放跳过并写入 `deferred_replay`。若 A 自己的 `seq=1` 恰好 `failed`（`status != 'acked'` 恒真），B 的这笔会被 A **无限期跳过**。换机/重装若生成新 `device_id` 而 `deferred` 里留有旧 `device_id` 的行，也会触发同类错配。
- **完整伪代码建议**（写进 D11 与 §8.3，把 `failed` 与查不到行的语义一次定死）：

```text
isReplayPending(replayRef):
  解析 replayRef 为 (refDeviceId, refSeq)；格式非法 → 返回 false 并记告警（不因此跳过他人数据）
  若 refDeviceId != sync_state.device_id → 返回 false      // 其他设备的回放，本机无对应临时行，正常 upsert
  查本地 outbox WHERE seq = refSeq：
    查到行   → 返回 (row.status != 'acked')                 // pending/pushed/failed 未解决前均保守视为 pending，防 X/Y 并存
    查不到行 → 返回 false                                   // 本机无此 seq 临时 outbox（如重建后），正常 upsert 服务端行
```

  说明：保留 `status != 'acked'`（含 `'failed'` 返回 true）是为了在本机临时行尚未解决前继续保守跳过服务端行、防止双账；失败的“重试/放弃”清理规则由 §3-N5 定义，**不要**靠把 `failed` 改成非 pending 来处理失败（否则人工处理前就会出现 X/Y 并存）。

### 2.6 其他待补充 3 项——全部成立，补充细节如下

1. **灾难恢复（成立）**：§8.4:578–581 只写了导出/导回 `outbox` 行与抬高 `max_issued_seq`，没说本地临时交易行、临时标签行、notes、`deferred_replay` 怎么恢复，也没处理“服务端已回放、本地尚未 ack 确认”的记录。建议明确区分两种恢复路径：
   - **路径 A：本地 SQLite 整库文件备份恢复**——直接整库恢复（`transaction` 临时行、`related_id` 互指、临时 `tag_index`、`notes`、`outbox`、`id_map`、`sync_state`、`deferred_replay` 一起回来），再执行 `max_issued_seq` 高水位抬升；之后正常收 ack re-key，遗留 deferred 随库恢复、不手工清空，靠修好的 B1 补应用规则自然收敛。
   - **路径 B：全新安装（本地完全丢失，只能从 bootstrap + 桶内对象重建）**——本地**没有**临时 `X1` 行。此时不能简单“把 `outbox` 导回并直接等 ack re-key”（re-key 找不到 `X1` 会失败或空转）。推荐最省事且不易错的统一规则：
     - 重建时只恢复未确认的 outbox 任务本身（原 `device_id`、原 `seq`、`local_id`、`related_local_id`、`clientSessionId`、`payload`）用于重推，**不强行在镜像表伪造临时行**；在手机 UI 把“本地无对应临时交易行的未确认 outbox 任务”单独显示为“待同步任务”列表（金额/账户/备注从 `payload` 读取展示，不计入本地已镜像流水余额，避免与服务端已落库后又从快照下来的记录重复计入）。
      - **强烈建议顺手采纳“ack 直接带两腿 `transaction` 完整行 + `notes` 完整行”**（即 review-v7 V7-1 的“方案乙”，D14 快照读回时顺手从快照取出即可，零额外 Backup 次数）：ack 在 `:569` 载荷基础上增加两腿完整交易行与 notes 完整行后——
        - 正常路径（本地有 `X1`）：re-key 单事务内删除本地临时 `X1/X2` 交易行、临时 tag_index 行与临时 notes 行，直接写入 ack 携带的服务端完整行（服务端 `CreatedUnixTime`/`UpdatedUnixTime`/`CreatedIp`/`ScheduledCreated` 当场写全），写 `id_map` 与 `outbox.status='acked'`，**不删 `deferred_replay`**（D13 不变）；
        - 重建路径 B（本地无 `X1`）：同一事务直接 upsert 服务端完整行（本地已有 `Y1` 则幂等覆盖），写 `id_map` 与 `outbox.status='acked'`，两种路径走同一套代码；
        - 紧随的补应用仍按 §2.1 的 `!isReplayPending` 过滤 + 最大 `batch_seq` 合并：因为跳过期间所有含该行的批次都会把 deferred 刷新到最新批次，deferred 里的版本不会旧于 ack 快照里该行的版本，且尚未拉取的更新批次 `batchSeq > last_batch_seq` 会在当轮 changes 阶段正常覆盖，不会版本回退，同时补齐跳过窗口内的在线编辑。
     - `max_issued_seq` 初始化：沿用原 `device_id` 时按 D18 三源取 max + 余量；生成新 `device_id` 时从 0 开始也不会撞旧账本（账本键是 `(device_id, seq)`），但未回放 outbox 必须以**原 `device_id` 与原 `seq`** 重推（与 §8.4:578 一致）。
2. **临时 ID 分配（成立，且还漏了临时 `TagIndexId`）**：
   - §7.3:467 `-(当前秒 × 1_000_000 + 设备内自增)` 未规定“设备内自增”是否持久化、是否每秒清零。进程重启后计数器归零或系统时钟回拨（NTP 校时）后，同一秒内会再次算出相同的负数 `TransactionId`——本地 `transaction` 表虽去掉了 `UNIQUE(uid, transaction_time)`（§7.1:405），**`TransactionId` 本身仍是 PK**（`models/transaction.go:128`），会直接撞主键。若“设备内自增”是全局累计计数器，又会在累计超过 `10^6` 后跨秒重叠（`t*10^6 + c` 与 `(t+1)*10^6 + c'` 在 `c ≥ 10^6` 时重叠）。
   - 方案还**完全没写本地临时 `transaction_tag_index.TagIndexId` 怎么生成**——`TagIndexId` 是 PK（`models/transaction_tag_index.go:5`），离线新增带标签交易时本地要插 `tag_index` 行供 UI 显示标签（re-key 第①步 `WHERE TransactionId = X1` 删除它们也证明这些行存在），它们必须有与服务端正数不撞、彼此也不撞的临时 `TagIndexId`。
   - 推荐统一改为**本地 SQLite 写事务内基于现有最小负数 ID 分配**（不依赖时钟与内存计数器）：
     - 新临时 `TransactionId`：`SELECT COALESCE(MIN(TransactionId), 0) FROM transaction WHERE TransactionId < 0`，`newId = min(查询结果, 0) - 1`（无历史负行时 `MIN` 为 NULL → `COALESCE` 得 0 → `newId = -1`；已有 `-1` 则得 `-2`，严格递减、永不复用）；第二腿在同一事务内紧接着再算一次（得到下一个更小的负数），两腿 `RelatedId` 互指。
     - 新临时 `TagIndexId`：同理对 `transaction_tag_index WHERE TagIndexId < 0` 取 `MIN` 减一。
     - 纯 SQLite 整库备份恢复或导回临时行后依然不会撞号，也不需要维护额外计数器列。
3. **账本与确认顺序（成立）**：
   - §8.3:536–537 与 §9.2.1:650 的“写账本 → 删 `in_flight`”必须明确写在**同一个 `state.db` SQLite 事务**里提交；若分两次提交，崩溃后会同时存在“账本已有该 seq”与“遗留 `in_flight`”，重启按现行 §9.2.1 先处理遗留 `in_flight` 就会去重试 POST 或字段匹配，违背账本权威。
   - 配套规则写死：**启动/每轮处理任何遗留 `in_flight` 的第一步是查回放账本**——若账本已有该 `(device_id, seq)` 的成功记录，直接在 `state.db` 事务内删除该 `in_flight` 行，随后只按账本 `ack_body` 补发/确保 ack 存在，**绝不进入时间窗查证或重 POST**。
   - 同理 `confirmed` 标志与 ack 对象删除的顺序见 §3-N3 的事务边界。

---

## 3. 本轮独立新发现（review v6–v10 均未覆盖，均已对照源码或方案全文核实）

按对 P1 的影响排序：N1 为代码级必失败阻塞、N2 为必触发的服务端业务拒绝约束（N1/N2 都在方案引用过的代码路径里）；N3–N6 为高优先级一致性问题；N7–N10 为中低优先级契约与工程收口。

### 3.1 N1（阻塞，代码已证）：daemon 回放 POST 未要求携带时区请求头，服务端会直接拒绝

- **源码证据**：
  - 创建路由为 `POST /api/v1/transactions/add.json`（`cmd/webserver.go:323` `apiV1Route := apiRoute.Group("/v1")`、`:404` `POST("/transactions/add.json", ...)`；前端调用见 `src/lib/services.ts:698-699`）。
  - `pkg/api/transactions.go:1287-1291`：`TransactionCreateHandler` 在建账前调用 `c.GetClientTimezone()`，若返回 err 直接返回 `errs.ErrClientTimezoneOffsetInvalid`。
  - `pkg/core/context_web.go:221-239`：`GetClientTimezone()` 先读请求头 `X-Timezone-Name`（常量 `:31`），非空且 `time.LoadLocation` 成功才直接用；否则走 `:232` 的 `getClientTimezoneOffset()`。
  - `context_web.go:258-267`：`getClientTimezoneOffset()` 读取请求头 `X-Timezone-Offset`（常量 `:28`）并做 `strconv.Atoi(value)`——**请求头缺省时 `value` 为空字符串，`Atoi("")` 返回错误** → `GetClientTimezone` 返回 err → 创建接口返回 `ErrClientTimezoneOffsetInvalid`。即两个头都不给（或给非法值）时**必失败**。
- **方案现状**：全文检索 `X-Timezone` / `Timezone-Offset` **0 命中**。§8.3/§9.2 只写了 `Bearer API Token` 和 `localhost:8081`。按现稿实现，daemon 第一笔回放 POST 就会因缺时区头被拒，并落入 §10:673“回放参数校验失败 → outbox failed 人工处理”，误导用户去改账而不是修 daemon 请求头。
- **修法**（写进 §8.3 daemon 流程、§9.2“写生产库”行、§17 任务 10、§16 spike 第 6 项）：
  - daemon 每次 `POST /api/v1/transactions/add.json` 除 `Authorization: Bearer <API Token>`、`Content-Type: application/json` 外，**必须携带 `X-Timezone-Offset: <payload.utcOffset>`**（单位分钟：`models/transaction.go:169` `min=-720,max=840`，`context_web.go:238` `int(utcOffset)*60` 证实单位为分钟）；也可同时带 `X-Timezone-Name`（IANA 时区名，非空且合法时服务端优先用它，`context_web.go:222-229`）。
  - 建议 `X-Timezone-Offset` 取 outbox `payload.utcOffset`（离线记账发生地的偏移），与 `payload.utcOffset` 落库的 `TimezoneUtcOffset`（`api/transactions.go:3518`）保持一致，跨时区旅行时语义最统一。
  - `X-Timezone-Offset` 是 HTTP 头、不属于 `TransactionCreateRequest` JSON 字段，由 daemon 从 `payload.utcOffset` 映射写入请求头，不能把 `payload` 原样 POST 漏掉头。

### 3.2 N2（高，代码已证）：普通交易早于账户既有 `MODIFY_BALANCE` 必被拒——N6 引了该段行号却漏读 `else` 分支

- **源码证据**（就在方案 N6 引用的 `transactions.go:2737-2769` 后半段 `:2755-2769`）：
  ```go
  } else { // Not allow to add transaction before balance modification transaction
      // :2758-2761 条件：uid=? AND deleted=? AND type=MODIFY_BALANCE AND transaction_time>=?
      // 其中 account_id 对普通交易查 sourceAccount.AccountId，对转账查 (account_id=source OR account_id=destination)（:2759）
      → 若存在则返回 errs.ErrCannotAddTransactionBeforeBalanceModificationTransaction（:2768）
  ```
  精确含义：**任何非 `MODIFY_BALANCE` 交易（收入/支出/转账）若其归一后 `transaction_time`（= `payload.time * 1000`）小于或等于源账户（转账含目标账户）任一未删 `MODIFY_BALANCE` 的 `transaction_time`，服务端一律拒绝创建**。等价地：普通交易时间必须**严格晚于**源账户及目标账户所有未删 `MODIFY_BALANCE` 的最大 `transaction_time`。
- **触发场景**：N6 只禁止了“手机离线新建 `MODIFY_BALANCE`”，但没限制账户里之后出现更晚时间的 `MODIFY_BALANCE`：
  - 用户 12 月 20 日在外离线记了 5 笔支出（`payload.time` 在 12 月 20 日）；
  - 12 月 21–22 日用户通过网页版（Mac 在家开机、或另一在线设备）对该账户做了**余额调整（产生新的 `MODIFY_BALANCE`）**，时间晚于 12 月 20 日（或某账户期初余额时间本身就设得比离线补记账晚）；
  - 回家后 daemon 按原时间回放这 5 笔 → **全部被服务端拒绝** `ErrCannotAddTransactionBeforeBalanceModificationTransaction` → outbox failed。
  - 这是 G1/G2“出远门记账、回家追平”在真实使用中完全可能遇到的业务约束，而行号早已写在 N6 引文里。
- **修法**：
  - 在 §1.1、N6、§10 失败表、§15 风险表写明这条约束的精确条件（普通交易 `payload.time*1000` 必须严格大于源/目标账户所有未删 `MODIFY_BALANCE` 的最大 `transaction_time`）。
  - daemon 回放前做**快照预检**：从当前快照查出源账户（转账含目标账户）最大 `MODIFY_BALANCE.transaction_time`，若 `payload.time * 1000 <= 该最大值`，直接给出明确失败原因码（如 `before_balance_modification`），不盲发 POST（预检仅用于改善提示，最终以服务端响应为准）。
  - 手机端提供两条明确人工路径：① 用户在 App 内确认**修改记账时间**到 `max(原时间秒, floor(最晚MODIFY_BALANCE.transaction_time/1000) + 1)`（改时间属于改变账目事实，必须用户显式确认，daemon 不得静默改时间绕过约束）后走 N5 的重试流程；② 放弃本地这笔（走 N5 放弃清理）。§5 验收补一条“离线期间网页版做了余额调整 → 回放给出明确提示、不静默丢账、用户确认改时间后能入账且余额一致”。

### 3.3 N3（高）：S3 LIST 未规定分页 + `changes/` P1 全保留 + key 以 `<ts>` 开头 → 超 1000 个对象后手机静默停止同步；`confirm/` 对象无人删除 → 约一个月后 LIST 漏新确认

- **全文检索确认**：方案对 `IsTruncated` / `Truncated` / `ContinuationToken` / `continuation-token` / `start-after` **全部 0 命中**；文中“分页”均指交易列表业务分页。而 S3 兼容 LIST 单页上限通常为 **1000 个 key**，超出需带 `ContinuationToken` 翻页。
- **缺陷 a：`changes/` 在 P1 永不清理**（§8.3:571“P1 全保留…P2 compaction”），key 格式为 `changes/<13位毫秒ts>-<8位零填充batchSeq>.json`（§8.2:518）：
  - `<ts>` 在 key 最前 → S3 LIST 按字典序返回即**最老的批次排在最前**。
  - 手机 §8.3:546“筛选 `batchSeq > last_batch_seq` 的新批次”：若实现者只调一次 `LIST changes/`，永远只拿到最老的前 1000 个 key。手机追上这批 key 后，之后每次同步都拉到同一批老 key、`batchSeq > last_batch_seq` 结果恒为空——**批次 #1001 及以后的变更永远拉不到，且界面无任何报错（静默漏同步）**。
  - 1000 个批次来得比直觉快：每次产生非空 diff 的回放或网页改动都生成 1 个 changes 对象；每天 20–50 个变更批次，20–50 天就破 1000。
  - 即便做了全量分页，`<ts>` 在 `<batchSeq>` 前也让 `start-after = last_changes_key` 不可靠（NTP 时钟回拨时新批次 `<ts>` 更小，字典序排在 `last_changes_key` 之前会被 `start-after` 跳过）。且 §8.3:557 说“key 仅作对象定位”，若手机不从 key 解析 `batchSeq`，GET 之前无法知道 key 的 `batchSeq`，只能把全部候选对象 GET 下来再按信封 `batchSeq` 过滤，浪费请求。
- **缺陷 b：`confirm/` 对象只增不减，且 daemon 未定义已处理去重**：
  - §8.3:541 手机每次同步 PUT `confirm/<deviceId>/<ts>.json`（§8.5:602 按“手机每次同步 1 次 PUT”、每天约 30 次估算）。
  - §8.3:570 只写 daemon 据此删 `acks/` 并置 `confirmed=true`，**全文没有任何地方删除 `confirm/` 对象，也没写 daemon 记录已处理过的 `confirm` key/水位**。
  - 后果一：daemon 每轮 LIST `confirm/` 都重复拉回全部历史确认对象重复处理。
  - 后果二：按每天 30 个算，**约 34 天后 `confirm/` 超过 1000 个对象**。若 daemon LIST 未分页，只能看到最老 1000 个已处理确认，新确认永远读不到 → `confirmed` 永不更新为 true → `acks/` 不被清理且 D15 不断重发 ack。同理 `outbox/` 或 `acks/` 未清理对象超 1000 时，`acks/` 的 D15 补发判断（“LIST 结果里对象是否仍在”）也会因翻页缺失误判“对象已丢”而重复 PUT。
- **修法**（写进 §8.2、§8.3、§8.5、§9.1、§14、§17）：
  1. **所有 S3 LIST 调用（手机与 daemon 的 `outbox/`、`acks/`、`changes/`、`confirm/`）都必须循环处理分页直到 `IsTruncated == false`**（携带 `ContinuationToken`）。写进 §8.3 要点与 §14 单测（模拟 >1000 key 的分页 LIST 响应）。
  2. **changes key 改为 `batchSeq` 在前**：`changes/<12位零填充batchSeq>-<13位毫秒ts>.json`（`batchSeq` 位数与 outbox/acks 统一为 12 位即可）。这样：
     - key 字典序严格等于 `batchSeq` 数值序（不受时钟回拨影响）；
     - 手机配合 `start-after = last_changes_key` 并循环处理分页，只增量 LIST 新批次；
     - 手机 LIST 时无需 GET 就能从 key 解析 `batchSeq` 做筛选与排序（信封内 `batchSeq` 保留并做一致性校验），然后只 GET 需要的批次；`last_changes_key` 更新为本次已应用最大 `batchSeq` 对应的 key，`last_batch_seq` 同步推进，二者严格一致。尚未实施，无旧数据迁移问题。
  3. **消费后删除 `confirm/` 对象并写死崩溃安全顺序**（最小改动，保留现有对象格式）：
     - 手机侧：仅在有“已本地应用但尚未成功 PUT confirm 的 ack”时 PUT `confirm/<deviceId>/<13位毫秒ts>.json`（同一毫秒多个可用序号后缀防覆盖；内容 `{deviceId, ackedSeqs}`，无待确认项不发空确认）。
     - daemon 侧（持 `flock`）：分页 LIST `confirm/` → 逐个处理：先在 `state.db` **单事务**把 `ackedSeqs`（以及 N5 的 `ignoredSeqs`）对应账本行 `confirmed=true` → 提交后删除对应 `acks/<dev>/<seq>.json`（及 `ignoredSeqs` 残留 `outbox/` 对象）→ 最后 `DELETE` 该 `confirm/` 对象。
     - 崩溃安全性：若提交 `confirmed=true` 后在删 `acks` 或删 `confirm` 前崩溃，下轮重读同一 `confirm` 对象，重复置 `confirmed=true` 和重复 DELETE `acks` 均幂等（S3 DELETE 不存在的 key 也成功）；**绝不能反过来先删 `confirm/` 再提交 `confirmed=true`**（崩溃丢确认会让 `confirmed` 永停 false）。同理 daemon 处理 `outbox/` 时先落账本+补 ack 再 DELETE `outbox`（现有顺序已对），处理 `acks/` 删除时先本地 `confirmed=true` 落库再删桶内 `acks`。
  4. **§8.5 配额口径别改错**：七牛 PUT/DELETE/LIST 免费额度按**请求次数**计费而非返回 key 数；改为“有确认才发 + 消费即删”主要是防对象堆积与分页漏读，LIST 调用次数估算仍按 §8.5 现有约 4 万次/月口径即可（若手机不发空确认，手机 `confirm` PUT 次数略降、结果更稳），补一句“`confirm/` 消费即删不堆积，避免因超 1000 key 产生额外分页 LIST”。

### 3.4 N4（高，代码已证）：§7.4 本地余额 Σ 公式列引用错误，跨币种转账与非期初余额调整会算错

- **方案原文**（§7.4:479）：“本地余额 = Σ 全部未删除流水的有向金额（含 MODIFY_BALANCE）；跨币种转账按 `RelatedAccountAmount` 分别计入两条腿”。
- **源码真值**（服务端从流水累加余额的实现 `services/transactions.go:145-155` 与 `:240-250` 完全一致，并与创建时增量更新 `:2887-2951`、删除时反向更新 `:2035-2085` 逐项对应）：
  - 每一行流水**只影响它自己的 `AccountId` 这一个账户**（不同时往 `RelatedAccountId` 再记一笔——转账的另一腿已经作为独立一行存在于 `transaction` 表中）：

    | DB `type` | 名称 | 对 `row.AccountId` 账户余额的贡献 |
    |---|---|---|
    | 1 `MODIFY_BALANCE` | 余额修改 | **`+ row.RelatedAccountAmount`**（注意不是 `Amount`） |
    | 2 `INCOME` | 收入 | `+ row.Amount` |
    | 3 `EXPENSE` | 支出 | `- row.Amount` |
    | 4 `TRANSFER_OUT` | 转账主腿（转出） | `- row.Amount` |
    | 5 `TRANSFER_IN` | 转账第二腿（转入） | `+ row.Amount` |

  - **为什么 `MODIFY_BALANCE` 必须用 `RelatedAccountAmount`**：非期初余额修改的 `Amount` 是**调整后的目标余额**，`RelatedAccountAmount` 才是**实际增减差额**（`transactions.go:2747` `relatedAccountAmount = transaction.Amount - sourceAccount.Balance`，`:2753-2754` 入库；创建 `:2890` 与删除 `:2038` 都用 `RelatedAccountAmount` 增减账户余额）。只有建账户时的期初那条恰好 `Amount == RelatedAccountAmount`（`accounts.go:287-289`）。N6 虽禁止离线新建 `MODIFY_BALANCE`，但 P1 全量镜像必须包含**网页版做过的所有 `MODIFY_BALANCE`**，按 `Amount` 算就会直接把目标余额当成增量累加，错得离谱。
  - **为什么转账不能“两条腿按 `RelatedAccountAmount` 计”**：看 `GetRelatedTransferTransaction`（`transactions.go:2237-2241`）第二腿行字段：
    - 第二腿 `AccountId` = 目的账户（`orig.RelatedAccountId`），第二腿 `Amount` = 目的币种金额（`orig.RelatedAccountAmount`）；
    - 第二腿的 **`RelatedAccountAmount` 列装的反而是源账户币种金额**（`orig.Amount`）！
    - 若对第二腿行把 `RelatedAccountAmount` 计入其 `AccountId`（目的账户），跨币种转账会把**源币种金额加进目的账户**；若对每行同时往 `AccountId` 和 `RelatedAccountId` 各记一笔，两条腿又各记了两次（重复一倍）。按上表“每行只对 `row.AccountId` 按 DB `type` 取值”，主腿在源账户记 `-Amount`、第二腿在目的账户记 `+Amount`，跨币种自动正确且不重复。
- **修法**（写进 §7.4 与 §14 单测）：
  - 用上表替换 §7.4:479 的文字：`accountBalance(accId) = Σ contribution(row)`（`row` 取 `transaction` 中 `AccountId == accId AND Deleted == false` 的行），仅对 `deleted == false` 的账户展示与汇总（账户软删时服务端已把 `balance` 清零并软删其残余期初流水，`accounts.go:756,764-784`）。
  - 各账户余额以各自币种计；首页/账户页若做多币种汇总展示，复用前端现有的汇率/汇总口径，不要跨币种把 `Amount` 直接相加。
  - §14 补单测：非期初 `MODIFY_BALANCE`（如余额 100 调到 80：`Amount=8000, RelatedAccountAmount=-2000`）+ 跨币种转账两腿 + 软删交易，本地 Σ 结果与服务端 `account.balance` 对拍一致。

### 3.5 N5（高）：失败回放在 daemon 侧未闭环，手机“改时间重试”会撞旧账本空转；“放弃”与 `ack.localId` 来源未定义

- **方案矛盾与空白**：
  1. §7.3:475 写“回放前查账本，命中即跳过回放”，D15（:475、:561）写“桶内 ack 缺失且 `confirmed=false` → 直接用账本里的 `ack_body` 重新 PUT”。账本有 `status` 字段（:475），但“命中跳过”和“补发 `ack_body`”都没按账本 `status` 区分成功还是失败。
  2. 手机收到失败 ack 把本地 `outbox` 标 `failed`（§8.3:540），App 提供“改时间重试/放弃”（:540、:560、§10:672–673、§5:315），但状态机缺失：
     - 若重试复用**同一个 `seq`** 重推 `outbox/<dev>/<seq>.json`：daemon 查账本 `(device_id, seq)` **已有记录** → 按“命中即跳过回放”**不再 POST**，D15 还会把账本里旧的**失败 `ack_body`** 再发一遍 → 手机永远收到同一个失败，**重试空转**。
     - 若 daemon 失败时**不写账本也不删桶里 `outbox`**：daemon 每 5 分钟 LIST 都会再看到它，无限自动重放注定失败的交易。
     - 失败 ack 发了之后，桶里的 `outbox` 对象删不删、`in_flight` 删不删（何时删），§8.3:537-538 只写了成功路径。
     - “放弃”：若不删本地 `X1` 临时交易（含 `X2`、临时标签、notes），这笔服务端根本没有的账会永远留在手机列表与本地 Σ 里；若删了本地但桶里还有 `outbox` 或 daemon 还会补发旧 ack，又会引发混乱。
  3. **`ack.localId` / `relatedLocalId` 来源未指明**：ack 载荷（§8.3:569）含 `localId`、`relatedLocalId`，但 `TransactionCreateRequest`（`models/transaction.go:165-181`）与 `ToTransactionInfoResponse`（`:429-451,683-699`）都**没有这两个字段**——POST 响应和快照里都没有，daemon 必须从**桶内 outbox 对象的外层包装字段**读取原样回传（§8.2:514 只笼统写“含完整创建参数+临时ID”）。

- **修法（完整闭环状态机，写进 §7.2、§8.2、§7.3 幂等段、§8.3、§10:672–673,693、§15）**：
  1. **outbox 对象信封明确**：`outbox/<dev>/<12位零填充seq>.json` 内容为 `{v, deviceId, seq, localId, relatedLocalId, clientSessionId, createdAt, payloadHash, payload}`；其中 `payload` 严格等于 `TransactionCreateRequest` JSON（`payload.time` 为 Unix 秒，`payload.clientSessionId` 与外层一致；外层 `localId`/`relatedLocalId` 不混进 `payload` 语义）。daemon 写 ack 时从外层信封回填 `deviceId, seq, localId, relatedLocalId`。
  2. **回放结果三分法写入账本 `status`**：
     - `success`：服务端创建成功且 D14 快照读回齐全 → 账本存完整成功 `ack_body`、`confirmed=false`；`写账本` + `删 in_flight` 同一 `state.db` 事务提交；随后确保 `PUT acks` 成功 → 更新 `device_state`（见 N8 顺序）→ `DELETE` 桶内 `outbox`。账本命中 `success` → 跳过 POST，仅确保 ack 存在。
     - `failed`：**仅限收到服务端明确业务/参数拒绝响应**（HTTP 明确返回业务错误码，服务端 `DoTransaction` 已整体回滚，`transactions.go:644-646`，无任何残留行）→ 在 `state.db` **单事务**写账本 `status='failed'` + 失败 `ack_body`（`confirmed=false`）+ 删 `in_flight`；随后 PUT 失败 ack 成功 → DELETE 桶内对应 `outbox` 对象。之后若再 LIST 到同 `(device_id, seq)` 的 outbox（例如重推）：比较 `payloadHash`——与账本相同则**不重新 POST**（只按 D15 确保失败 ack 在桶内可拉，补发的是失败 ack 且手机对 `failed`/`abandoned` 幂等忽略，见 N6）；不同则视为新重试内容处理（正常流程手机重试用新 `seq`，不会走到这里）。
     - `unknown`：POST 超时、连接断开、5xx/网关错误（不能排除已落库）、daemon 崩溃恢复遗留 `in_flight` 等**结果不确定**情况 → 账本**不写 `failed`**，按 §2.2 转 `unknown` 人工查证；`unknown` 未人工结论前**绝不自动重 POST，也不给手机发“确定性 failed”诱导用户重试**（可发状态提示告知“结果核查中，请勿重复提交”，或在 App 本地显示“同步核查中”）。
  3. **手机“重试”状态机（仅允许对本地 `outbox.status == 'failed'` 的确定性失败，或未推送的 `pending`）**：在本地 SQLite 一个事务里：
     - 旧 `outbox` 行 `status` 改为 `'abandoned'`（可附 `last_error` 注记 superseded by `newSeq`）；
     - 用 `max_issued_seq + 1` 分配**新 `seq`**（同事务更新 `max_issued_seq`）插入**新 `outbox` 行**，**沿用原 `local_id` 与 `related_local_id`**（本地临时交易 `X1`/`X2` 不动，UI 无感），`payload` 用修改后的参数（若改了 `time`，同事务更新本地临时行 `transaction_time`），生成新 `clientSessionId`；
     - 把旧 `seq` 加入下次 `confirm` 的 `ignoredSeqs`，daemon 收到后将旧 seq 账本 `confirmed=true`、删除残留 `acks` 与桶内旧 `outbox`。
     新 `seq` 在 daemon 账本必未命中 → 正常 POST；ack 带回 `localId = X1` → 正常 re-key（N6 保证旧 seq 迟到 ack 被忽略）。
  4. **手机“放弃”（仅允许对确定性 `failed` 或确认未被推送过的 `pending`）**：本地单事务删除临时交易 `X1`（及 `X2`）及其本地临时 `tag_index`、`notes` 行，清理对应 `id_map`（若有），`outbox` 行标 `'abandoned'`，重算本地余额，并通过 `confirm` 的 `ignoredSeqs` 通知 daemon 忽略并清理桶内残留。对 **`pushed` 但非确定性失败 / `unknown` 未决** 的行**禁止直接放弃**（必须先确认服务端未落库，否则本地删了而服务端有这笔会造成永久不一致），写进 §10。

### 3.6 N6（中-高）：手机重复应用同一 ack 不幂等——`confirm/` 发送失败/崩溃必然重收，二次 re-key 撞 PK 并队头阻塞

- **触发路径很日常**：
  - §8.3:539–541 流程：拉 ack → 本地 re-key + `outbox.status='acked'`（提交）→ PUT `confirm/`。
  - 手机在本地 re-key 提交之后、PUT `confirm/` 成功之前 **杀 App / 断网 / PUT 失败** → 下一轮 LIST `acks/`，**该 ack 对象仍在桶里**（daemon 收到 `confirm/` 才删它）→ 手机第二次处理同一个 ack。
  - daemon 侧若删了 `acks` 对象后崩溃在置 `confirmed=true` 前，D15 也会从账本重 PUT 旧 ack，手机同样重收。
- **后果**：v8 re-key（§7.3:470）**非幂等**：
  - ① 按 `X1` 删临时 tag_index 删不到；② 插入 `serverTagIndexes` 时其 `TagIndexId` 在第一轮 re-key 已插入 → **撞 `TagIndexId` PK → 整体回滚**；
  - ③ `UPDATE transaction SET TransactionId=Y1 WHERE TransactionId=X1` 影响 0 行；
  - 手机按 `seq` 升序逐个处理 ack，这条重复 ack 若抛错中断循环（或每轮必失败），会**挡住后面所有更大 `seq` 的 ack（队头阻塞）**。
- **修法**（写进 §8.3 PULL acks、§7.3 第 4 条、§14 单测）：
  1. **入口幂等短路**：按数值 `seq` 升序逐个处理 ack 时先查本地 `outbox`（按 `seq`）与 `id_map`：
     - 本地 `outbox.status == 'acked'` 或 `'abandoned'`，或 `id_map` 已有该 `local_id → 相同 server_id` 映射：**跳过 re-key**，不报错、不中断后续 seq，把该 `seq` 并入本轮补发的 `confirm` `ackedSeqs`（正是清理桶里残留 ack 所需的确认）。
     - ack 为失败且本地该 `seq` 已是 `failed` 或 `'abandoned'`：同样幂等跳过（不重复弹错、不覆盖用户的新草稿/新 outbox）。
     - 失败 ack 首次到达：仅当本地 `outbox.seq` 当前不是 `'abandoned'`（未被新 seq 取代）才置 `'failed'` 并展示错误。
  2. **re-key 事务内部可重入兜底**：
     - 进入 re-key 先查本地 `X1`：若 `X1` 不存在（如整库重建路径 B 或已 re-key 过）而服务端完整行已知（或 ack 已按 §2.6 增强携带两腿 `transaction` + `notes` 完整行），直接 upsert 服务端完整行并置 `outbox.status='acked'` + 写 `id_map`，不执行按 `X1` 改主键的 `UPDATE`。
     - 正常 re-key 时：tag_index 在同一事务内按 `TransactionId IN (X1, Y1)` 先删本地旧行（连同可能的残留目标行），再插入/UPSERT ack 的 `serverTagIndexes`；`notes` 若走主键 `UPDATE` 改为“先删 `TransactionId IN (X1,Y1)` 再插 notes（或 UPSERT）”，避免 `Y1` notes 已存在时 `UPDATE X1→Y1` 撞 PK（`models/transaction_notes.go:9`）。
  3. **漏发 `confirm` 自愈**：`outbox` 增加本地列或单独小表维护 **`pending_confirm_seqs`**（本地持久化）：re-key 置 `outbox.status='acked'` 的同一事务里把 `seq` 加入；PUT `confirm` 成功后清空已确认上报的部分；启动/每轮幂等短路遇到桶内仍存在的已 `acked` seq 时也会把它重新加入。这样无需全表扫 `outbox`、不丢确认，也不会无限增长。

### 3.7 N7（中）：§10:671“在线编辑走服务端”与 F8/§6.4/§16 冲突；`services.addTransaction` 的本地返回契约未定义

- **文本冲突**：
  - §6.4:372（F8）与 §17 任务 6（:822）明确：“P1 手机壳内本地模式恒定启用（无论在线离线）……**不存在在线直连后端写交易的分支**”。
  - §10:671 却仍写：“P1 手机改旧记录 | 不允许（离线只新增）；**在线编辑走服务端**，changes 覆盖回手机”。
  - N3（:166）与 §16 第 2 项（:796）写的是“离线编辑/删除交易（P2/P3）”“编辑删除回家在线做”（指回家用**网页版**改）。
  - 若实现者照 §10:671 给 `modifyTransaction` 留了在线直连分支：① 本地模式已短路 token 刷新（§6.4:372,376），NORMAL token 过期后直连返回 `202003`，而鉴权清态+reload 又被本地模式拦截 → 静默失败；② 直连成功后本地要等下一轮 daemon diff + changes 才更新，期间本地与服务端不一致；③ 破坏唯一写路径。
  - **修法**：§10:671 改为“**P1 手机端编辑/删除交易一律禁用（无论在线离线），入口置灰并提示去网页版操作；仅开放新增收入/支出/转账**”。同时 `services.ts` 本地适配器对 `modifyTransaction`、`deleteTransaction`、批量修改/删除、`addTransactionBatch` 等写方法显式拒绝（返回业务错误、绝不直连后端）。与 N3、§16 第 2 项一致。
- **`services.addTransaction` 本地返回体契约（前端联调必踩）**：
  - `src/stores/transaction.ts:1276` 调 `services.addTransaction(transaction.toCreateRequest(clientSessionId))`，`:1284-1294` 要求 `response.data.success && response.data.result` 并执行 `Transaction.of(data.result)`（`src/models/transaction.ts:324-342`），`:1297` 用 `transaction.sourceAccountId` 更新最近账户，`:1299-1315` 触发列表/账户/overview 失效标记。
  - `TransactionInfoResponse` 必需字段（`models/transaction.go:429-451` + `src/models/transaction.ts:15-33,47-58,324-342`）：
    - `id`（string，本地临时行填**负数临时 ID 字符串**）；
    - `timeSequenceId`（string，= 本地 `transaction_time`）与 `time`（number，Unix 秒 = `floor(transaction_time/1000)`）**两个都要给**（前端 `Transaction` 同时持有这两个字段，`timeSequenceId` 驱动列表分页游标 `nextTimeSequenceId`，`time` 驱动 `toCreateRequest` 与显示）；
    - `type`（**API `TransactionType` 1–4，不是 DB `TransactionDbType` 1–5**：DB `TRANSFER_IN=5` 与 `TRANSFER_OUT=4` 映射到 API 都是 `4`（`models/transaction.go:85-99`）；`TRANSFER_IN` 行的 `sourceAccountId`/`sourceAmount`/`destinationAccountId`/`destinationAmount` 还要按 `ToTransactionInfoResponse` `:657-672` 交换映射，手机本地列表若与列表 API 一致只按主腿 `noDuplicated` 返回则主要处理 `TRANSFER_OUT`，但若返回第二腿必须做 `:663-672` 映射）；
    - 其余 `categoryId`（string）、`utcOffset`、`sourceAccountId`（string）、`sourceAmount`、`destinationAccountId`、`destinationAmount`、`hideAmount`、`tagIds`（string[]）、`comment`、`notes`、`editable` 及前端 store 需要的关联展示对象（`category`/`sourceAccount`/`destinationAccount`/`tags`，视各调用处是否自己拼接而定）。
  - 前端 `toCreateRequest`（`src/models/transaction.ts:235-252`）发出的 `time` 就是 Unix 秒（来自 `TransactionInfoResponse.time`，`models/transaction.go:688`），与方案 §7.5“`payload.time` 为 Unix 秒”一致 ✅。建议把上述返回字段映射契约写进 §6.4 `services.ts` 行或 §7.1 末尾。

### 3.8 N8（中）：daemon `state.db` 丢失无灾备方案（账本与 `batchSeq` 高水位只在 Mac 本地）；`device_state` 写入顺序与 404 细节

- **§15:788 表述不准确**：“Mac 磁盘损坏 | 高→低 | …落地后七牛天然全量副本”——桶里保存的是生产账本数据与同步日志，**不是 daemon `state.db` 的副本**：
  1. **回放账本映射 `(device_id, seq) → serverIds` 在桶内无持久副本**：桶里 `outbox` 回放后 DELETE（§8.3:538），`acks` confirm 后 DELETE（:570）。Mac 磁盘损坏/重装导致 `state.db` 丢失时，已删 outbox 的映射永久丢失；重推旧 outbox 无法被账本去重（D9 失效），未 confirm 的 ack 也不能再用账本 `ack_body` 补发（D15 失效）。
  2. **`batchSeq` 计数器丢失重置会静默锁死所有手机增量同步**：`batchSeq` 存 `state.db`（§9.1:618），若重建后从 1 重排，而手机 `last_batch_seq` 已是几百/几千（§8.3:546 只收 `batchSeq > last_batch_seq`），则新批次全被手机当旧批次过滤，**所有手机静默停止同步且无报错**。
  3. `confirmed` 与快照指纹同样在 `state.db` 丢失（指纹可靠重拍快照重建，账本与 `batchSeq` 不能）。
- **修法**（写进 §9.1、§8.3、§8.4 增“daemon `state.db` 损坏恢复”、§15:788）：
  - **`batchSeq` 高水位异地持久化到桶内固定 key**：新增 `daemon_state.json`（`{lastIssuedBatchSeq, updatedAt}`，固定 key 覆写，无需 LIST）。每轮在 `state.db` 分配落库新 `batchSeq` 后、PUT changes 前更新它（桶内值允许超前已发出的 changes 批次——跳号无害、重号危险，与 §8.3:567 原则一致）。
  - **恢复时 `batchSeq` 起点**：`max(桶内 daemon_state.json.lastIssuedBatchSeq, 完整分页 LIST changes/ 解析出的最大 batchSeq) + 安全余量（如 1000）`，确保新批次一定大于所有手机 `last_batch_seq`。
  - **账本与指纹恢复**：`state.db` 定期（如每天）备份到私有桶 `daemon-backup/state-<日期>.db.gz`（含账本/`ack_body`，属敏感数据，仅限私有桶权限、不入 git）；若备份也丢失，写明人工恢复流程：“以当前生产库重拍 bootstrap（按 §2.3 绑定游标与恢复后的 `batchSeq` 起点）供手机重新对齐；桶内残留 `outbox/` 先冻结并人工逐笔与网页核对后再决定删或留，绝不自动重推；`in_flight` 按人工核对结果补账本”。修正 §15:788 风险描述。
- **`device_state` 两处小补强（D18 / F2 收尾）**：
  1. §8.3:538 当前顺序是 `PUT acks → DELETE outbox → 更新 device_state`。**把更新 `device_state/<dev>.json` 挪到 `DELETE outbox` 之前**（账本提交后即可写，`maxReplayedSeq` 取账本中该设备已持久化的最大回放 seq）。否则大批次（如积压 300 笔）回放中途崩溃，桶内 `outbox` 已删一部分而 `device_state` 尚未更新，`maxReplayedSeq` 落后可能超过 D18 固定余量 `+100`（§8.4:580）。先写 `device_state` 再删桶内 `outbox`，可保证“桶内已删 outbox 的 seq 一定 ≤ 桶内 `maxReplayedSeq`”，`+100` 余量成为纯保险（账本仍在时重推同 seq 也会被账本拦住不双账，但重建高水位应当精确）。
  2. §8.4:579 GET `device_state/<deviceId>.json` 遇 **404（从未写过）按 `maxReplayedSeq = 0` 处理**，不得因 404 中断重建。

### 3.9 N9（中）：前端本地模式适配边界重叠且有漏项；图片 `<img>` 与自定义图标不经 axios；`user` 密码哈希会被导出到桶

- **9a. `services.ts` 适配器与“改 store 内部”双层并行，容易漏调用点**：
  - §6.4:372 说 `services.ts` 适配“所有交易读走 repo、写走本地库 + outbox”，同表 :373–375 又要改 `transaction.ts` 两个 load、`account.ts` load、`overview.ts` 7 个接口，:380 规定“除上表外不改老文件”。
  - **建议写死单一路由边界：以 `src/lib/services.ts` 作为本地模式的唯一路由拦截层**——本地模式下所有已镜像数据的 `services.*` 读方法、`addTransaction`、`getProfile`、`getAllUserCustomIcons` 等统一在这里改走 `src/offline/` repo，并返回与线上一致的 `ApiResponse` 包装结构；store 层尽量不改（只有 store 自身的分页参数透传确实无法在 `services.ts` 参数层映射时才改，并同步更新 §6.4 表）。
  - 按源码核对，若只改表内几处会漏掉以下已验证调用点（飞行模式冷启动就会触发）：
    - **`getAllTransactionTemplates`（模板）**：`src/views/mobile/HomePage.vue:163` 首页 `init()` 的 `Promise.all` 包含 `transactionTemplatesStore.loadAllNormalTemplates({ force: false })`（`src/stores/transactionTemplate.ts:90` → `services.getAllTransactionTemplates`）。`transaction_template` 虽在 §7.1 镜像表中，但 `transactionTemplate.ts` 不在 §6.4 可改表内；`HomePage.vue:174-179` 对任一 reject 执行 `showToast(...)` → **违反 §5“飞行模式首页不出现报错提示”**。在 `services.ts` 拦截该方法走本地 `transaction_template` 表即可不改 store。
    - **`getProfile`（用户偏好）**：`src/stores/user.ts:182` `getCurrentUserProfile` → `services.getProfile()`。语言、默认币种、日期/金额格式、`transactionEditScope` 等依赖用户资料；`user` 表已在镜像表中，本地适配器用镜像 `user` 行组装 profile 响应即可。
    - **`getTransaction`（交易详情）**：`src/stores/transaction.ts:1231` 详情页调用（§6.4 `transaction.ts` 行只列了两个列表 load），统一在 `services.ts` 拦截即可覆盖。
    - **`getAllUserCustomIcons` 与自定义图标 URL**：`src/components/base/ItemIconBase.ts:158-162` 对任何 `iconType === 'user-custom'` 的图标在 `watch` `immediate: true` 里调用 `customIconsStore.loadAllCustomIcons({ force: false })`，**未接 `.catch()`**；内部调 `services.getAllUserCustomIcons()`（`src/stores/userCustomIcon.ts:64`）。`user_custom_icon` 不在 §7.1 的 10 张镜像表中：
      - 冷启动飞行模式下请求失败 → `loadAllCustomIcons` reject（`:106-111`）且 `ItemIconBase.ts:160` 无 `.catch`（全仓 `unhandledrejection` 监听 0 处）→ 未捕获 Promise rejection（日志噪音）；
      - 若 `customIconsStore` 内存已有图标缓存，`getUserCustomIconUrl` 返回后端 `originalUrl`，`src/components/mobile/ItemIcon.vue:2-6` `v-if="customIconUrl"` 直接渲染 `<img :src="customIconUrl">` → 离线加载失败显示破图/空白容器，不会自动回退到 `v-else-if="!customIconUrl"` 的 `f7-icon`。
      - **P1 简单修法**：`user_custom_icon` 不纳入离线镜像，本地模式在 `services.ts` 对 `getAllUserCustomIcons` 直接返回成功空列表（结构与 `userCustomIcon.ts:71-91` 读取的 `data.result.items` / `expiresAt` 对齐，`expiresAt` 给足够大的未来秒数）——`allCustomIcons` 为空后 `getUserCustomIconUrl` 返回 `undefined`，`ItemIcon.vue` 自然回退默认 `f7-icon`，不发请求也不破图，`ItemIconBase.ts` 无需改动。
- **9b. 附件图片 `<img>` 直连后端，在 `services.ts` 写“图片请求短路”拦不住**：
  - §6.4:372 把“图片请求在本地离线时直接返回空/占位，不请求 `/pictures/*`”写在 `src/lib/services.ts` 行里。但 `services.ts` 只有上传图片（`:812`）和清理未用图片（`:820`），**没有获取图片内容的方法**；`src/stores/transaction.ts:1903-1909` `getTransactionPictureUrl` 原样返回 `pictureInfo.originalUrl`（带 query token 的后端 URL），组件按 URL 用 `<img>` 直连加载，**不经过 axios 和响应拦截器**。
  - 离线时 `<img>` 轻则破图（违反 N5/§5“不出现破图”），重则连接超时挂起；本地模式“在线”但 Mac 关机/未开 Tailscale 时也一样不可达。
  - **P1 最干净做法（不改老组件）**：本地 repo/适配器返回交易 `TransactionInfoResponse` 时**不返回可请求的 `pictures.originalUrl`**——P1 统一返回 `pictures: []` 或省略 `pictures` 字段（见 `src/models/transaction.ts:360` `if (transactionResponse.pictures)` 才设置 `_pictures`），让前端按“无图片”渲染；若产品希望提示“有附件请到网页版看”，在详情页基于只读标记显示静态文案而不是图片 URL。同时 §6.4 图片说明明确为“**P1 本地模式下不发起 `/pictures/*` 加载（无论在线离线），附件图片统一提示回网页版查看**”（P1 若强上在线看图需 NORMAL token + picture token 与 Mac 可达性判断，建议放 P2）。
- **9c. `user` 表含密码哈希与盐，快照/changes 全行导出会带上七牛**：
  - `pkg/models/user.go:95-96`：`Password`（密码哈希）与 `Salt`（盐）；`:127` 还有每次登录变化的 `LastLoginUnixTime`。
  - §7.1 镜像 `user` 且 daemon bootstrap / changes 按整行 diff 导出 `data` → 会把密码哈希与盐写进七牛对象与手机本地 SQLite，且每次登录 `last_login_unix_time` 变化都会产生一条无意义的 `user` changes。
  - **修法**：daemon 快照导出与 diff 对 `user` 表采用**列白名单**（只导出前端离线需要的偏好列与主键 `uid`，剔除 `password`、`salt`、`last_login_unix_time` 等），行哈希按导出后的列集合计算；本地 `user` 被剔除列置空/默认值。§11.2 补一句说明。

### 3.10 N10（低）：其余精度与实现可执行性小项（顺手一次收口）

1. **`deferred_replay.batch_key` 更新条件写精确**：条件①/②更新 deferred 行的 `batch_key`/`batch_seq` 时，**只有当前批次信封里确实包含该 `(table_name, record_id)` 行**才更新（遍历该批次行命中条件时 UPSERT 自然满足）；不要理解为每处理一批就把 deferred 所有行都指向最新批次——否则补应用按 `batch_key` GET 批次信封时里面根本没有该 `record_id` 的 `data`。建议在 §8.3:564 写明“`batch_key`/`batch_seq` 指向**最后一个实际包含该记录行的批次**”。
2. **补应用 GET 在事务外完成**：先合并选出候选 → 事务外按 `batch_key` 分组 GET 齐所需批次信封（失败整轮中止、游标不动）→ 再开短事务 upsert + 删已落库 deferred + 重算余额 + 推进游标（不持 SQLite 写事务做网络 I/O）。`last_batch_seq` 推进到本轮已处理批次的最大 `batchSeq`：因未 re-key 的行仍保留在 deferred 且记录了最后包含它的 `batch_key`/`batch_seq`，游标越过被跳过的批次是安全的（这是 V7-1 方案甲成立的前提，配合 B1 修好的 `!isReplayPending` 过滤即闭环）。
3. **outbox LIST 多设备排序键**：§8.3:533 写“LIST `outbox/` → 数值 seq 升序”。换机重建保留旧 `device_id` 重推未回放 outbox 时桶内可能短暂并存多个 `deviceId`，建议写为“先按 `deviceId` 分组，设备内严格按数值 `seq` 升序回放”（P1 单设备不触发，一句话更稳）。
4. **`TransactionEditScope` 用户设置约束**：`api/transactions.go:1363-1367` 调 `user.CanEditTransactionByTransactionTime`（`models/user.go:233-269`），默认 `TRANSACTION_EDIT_SCOPE_ALL`（`api/users.go:93`）不限制；若用户曾把可编辑范围改为 `LAST_24H_OR_LATER` 等受限值，daemon 回放几天前的离线账会被 `ErrCannotCreateTransactionWithThisTransactionTime` 拒绝。列入 §10 确定性失败原因与 §16 spike 检查项。
5. **ack `serverTagIndexes` 落本地完整行字段**：ack 项（§8.3:569）目前列了 `tagIndexId, tagId, transactionId, transactionTime`，插入本地 `transaction_tag_index` 完整行时还需 `uid`（本地本人 uid）、`deleted=false`、`created_unix_time`/`updated_unix_time`。建议 D14 快照读回完整行时把 `createdUnixTime`/`updatedUnixTime` 也放进 ack（顺手零成本），避免本地先用近似时间戳导致 §14“逐表 diff 为零”在 changes 再次到达前短暂不成立；本地建表列名与 JSON 字段映射（`tagIndexId ↔ tag_index_id` 等）在 §7.1/任务 4 明确。
6. **§16 待拍板第 2 项表述对齐**：统一写为“P1 手机端只新增收入/支出/转账（禁 `MODIFY_BALANCE`、禁图片上传与加载、在线离线都禁编辑删除旧记录，编辑删除去网页版做）”。

---

## 4. 建议的 v9 最小修订清单（供修改方案时对照）

按“不改架构、只收口协议与状态机”原则整理；行号为现 v8 行号。

| 优先级 | 对应问题 | 修改章节 | 核心改动一句话 |
|---|---|---|---|
| P0（阻塞） | v10-B1 / v6-B3/B4 / v7-V7-1 / v8-§3.2 / v9-F7（部分） | D11/D13、§7.3 第 7 条（:473）、§8.3 流程 :546–553 与要点 :563–566、§10:680,682–685、§14、§15、§17 任务 8 | 补应用只处理 `!isReplayPending(r.replay_ref)` 的 deferred 行（re-key 完成的遗留 deferred），未完成的继续保留并随实际包含它的批次更新 `batch_key`/`batch_seq`；合并取最大 `batch_seq`、事务外取齐信封、单事务落库并删已落库 deferred |
| P0（阻塞） | v10-B2 / v6-M1 / v9-F1 边界 | §9.2.1 整节（:649–655）、§7.3 幂等段（:475）、§8.3 :534–537、§10:692、§15:764,774、§5:297 | 取消 `<300s` 自动重试与超时自动重放；未确认 `in_flight` 转 `unknown`，只读快照查证候选，人工确认已入账（指定 serverId 补账本）或确认未入账后才可重 POST；`写账本+删 in_flight` 同 `state.db` 事务，处理 `in_flight` 先查账本命中即直接删 `in_flight` 补 ack |
| P0（阻塞） | v10-B3 / v6-M3 / v7-§4.2 | D16、§8.4:575、§8.3 daemon changes 流程、§14 | bootstrap 直接序列化同轮用于 diff 的快照 `S_n`，同轮按“diff → batchSeq=k 落 state.db → PUT changes(k)（若 diff 非空）→ PUT bootstrap(S_n, k) → 提交指纹与游标 k”发布 |
| P0（阻塞） | v11-N1 | §8.3 daemon 流程（:535）、§9.2 写生产库（:626）、§16 第 6 项、§17 任务 10 | daemon `POST /api/v1/transactions/add.json` 显式携带 `X-Timezone-Offset: <payload.utcOffset>`（分钟），spike 验证 |
| P0/P1（业务约束） | v11-N2 | §1.1、N6（:169）、§10:673、§15、§16、§5 验收 | 写明普通交易必须晚于源/目标账户所有 `MODIFY_BALANCE` 的 `transaction_time`（`transactions.go:2755-2769`）；daemon 快照预检给专门失败原因，手机用户确认改时间后重试或放弃，禁止静默改时间 |
| P1（高） | v10-H1 + 列表 API 纠错 | §7.5、§9.2.1:653、附录 A:868 | 查证窗口覆盖跨秒顺延；查证改走 Backup 快照（列表 API 隐藏/翻转第二腿且无第二腿 ID）；注明 `max_time`/`min_time` 为闭区间序列值；区分 `comment` 与 `notes` |
| P1（高） | v10-H2 | D11（:187）、§8.3:548–549,563、§10:680,683 | `isReplayPending` 先校验 `refDeviceId == sync_state.device_id`（不等则 false），查不到 `outbox` 行返回 false，查到行返回 `status != 'acked'` |
| P1（高） | v11-N3 | §8.2:514–524、§8.3:533,539,542–546,557,568,570–571、§8.5、§14、§17 | 所有 LIST 循环处理 `IsTruncated`/`ContinuationToken`；changes key 改 `changes/<12位batchSeq>-<13位ts>.json` 并用 `start-after=last_changes_key`；`confirm/` 有确认才发、daemon 本地 `confirmed=true` 提交 → 删 `acks` → 删 `confirm` 对象 |
| P1（高） | v11-N4 / v9-F5 收尾 | §7.4:479、§14 | 按 DB type 精确给 Σ 公式表（`MODIFY_BALANCE` 取 `RelatedAccountAmount`，`TRANSFER_IN` 取 `+Amount`，每行只计入自身 `AccountId`） |
| P1（高） | v11-N5 | §7.2 outbox（:425–434）、§7.3:475、§8.2:514、§8.3:536–540,560–561,569–570、§10:672–673,693、§15 | outbox 顶层信封明确含 `localId/relatedLocalId/clientSessionId/payload`；账本区分 `success/failed(仅确定性拒绝)/unknown`；重试一律分配新 `seq` 沿用原 `local_id` 并将旧行标 `abandoned`；放弃清理本地临时行并通知 daemon `ignoredSeqs`；`unknown` 禁直接放弃；`ack.localId` 取自 outbox 外层信封 |
| P1（中-高） | v11-N6 | §7.2 outbox、§7.3:470、§8.3:539–541、§14 | ack 应用入口对 `status='acked'/'abandoned'` 或 `id_map` 已有映射直接跳过重放 re-key 并补进 `confirm`；`pending_confirm_seqs` 本地持久化、PUT `confirm` 成功才清；re-key 内部 tag_index/notes 防 PK 冲突可重入 |
| P2（中） | v10-其他 1/2/3 | §7.3:467,470、§8.4:578–581、§9.2.1、§10 | 临时 `TransactionId` 与临时 `TagIndexId` 统一在 SQLite 事务内按 `MIN(负数)-1` 分配；灾难重建区分整库恢复与全新安装（无本地临时行时不按 `X1` 改主键，建议 ack 直接带两腿 `transaction` + `notes` 完整行）；写账本与删 `in_flight` 同事务 |
| P2（中） | v11-N7、N8 | §10:671、§6.4:372、§7.1/§8.3、§9.1、§8.3:538、§8.4:579、§15:788 | §10:671 去掉在线编辑直连改为全禁编辑删除；补 `addTransaction` 本地 `TransactionInfoResponse` 字段契约（`type` 1–4、`time` 秒、`timeSequenceId`）；桶内 `daemon_state.json` 持久化 `batchSeq` 高水位 + 定期备份 `state.db`，`device_state` 在删 `outbox` 前写且 404 按 0；修正“七牛天然全量副本”表述 |
| P2（中） | v11-N9、F8 落地 | §6.4（:372–380）、§6.5、§7.1:404、§8.4 快照导出、§11.2、§17 任务 4–6 | 明确 `services.ts` 为唯一本地路由层并补齐 `getAllTransactionTemplates`、`getProfile`、`getTransaction`、`getAllUserCustomIcons`（P1 返回成功空列表）；图片不在 `services.ts` 拦 `<img>`，改为 repo 不返回可请求的 `pictures.originalUrl`、P1 统一提示网页版查看；`user` 表导出白名单剔除 `password`/`salt` |
| P3（小） | §1.1 / §7.5 / 附录 A / N10 | §1.1:139、§7.5:492、§8.3:564、附录 A:862,868 等 | 软删 `.Cols` 统一写“均不含 `updated_unix_time`”；补软删行也占同秒槽位、第二腿 `:2838` 插入无重试、`:2835` 跨秒分支不可达；`TransactionEditScope` 加入失败原因与 spike；outbox 按 `(deviceId, seq)` 排序；`serverTagIndexes` 补全行时间字段 |

---

## 5. 建议补充/修订的验收与测试场景

保留 v10 建议的 5 个场景（按上述修法调整预期），并补充本轮新发现对应回归：

1. **乱序且 ack 长期未到（v10-1 强化 + N10）**：changes 批次 N 先到被跳过 → 后续 3 轮同步 ack 均不到，期间网页版又编辑该笔产生批次 M → 断言手机始终只有临时 `X1/X2`、无 `Y1/Y2`、余额未翻倍，deferred 行 `batch_seq` 已刷新为 M → 第 4 轮 ack 到 → re-key 成功且最终为 M 的版本，服务端字段/标签索引/notes 与服务端逐表 diff 为零。
2. **崩溃不确定不自动重放（v10-2 强化 + v10-5）**：分别在 (a) POST 成功后写账本前 kill -9 并**重启容器**（去重缓存清空）、(b) 服务端 handler 人为延迟响应时 kill -9 daemon（旧 goroutine 随后完成建账）、(c) `duplicate_submissions_interval=0`、(d) 请求时间顺延到下一秒后崩溃 四种情况下恢复 → 断言 daemon **0 次自动重 POST**、无重复交易；人工确认对应 serverId 后补账本与 ack，手机 re-key 正确。
3. **bootstrap A→B→A 与多设备不串游标（v10-3 + 反例 2）**：已发布状态 A（游标 k）→ 同轮快照生成 bootstrap(B) 并按规则发布 k → 数据回到 A → 断言新手机最终为 A；另放一台游标停在 `<k` 的旧手机同步 → 同样追到与服务端一致。
4. **多设备/换机 replay 隔离（v10-4 + 未命中）**：A、B 两 `device_id` 各有 `seq=1`，A 的 `seq=1` 分别为 `pending`、`failed`、`acked`，B 的行带 `replayRef="B:1"` → 断言 A 只对 `deviceId == 自身` 的 `replayRef` 做 pending 判定，B 的行一律正常 upsert 进 A；本机残留旧 `device_id` 的 deferred 行也不误伤新 `device_id` 同 seq。
5. **超 1000 对象与 S3 LIST 分页（N3）**：在测试桶/MinIO 预置 >1000 个 `changes` 对象与 >1000 个 `confirm` 对象、分页大小 1000 → 断言手机按 `batchSeq` 数值序无遗漏拉到最新批次且 `start-after` 正确；daemon 处理完 `confirm` 后桶内 `confirm/` 与对应 `acks/` 被清空、`confirmed=true` 落库；模拟“提交 `confirmed=true` 后、删 `confirm/` 前崩溃”恢复后不丢确认、不重复建账。
6. **daemon 请求契约与业务约束回放（N1、N2）**：断言 daemon POST 带 `X-Timezone-Offset`（等于 `payload.utcOffset`）→ 创建成功且服务端 `timezone_utc_offset` 与离线一致；构造账户在离线记账时间之后存在一条 `MODIFY_BALANCE` → 回放返回明确原因码、不自动改时间，用户确认改为调整时间之后的新时间并用新 `seq` 重试 → 成功入账、旧临时行 re-key 到新 serverId、无重复。
7. **失败重试/放弃与 ack 重收幂等（N5、N6）**：
   - 确定性失败（如分类被删）→ 手机点重试改参数/时间 → 断言产生新 `seq`、daemon 正常 POST、旧 seq ack 被忽略、最终只有一笔服务端交易；
   - 放弃 → 本地临时行/tag_index/notes 清除、余额立即回落、daemon 不再补发旧 ack 且桶内残留 outbox 被清理；
   - 手机 re-key 成功后阻断 `PUT confirm/` → 下轮重新 LIST 到同一 ack → 断言不二次改主键、不撞 PK、后续更大 seq 的 ack 照常处理，`confirm` 补发成功后桶内 ack 被清。
8. **余额公式对拍（N4）**：含非期初 `MODIFY_BALANCE`（目标余额调整，制造 `Amount ≠ RelatedAccountAmount`）、同币种与跨币种转账、子账户与软删交易 → 手机各账户本地 Σ 与后端 `account.balance`（及 `deleted` 标记）一致，人为制造漂移时界面恒显示本地 Σ 不跳变。
9. **飞行模式冷启动全链路无报错（N9、N7）**：账户/分类使用了自定义图标、存在交易模板、流水带附件图片 → 飞行模式杀掉 App 冷启动 → 首页概览有数、`loadAllNormalTemplates` 走本地不 reject、无 `showToast` 报错、无未捕获 Promise rejection、无 `/pictures/*` 与自定义图标远程请求、无破图；手机端编辑/删除入口禁用且 `services.modifyTransaction` 直连被本地适配器拒绝。

---

## 附录：本轮审核依据与核实边界

- **代码核实范围**（均在当前工作区源码直接读取核对；`HEAD=72896376` 业务代码与附录基线 `6f694f26` 完全相同，`git diff 6f694f26..HEAD --stat` 仅含 `plans/` 文件）：
  - `pkg/services/transactions.go:130-270`（服务端从流水累加余额的官方口径）、`:575-647`（创建重分配 ID/时间/tag index、`DoTransaction`）、`:420-489`（按 `max_time` 查询）、`:1935-2085`（软删列与删除回滚余额）、`:2214-2252`（第二腿字段构造）、`:2700-2790`（账户/分类/`MODIFY_BALANCE` 正反向时间约束）、`:2780-2981`（同秒顺延重试、第二腿无重试插入、tag_index/notes/余额增量更新）、`:3045-3132`（`max_time`/`min_time` 闭区间与 `noDuplicated` 类型过滤）。
  - `pkg/api/transactions.go:120-215`（列表接口 `noDuplicated=true` 与分页）、`:1278-1445`（创建接口时区头校验、编辑范围校验、`clientSessionId` 查缓存→建账→写缓存顺序与返回体差异）、`:3195-3217,3395-3453`（`filterTransactions` 与 `TRANSFER_IN` 翻转主腿视角）、`:3495-3537`（`createNewTransactionModel` 字段赋值）。
  - `pkg/core/context_web.go:27-31,221-239,257-274`（`X-Timezone-Name` / `X-Timezone-Offset` 读取与缺失报错）；`cmd/webserver.go:323,404`（`/api/v1/transactions/add.json` 路由）；`src/lib/services.ts:698-699`。
  - `pkg/utils/datetimes.go:519-532`；`pkg/duplicatechecker/in_memory_duplicate_checker.go:13-64`；`pkg/settings/setting.go:1071-1080`、`conf/ezbookkeeping.ini:497`；`pkg/models/transaction.go:23-64,126-181,240-263,429-451,657-699`、`transaction_tag_index.go:4-13`、`transaction_picture_info.go:11-20`、`user.go:90-128,233`。
  - 全仓 `\.Delete\(` 正则检索 `pkg/`（镜像表无业务硬删）。
  - 前端：`src/lib/services.ts:285-318,698-699,812,820`、`src/stores/overview.ts:71,385,433,500,550,634,744,815`、`src/views/mobile/HomePage.vue:155-182`、`src/stores/transaction.ts:1231,1270-1334,1903-1909`、`src/stores/user.ts:180-203`、`src/stores/userCustomIcon.ts:54-113,242-258`、`src/components/base/ItemIconBase.ts:34-40,158-162`、`src/components/mobile/ItemIcon.vue:2-6`、`src/stores/exchangeRates.ts:173-195`（`silent: true` 已核实，未列为报错问题）、`src/lib/cache.ts:300-329`（已有 SW controller 判断，已核实未列为问题）、`src/lib/userstate.ts:41-55`、`src/MobileApp.vue:68-71,234-267`、`src/models/transaction.ts:15-59,235-253,324-342`。
- **逻辑推演**：B1 同轮无条件补应用击穿跳过、B2 三个 `<300s` 失效窗口与字段匹配误配、B3 bootstrap 绑定旧游标的 A→B→A 与多设备分叉、`state.db` 丢失去重与 `batchSeq` 回退锁死、`confirm` 堆积超 1000 后的 LIST 漏读、失败重试撞旧账本与重复 ack 队头阻塞。
- **代码已证与待实测边界**：N1（缺时区头报 `ErrClientTimezoneOffsetInvalid`）与 N2（早于 `MODIFY_BALANCE` 拒绝普通交易）的代码路径均已逐行读实；七牛 Kodo 的 S3 单页 LIST 上限（标准 S3 为 1000）与实际 `IsTruncated` 行为、SigV4/path-style 仍建议在任务 2 spike 实测，但无论单页上限是多少，“客户端必须处理 LIST 分页”都是必须实现的协议要求。
- **未修改任何设计稿、既有审核文件、代码或配置。**
