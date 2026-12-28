# 技术方案审核意见（v8 · 定稿复核）：ezBookkeeping 安卓离线记账 + 七牛云同步

> **本文是设计稿 [../2026-12-android-offline-sync.md](../2026-12-android-offline-sync.md)（**v7**，2026-12-28，828 行）的复核意见，不是新的设计稿。**
> 前序审核：[v1](./2026-12-android-offline-sync-review.md) · [v2](./2026-12-android-offline-sync-review-v2.md) · [v3](./2026-12-android-offline-sync-review-v3.md) · [v4](./2026-12-android-offline-sync-review-v4.md) · [外部 v5](./2026-12-android-offline-sync-review-v5.md) · [v6](./2026-12-android-offline-sync-review-v6.md) · [v7](./2026-12-android-offline-sync-review-v7.md)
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
