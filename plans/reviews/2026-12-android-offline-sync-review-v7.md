# 技术方案审核意见（v7）：ezBookkeeping 安卓离线记账 + 七牛云同步

> **本文是设计稿 [../2026-12-android-offline-sync.md](../2026-12-android-offline-sync.md)（**v6**，2026-12-28）的复核意见，不是新的设计稿。**
> 前序审核：[v1](./2026-12-android-offline-sync-review.md) · [v2](./2026-12-android-offline-sync-review-v2.md) · [v3](./2026-12-android-offline-sync-review-v3.md) · [v4](./2026-12-android-offline-sync-review-v4.md) · [外部 v5](./2026-12-android-offline-sync-review-v5.md) · [v6](./2026-12-android-offline-sync-review-v6.md)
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
