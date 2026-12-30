# 技术方案审核意见（v11 · 落实复核 + 独立审核）：ezBookkeeping 安卓离线记账 + 七牛云同步

> **本文是设计稿 [../2026-12-android-offline-sync.md](../2026-12-android-offline-sync.md)（设计稿 **v8**，882 行）的复核与独立审核意见，不是新的设计稿。**
> 关联审核：[v6](./2026-12-android-offline-sync-review-v6.md) · [v7](./2026-12-android-offline-sync-review-v7.md) · [v8](./2026-12-android-offline-sync-review-v8.md) · [v9](./2026-12-android-offline-sync-review-v9.md) · [v10](./2026-12-android-offline-sync-review-v10.md)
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
