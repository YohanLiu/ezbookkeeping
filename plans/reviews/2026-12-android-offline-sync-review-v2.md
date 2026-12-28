# 技术方案审核意见（v2）：ezBookkeeping 安卓离线记账 + 七牛云同步

> **本文是设计稿 [../2026-12-android-offline-sync.md](../2026-12-android-offline-sync.md)（**v2**，2026-12-28）的审核意见，不是新的设计稿。**
> 前一轮审核（针对 v1）：[./2026-12-android-offline-sync-review.md](./2026-12-android-offline-sync-review.md)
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
