# 技术方案审核意见（v9 · 独立复核）：ezBookkeeping 安卓离线记账 + 七牛云同步

> **本文是设计稿 [../2026-12-android-offline-sync.md](../2026-12-android-offline-sync.md)（v7，2026-12-28，828 行）的独立复核意见，不是新的设计稿，也不修改原稿。**
> 前序审核：[v1](./2026-12-android-offline-sync-review.md) · [v2](./2026-12-android-offline-sync-review-v2.md) · [v3](./2026-12-android-offline-sync-review-v3.md) · [v4](./2026-12-android-offline-sync-review-v4.md) · [外部 v5](./2026-12-android-offline-sync-review-v5.md) · [v6](./2026-12-android-offline-sync-review-v6.md) · [v7](./2026-12-android-offline-sync-review-v7.md) · [v8](./2026-12-android-offline-sync-review-v8.md)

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
