# 技术方案审核意见（v6）：ezBookkeeping 安卓离线记账 + 七牛云同步

> **本文是设计稿 [../2026-12-android-offline-sync.md](../2026-12-android-offline-sync.md)（**v5**，2026-12-28）的独立审核意见，不是新的设计稿。**
> 前五轮审核：[v1](./2026-12-android-offline-sync-review.md) · [v2](./2026-12-android-offline-sync-review-v2.md) · [v3](./2026-12-android-offline-sync-review-v3.md) · [v4](./2026-12-android-offline-sync-review-v4.md) · [外部终审 v5](./2026-12-android-offline-sync-review-v5.md)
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
