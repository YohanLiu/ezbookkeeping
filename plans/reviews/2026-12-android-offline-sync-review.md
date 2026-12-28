# 技术方案审核意见：ezBookkeeping 安卓离线记账 + 七牛云同步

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
