# 技术方案审核意见（v4）：ezBookkeeping 安卓离线记账 + 七牛云同步

> **本文是设计稿 [../2026-12-android-offline-sync.md](../2026-12-android-offline-sync.md)（**v4**，2026-12-28）的审核意见，不是新的设计稿。**
> 前三轮审核：[v1 审核](./2026-12-android-offline-sync-review.md) · [v2 审核](./2026-12-android-offline-sync-review-v2.md) · [v3 审核](./2026-12-android-offline-sync-review-v3.md)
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
