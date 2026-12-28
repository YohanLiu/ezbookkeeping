# ezBookkeeping 安卓离线记账 + 七牛云同步 · 详细设计 v8

> 状态：设计稿 v8（未实施任何代码改动）
> 日期：2026-12-28
> 分支：`android`（fork: YohanLiu/ezbookkeeping，upstream: mayswind/ezBookkeeping，已同步至 6f694f26）
> 本文档不含任何密钥、真实内网主机名等敏感信息，可自行决定是否提交到 fork。

## v1 → v2 变更记录

依据审核意见 `reviews/2026-12-android-offline-sync-review.md`（2026-12-28）修订，并对审核本身做了两处修正：

| # | 变更 | 来源 |
|---|---|---|
| 1 | **离线 ID 方案推翻重来**：服务端强制重分配 ID（`transactions.go:599`），改为"本地临时负数 ID + 回放后 re-key + 映射表" | 审核 A1（已核实属实） |
| 2 | **余额口径修正**：无期初余额列，期初余额是一条 MODIFY_BALANCE 流水；余额 = Σ全部流水 | 审核 A2（已核实属实） |
| 3 | **SQLite 读取方式修正**：生产库非 WAL（连接串零 PRAGMA）；改为 Online Backup API 快照读取 | 审核 A3 + 本稿补充的第四方案 |
| 4 | **P1 同步协议降级**：item-per-record + LWW 整套推迟到 P2；P1 用双 append-only 日志 | 审核 §4 |
| 5 | **幂等主键修正**：clientSessionId 去重是配置开关 + 内存缓存 + 会过期，不能当主键；改为 daemon 持久化回放账本 | 本稿对审核 §1.1 建议2 的修正（`setting.go:1073`、`in_memory_duplicate_checker.go:42`） |
| 6 | 成本口径修正：LIST 不含信封时间戳；增量扫描才≈0；外网流出无免费额度（保守口径） | 审核 B1 |
| 7 | 七牛 S3 签名/条件写未验证 → 开工先做连通性 spike | 审核 B2 |
| 8 | schema 治理改为列存在性探测（服务端无版本表，xorm Sync2 演进） | 审核 B3 |
| 9 | 回放失败路径补全（撞 UNIQUE(uid, transaction_time) 等） | 审核 B4 |
| 10 | API Token 为全权限，最小权限只能做到桶级；缓解改为 localhost + Keychain + IP 白名单 | 审核 B5 |
| 11 | 图片接口禁用 API Token，P2 图片同步另设路径 | 审核 B6 |
| 12 | 前端侵入点扩充：鉴权拦截器、刷新阻塞队列、首页概览本地聚合、SW 禁用 | 审核 C1 |
| 13 | 附录行号按合并上游后的代码校正 | 审核 B7 |

## v2 → v3 变更记录

依据审核意见 `reviews/2026-12-android-offline-sync-review-v2.md`（2026-12-28）修订。v2 原稿已备份为 `plans/2026-12-android-offline-sync.v2.bak.md`（该文件未被 git 跟踪，备份用于回退）。

| # | 变更 | 来源 |
|---|---|---|
| 1 | 同步周期顺序规则：**先应用 acks 再应用 changes**；changes 应用时跳过已映射 ID；daemon 给刚回放记录打 `origin:"replay"` | 审核 R1 |
| 2 | daemon 回放前写 `in_flight`，崩溃恢复不盲目重放（超时先查服务端）→ 新增 §9.2.1 | 审核 R2 |
| 3 | 本地镜像**不建** `UNIQUE(uid, transaction_time)`；新增 §7.5 本地 `transaction_time` 生成规则 | 审核 R3 |
| 4 | 负数临时 ID 位宽由 1000 加宽到 10^6，避免同秒自增 >1000 撞号 | 审核 R4 |
| 5 | §8.5 补 LIST 配额与 cron 频率换算，约束 **cron ≥ 5 分钟** | 审核 R5 |
| 6 | 新增 §6.5：首页概览 7 类聚合接口逐项离线降级策略 | 审核 R6 |
| 7 | §9.2 补 Backup 的 cgo 依赖、`VACUUM INTO` 备选、busy_timeout 后果、hot journal 重试 | 审核 R7 |
| 8 | acks 对象清理策略（手机确认后由 daemon 删除） | 审核 R8 |
| 9 | ack 回传**服务端最终 `transaction_time`**（转账含两腿），re-key 同步更新标签索引时间 | 审核 R9 |
| 10 | §16 spike 第 8 项标注"已由代码得出结论"；新增去重返回体、本地时间序号两项 | 审核 §1.4 |

## v3 → v4 变更记录

依据审核意见 `reviews/2026-12-android-offline-sync-review-v3.md`（2026-12-28）修订，并补充两条同源缺口（已对照源码核实）。v3 原稿已备份为 `plans/2026-12-android-offline-sync.v3.bak.md`。

| # | 变更 | 来源 |
|---|---|---|
| 1 | **删除"命中 `id_map` / `outbox.server_id` 永久跳过"规则**（v3 继承自 v2 审核建议的缺陷：窗口期两表为空 → 规则失效；ack 后永久误跳过 → 吞掉后续在线编辑）；改为"仅跳过带 `origin:"replay"` 且 outbox 未 acked 的记录，其余一律 upsert" | 审核 V1（阻塞） |
| 2 | `origin:"replay" + local_id` 从辅助标记升为**回放记录首次进入 changes 的必需字段**；daemon 用 `replay_marked` 标志避免重复打标 | 审核 V1 |
| 3 | 新增 `deferred_replay` 表 + **补应用**流程：跳过的记录在 re-key 后重新 GET 并 upsert（否则 watermark 已推进、ack 不带完整记录 → 服务端字段与标签索引行永久缺失） | 审核 V1 修复缺口 + 补充核实 |
| 4 | re-key 覆盖 `transaction_tag_index.TagIndexId`，ack 回传 `serverTagIndexIds`（服务端创建交易时新生成 tag index ID，`transactions.go:592-593,610-622`） | 补充核实 |
| 5 | acks 清理改为**独立前缀** `confirm/<deviceId>/<ts>.json`，不依赖"有新一轮 outbox 推送" | 审核 V2 |
| 6 | §9.2.1 证据前缀修正为 `pkg/api/transactions.go:1390-1415` | 审核 V3 |
| 7 | §9.2.1 超时查证匹配键改为**秒级时间窗**（`秒×1000 ~ +999`），可用列表 API 的 `max_time`/`min_time` 做范围查询 | 审核 V4 |
| 8 | §5 验收新增 3 条（后续编辑同步 / 无新账时 acks 清理 / 顺延后崩溃恢复） | 审核 §3 |

## v4 → v5 变更记录

依据审核意见 `reviews/2026-12-android-offline-sync-review-v4.md`（2026-12-28）修订。v4 已纳入版本控制（commit `42872e03`），回退用 git 即可，不再需要备份文件。

| # | 变更 | 来源 |
|---|---|---|
| 1 | 跳过规则追加**条件 ②**：记录 `record_id` 已在 `deferred_replay` 且对应本地记录**尚未完成 re-key**（含"ack 已应用但 re-key 失败"）→ 同样跳过，并把 deferred 行 `batch_key` 指向最新批次 | 审核 W2（第五个重复窗口） |
| 2 | §16 第 9 项证据补全 `pkg/api/` 前缀 | 审核 W1 |
| 3 | §3 / §15 / §17 标题版本标签同步为 v5 | 审核 W3 |
| 4 | §5 乱序注入测试扩展 W2 变体；D11/D13、§8.3 流程与要点、§10、§15 同步 | 审核 W2 |

## v5 → v6 变更记录

依据审核意见 `reviews/2026-12-android-offline-sync-review-v6.md`（2026-12-28）修订；该审核的 7 条断言（B1–B4、M1–M3）已逐条对照源码核实成立。v5 已在版本控制内，回退用 git。

| # | 变更 | 来源 |
|---|---|---|
| 1 | **changes 生成改为"Backup 快照逐表按主键 diff"**（含 `deleted` 变化与任意列变化），彻底替代 `UpdatedUnixTime > watermark` 扫描——后端**所有软删都不更新 `updated_unix_time`**（全仓 0 例外），时间戳扫描抓不到任何墓碑；秒级严格 `>` 还会漏同秒写入 | 审核 B1（阻塞） |
| 2 | daemon 整批 POST 后**统一做一次快照读回**再写账本/发 ack；ack 载荷补 `relatedServerId` 与 `serverTagIndexes[{tagIndexId,tagId,transactionId,transactionTime}]`——创建接口返回体不含第二腿 ID、`TagIndexId`、`Notes` | 审核 B2（阻塞） |
| 3 | changes 行信封改为 `{table, recordId, origin?, replayRef?, data}`；跳过条件改为按 **`replayRef`（`<deviceId>:<seq>`）** 关联 outbox，覆盖主腿/第二腿/`tag_index`/`notes` **全部行**；条件 ② 按 `(table, recordId)`；re-key 改为**单事务**（删本地临时 tag_index 行 + 插入服务端完整行 + 改主键/时间 + outbox acked + 清理 deferred），从根上消除撞 PK | 审核 B3（阻塞） |
| 4 | 补应用与当轮 changes **合并去重取最新 `batch_key`** 后统一 upsert；`deferred_replay` 主键改 `(table_name, record_id)`；正常 upsert 命中即删 deferred 行——避免旧批次数据在新批次之后落库造成版本回退 | 审核 B4 |
| 5 | `in_flight` 增存 `req_time_sec`；超时查证时间窗基准改为**请求秒**（`payload.time`，Unix 秒）而非 `submitted_at`；多候选不可唯一配对 → 整组转人工 | 审核 M1 |
| 6 | ack 补发改为**账本驱动**（账本存完整 ack 响应体 + `confirmed` 标志；未 confirm 且桶内 ack 缺失时直接从账本重发），不再依赖 outbox 重传 | 审核 M2 |
| 7 | bootstrap 快照信封**内嵌 changes 游标**；手机 `last_changes_key` 只从快照读取 | 审核 M3 |
| 8 | §8.6 P2 蓝图同步改掉对 `UpdatedUnixTime` 扫描的依赖（墓碑同样靠快照 diff），避免 P2 重犯 B1 | 本稿补充 |
| 9 | §5 / §14 新增验收与对拍项；附录 A 补 8 条证据行 | 审核 §4 |

## v6 → v7 变更记录

依据审核意见 `reviews/2026-12-android-offline-sync-review-v7.md`（2026-12-28）修订；该审核的 V7-1 / V7-2 / V7-3 与 4 项小改已逐条核实成立。**唯一不实之处**：其"pkg/services/ 无 `sess.Delete` 硬删调用（0 命中）"不成立——`twofactor_authorizations.go:144,217,243`、`user_external_auths.go:113`、`tokens.go:280,301,336,348,360,372`、`user_app_cloud_settings.go:95` 都有硬删，但**全部在非镜像表**（2FA / 外部认证 / token / 云设置），镜像表无硬删，故"镜像表不会被硬删"的结论仍成立（已补入附录 A）。

| # | 变更 | 来源 |
|---|---|---|
| 1 | **re-key 第⑤步不再删除 `deferred_replay` 行**——v6 会删掉尚未补应用的行，而该表只存 `(table, recordId, batch_key, replay_ref)` 不存数据，乱序路径下 `transaction` 两腿与 `notes` 的服务端完整行（`CreatedUnixTime`/`UpdatedUnixTime`/`CreatedIp`/`ScheduledCreated`）永久补不回来；deferred 的清理统一交给紧随的**补应用事务**（GET → upsert → 同事务删行），且补应用遍历**全部剩余行**（不受条件②约束） | 审核 V7-1 |
| 2 | daemon 侧**快照指纹持久化顺序**写死：`diff` → **先 PUT changes 成功** → 再更新 `state.db` 指纹 / `lastChangesKey` / 打标状态（at-least-once + 幂等消费；先落库再 PUT 会永久漏批） | 审核 V7-2 |
| 3 | 批次信封加单调 `batchSeq`、changes key 改**定长零填充**格式；`deferred_replay` 加 `batch_seq` 列；"最新"与"应用顺序"一律按 **`batchSeq` 数值**比较，不再依赖 key 字典序 | 审核 V7-3 |
| 4 | 行信封加 `op: "upsert" \| "delete"`（硬删墓碑；P1 服务端全软删用不到，避免实现者把空 `data` upsert 成空行） | 审核 §4.3 |
| 5 | §8.4：灾难重建保留未回放 outbox 时**连同原 `device_id` 与原 `seq`**；bootstrap 内嵌 `lastChangesKey` 的取值口径写明 | 审核 §4.1–4.2 |
| 6 | 文字与配额残留修正：§4.1 时序图"增量扫描"→"快照 diff"；§5"回放失败（如撞唯一索引）"→"同秒写满"；§8.5 计入 D15 的 daemon `LIST acks/`（合计约 4 万次/月） | 审核 §4.4 |
| 7 | §10 / §14 / §15 / §17 / 附录 A 同步 | 审核 §4 |

## v7 → v8 变更记录

合并落实审核 `reviews/2026-12-android-offline-sync-review-v8.md` §3 的 3 条实现提示与 `reviews/2026-12-android-offline-sync-review-v9.md` 的 F1–F8。F1–F8 已逐条对照源码核实**核心断言全部成立**；其中两处细节按源码精确修正后采纳（见表内“核实修正”），未修改 review-v8/v9 原文。

| # | 变更 | 来源与核实结论 |
|---|---|---|
| 1 | **daemon 单实例与回放并发互斥**：cron/进程入口加 `flock`（拿不到锁本轮直接退出）；`in_flight` 以 `(device_id, seq)` 为主键、原子 `INSERT` 认领（冲突即跳过该 seq）；单进程内也不得对同一 seq 在上一 POST 请求仍可能执行时并发重发（服务端去重 `GetSubmissionRemark → CreateTransaction → SetSubmissionRemarkIfEnable` 跨步骤非原子，两次并发同 `clientSessionId` 会双穿） | F1（属实：`in_memory_duplicate_checker.go:30-43` 无 mutex，`:51-64` 才有锁，且 `api/transactions.go:1388,1420,1429` 是三步非原子） |
| 2 | **outbox `seq` 高水位持久化与防复用**：`sync_state` 增 `max_issued_seq`（分配 seq = `max_issued_seq+1` 与插 outbox **同一事务**提交，`outbox.seq` 改普通 INTEGER PK 显式赋值）；daemon 有回放时把该 `device_id` 账本最大 seq 写到固定 key `device_state/<deviceId>.json`（无需 LIST，重建时直接 GET）；灾难重建时 `max_issued_seq` 取本地保留值、`device_state` 的 `maxReplayedSeq` 与保留 outbox 最大 seq 三者最大再加安全余量——覆盖“全部已 ack 后丢库”导致 seq 从 1 重排撞账本的路径 | F2（属实；本条把恢复来源从“仅保留未回放 outbox”补强到“含全 ack 后丢库”） |
| 3 | **outbox / acks key 定长零填充 + LIST 后数值排序**：key 改 `outbox/<dev>/<12位零填充seq>.json`、`acks/<dev>/<12位零填充seq>.json`；daemon LIST outbox、手机 LIST acks 后仍显式按数值 `seq` 升序处理，不依赖 S3 LIST 字典序 | F3（属实） |
| 4 | **修正 §7.5 本地序号与服务端拒绝的因果**：本地序号根本不上传（`payload.time` 是 Unix 秒），本地序号 ≤998 只是本地排序/第二腿同秒的本地约定；服务端槽位与报错精确口径按 `:2803-2836` 写清——报错条件是 `sameSecondLatest == +998`（`:2815`），主腿可落 `+998`、第二腿落 `+999` **同秒成功**（`+999` 与 `+998` 同秒，`2834` 不报错）；若 `+999` 已占（如被前一笔转账第二腿占）则 `sameSecondLatest=+999 ≠ +998` 不触发 2815，主腿顺延到下一秒 `+1000`，仅当下一秒该位置也撞行时 `:2822` 返回通用 DB 错误 | F4（核心因果成立；**核实修正**：其“主腿必须 ≤+997 否则跨秒报错”不准——主腿可到 +998、第二腿到 +999 同秒成功，`+999` 满后也不是跨秒报错而是跳下一秒） |
| 5 | **余额单一口径消除跳变**：P1 手机端**恒显示本地重算 Σ**（含未 ack 离线流水），服务端 `balance` 仅作只读对比；不一致时仅告警提示人工核对（回网页版处理），不回切显示值、不改写流水（D5、§7.4、§10 同步） | F5（属实：原先“以服务端显示”与本地重算会在漂移时来回跳） |
| 6 | **replay 打标完全由账本推导**：凡在该 seq 账本行 ID 集合内且该 seq **`confirmed=false`** 的行，进入 changes 批次即带 `origin:"replay"` + `replayRef`；`confirmed=true` 后不再打标。**不维护独立的“已打标”布尔状态**（消除打标位与快照指纹在 V7-2 崩溃重发窗口不同步的问题）；即使窗口内有在线编辑，其新版本行仍被跳过并由补应用按最新批次落库，不丢编辑 | F6（属实；本条用 `confirmed` 标志作判据，比“编辑后才去标”更确定、无需比对哈希） |
| 7 | **条件①/②“re-key 未完成”的可执行定义**：因 re-key 与 `outbox.status='acked'` 同一事务提交，统一判定谓词 `isReplayPending(replayRef)` = 按 `replay_ref` 解析出的 `seq` 查本地 `outbox`，`status != 'acked'` 即为未完成（补应用路径仍遍历全部剩余 deferred 行、不受条件②约束） | F7（属实） |
| 8 | **离线图片降级与手机恒定本地写路径**：N5 扩为“附件图片离线上传与查看”（图片二进制不在本地 SQLite 且 `/pictures/*` 禁 API Token，离线已有图片也无法显示）→ 离线显示占位文案、不发图片请求、不报破图；明确 **P1 手机端无论在线离线，交易写入恒走“本地 SQLite + outbox → 七牛 → daemon 回放”**，不存在在线直连后端写交易分支 | F8（属实） |
| 9 | 落实 v8 §3 三项：`sync_state` 增 `last_batch_seq`（bootstrap 与 `last_changes_key` 一同从快照初始化）；§8.3 流程块统一为“先合并、同一事务一次落库”；§10/§15 残留“取最新 `batch_key`”改“取最大 `batch_seq`” | review-v8 §3 / review-v9 §3 |
| 10 | §3 标题/新增 D17–D19、§5 验收新增并发互斥/seq 不复用/数值序回放/同秒槽位/余额不跳变/离线图片项、§14/§15/§17 标题版本标签与内容、附录 A 补 2 条证据行 | 同步一致性 |

---

## 1. 背景与现状

### 1.1 现有架构（已核实）

```
手机浏览器 ──Tailscale──> Mac:8081 (Docker, 官方镜像) ──> docker-data/data/ezbookkeeping.db
```

- 后端：Go + Gin + XORM，官方 Docker 镜像（latest 构建于 2026-11-21），`docker-compose.yml` 部署
- 数据库：SQLite 单文件（约 2.7MB，~7000 笔交易，4 账户，114 分类）；**rollback journal 模式**，连接串 `file:%s?cache=shared&mode=rwc`，无任何 PRAGMA（`pkg/datastore/datastore_container.go:146-148`）
- 前端：Vue3 + TS；移动端 Framework7、桌面 Vuetify；纯 PWA，**零离线业务能力**；唯一请求层 `src/lib/services.ts`（全仓唯一 axios 出口，约 150 个方法）
- 每张业务表自带 `Uid`、`Deleted` 软删除、`UpdatedUnixTime`
- 服务端 ID 生成器：自研 63bit = `unixTime(32) + uuidType(4) + uuidServerId(8) + seq(19)`（`pkg/uuid/internal_generator.go:64`），**不是 snowflake**
- **服务端创建交易时无条件重分配 ID 和时间戳**（`pkg/services/transactions.go:599-608`）；创建请求体无 id 字段（`pkg/models/transaction.go:165-181`）
- **无期初余额列**：建账户时初始余额生成为一条 `MODIFY_BALANCE` 流水（`pkg/services/accounts.go:259-295`）；余额由原子增量 SQL 维护（`transactions.go:2959-2981`）
- **无 schema 版本表**：xorm `Sync2` 自动加列/加索引（`pkg/datastore/database.go:92-93`）
- API Token（`USER_TOKEN_TYPE_API`）为**账号全权限**，scope 机制仅对 NORMAL token 生效（`pkg/services/tokens.go:490-529`）
- clientSessionId 重复提交检查：受 `EnableDuplicateSubmissionsCheck` 开关控制（`duplicateSubmissionsInterval > 0` 才启用），存**内存缓存、有过期时间**（`pkg/api/transactions.go:1387-1429`、`pkg/duplicatechecker/in_memory_duplicate_checker.go:42`）
- 图片接口 `GET /pictures/*` **禁用 API Token**（`pkg/middlewares/authorization.go:28-30`）
- **软删除不更新 `updated_unix_time`**（v6 核实）：所有软删/子表删除 SQL 一律 `.Cols("deleted","deleted_unix_time")`（`transactions.go:1995,2004,2014,2021,2028,1127,1191,1233`、`accounts.go:584,776,865`、`transaction_categories.go:406,440`、`transaction_tags.go:421,455`、`transaction_tag_groups.go:176,210`、`transaction_templates.go:251,277`），全仓 0 例外；`DeletedUnixTime` 无 xorm 索引（`pkg/models/transaction.go:148`）；`transaction_tag_index` 仅改时间时也不 bump（`transactions.go:1218`）
- **创建接口返回体不含第二腿 ID / `TagIndexId` / `Notes`**（v6 核实）：`ToTransactionInfoResponse`（`pkg/models/transaction.go:683-699`）只有主腿字段；`Time` 是秒、`TimeSequenceId` 才是 `transaction_time`；去重命中分支不补 `Notes`（`pkg/api/transactions.go:1402` vs `:1431`）
- **标签索引/备注/图片只挂主腿**（v6 核实）：`transactions.go:610-621`、`:2851-2857`、`:2866-2878`；第二腿由 `GetRelatedTransferTransaction`（`:2229-2249`）构造，不生成任何子表行

### 1.2 痛点与约束

痛点：Mac 关机 / 不开 Tailscale / 手机无本地数据 → 记不了账；账本无异地备份。

约束：零成本；已有七牛云 Kodo（S3 兼容，免费额度级）；单人使用；主设备安卓；Mac 会关机；上游迭代活跃需可持续合并。

---

## 2. 目标与非目标

### 目标

- G1：安卓 App 完全无网时可查看全量账目、新增记账（含转账）
- G2：联网后自动与七牛云同步，不依赖 Mac 在线
- G3：Mac 开机后 daemon 自动追平，网页版/统计/AI 功能照常
- G4：官方后端与网页版零改动，`docker pull` 享受上游新功能
- G5：账本数据、密钥永不进入 git / 公开 fork
- G6（v2 新增）：**任何同步路径不得产生重复记账**；回放失败可见、可恢复

### 非目标

- N1：iOS App（后续可加壳）
- N2：多用户/家庭共享
- N3：离线编辑/删除交易、离线新建账户/分类（P2/P3）
- N4：离线复杂统计（**但首页概览必须本地聚合**，见 §6.4，v2 修正：否则飞行模式首页空白）
- N5：附件图片离线上传**与离线查看**（P2；v8 修正：图片二进制不在本地 SQLite 且 `GET /pictures/*` 禁 API Token，P1 离线时已有图片同样看不了，离线降级显示占位文案、不发起图片请求、不出现破图报错）
- N6（v2 新增）：离线创建 MODIFY_BALANCE（余额调整）流水——服务端对其有强约束（`transactions.go:2737-2769`），只允许在线操作

---

## 3. 决策记录（v8 修订版）

| # | 决策 | 理由 | 放弃的替代 |
|---|---|---|---|
| D1 | 同步传输用 Joplin 模式（S3 中转，无服务器） | 七牛永远在线、零成本 | openGym 模式需在线服务器 |
| D2 | P1 用**双 append-only 日志**；P2 才上 item-per-record + LWW | P1 只新增不改旧，冲突面≈0，协议复杂度塌缩（审核 §4） | P1 直接上 LWW/hlc/manifest（v1 方案，过度设计） |
| D3 | 手机壳用 Capacitor | 外壳永久离线可用、原生存储不怕驱逐、sideload 免上架 | PWA（外壳依赖曾在线、存储可被清）；TWA |
| D4 | 手机本地库用真 SQLite（@capacitor-community/sqlite） | 与服务端同构 | IndexedDB |
| D5（v8 修正） | 余额永不参与同步，手机端**恒显示本地重算 = Σ全部未删流水（含 MODIFY_BALANCE、含未 ack 离线流水）**；服务端 balance 仅作只读对比，不一致时**仅告警提示人工核对**，不回切显示值 | 消灭余额冲突；避免“漂移时显示服务端值、重算时又跳回本地 Σ”的两套真值跳动（F5） | 同步 balance 字段；“漂移时以服务端 balance 显示”（v7，F5）；“期初余额+增量”（无期初列） |
| D6 | daemon **写走 REST API**；接受"服务端重分配 ID"的后果，用**映射表 + re-key** 闭环 | 保留服务端全部业务规则；ID 问题可解（§7.3） | 直写 SQLite（需复刻业务规则，上游升级即碎） |
| D7 | fork 只改前端 + 新增目录；后端用官方镜像 | 合并冲突面最小 | 全栈 fork |
| D8（v6 修正） | daemon **读走 Online Backup API 快照**，并用**逐表按主键 diff**（本轮快照 vs 上轮快照，行内容哈希）生成 changes，替代 `UpdatedUnixTime > watermark` 扫描 | 后端所有软删都不 bump `updated_unix_time`（B1），时间戳扫描抓不到墓碑；秒级严格 `>` 还漏同秒写入；2.7MB / 7000 行量级下 diff 为毫秒级 | 直读（v1 错误假设 WAL）；改生产库为 WAL；读走 API 分页；**继续用时间戳扫描（v5，抓不到软删）** |
| D9（新） | **幂等主键 = daemon 持久化回放账本**（deviceId+seq → serverId）；clientSessionId 仅作短期辅助 | clientSessionId 去重是开关控制+内存缓存+会过期，Mac 关机一周/容器重启后失效（本稿对审核的修正） | 以 clientSessionId 为主键（审核建议2，不可靠）；以客户端预生成 ID 去重（服务端不保留，A1） |
| D10（新） | 开工先做**连通性 + ID 回放 spike**，再写正式代码 | 七牛 S3 签名版本/条件写资料冲突未实测（审核 B2）；ID/时间戳行为需实机确认 | 直接按文档假设开工（v1 的教训） |
| D11（v8 修正） | 手机同步周期**先 acks 后 changes**；changes 行信封带 `table` / `recordId` / `op` / `origin?` / `replayRef?`；统一谓词 `isReplayPending(replayRef)` = 按 `replay_ref` 解析 `seq` 查本地 `outbox`，`status != 'acked'`（因 re-key 与置 acked 同事务提交，`status != 'acked'` ⟺ 未完成 re-key）；跳过条件：① `origin=="replay"` 且 `isReplayPending(replayRef)`（对**任何表**的行生效）；② `(table, recordId)` 已在 `deferred_replay` 且 `isReplayPending(deferred.replay_ref)`；其余一律参与合并 upsert | ① 防乱序重复；② 防"已跳过记录在 ack 前收到无标记编辑"（W2）；`replayRef` 覆盖全部行消除撞 PK（B3）；谓词统一可执行（F7） | v5 按单条 `local_id` 判断；模糊的“re-key 未完成”文字判定 |
| D12（v3 新） | ack 回传**服务端最终 `transaction_time`**（转账含两腿） | 服务端同秒冲突会自动顺延时间（`transactions.go:2819-2820`），不回传则手机镜像与服务端错位、分页错乱（审核 R9） | ack 只带 ID 映射（v2） |
| D13（v7 修正） | re-key 单事务：删本地临时 `tag_index` 行 → 插入 ack 带回的服务端完整行 → 改交易/notes 主键与时间 → 写 `id_map` + `outbox.status='acked'`，**不删 `deferred_replay` 行**；deferred 的清理统一交给紧随的**补应用事务**：遍历**全部剩余行**（不受条件②约束）→ 按 `batch_seq` 取最新 → GET 批次信封 → upsert → **同事务删该 deferred 行** | v6 在 re-key ⑤ 删 deferred，而 deferred 只存 `(table, recordId, batch_key, replay_ref)` 不存数据 → 乱序路径下服务端完整行永久补不回来（V7-1）；补应用与当轮 changes 合并去重避免版本回退（B4） | v6 的"re-key 删 deferred"（V7-1）；v5 逐行 UPDATE 主键（撞 PK） |
| D14（v6 新） | daemon 整批 POST 完成后**统一做一次快照读回**（不要每笔各做一次），从快照按主腿 ID 读回 `RelatedId`（= 第二腿 server ID）、两腿 `transaction_time`、主腿下全部 `transaction_tag_index` **完整行**，再写账本并发 ack | 创建接口返回体不含这些字段（B2），只看 POST 响应填不出 ack 必填项 | 只用 POST 响应（v5） |
| D15（v6 新） | ack 补发**账本驱动**：账本持久化完整 ack 响应体 + `confirmed` 标志；每轮用 LIST acks 结果判断对象是否仍在，缺失且未 confirm → 直接从账本重发 | outbox 对象回放后已删除、手机 `pushed` 行不再重传，"见 outbox 重传补发"链条断裂（M2） | 依赖 outbox 重传（v5） |
| D16（v8 修正） | bootstrap 快照信封**内嵌 changes 游标**（`lastChangesKey` 与 `batchSeq`），手机 `last_changes_key` 与 `last_batch_seq` **只从快照读取初始化** | 快照时刻早于拉取时 LIST 到的最新 key，会漏掉中间增量（M3） | 拉取时记录当前最新 key（v5） |
| D17（v8 新） | daemon **单实例 + 单 seq 原子认领**：cron/进程入口加 `flock`（非阻塞，拿不到锁本轮直接退出）；`in_flight` 以 `(device_id, seq)` 为主键、**原子 `INSERT` 认领**（冲突即跳过）；单进程内同 seq 上一 POST 未终结前不并发重发；outbox/acks key 用 **12 位零填充 seq** 且 LIST 后仍按**数值 seq 升序**处理 | 服务端 clientSessionId 去重是“查缓存→建账→写缓存”非原子流程且 `Get/SetSubmissionRemark` 无 mutex（`in_memory_duplicate_checker.go:30-43`），两个 daemon 或重叠请求会双穿并争抢 `batchSeq`（F1）；S3 LIST 字典序 `10 < 2`（F3） | 仅靠 clientSessionId 去重；只靠未加锁的内存缓存；依赖 LIST 字典序当 seq 顺序 |
| D18（v8 新） | outbox `seq` 由 **`sync_state.max_issued_seq` 在同一事务内 +1 分配**（显式赋值给 INTEGER PK，不依赖重建后会重置的 AUTOINCREMENT）；daemon 有回放时把该设备账本最大 seq 写入固定 key `device_state/<deviceId>.json`；重建时 `max_issued_seq` 取本地备份值、`device_state.maxReplayedSeq`、保留 outbox 最大 seq **三者最大再加安全余量** | 防“全部已 ack 后丢库重建 → seq 从 1 重排 → 命中 daemon 旧账本 `(device_id, seq)` → 补发旧 ack 导致静默错配/丢账”（F2） | 依赖 `AUTOINCREMENT`（重建后重置）；只从未回放 outbox 恢复高水位（全 ack 场景失效） |
| D19（v8 新） | **replay 打标无独立状态、纯由账本推导**：凡在该 seq 账本行 ID 集合内且该 seq `confirmed=false` 的行，进入 changes 批次即带 `origin:"replay"` + `replayRef`；`confirmed=true` 后不再打标 | 消除“已打标标志”与快照指纹在 V7-2 崩溃重发窗口不同步导致重发丢标记（F6）；窗口内即使有在线编辑，手机跳过+补应用也会拉到最新数据，不丢编辑 | 用一次性 `replay_marked` 布尔标志控制打标（v4–v7） |

---

## 4. 总体架构

```
┌─────────────────────────────┐
│ 安卓 App（fork 构建）           │
│  Capacitor 壳                │
│  ├─ Vue/Framework7 前端(打进APK)│
│  ├─ 本地 SQLite（全量镜像+离线新增）│
│  └─ 同步引擎（S3 客户端）         │
└──────────┬──────────────────┘
           │ HTTPS (S3 兼容 API)
           ▼
┌─────────────────────────────┐      ┌──────────────────────────────┐
│ 七牛云 Kodo 私有桶              │◄────►│ Mac sync-daemon               │
│ outbox/ changes/ acks/ …      │      │  读: Backup API 快照生产库      │
│ 被动存储，无计算                │      │  写: REST API(localhost:8081)  │
└─────────────────────────────┘      │  自有 state.db: 回放账本+游标    │
                                     └──────────┬───────────────────┘
                                                ▼
                                     ┌──────────────────────────────┐
                                     │ 官方 ezBookkeeping 容器(零改动)  │
                                     │ 网页版在家走 Tailscale 照常      │
                                     └──────────────────────────────┘
```

### 4.1 场景图（mermaid，GitHub 可直接渲染）

**场景 A：出远门，Mac 关机**

```mermaid
flowchart LR
    A["安卓 App<br/>本地 SQLite 全量账目"] -- "无网：记账写本地" --> A
    A -- "有网：推 outbox 日志" --> Q["七牛云 Kodo<br/>永远在线 · 被动存储"]
    Q -- "拉 changes/acks" --> A
    M["Mac 关机中<br/>完全不影响"]:::off
    classDef off fill:#eee,stroke:#bbb,color:#999,stroke-dasharray:5 4
```

**场景 B：回家，Mac 开机自动追平**

```mermaid
flowchart LR
    A["安卓 App<br/>本地 SQLite"] <--> Q["七牛云"]
    Q <--> D["sync-daemon<br/>回放账本 state.db"]
    D -- "写走 REST API<br/>读走 Backup 快照" --> S["官方后端 Docker<br/>零改动 · SQLite"]
    S --- W["网页版 / 统计 / AI(MCP)"]
```

**一笔账的完整旅程（v2：含 ID 映射）**

```mermaid
sequenceDiagram
    participant U as 你（地铁上，无网）
    participant P as 手机 App 本地库
    participant Q as 七牛云
    participant D as Mac daemon
    participant S as 官方后端
    U->>P: 记一笔 → 本地临时ID(负数)落库，余额立即更新
    Note over P: 出站恢复网络
    P->>Q: PUT outbox/<deviceId>/<12位零填充seq>.json
    Note over Q: 数据已安全（Mac 不开机也不丢）
    Note over D: 回家 Mac 开机
    D->>Q: LIST outbox → 数值 seq 排序 → 查回放账本去重
    D->>S: POST /transactions/add（服务端分配新ID）
    D->>D: 回放账本记录 seq→serverId（持久化）
    D->>Q: PUT acks/<deviceId>/<12位零填充seq>.json（含ID映射）
    P->>Q: 拉 ack → 本地 re-key（临时ID→serverId）
    D->>Q: 快照逐表 diff → PUT changes/ 日志
    P->>Q: 拉 changes → 覆盖镜像（含网页版记的账）
    S-->>U: 网页版 / 统计 / AI 查账均可见，三处一致
```

---

## 5. 阶段规划

### P1 —— 出远门能记账（最小可用）

范围：
1. Capacitor 安卓壳 + 前端打包进 APK（SW 显式禁用）
2. 本地 SQLite **全量**镜像（账户/分类/标签/**全部流水含 MODIFY_BALANCE**）
3. 首次引导：daemon 全量快照上传七牛 → 手机拉取建库
4. 离线新增交易（含转账；仅已镜像的账户/分类；**禁止 MODIFY_BALANCE**）
5. **本地临时 ID + 回放后 re-key + 映射表**（A1 修复，P1 必做，不因协议简化而消失）
6. 双 append-only 日志同步（§8）：手机推 outbox、拉 changes/acks；daemon 回放 + 增量推送
7. 首页概览本地聚合（v2 新增，否则飞行模式首页空白）
8. 鉴权/刷新链路整体绕开（§6.4）

验收标准：
- [ ] 飞行模式打开 App：全量账户/分类/流水/余额正确，**首页概览有数**
- [ ] 飞行模式新增 3 笔收支 + 1 笔转账，本地余额立即正确
- [ ] 恢复网络后 outbox 对象出现在七牛
- [ ] Mac 开机后 daemon 回放成功，**手机本地 ID 完成 re-key，无重复记录**
- [ ] 网页版可见上述 4 笔，余额与手机一致（含跨币种转账按 RelatedAccountAmount 计）
- [ ] 网页版记 1 笔 → changes 日志 → 手机拉取后可见
- [ ] **重复回放测试**：daemon 重放同一 outbox 对象不产生第二笔（回放账本去重）
- [ ] **容器重启测试**：重启 ezbookkeeping 容器后回放仍不重复（验证不依赖内存去重）
- [ ] **乱序注入测试**（v3，v5 扩展）：先应用 changes 再应用 acks，手机端不产生重复记录（R1）；**变体：已跳过的记录在 ack 到达前收到无 replay 标记的在线编辑版本，仍不产生 X/Y 并存**（W2）
- [ ] **kill -9 恢复测试**（v3）：daemon 在 POST 成功后、写账本前被杀，恢复后不产生重复（R2）
- [ ] **时间顺延对拍**（v3）：构造同秒多笔回放，手机侧最终 `transaction_time` 与服务端一致（R9）
- [ ] **首页无报错卡片**（v3）：飞行模式下首页不出现报错卡片，被隐藏的卡片有明确文案（§6.5）
- [ ] **回放记录后续编辑同步测试**（v4）：离线记账 → ack/re-key 完成 → 网页版编辑该笔 → 手机能收到该编辑（V1）
- [ ] **无新账时 acks 清理测试**（v4）：ack 应用后不再记新账，acks 对象仍被清理（V2）
- [ ] **顺延后崩溃恢复测试**（v4）：构造同秒冲突使服务端顺延时间，kill -9 后恢复不重放（V4）
- [ ] **软删同步测试**（v6）：网页版删除交易 / 移除标签 → 手机同步软删且余额重算一致，无常驻告警（B1）
- [ ] **带标签离线转账乱序测试**（v6）：changes 先于 ack 到达 → 第二腿与 `tag_index` / `notes` 行不提前落库，re-key 不撞 PK（B3）
- [ ] **版本不回退回归**（v6）：deferred 期间到达含新编辑的批次 → 手机最终为新版本而非旧批次版本（B4）
- [ ] **跨天回放崩溃恢复**（v6）：`in_flight` 超时恢复按 `req_time_sec` 命中，不重放（M1）
- [ ] **乱序路径服务端字段补齐测试**（v7）：changes 先于 ack 到达并被跳过 → re-key 后 `transaction` 两腿与 `notes` 的 `CreatedUnixTime`/`UpdatedUnixTime`/`CreatedIp` 补齐，逐表 diff 为零（V7-1）
- [ ] **daemon 并发互斥测试**（v8）：同时启动两个 daemon 进程（或上一轮未结束下一轮触发）→ 第二个拿不到 `flock` 直接退出，同一 `(device_id, seq)` 的 `in_flight` 原子 INSERT 只有一个成功，不产生双 POST / 双回放（F1）
- [ ] **灾难重建后 seq 不复用测试**（v8）：先正常回放一批（含全部 ack 并清理 acks 后）再模拟手机丢库重建 → `max_issued_seq` 从 `device_state.maxReplayedSeq` 等恢复，新记账 seq 大于历史最大 seq，不命中旧账本（F2）
- [ ] **outbox ≥10 笔数值序回放测试**（v8）：Mac 关机期间攒 ≥12 笔离线账，开机后严格按 `seq=1,2,…,12` 数值顺序回放（非 LIST 字典序的 1,10,11,12,2…），`batchSeq` 也无并发争抢（F3/F1）
- [ ] **重发保留 replay 标记测试**（v8）：模拟 PUT changes 成功但 state.db 更新前崩溃 → 下一轮重发的新 changes 批次仍带相同 `origin:"replay"` + `replayRef`，手机未收到 ack 前仍跳过（F6）
- [ ] **同秒槽位边界构造测试**（v8）：按服务端同秒槽位构造（对同一 `req_time_sec` 连续回放足够多笔普通交易/转账），验证触发 `ErrTooMuchTransactionInOneSecond` 或跳下一秒行为与 §7.5 口径一致（不是调本地序号）（F4）
- [ ] **余额显示稳定测试**（v8）：人为制造服务端 balance 与本地 Σ 不一致 → 手机始终显示本地 Σ、仅出现告警提示，后续记账/拉 changes 不重算跳变（F5）
- [ ] **离线图片降级测试**（v8）：含已有图片的交易在飞行模式下打开 → 不请求 `/pictures/*`，显示占位文案，无破图/报错卡片（F8）
- [ ] 回放失败（如同秒写满 `ErrTooMuchTransactionInOneSecond`）时 outbox 标记 failed，App 内可见可重试（撞唯一索引会被服务端自动顺延，通常不失败）
- [ ] 杀掉 App / 重启手机，本地数据完好
- [ ] `git status` 不含任何数据/密钥文件

### P2 —— 完整闭环

- 协议升级 item-per-record + LWW + 墓碑（v1 §8 方案保留为 P2 蓝图，见 §8.6）
- 离线编辑/删除；冲突副本（conflict_copy）
- 图片附件路径（需绕开 API Token 限制，见 §15）
- daemon launchd 常驻 + 同步状态页完善 + 指数退避
- changes 日志压缩（compaction → 定期全量快照）

### P3 —— 体验完善

- 冲突副本 UI；离线新建分类/标签；可选端到端加密（§11.4）；iOS 壳

---

## 6. 安卓工程（Capacitor）

### 6.1 新增目录（全部增量）

```
android-app/                    # Capacitor 工程根
├─ capacitor.config.ts
├─ android/                     # cap add android 生成
├─ package.json                 # 独立依赖
└─ scripts/                     # build-assets.sh / make-apk.sh
src/offline/                    # 离线数据层 + 同步引擎
├─ db/                          # SQLite 封装、建表、迁移（PRAGMA user_version）
├─ repo/                        # 本地仓储 + 首页概览聚合
├─ sync/                        # S3 客户端、日志协议、re-key
├─ adapter/                     # services.ts 本地模式适配器
└─ outbox/                      # 离线写入队列
sync-daemon/                    # Mac 守护进程（Go）+ state.db（回放账本，不入 git）
```

### 6.2 关键配置与插件

- `appId: dev.yohan.ezbookkeeping`；`webDir: www`；**不设 server.url**（资产打进 APK）；`allowMixedContent: false`
- 插件：`@capacitor-community/sqlite`、`@capacitor/preferences`、`@capacitor/network`、`@capacitor/app`、`@capacitor/filesystem`、Keystore 封装（secure-storage）
- **SW 在 Capacitor 内显式禁用**（v2 新增）：移动端 SW 由 Framework7 注册（`src/MobileApp.vue:68-71`），offline 构建变体不注册；precache 本就排除 html/js/css（`vite.config.ts:343-355`），壳内不需要 SW

### 6.3 构建流水线

```
npm run build → build-assets.sh 拷移动端产物入 www/
  （含 server_settings.js 静态兜底文件，v1 已提，保留）
→ npx cap sync android → gradlew assembleRelease（自签 keystore）→ sideload
```

keystore 放仓库外或本地忽略，异地备份（七牛另一私有桶）；丢失无法覆盖升级。

### 6.4 前端侵入点（v2 扩充版）

| 文件 | 改动 |
|---|---|
| `src/lib/services.ts` | **P1 手机壳内本地模式恒定启用（无论在线离线）**：所有交易读走 repo、写走“本地库 + outbox”（**不存在在线直连后端写交易的分支**，避免绕过临时 ID/re-key/回放账本，F8）；**本地模式整体绕开鉴权链路**：响应拦截器遇鉴权错误码会清 token + `location.reload()`（`:285-318`，清态在 `:300-315`），token 刷新阻塞队列（`:394-425`）在本地模式短路，否则界面被反复重载；图片请求在本地离线时直接返回空/占位，不请求 `/pictures/*` |
| `src/stores/transaction.ts` | `loadTransactions`（`:1002-1100`）与 `loadMonthlyAllTransactions`（`:1102-1183`）无缓存短路、分页依赖 `nextTimeSequenceId`（`:1060`）——本地仓储必须**复刻分页语义** |
| `src/stores/account.ts` 等 | 有内存缓存短路骨架（`:910-914`），改 load 内部即可 |
| `src/stores/overview.ts`（新增侵入点） | 首页概览原为服务端聚合（`services.ts:589-690`），共 7 类接口；离线逐项降级策略见 **§6.5** |
| `src/MobileApp.vue` | 启动初始化本地库、网络监听、同步触发；离线跳过 refreshToken（`:234-267`）；不注册 SW |
| `vite.config.ts` | offline 构建变体（`EBK_OFFLINE=1`）；PWA 配置在 `:297-361` |
| `src/lib/userstate.ts` | 离线"已登录"判定走本地设备凭据 |

纪律不变：除上表外不改老文件；新逻辑全进 `src/offline/`。全仓无 `navigator.onLine` 监听（审核核实），网络感知由 Capacitor Network 插件提供。

### 6.5 首页概览离线降级策略（v3 新增，审核 R6）

`src/stores/overview.ts:71` 引入 services，共调用 7 类聚合接口；离线必须逐项定策略，否则首页部分卡片直接报错：

| 接口 | 调用点 | 离线策略 |
|---|---|---|
| `getTransactionAmounts` | `overview.ts:385` | 本地聚合（Σ流水，§7.4） |
| `getUnreconciledTransactionCounts` | `:433` | 本地按 `lastReconciledTime` 计算；无对账数据时隐藏卡片 |
| `getTransactionStatistics` | `:500` | P1 不做 → 隐藏卡片 + 文案"回家看网页版" |
| `getTransactionStatisticsAssetTrends` | `:550` | P1 不做 → 隐藏卡片 |
| `getTransactions` | `:634` | 走本地仓储（复用 §7 分页语义） |
| `getAllTransactionsByMonth` | `:744` | 走本地仓储 |
| `getTransactionDailyAmounts` | `:815` | 本地聚合 |

P1 验收要求：飞行模式下首页**不出现报错卡片**，被隐藏的卡片需有明确文案。交易详情/列表中的图片附件在离线时统一显示占位文案（不请求 `GET /pictures/*`，N5 / F8）。

---

## 7. 本地数据层

### 7.1 表结构镜像

- 镜像核心表（以 `pkg/models/*.go` XORM 定义为准）：`user`（仅本人）、`account`、`transaction`、`transaction_category`、`transaction_tag`、`transaction_tag_group`、`transaction_tag_index`、`transaction_template`、`transaction_notes`、`transaction_picture_info`
- **本地不建服务端唯一索引**（v3，审核 R3）：`transaction` 的 `UNIQUE(uid, transaction_time)`（`pkg/models/transaction.go:129,134`）在本地改为**普通索引**，否则离线同秒多笔或转账两腿会本地写入失败
- **必须全量镜像流水，含 MODIFY_BALANCE**（期初余额就在其中）；不做"最近 N 笔"分层
- int64 ID 在 JS 侧一律字符串（雪花级 ID > 2^53）；SQLite 列 INTEGER
- 本地 schema 版本：`PRAGMA user_version` + 顺序迁移器（**仅本地库适用**，服务端无版本表，见 §12）

### 7.2 本地新增表

```sql
CREATE TABLE sync_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  device_id TEXT NOT NULL,
  last_changes_key TEXT,            -- 已应用的最新 changes 日志对象 key（与 last_batch_seq 同步推进）
  last_batch_seq INTEGER NOT NULL DEFAULT 0,  -- v8：数值游标（v8 审核 §3.1），新批次筛选与推进按 batchSeq
  max_issued_seq INTEGER NOT NULL DEFAULT 0,  -- v8：已分配的最大 outbox seq 高水位，持久化防重建复用（F2）
  last_push_at INTEGER,
  bootstrap_done INTEGER DEFAULT 0
);

CREATE TABLE outbox (
  seq INTEGER PRIMARY KEY,                 -- v8：由 max_issued_seq+1 在同一事务显式分配（F2），不用 AUTOINCREMENT
  op TEXT NOT NULL,                        -- add_transaction / add_transfer
  local_id TEXT NOT NULL,                  -- 本地临时ID（负数字符串）
  related_local_id TEXT,                   -- v6：转账第二腿的本地临时ID（B3）
  req_time_sec INTEGER NOT NULL,           -- v6：请求 time（Unix 秒），崩溃恢复时间窗基准（M1）
  payload TEXT NOT NULL,                   -- 与 API 创建请求体对齐；payload.time 必须为 Unix 秒
  created_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',  -- pending / pushed / acked / failed
  server_id TEXT,                          -- ack 后回填（映射表）
  retry_count INTEGER DEFAULT 0,
  last_error TEXT
);

CREATE TABLE id_map (                      -- re-key 审计/兜底（P1 即建）
  local_id TEXT PRIMARY KEY,
  server_id TEXT NOT NULL,
  related_local_id TEXT,                   -- 转账另一腿
  related_server_id TEXT,
  server_transaction_time INTEGER,         -- v3：服务端最终时间（审核 R9）
  related_server_transaction_time INTEGER, -- v3：转账另一腿的服务端时间
  acked_at INTEGER
);

CREATE TABLE deferred_replay (              -- v4：被跳过的 replay 记录，re-key 后补应用
  table_name TEXT NOT NULL,                 -- v6：所属表（transaction / transaction_tag_index / transaction_notes…）
  record_id TEXT NOT NULL,                  -- 服务端记录 ID
  batch_key TEXT NOT NULL,                  -- 承载该记录最新版本的 changes 对象 key
  batch_seq INTEGER NOT NULL,               -- v7：该批次单调序号，"最新"按数值比较而非 key 字典序（V7-3）
  replay_ref TEXT NOT NULL,                 -- v6：<deviceId>:<seq>，关联 outbox（B3）
  created_at INTEGER NOT NULL,
  PRIMARY KEY (table_name, record_id)       -- v6：每条记录至多一行（B4）
);

CREATE TABLE conflict_copy (               -- P2 启用
  id TEXT PRIMARY KEY, type TEXT, payload TEXT, loser_device TEXT, detected_at INTEGER
);
```

### 7.3 离线 ID 与 re-key（v7 修正）

**事实**：服务端创建时无条件重分配 ID（`transactions.go:599-608`），创建请求无 id 字段；UUID 位布局 `32+4+8+19` 含 type/serverId 命名空间。**任何"客户端预生成服务端同构 ID"的设想都不成立。**

**方案**：
1. 离线新增用**本地临时 ID = 负数**（服务端 ID 恒正，天然不撞）：`-(当前秒 × 1_000_000 + 设备内自增)`，字符串传递（v3：位宽由 1000 加宽到 10^6，避免同秒自增 >1000 时与下一秒撞号，审核 R4）
2. 转账两条腿各一个临时 ID，本地 `RelatedId` 互指，同一 SQLite 事务写入
3. daemon 整批 POST 完成后**统一做一次快照读回**（D14，v6）：从快照按主腿 `Id` 读回主腿行 `RelatedId`（= 第二腿 server ID）、两腿 `transaction_time`、主腿下全部 `transaction_tag_index` **完整行**（`tagIndexId` / `tagId` / `transactionId` / `transactionTime`），写入回放账本后再发 ack（ack 载荷见 §8.3）。**不能只看 POST 响应**——返回体不含这些字段（B2）
4. 手机应用 ack 时**单事务 re-key**（D13，v7 修正）：① 删除该交易（按旧临时 `TransactionId`）的本地 `transaction_tag_index` 行；② 插入 ack 带回的服务端 tag index 完整行；③ 改交易主键、转账 `RelatedId` 互指、`transaction_notes.TransactionId`（PK 随交易走）、picture 引用；④ 本地 `transaction_time` 更新为服务端最终值；⑤ 写 `id_map`、`outbox.status='acked'`——**不删除 `deferred_replay` 行**（v7，审核 V7-1：这些行承载着尚未补应用的服务端完整行，删掉后批次游标已过，`transaction` 两腿与 `notes` 的 `CreatedUnixTime`/`UpdatedUnixTime`/`CreatedIp`/`ScheduledCreated` 永远补不回来）。**任一步失败整体回滚**（下轮重来）
5. re-key 前该记录在 UI 标"待同步"；re-key 失败（如本地库损坏）可从 `id_map` + changes 日志重建
6. **时间以服务端为准**（v3）：服务端在同秒冲突时自动把 `transaction_time` 顺延为"同秒内最新 + 1"（`transactions.go:2787-2829`），转账第二腿固定为主腿 + 1（`:2831-2836`）→ 本地**不得**用自己推算的时间覆盖服务端值
7. **补应用与当轮 changes 合并**（v6，v7 修正）：遍历 `deferred_replay` **全部剩余行**（**不受跳过条件②约束**——条件②只决定"收到新批次行时要不要跳过"，不决定"补应用时要不要处理"），与本轮新批次按 `(table_name, record_id)` 合并去重、**保留 `batch_seq` 最大的一份数据**（v7：按数值比较，不按 key 字符串），按其 `batch_key` GET 批次信封取出 `data` 完整行 upsert，**在同一事务里删除这些 deferred 行** + 重算余额一次 + 同步推进 `last_batch_seq` 与 `last_changes_key`（未跳过的新批次行也一并先与该集合按最大 `batch_seq` 合并，统一一次落库）。**绝不允许旧批次数据在新批次之后落库**（B4 / V7-1）

**幂等（D9 + D15）**：daemon 的 `state.db` 持久化回放账本 `(device_id, seq) → server_id(s), related_server_id, 两腿 transaction_time, server_tag_indexes, status, replayed_at, ack_body, confirmed`。回放前查账本，命中即跳过回放；**ack 补发不依赖 outbox 重传**：每轮用 LIST acks 的结果判断 `acks/<dev>/<12位零填充seq>.json` 是否仍在，缺失且 `confirmed=false` → 直接用账本里的 `ack_body` 重新 PUT；收到 `confirm/` 后置 `confirmed=true`。clientSessionId 仅作短期辅助（且需确认 `EnableDuplicateSubmissionsCheck` 已启用——spike 验证项）。

### 7.4 余额规则（v2 修正）

- 本地余额 = **Σ 全部未删除流水的有向金额（含 MODIFY_BALANCE）**；跨币种转账按 `RelatedAccountAmount` 分别计入两条腿；子账户/多币种聚合本地实现
- 前端拿不到 `balanceTime`（`src/models/account.ts:744-764`），做不了"基线+增量"，P1 直接全量重算（7000 笔 < 100ms）
- **校准与单一口径（v8 修正，F5）**：服务端 balance 是增量维护的派生值，可能有历史漂移。每次拉到 changes 中的账户对象或本地重算后，可对比本地重算值与服务端 `balance`；**不一致 → 手机端仍恒显示本地重算 Σ，仅记录并展示告警提示人工核对（引导回网页版处理），不回切显示值、不改写流水**。P1 杜绝“显示服务端值 / 重算回本地值”来回跳。
- 离线禁止创建 MODIFY_BALANCE（N6）

### 7.5 本地 transaction_time 生成规则（v3 新增，审核 R3）

服务端语义（`pkg/utils/datetimes.go:520-532`）：`transaction_time = 秒 × 1000 + 序号`，序号范围 0–999。

- 手机离线创建交易本地按 `秒×1000+序号` 生成，本地约定同秒序号 ≤ 998（转账第二腿 = 主腿 +1 且不跨秒）——**这只是本地排序/展示约定，与服务端是否拒绝回放无关**（本地 `transaction` 已不建 `UNIQUE(uid, transaction_time)`）
- **本地序号不上传，服务端独立分配时间**（v8 修正因果，F4）：上传的 `payload.time` 是 Unix 秒，服务端 `createNewTransactionModel` 设为 `req.Time × 1000`（`api/transactions.go:3517`）并在 `:605` 再归一为 `秒×1000`；插入冲突时查该秒 `transaction_time` 最大行（`sameSecondLatest`）：
  - **仅当 `sameSecondLatest == 秒×1000 + 998`（即 `maxTransactionTime-1`）时**返回 `ErrTooMuchTransactionInOneSecond`（`transactions.go:2815-2816`）；
  - 否则主腿重试插入位置为 `sameSecondLatest + 1`（`:2819`）——典型顺序填满下，主腿最高可落在 `+998`；**转账第二腿 = 主腿 + 1（`:2832`）落在 `+999` 时仍与主腿同一秒**（`:2834` 判的是秒相等，`+998`/`+999` 同秒，不报错），主腿 `+998` + 第二腿 `+999` 可合法占满 1000 位；
  - 若 `+999` 已被占用（如前一笔转账第二腿），`sameSecondLatest = +999 ≠ +998` **不触发 2815**，主腿位置变为 `+1000`（**跳到下一秒序号 0**），第二腿在下一秒 `+1` 也不跨秒；仅当主腿在下一秒 `+1000` 的二次插入仍撞唯一索引时，`:2822-2824` 返回通用 DB 错误（不重试第二次）→ daemon 收到失败 ack → outbox failed 人工处理。
- `transaction_tag_index.TransactionTime` = 主腿最终时间（`transactions.go:2855`）
- **最终 `transaction_time` 一律以 ack 回传 / 快照读回的服务端值为准**（§7.3 第 6 条），本地不得用自己推算的序号覆盖
- `outbox.payload.time` **必须是 Unix 秒**（= `floor(local_transaction_time / 1000)`，v6）：服务端 `createNewTransactionModel` 会 `GetMinTransactionTimeFromUnixTime(req.Time)`（`pkg/api/transactions.go:3517`，即 `× 1000`）；若误传毫秒级 `transaction_time`，服务端会再乘 1000（审核 M1）
- 本规则是 §14"逐表 diff 为零"与列表分页（依赖 `nextTimeSequenceId`）的前提

---

## 8. 同步协议（P1：双 append-only 日志）

### 8.1 存储桶与访问

- 专用**私有**桶（建议 `ebk-sync`），与 Joplin 桶分开；HTTPS；S3 兼容端点
- **签名版本/path-style/region/条件写支持：未实测，资料冲突（审核 B2）→ spike 先行**（§17 任务 2）。仓库现有 S3 实现用 aws-sdk-go-v2 SigV4（`pkg/storage/s3_storage.go`），可作参照；注意其启动会 HeadBucket/CreateBucket（`:76-98`），同步桶客户端**不要**复用这段初始化逻辑
- 手机侧 S3 客户端只需 PUT/GET/LIST/DELETE；spike 确认 SigV4 可行后自研轻量 `s3.ts`，否则按实测调整（V2 签名或换 SDK）
- 凭据：桶级最小权限子账号密钥；手机存 Keystore；daemon 存 chmod 600 配置（不入 git）

### 8.2 对象布局（P1）

```
ebk-sync/v1/
├─ manifest.json                      # 协议版本、uid、设备注册（首启写一次）
├─ outbox/<deviceId>/<12位零填充seq>.json  # 手机→Mac：待回放操作（v8 定长零填充 F3；含完整创建参数+临时ID）
├─ acks/<deviceId>/<12位零填充seq>.json    # Mac→手机：回放结果 + ID 映射 + 两腿服务端时间 + serverTagIndexes（v8 零填充）
├─ confirm/<deviceId>/<ts>.json       # 手机→Mac：已应用的 ackedSeqs 确认（v4，独立前缀，不混入 outbox/）
├─ device_state/<deviceId>.json       # Mac→手机：{deviceId, maxReplayedSeq, updatedAt}（v8，D18：固定 key 覆写，供灾难重建恢复 seq 高水位；仅重建时 GET，无需 LIST）
├─ changes/<13位毫秒ts>-<8位零填充batchSeq>.json   # Mac→手机：**快照逐表 diff** 的行信封批次（v6/v7/v8）
│                                    #   批次信封 {batchSeq, rows:[{table, recordId, op, origin?, replayRef?, data}]}
│                                    #   op: "upsert"（默认）| "delete"（硬删墓碑；P1 服务端全软删，用不到）
│                                    #   凡属于某 seq 账本行 ID 集合且该 seq confirmed=false 的行（主腿/第二腿/
│                                    #   tag_index/notes）均带 origin:"replay" + replayRef:"<deviceId>:<seq>"（D19）
│                                    #   key 定长零填充；新旧与顺序一律按 batchSeq 数值比较（V7-3）
└─ snapshot/bootstrap-<ts>.json.gz    # 全量快照（首启/灾难恢复）；信封内嵌 lastChangesKey 与 batchSeq
```

### 8.3 流程

```
（P1 手机无论在线离线，新交易都先写本地 SQLite 临时负数 ID + outbox（同一事务分配 seq = max_issued_seq+1 并更新 max_issued_seq）→ 再推 S3）

手机 PUSH: outbox 中 status='pending' 的行 → PUT outbox/<dev>/<12位零填充seq>.json → 本地置 status='pushed'
daemon:   先拿 flock 单实例锁（拿不到立即退出本轮）→ LIST outbox/ → 按键解析数值 seq **升序排序**（F3）
          → 查 state.db 回放账本去重 → 原子 INSERT in_flight(device_id, seq, req_time_sec, …) 认领
            （主键冲突或本进程该 seq 上一 POST 未终结则跳过）→ POST API 回放（保序）
          → 整批完成后统一一次快照读回（D14）→ 写账本（serverId / relatedServerId / 两腿时间 /
            serverTagIndexes / ack_body / confirmed=false）→ 删 in_flight → PUT acks/<dev>/<12位零填充seq>.json
          → DELETE outbox 对象 → 更新 device_state/<dev>.json（maxReplayedSeq = 该设备账本最大 seq）
手机 PULL acks: LIST acks/<dev>/ → 按数值 seq 升序处理（F3）：成功 → 单事务 re-key（D13）+ id_map
                + outbox status='acked'（**不删 deferred 行**，v7）；失败 → outbox failed + last_error，App 内提示（可重试/放弃）
          → PUT confirm/<dev>/<ts>.json（ackedSeqs；daemon 据此清理 acks 并置 confirmed=true）
daemon PUSH changes: Backup 快照 → 与上一轮快照**逐表按主键 diff**（含 deleted 变化，v6）
          → 批次信封 {batchSeq, rows:[{table, recordId, op, origin?, replayRef?, data}]}
          → 打标按 D19：凡在该 seq 账本行 ID 集合内且该 seq confirmed=false 的行统一带 origin:"replay" + replayRef
          → **先 PUT changes 成功，再更新 state.db 快照指纹 / lastChangesKey**（v7，V7-2；打标无需另存状态，D19）
手机 PULL changes: 必须在本周期 acks 应用完成之后 → 筛选 batchSeq > last_batch_seq 的新批次，按 **batchSeq 升序**处理（v7/v8）
          → 遍历行信封，满足任一条件即跳过并写/更新 deferred_replay（(table_name, record_id) 唯一）：
            ① origin=="replay" 且 isReplayPending(replayRef)（即对应 outbox.status != 'acked'）
            ② (table_name, recordId) 已在 deferred_replay 且 isReplayPending(deferred.replay_ref)
          → **单事务合并一次落库**（v8 统一流程与要点口径）：收集本轮未跳过的行 + 全部剩余 deferred 行
            （不受条件②约束），按 (table_name, record_id) 合并去重取 **batch_seq 最大** 者（按其 batch_key GET 批次信封取 data），
            在同一事务内统一 upsert + 删除已覆盖的 deferred 行 + 重算余额一次 + 推进 last_batch_seq 与 last_changes_key
```

要点：
- **请求数**：每次同步 = 几个 LIST + 仅新增对象的 GET/PUT。成本≈0 的前提是增量（审核 B1 修正）
- **顺序（v8，F3）**：`outbox` key 虽用 12 位零填充 seq，但 S3 LIST 后仍须**按解析出的数值 seq 升序排序回放**（不依赖 LIST 返回顺序，转账与时间顺序依赖）；手机 LIST acks 后同样按数值 seq 升序应用；changes 按 **`batchSeq` 数值升序**应用（key 仅作对象定位）
- **手机不改旧记录**（P1），故 changes 直接覆盖、无需合并——冲突面≈0
- **changes 生成方式（v6，审核 B1）**：**快照逐表按主键 diff**（行内容哈希，含 `deleted` 列），不再用 `UpdatedUnixTime > watermark`——后端所有软删都不 bump `updated_unix_time`，时间戳扫描抓不到墓碑，秒级严格 `>` 还漏同秒写入；watermark 只作内部状态展示
- **回放失败路径（v8 修正口径，F4）**：撞 `UNIQUE(uid, transaction_time)`（`transaction.go:129,134`）时服务端尝试按 `sameSecondLatest + 1` 顺延一次（`transactions.go:2787-2829`）；**仅当冲突重试时 `sameSecondLatest == +998`** 返回 `ErrTooMuchTransactionInOneSecond`（`:2815-2816`），若 `+999` 已占导致顺延到下一秒 `+1000` 且该位置二次插入再撞行则返回通用 DB 错误（`:2822-2824`，详见 §7.5）。分类/账户已删、参数校验失败等 → ack 携带错误码 → outbox failed → App 内人工处理（改时间重试/放弃）。daemon 不静默丢弃
- **ack 丢失兜底（v6 修正，审核 M2 / D15）**：**不依赖 outbox 重传**（outbox 对象回放后已删除、手机 `pushed` 行不再 PUT）。账本持久化完整 `ack_body` + `confirmed`；每轮用 LIST acks 结果判断对象是否仍在，缺失且 `confirmed=false` → 直接从账本重发；收到 `confirm/` 后置 `confirmed=true`
- **同步周期顺序（v3 新增，审核 R1）**：手机每个同步周期**必须先拉并应用 acks，再应用 changes**
- **changes 跳过规则（v8 修正，F7）**：统一谓词 `isReplayPending(replayRef)` = 从 `replay_ref`（`<deviceId>:<seq>`）解析 `seq` 查本地 `outbox`，`status != 'acked'`（因 re-key 与置 `status='acked'` 同一事务提交，`status != 'acked'` ⟺ 未完成 re-key）。满足**任一**条件即跳过并写入/更新 `deferred_replay`（`(table_name, record_id)` 唯一）：① 行信封 `origin=="replay"` 且 `isReplayPending(replayRef)`——**对任何表的行都生效**（主腿、第二腿、`transaction_tag_index`、`transaction_notes`），这是消除 re-key 撞 PK 的关键；② `(table_name, recordId)` 已在 `deferred_replay` 且 `isReplayPending(deferred.replay_ref)`。**其余记录进入下方的合并 upsert**（含已 acked 记录的重投递、后续在线编辑）。**禁止**"命中 `id_map.server_id` / `outbox.server_id` 永久跳过"（窗口期失效、ack 后吞编辑）。补应用本身始终遍历 `deferred_replay` **全部剩余行**、不受条件②约束（V7-1）。
- **deferred 行更新（v5，v6/v7 扩充）**：条件 ② 命中时把该行 `batch_key` / `batch_seq` 更新为**最新批次**（v7：按 `batchSeq` 数值比较）；主键为 `(table_name, record_id)`，每条记录至多一行（B4），用 UPSERT 覆盖单行而非追加
- **`origin:"replay"` + `replayRef` 打标规则（v8 修正，F6 / D19）**：凡在该 seq 账本行 ID 集合内（主腿、第二腿、全部 `tag_index`、`notes`）且该 seq **`confirmed=false`** 的行，**每次**进入 changes 批次（包括 V7-2 崩溃重发的新批次）都携带 `origin:"replay"` 与同一个 `replayRef:"<deviceId>:<seq>"`；该 seq `confirmed=true` 后不再打标。**不维护独立的“已打标”布尔状态**（旧 `replay_marked` 标志废弃），打标完全由账本行 ID 集合 + `confirmed` 推导，因此打标与快照指纹更新不存在跨状态窗口。若窗口内发生在线编辑，其新行虽仍带 replay 标被未 ack 手机跳过，但 `deferred_replay` 会记录/更新其最新 `batch_seq`，补应用时拉到最新版本落库，不丢编辑。`account` 行不打 replay 标，正常参与 upsert。
- **补应用（v4，v7 修正，审核 B4 + V7-1）**：跳过不是丢弃；`deferred_replay` 只存 `(table_name, record_id, batch_key, batch_seq, replay_ref)` **不存行数据**，完整行必须按 `batch_key` 回 GET 批次信封。**re-key 阶段不得删 deferred 行**（v6 的第⑤步会删掉尚未补应用的行 → 乱序路径下 `transaction` 两腿与 `notes` 的服务端字段永久缺失）。正确做法：补应用遍历 `deferred_replay` **全部剩余行**（**不受条件②约束**），与本轮新批次按 `(table, recordId)` 合并去重、保留 `batch_seq` 最大的一份，GET → upsert → **同事务删除这些 deferred 行** + 重算余额 + 推进 `last_changes_key`；任何正常 upsert 命中 `(table, recordId)` 时同事务删除其 deferred 行
- **指纹与 `batchSeq` 持久化顺序（v8 修正，V7-2 + F6）**：`diff(S_{n-1}, S_n)` → **先在 state.db 分配并持久化单调递增的 `batchSeq`（允许跳号、绝不复用号）** → **PUT changes 成功** → **再更新 state.db 的上一轮快照指纹 / `lastChangesKey`**。`batchSeq` 先落库保证即使 PUT 成功但后续崩溃，重发也会拿一个更大的 `batchSeq`（手机只按 `batchSeq` 判新旧与推进游标，跳号无害、重号危险）；快照指纹后落库保证若 PUT 失败/未执行，下轮旧指纹还能 diff 出这批变更。若 PUT 成功但指纹更新前崩溃 → 下轮用旧指纹重发（可能含同样变更、也可能因中间新编辑而多出几行）：手机按 `(table, recordId)` 幂等 upsert、游标只前进不后退，且因打标由账本 `confirmed=false` 推导（D19），重发批次**仍带 `origin:"replay"` + `replayRef`**，不丢跳过保护。
- **batchSeq 与定长 key（v7，审核 V7-3）**：批次信封带单调递增 `batchSeq`（daemon `state.db` 持久化自增），changes key 用定长零填充格式；手机推进 `last_batch_seq`（并同步记录 `last_changes_key`）、比较 deferred"最新"、筛选/决定应用顺序**一律用 `batchSeq` 数值**，不依赖 key 字典序（否则 `...-9.json` 与 `...-10.json` 会判反，重新引入版本回退）
- **ack 载荷（v3，v6 扩充）**：`{deviceId, seq, status, localId, serverId, serverTransactionTime, relatedLocalId, relatedServerId, relatedServerTransactionTime, serverTagIndexes: [{tagIndexId, tagId, transactionId, transactionTime}], error?}`——`relatedServerId` 与 `serverTagIndexes` **必须来自回放后的快照读回**（D14），POST 响应里没有；`serverTransactionTime` 取快照 `transaction_time` 或响应 `timeSequenceId`，**不要**取响应的 `time`（秒，会小 1000 倍）
- **acks 清理（v4 修正，审核 V2）**：手机应用 ack 后 PUT **独立前缀** `confirm/<deviceId>/<ts>.json`（仅含 `ackedSeqs`，无操作），daemon 据此删除对应 `acks/<dev>/<12位零填充seq>.json` 并置 `confirmed=true`；**不依赖"有新一轮 outbox 推送"**（否则无新账时永不清理）；确认对象**不要**混进 `outbox/`（会破坏"按 seq 顺序回放"的解析假设）
- changes 日志保留策略：P1 全保留（量小）；P2 compaction

### 8.4 首次引导与灾难重建（v8 修正）

1. daemon 首跑：Backup 快照 → 全量导出 `snapshot/bootstrap-<ts>.json.gz`，**信封内嵌该快照对应的 `lastChangesKey` 与 `batchSeq`**（取值 = 导出该快照所依据的那一轮快照状态对应的已发出最大 `batchSeq`，确保 `batchSeq` 大于它的增量能把快照无遗漏追到最新——宁可重叠幂等重放，不可跳过）
2. 手机首启：扫 daemon 生成的配置二维码（桶/端点/AK/SK，避免手敲与聊天记录泄露）→ 拉快照建库 → **`last_changes_key` 与 `last_batch_seq` 均只从快照信封初始化**（绝不取当前 LIST 到的最新 key，M3），`max_issued_seq` 从 `device_state` / 未回放 outbox 恢复（见第 3 步；纯新设备首启为 0）
3. 之后只走增量。**换机/库损坏重建（v8，F2）**：
   - 重建前若本地可读，导出全部 `outbox` 行与 `sync_state`（含原 `device_id`、原 `seq`、`max_issued_seq`）；未回放 outbox 重建后**原样导回原 `device_id` 与原 `seq`**（`replayRef` 是 `<deviceId>:<seq>`，换号会与桶内对象及 daemon 账本对不上）；
   - **即使本地完全丢失、或所有旧账早已 ack 清理**，重建时也必须先 **GET 固定 key `device_state/<deviceId>.json`** 拿到 daemon 账本的 `maxReplayedSeq`（同时可对照 daemon 侧未清理的 outbox LIST 最大 seq）；
   - 将 `sync_state.max_issued_seq` 初始化为 **`max(本地保留的 max_issued_seq, device_state.maxReplayedSeq, 导回 outbox 的最大 seq) + 安全余量（如 100）`**，从此新记账用 `max_issued_seq + 1` 在同一事务分配，**绝不复用任何历史 seq**；
   - 导回原样未回放 outbox 并先重推（其原 seq 小于新 `max_issued_seq`，与后续新账互不冲突），再按快照内嵌 `batchSeq` 拉增量追平。

### 8.5 容量与成本（v2 诚实口径）

七牛官方口径（审核查阅，2026-12-28；两处文档对外网流出免费额度口径不一致，按保守取"无免费额度"）：

| 计费项 | 免费额度 |
|---|---|
| 标准存储 | 10 GB/月 |
| PUT/DELETE（**含 LIST**） | 10 万次/月 |
| GET | 100 万次/月 |
| CDN 回源流出 | 10 GB/月 |
| 外网流出 | 无免费额度，约 0.26 元/GB（保守口径） |

本协议增量同步：每天几十笔变更 → 每天几十次 PUT + 数次 LIST + 少量 GET；数据总量 < 10MB。**月成本量级：几分钱以内，≈0 但不承诺绝对 0**（v1 的"≈0"表述修正）。

**LIST 配额与 cron 频率换算（v3 新增，审核 R5）**：LIST 计入 PUT/DELETE 配额（10 万次/月）。

- daemon cron 每 5 分钟 × 2 前缀（outbox + changes）≈ 288 × 2 = 576 次/天 ≈ **1.7 万次/月**（占额度约 17%）
- 若改为每 1 分钟 ≈ **8.6 万次/月**，逼近上限 → **约束：cron 间隔 ≥ 5 分钟**
- 手机侧每次同步 3 个前缀 LIST（outbox / acks / changes）；按每天 30 次触发估算 ≈ 2700 次/月
- v4 补充：`confirm/` 确认对象（手机每次同步 1 次 PUT；daemon 每轮多 1 次 LIST → 3 个前缀 × 288 ≈ **2.6 万次/月**），手机侧 LIST 数不变
- v7 补充：D15 使 daemon 每轮多 1 次 LIST `acks/`（补发检查）→ daemon 4 个前缀 × 288 ≈ **3.5 万次/月**
- 合计约 **4 万次/月**（v7 含 `acks/` 检查；v8 的 `device_state/<deviceId>.json` 为固定 key PUT 仅在有回放时写、GET 仅在重建时，**零新增 LIST**），仍在 10 万次/月免费额度内；超出部分按 0.01 元/万次计

### 8.6 P2 协议蓝图（保留 v1 设计）

离线编辑/删除需要：item-per-record（`items/<type>/<id>.json`）+ 墓碑 + LWW 三元组 `(updatedUnixTime, hlc, deviceId)` + 转账打包单元 + conflict_copy。**变更发现仍用快照逐表 diff（v6）**——`UpdatedUnixTime` 扫描抓不到软删墓碑（B1），LIST 的 LastModified 也不可靠；LWW 只用于冲突裁决，不再承担"发现变更"的职责。届时从日志协议平滑迁移：changes 日志即天然的迁移数据源。

---

## 9. Mac 端 sync-daemon

### 9.1 形态

- Go 小工具，`sync-daemon/`；P1 手动/cron 每 5 分钟，P2 launchd 常驻
- **单实例互斥（v8，F1 / D17）**：入口先对本地锁文件（如 `state.db.lock`）做非阻塞 `flock`；拿不到锁直接退出本轮（不等待堆积）；所有回放/changes 推送/`state.db` 写操作都在持锁期间执行，退出释放锁。
- 自有 `state.db`（SQLite）：**回放账本**（D9，含 `ack_body` + `confirmed` + 该 seq 产生的行 ID 集合）、**`in_flight` 意图记录**（v8：表主键 **`(device_id, seq)`**，靠原子 `INSERT` 认领、插入冲突即跳过；字段含 `req_time_sec`、`submitted_at`）、**上一轮快照的行指纹**（v6，用于逐表 diff；更新顺序见 §8.3/§9.2）、**`batchSeq` 自增计数**（先落库再 PUT）、推送 watermark（仅作展示）、设备注册表
- 配置 `config.yaml`（七牛凭据、API 地址、API Token、db 路径）→ 本地忽略

### 9.2 读写策略（v7 修正）

| 方向 | 方式 |
|---|---|
| 读生产库 | **SQLite Online Backup API**（mattn/go-sqlite3 原生支持）快照到临时文件再读；**v6：与上一轮快照逐表按主键 diff 生成 changes**（D8）。生产库是 rollback journal 且无 busy_timeout（A3），外部直读会撞锁/hot journal 读失败/长读阻塞写；Backup 只短暂持共享锁，快照任意读 |
| 写生产库 | REST API（Bearer API Token，localhost:8081），保留全部业务规则 |

备选（spike 后若 Backup 有意外）：① 一次性 `PRAGMA journal_mode=WAL`（持久化、需先备份、改变生产行为）；② 读也走 API 分页（7000 笔可行但笨重，需处理 trim 参数与 timeSequenceId 分页）；③ 严格 `mode=ro` + busy_timeout + 短查询 + 重试。**默认 Backup，不碰生产库。**

v3 补充（审核 R7）：

- **cgo 依赖**：mattn/go-sqlite3 需 cgo 编译环境；备选 `VACUUM INTO 'file'`（单语句、只读源、同样持读锁），可用纯 Go 驱动执行以避免 cgo —— spike 时两者对比
- **并发后果**：后端无 busy_timeout，快照持共享锁的窗口内后端并发提交会**直接返回 SQLITE_BUSY 报错**（不是等待重试）；窗口毫秒级但非零
- **hot journal**：源库存在 `-journal` 残留时只读快照会失败 → 需重试策略（下一轮再试）

v6 补充（审核 B1）：

- **为什么不用时间戳扫描**：后端所有软删/子表删除只更新 `deleted`、`deleted_unix_time`，**不更新 `updated_unix_time`**（全仓 0 例外，见 §1.1 与附录 A）；`transaction_tag_index` 仅改时间时（`transactions.go:1218`）也不更新。`UpdatedUnixTime > watermark` 会漏掉全部墓碑，秒级严格 `>` 还会漏同秒写入
- **diff 方式**：每轮快照按各表主键与上一轮快照比对**行内容哈希**（含 `deleted` 列）；新增或任意列变化 → 变更行信封；行消失（未来若出现硬删）→ 硬删墓碑信封；7000 行量级为毫秒级
- **watermark 降级**：只作内部状态展示，不再承担正确性职责
- **指纹与 `batchSeq` 持久化顺序（v8 修正）**：见 §8.3 同名要点——**先持久化新分配的 `batchSeq` → 再 PUT changes 成功 → 最后更新 state.db 快照指纹 / `lastChangesKey`**；打标不另存状态（由账本 `confirmed=false` 推导，D19）；反序（先更新指纹再 PUT）会在崩溃窗口里永久漏掉整批变更
- **硬删墓碑信封（v7，审核 §4.3）**：行消失时行信封带 `op:"delete"`（P1 服务端全是软删，用不到；写明以免实现者把空 `data` upsert 成空行）
- **回放互斥（v8，F1）**：daemon 全程持 `flock` 单实例锁；每条 seq 回放前先原子 `INSERT` `in_flight`（PK `(device_id, seq)`）；进程内维护“正在执行的 HTTP POST”集合，同一 seq 上一个 POST 尚未收到响应或超时终结前**不再并发发第二个 POST**（超时重试先等旧请求收尾，必要时转入超时快照查证路径），避免服务端非原子去重被并发击穿

### 9.2.1 回放崩溃恢复（v3 新增，审核 R2）

账本在 POST **之后**写，因此存在"POST 成功、账本未写"的崩溃窗口。流程：

1. 回放**前**（已持 `flock` 单实例锁）原子 `INSERT` `in_flight`（主键 `(device_id, seq)`，字段含 `client_session_id, payload 摘要, req_time_sec, submitted_at`；**插入冲突则跳过该 seq，绝不重复回放**）——`req_time_sec` 为请求 `time`（Unix 秒），**超时查证的时间窗以它为基准，不是 `submitted_at`**（服务端按 `req.Time × 1000` 落库，`pkg/api/transactions.go:3517`）
2. POST 成功 → 快照读回（D14）→ 写账本 `(device_id, seq) → server_id(s) / related_server_id / 两腿 transaction_time / serverTagIndexes` → 删 `in_flight` → PUT ack
3. 启动 / 每轮先处理遗留 `in_flight`：
   - 距 `submitted_at` < 去重间隔（默认 300 秒，`conf/ezbookkeeping.ini:497`）：带同一 `clientSessionId` 重试 → 服务端命中去重并返回**已存在**交易（`pkg/api/transactions.go:1390-1415`），ID 一致，闭环成立
   - 已超时：**不盲目重放** → 先用 Backup 快照 / API 按 **(账户, 请求秒级时间窗, 金额, 备注)** 查是否已落库（v4/v6）：时间窗 = `req_time_sec × 1000 ~ req_time_sec × 1000 + 999`（服务端同秒冲突会顺延 `transaction_time`，精确匹配必然漏配 → 误判"未落库" → 重放重复）；列表 API 有 `max_time`/`min_time` 可直接做范围查询（`pkg/models/transaction.go:240-241`）；转账两腿分别匹配；命中则补账本 + 补 ack，未命中才重放
   - **多候选处理（v6）**：候选集先剔除账本中已绑定给其他 seq 的 serverId；仅当"待恢复条目数与未认领候选数一一对应且特征唯一可配对"时自动补账本；出现多对多无法唯一配对（同秒同账户同金额同备注）→ 整组标 failed 交人工确认
4. 服务端**不持久化** clientSessionId（仅内存 go-cache，`in_memory_duplicate_checker.go:23,42`），因此超时后只能按业务字段比对

### 9.3 边界

- API 不可用（容器没起）：本轮跳过写入，下轮重试；读/推 changes 不受影响
- 网页版删除（软删）→ **快照逐表 diff 捕获**（`deleted` 列变化；v6：时间戳扫描抓不到，见 §9.2 v6 补充）→ changes → 手机软删
- 上游改表结构 → 列存在性探测失败 → **停同步告警**（§12）
- Mac 长期关机：手机独立运转；开机一次性追平

---

## 10. 冲突与失败处理

| 场景 | 规则 |
|---|---|
| 两端新增不同交易 | 无冲突（ID 不同），余额重算自然一致 |
| P1 手机改旧记录 | 不允许（离线只新增）；在线编辑走服务端，changes 覆盖回手机 |
| 回放撞唯一索引（v8 精确口径） | 服务端通常顺延为 `sameSecondLatest+1`；仅当冲突重试时 `sameSecondLatest=+998` 报 `ErrTooMuchTransactionInOneSecond`，或顺延到下一秒 `+1000` 后二次插入再撞行时报通用 DB 错误 → ack 带错误 → outbox failed → 人工处理（F4） |
| 回放参数校验失败 | ack 带错误 → outbox failed → App 提示人工处理（改时间重试/放弃），不静默丢 |
| 离线交易引用的分类/账户被另一端删除 | 本地保留墓碑副本供显示（标"已删除"）；回放被拒 → failed 人工处理 |
| daemon 并发运行 / 重叠触发（v8） | 入口 `flock` 非阻塞单实例锁，未拿到锁直接退出；`in_flight` PK `(device_id, seq)` 原子 INSERT 认领 + 进程内同 seq 不并发 POST（F1/D17） |
| outbox / acks LIST 字典序与数值序不一致（v8） | key 12 位零填充 + LIST 后显式按数值 `seq` 升序排序处理（F3） |
| 灾难重建后 outbox seq 复用撞旧账本（v8） | `max_issued_seq` 持久化并与插 outbox 同事务分配；重建从 `device_state.maxReplayedSeq` + 本地保留值 + 保留 outbox 最大值取 max 加安全余量（F2/D18） |
| daemon 重复收到同一 outbox | 回放账本命中 → 跳过回放；按账本补发/确保 ack 对象存在 |
| ack 丢失（v6 修正） | 账本存 `ack_body` + `confirmed`；每轮用 LIST acks 判断对象是否仍在，缺失且未 confirm → 从账本重发（D15/M2）；不再依赖 outbox 重传 |
| changes 先于 acks 到达（v8 修正） | 先应用 acks；`origin=="replay"` 且 `isReplayPending(replayRef)`（`outbox.status != 'acked'`）的行（**任何表**，含第二腿/`tag_index`/`notes`）跳过并写 `deferred_replay`；随后全部未跳行与剩余 deferred 行合并取最大 `batch_seq` 在单事务落库（V1/W2/B3/F7） |
| 回放记录的后续在线编辑（v4） | 不带 replay 标记 → 按 `(table, recordId)` upsert 覆盖，正常同步到手机（V1 反例场景） |
| 被跳过的 replay 记录缺服务端字段（v7 修正） | **re-key 不删 deferred 行**；补应用遍历全部剩余行，按 `batch_seq` 取最新、GET → upsert → 同事务删行（V7-1/B4） |
| 已跳过的记录在 ack 前收到无标记编辑（v8） | `(table_name, record_id)` 命中 `deferred_replay` 且 `isReplayPending(deferred.replay_ref)` → 同样跳过并把 deferred 行更新为最新 `batch_key`/`batch_seq`；不产生 X/Y 并存（W2/F7） |
| 第二腿与子表行提前落库（v6） | 同一 `replayRef` 覆盖主腿、第二腿、全部 `tag_index`/`notes` 行 → 一并延迟；re-key 时库里不存在目标 server PK，不撞 PK（B3） |
| 补应用把新编辑覆盖回旧版（v8） | deferred 与本轮未跳行按 `(table_name, record_id)` 合并去重取最大 `batch_seq` 后统一 upsert；旧批次数据不得后落库（B4） |
| ack 缺第二腿 ID / tag index 行（v6） | daemon 整批 POST 后统一快照读回再发 ack（D14）；ack 带 `relatedServerId` + `serverTagIndexes[]`（B2） |
| 网页软删未同步到手机（v6） | changes 改为快照逐表 diff（含 `deleted` 变化），不再依赖 `updated_unix_time`（B1） |
| bootstrap 漏增量（v6） | 快照信封内嵌 `lastChangesKey`，手机游标只从快照读取（D16/M3） |
| re-key 提前删 deferred → 服务端字段永久缺失（v7） | re-key 只写 `id_map` + `outbox acked`；deferred 清理统一由补应用事务完成（V7-1） |
| 指纹先落库后 PUT → 永久漏批（v8） | `batchSeq` 先落库（允许跳号）→ 先 PUT changes 成功 → 再更新 state.db 指纹；重发靠账本 `confirmed=false` 保持 replay 打标（V7-2/F6/D19） |
| `batch_key` 字典序 ≠ 生成顺序（v7） | 批次信封带 `batchSeq`、key 定长零填充；顺序与"最新"按数值比较（V7-3） |
| daemon 在 POST 后崩溃（v3） | 走 §9.2.1 `in_flight` 恢复：窗口内带同 clientSessionId 重试（同 seq 无并发在途 POST），超时先按 `req_time_sec` 窗口查服务端再决定（R2/F1） |
| 服务端同秒槽位达边界（v8，F4） | 重试时 `sameSecondLatest=+998` 或下一秒重试再撞 → 服务端报错 → ack 带错误 → outbox failed → 人工改时间重试（与本地序号无关） |
| 服务端顺延了 transaction_time（v3） | 以 ack 回传的服务端最终时间为准更新本地记录与标签索引（R9） |
| 本地重算余额 ≠ 服务端 balance（v8，F5） | 手机**恒显示本地重算 Σ**；仅记录/展示告警提示人工核对，不回切显示值、不改写流水（§7.4/D5） |
| P2 两端改同一笔 | LWW 三元组，败方进 conflict_copy；删除优先；转账整单元 LWW |

---

## 11. 安全与隐私

### 11.1 git / fork 卫生（已落实）

- `.git/info/exclude` 已含：`docker-data/`、`docker-compose.yml`（签名密钥）、`backup/`、工具目录；新增敏感文件（keystore、daemon config/state.db、APK）一律先排除
- push 前 `git show --stat` 复核；fork 公开，文档用占位符

### 11.2 凭据与权限（v2 修正）

- **七牛侧**：桶级最小权限子账号密钥；手机 Keystore 保管；可随时吊销轮换；配置二维码导入
- **API 侧（审核 B5）**：API Token 是**账号全权限**，scope 机制只对 NORMAL token 生效——"最小权限"在 API 侧做不到。缓解：daemon 只访问 localhost；token 存 macOS Keychain；可选启用 IP 白名单（`pkg/middlewares/api_token_ip_limit.go`）
- 泄露影响面：同步桶内是账本明文 → 桶必须私有、全链路 HTTPS

### 11.3 设备丢失

应用锁（P2 加 Capacitor 侧锁屏）；吊销七牛密钥切断同步；Android FBE 覆盖本地文件。

### 11.4 可选 E2EE（P3）

payload AES-256-GCM，口令派生密钥；信封预留 `enc` 字段。P1 不做。

---

## 12. Schema 演进治理（v2 修正）

**事实**：服务端无版本表，xorm Sync2 只加列/加索引不删列（审核 B3）。

| 层 | 机制 |
|---|---|
| 服务端 | daemon 启动做**关键表/列存在性探测** + 记录已知列集合；发现未知新列 → 告警提示评估；关键列缺失 → 停同步 |
| 本地 App | `PRAGMA user_version` + 迁移器 |
| 协议 | manifest `schemaVersion` + 信封 `v`；不兼容 → 停同步告警 |

上游合并流程（每 1~2 个月）：fetch → main 快进 → android merge（冲突仅在 §6.4 文件）→ 检查 models 变更补迁移 → 构建 APK + 回归 → push。原则：**宁可停同步，不可写坏数据。**

---

## 13. Git 工作流（已就绪）

origin=fork（push 目标）、upstream=官方（push 已禁用）；main 纯净、android 开发；已同步至 6f694f26。代理 127.0.0.1:7897 未运行时用 `git -c http.proxy= -c https.proxy=` 单次绕过，不改全局配置。

---

## 14. 测试与验收

- 单测：re-key 原子性（单事务，含转账互指/tag index 删插/notes）、余额重算与**漂移时恒显示本地 Σ 不跳变**（含 MODIFY_BALANCE/跨币种/子账户）、outbox 显式 `seq` 分配与 `max_issued_seq` 同事务持久化、数值 seq 排序（12 笔混序 LIST 输入）、`isReplayPending` 判定（`outbox.status != 'acked'`）、int64 字符串往返、回放账本去重、**快照逐表 diff（含 `deleted` 变化与内容哈希）**、**deferred 合并去重取最大 `batch_seq`**、**deferred 清理时机（re-key 不删、补应用同事务删）**、**`batchSeq` 先落库跳号不复用**
- 集成（双设备模拟 + 测试桶/MinIO）：并发新增、断网重连、ack 丢失补发（账本驱动）、容器重启后重复回放、**双 daemon 并发启动 flock 互斥与 `in_flight` 原子认领**、**同秒服务端槽位边界构造（非调本地序号）**、**灾难重建后 seq 高水位恢复（含全 ack 后丢库）**、**bootstrap 恢复（初始化 `last_batch_seq` 与 `last_changes_key`）**、**软删同步**、**带标签转账乱序（第二腿/子表行不提前落库、re-key 不撞 PK）**、**版本不回退回归**、**跨天 `in_flight` 恢复**、**乱序路径服务端字段补齐对拍**、**指纹/PUT 崩溃窗口重发仍带 replay 标且幂等**、**离线图片占位不发请求**
- 对拍：N 轮同步后手机库与官方库逐表 diff 为零（余额、标签索引一并核对）
- 手工回归：§5 P1 清单全过 + 网页版正常 + APK 冷启动离线可进

---

## 15. 风险登记册（v8 扩充）

| 风险 | 等级 | 缓解 |
|---|---|---|
| **ID 映射缺失/re-key 失败 → 重复记账** | 高 | 临时负数 ID + 持久化回放账本 + ack 幂等闭环 + 重复回放测试（P1 验收项） |
| **daemon 并发/重叠运行 → 去重双穿、双 POST 或 batchSeq 争抢**（v8） | 高 | 入口非阻塞 `flock` 单实例锁 + `in_flight` PK `(device_id, seq)` 原子 INSERT 认领 + 同 seq 无并发在途 POST（F1/D17） |
| **灾难重建后 seq 复用 → 命中旧账本静默错配**（v8） | 高 | `max_issued_seq` 同事务持久化分配；`device_state/<deviceId>.json` 记录账本最大 seq；重建取多源最大值加安全余量（F2/D18） |
| **changes/acks 乱序 → 手机端重复**（v8 修正） | 高 | 先 acks 后 changes + `isReplayPending(replayRef)`（`outbox.status != 'acked'`，对条件①/②统一可执行判定）+ deferred 合并取最大 `batch_seq` 补应用 + 乱序注入测试（R1/V1/W2/B3/F7） |
| **软删抓不到 → 手机永不删账**（v6） | 高 | changes 改为快照逐表 diff（含 `deleted` 变化）；watermark 仅作展示（B1） |
| **ack 必填字段拿不到**（v6） | 高 | 整批 POST 后统一快照读回再发 ack（D14）；ack 带 `relatedServerId` + `serverTagIndexes[]`（B2） |
| **re-key 撞 PK / 第二腿与子表行重复**（v6） | 高 | 信封按 `replayRef` 覆盖全部行；re-key 单事务先删本地临时 tag_index 行再插服务端完整行（B3） |
| **补应用版本回退**（v8 修正） | 高 | deferred 与当轮未跳行合并去重取最大 `batch_seq`；`deferred_replay` 主键 `(table_name, record_id)`（B4） |
| **崩溃恢复时间窗基准错**（v6） | 中 | `in_flight` 存 `req_time_sec`，窗口按请求秒；多候选不可唯一配对整组转人工（M1） |
| **ack 补发断环**（v6） | 中 | 账本存 `ack_body` + `confirmed`，不依赖 outbox 重传（D15/M2） |
| **bootstrap 漏增量**（v6） | 中 | 快照信封内嵌 `lastChangesKey`，手机游标只从快照读取（D16/M3） |
| **re-key 删 deferred → 服务端字段永久缺失**（v7） | 高 | re-key 不删 deferred；补应用遍历全部剩余行并在同事务删行（V7-1） |
| **指纹先落库后 PUT → 永久漏批**（v7/v8） | 高 | `batchSeq` 先落库 → PUT changes 成功 → 再更新 state.db 指纹；打标由账本 `confirmed=false` 推导（V7-2/F6/D19） |
| **`batch_key` 字典序误判新旧**（v7） | 中 | 批次信封 `batchSeq` + 定长零填充 key；一律按数值比较（V7-3） |
| **回放记录后续编辑被吞**（v4） | 高 | 删除 id_map/outbox.server_id 永久跳过；其余一律 upsert；新增"后续编辑同步"验收（V1） |
| **跳过导致服务端字段/标签索引缺失**（v6 修正） | 中 | deferred 与当轮 changes 合并补应用（B4）；re-key 单事务先删本地临时 tag_index 行再插服务端完整行；ack 回传 `serverTagIndexes[]`（B2/B3） |
| **acks 清理空转**（v4） | 低 | 独立 `confirm/` 前缀确认对象，不依赖新 outbox 推送（V2） |
| **崩溃恢复按精确时间漏配**（v4） | 中 | 匹配键改秒级时间窗 + 判不准转人工（V4） |
| **daemon 崩溃窗口 → 重复记账**（v3） | 高 | `in_flight` 预写 + 窗口内 clientSessionId 重试 + 超时先查服务端（R2） |
| **服务端顺延时间未回传 → 镜像错位**（v3） | 中 | ack 回传最终 `transaction_time`（含两腿）+ 时间顺延对拍（R9） |
| **回放撞 UNIQUE(uid, transaction_time)**（v8 口径） | 中 | 服务端单次顺延重试（`+998` 边界报 `ErrTooMuch`；跳下一秒再撞报 DB 错）→ 失败 ack + 人工处理路径；spike 实测槽位边界（F4） |
| **LIST 字典序导致 outbox 乱序回放**（v8） | 中 | outbox/acks key 12 位零填充 + LIST 后按数值 seq 显式升序排序（F3） |
| **崩溃重发丢失 replay 标记**（v8） | 中 | 打标纯由账本行 ID 集合 + `confirmed=false` 推导，不存独立已打标布尔位（F6/D19） |
| **余额两套值来回跳 / 在线直连双写路径**（v8） | 中 | 手机恒显示本地 Σ（漂移仅告警）；P1 手机无论在线离线写入恒走本地库 + outbox（F5/F8） |
| **七牛 S3 签名兼容性不确定** | 中 | spike 先行（D10）；失败则按实测换签名/SDK |
| **外网流出无免费额度** | 低 | 增量协议流量极小（几分钱级）；保守口径已写入 §8.5 |
| 外部直读生产库撞锁 | 高→低 | Backup API 快照（D8），不直读 |
| 上游重构前端/改表结构 | 中 | 侵入点收口 + 列探测停同步 + 小步勤合并 |
| 手机时钟错乱 | 中 | P1 无 LWW 不受影响；P2 用 max(远端+1)+hlc |
| API Token 泄露（全权限） | 中 | localhost + Keychain + IP 白名单 |
| 图片接口禁用 API Token（P2） | 低 | P2 另设路径（NORMAL token 或直传对象存储+元数据经 API） |
| keystore 丢失 | 低 | 异地备份 |
| Mac 磁盘损坏 | 高→低 | 开工前先手动备份 db 上七牛（任务 1）；落地后七牛天然全量副本 |

---

## 16. 待确认 / spike 验证项

开工前拍板：
1. 七牛桶：新建 `ebk-sync` 私有桶？区域/endpoint？子账号密钥可否创建？
2. P1 范围确认：离线只新增（含转账）、禁 MODIFY_BALANCE、编辑删除回家在线做
3. daemon 语言 Go（建议，可参照上游 models）
4. 设计文档是否提交 fork

spike 必须实测（D10）：
5. 七牛 S3：SigV4 是否可用 / path-style / region 填法 / If-Match 条件写支持
6. API 创建交易：返回 ID 行为、转账两腿 ID、`clientSessionId` 去重是否启用（`EnableDuplicateSubmissionsCheck` 当前配置）、重复提交返回内容
7. Backup API 对生产库快照：锁行为、耗时、与后端写入并发安全性
8. ~~回放撞唯一索引时服务端实际行为~~ **已由代码得出结论（v8 精确化）**：冲突时按 `sameSecondLatest+1` 重试一次（`transactions.go:2787-2829`）；仅当重试时 `sameSecondLatest=+998` 报 `ErrTooMuchTransactionInOneSecond`（`:2815-2816`），`+999` 已占时主腿跳下一秒 `+1000`（若下一秒该位置再撞则 `:2822` 报通用 DB 错）→ spike 实测确认边界行为，验收用例按服务端槽位构造（F4）
9. `clientSessionId` 去重命中时返回体是否含完整 id 与字段（预期返回已存在交易，`pkg/api/transactions.go:1390-1415`）
10. 本地 `transaction_time` 生成规则与服务端归一 / 顺延行为对拍（§7.5）
11. 快照逐表 diff 的耗时与内存占用（7000 行量级）；网页软删后下一轮 diff 是否稳定捕获（B1 回归）

---

## 17. P1 实施任务分解（v8 重排）

复杂度：S/M/L。顺序按审核 §5：先备份、再 spike、后开发。

| # | 任务 | 复杂度 |
|---|---|---|
| 1 | **手动备份 db 上传七牛**（零成本兜底，立即做） | S |
| 2 | **spike**：七牛连通性（签名/path-style/region/条件写）+ API 创建/去重/ID 行为 + Backup 快照验证（§16 5-8） | M |
| 3 | 按 spike 结果定稿 S3 客户端与读取方案，必要时微调本稿 | S |
| 4 | `src/offline/db`：建库/镜像表/迁移器/int64 处理（浏览器调试用 sql.js；`sync_state` 含 `last_batch_seq` 与 `max_issued_seq`） | M |
| 5 | `src/offline/repo` + adapter：本地读 + **首页概览聚合** + 分页语义复刻 + **离线图片占位** | L |
| 6 | **本地模式恒定启用（在线离线写都走本地库 + outbox）** + 鉴权/刷新链路在本地模式绕开 + SW 禁用 + userstate 本地判定 | M |
| 7 | `src/offline/outbox`：临时负数 ID + 转账原子写入 + **`max_issued_seq` 同事务分配 seq** + 余额重算（恒本地 Σ 显示） | M |
| 8 | `src/offline/sync`：S3 客户端 + outbox 推送（12 位零填充 key）+ **acks LIST 后按数值 seq 排序应用** + **单事务 re-key（删临时 tag_index 行 + 插服务端完整行 + 改主键/时间 + acked，不删 deferred）** + changes 应用（`isReplayPending` 谓词跳过 + 未跳行与全部剩余 deferred 合并取最大 `batch_seq` 单事务落库并同事务删 deferred、推进 `last_batch_seq`）+ `confirm/` 确认对象 | L |
| 9 | `android-app/`：Capacitor 工程/构建/签名/APK | M |
| 10 | `sync-daemon/`：**`flock` 单实例锁** + **`in_flight` PK `(device_id, seq)` 原子 INSERT 认领与同 seq 无并发 POST** + state.db 回放账本（含 `ack_body` / `confirmed` / 行 ID 集合）+ 崩溃恢复（§9.2.1，`req_time_sec` 窗口）+ Backup 快照 + **逐表 diff 生成 changes（`batchSeq` 先落库再 PUT、PUT 成功后再更新快照指纹、按 `confirmed=false` 打标）** + 整批回放后统一快照读回（D14）+ ack（`relatedServerId` / `serverTagIndexes`）+ 账本驱动 ack 补发（D15）+ **`device_state/<deviceId>.json` 高水位写出** + outbox LIST 数值 seq 升序回放 + `confirm/` 处理 + 失败路径 | L |
| 11 | 配置二维码 + 同步状态页（简版） | S |
| 12 | 单测 + 双端集成对拍 + §5 验收（含重复回放/容器重启测试） | M |

依赖：1 → 2 → 3 →（4 → 5 → 6 → 7 → 8）→ 9 → 10 → 11 → 12；4-7 与 9 可并行。

---

## 附录 A：关键代码证据（行号按 6f694f26 校正）

| 事实 | 证据 |
|---|---|
| 服务端强制重分配 ID/时间戳 | `pkg/services/transactions.go:599-608` |
| 创建请求无 id、有 clientSessionId | `pkg/models/transaction.go:165-181` |
| UUID 位布局 32+4+8+19 | `pkg/uuid/internal_generator.go:64,132-138` |
| 期初余额 = MODIFY_BALANCE 流水 | `pkg/services/accounts.go:259-295` |
| 余额原子增量维护 | `pkg/services/transactions.go:2959-2981` |
| MODIFY_BALANCE 约束 | `pkg/services/transactions.go:2737-2769` |
| UNIQUE(uid, transaction_time) | `pkg/models/transaction.go:129,134` |
| time = 秒×1000+序号 | `pkg/utils/datetimes.go:520-532` |
| SQLite 连接串零 PRAGMA | `pkg/datastore/datastore_container.go:146-148` |
| 无版本表，Sync2 演进 | `pkg/datastore/database.go:92-93`、`cmd/database.go:45-201` |
| clientSessionId 去重（开关+内存+过期） | `pkg/api/transactions.go:1387-1429`、`pkg/settings/setting.go:1073`、`pkg/duplicatechecker/in_memory_duplicate_checker.go:42` |
| API Token 全权限 | `pkg/services/tokens.go:132-158,490-529`、`pkg/middlewares/token_restriction.go:11-32` |
| 图片接口禁 API Token | `pkg/middlewares/authorization.go:28-30,168-172` |
| S3 实现 SigV4/HeadBucket 副作用 | `pkg/storage/s3_storage.go:11-16,34,60-98` |
| 唯一 axios 出口 | `src/lib/services.ts:1,320-1055` |
| 鉴权清态+reload / 刷新阻塞队列 | `src/lib/services.ts:285-318（清态300-315）,394-425` |
| 交易列表无缓存短路/分页 | `src/stores/transaction.ts:1002-1100,1060,1102-1183` |
| 账户/分类缓存短路 | `src/stores/account.ts:910-914`、`src/stores/transactionCategory.ts:215-219` |
| 概览服务端聚合 | `src/lib/services.ts:589-690` |
| 前端拿不到 balanceTime | `src/models/account.ts:605,744-764` |
| SW 不缓存 /api；precache 排除 html/js/css | `src/sw.ts`、`vite.config.ts:297-361（PWA）,343-355（globIgnores）` |
| 移动端 SW 注册 | `src/MobileApp.vue:68-71`；启动刷新 `:234-267` |
| 插入冲突 → 同秒内 `最新 + 1` 重试 | `pkg/services/transactions.go:2787-2829` |
| 同秒写满 → `ErrTooMuchTransactionInOneSecond` | `pkg/services/transactions.go:2815-2816` |
| 转账第二腿 = 主腿 + 1，跨秒报错 | `pkg/services/transactions.go:2831-2836` |
| 标签索引用主腿时间 | `pkg/services/transactions.go:2855` |
| 账户余额变化 bump `updated_unix_time` | `pkg/services/transactions.go:2964` + 调用点 `:2889/2902/2915/2928/2941`、`:1294-1477`、`:2037-2085`、`:1912/1925` |
| 去重命中返回已存在交易 | `pkg/api/transactions.go:1390-1415` |
| 服务端创建时新生成 tag index ID | `pkg/services/transactions.go:592-593,610-622` |
| 服务端写 Created/UpdatedUnixTime | `pkg/services/transactions.go:607-608` |
| 列表 API 支持 `max_time`/`min_time` 范围查询 | `pkg/models/transaction.go:240-241,254-255` |
| 概览 7 类聚合接口 | `src/stores/overview.ts:71,385,433,500,550,634,744,815` |
| **软删只更新 `deleted`/`deleted_unix_time`（全仓 0 例外）** | `pkg/services/transactions.go:1995,2004,2014,2021,2028,1127,1191,1233`；`pkg/services/accounts.go:584,776,865`；`pkg/services/transaction_categories.go:406,440`；`pkg/services/transaction_tags.go:421,455`；`pkg/services/transaction_tag_groups.go:176,210`；`pkg/services/transaction_templates.go:251,277` |
| `DeletedUnixTime` 无 xorm 索引 | `pkg/models/transaction.go:148` |
| tag index 仅改时间时不 bump `updated_unix_time` | `pkg/services/transactions.go:1218` |
| 创建返回体无 `relatedId` / `TagIndexId` / `Notes`；`Time` 为秒、`TimeSequenceId` 为 `transaction_time` | `pkg/models/transaction.go:683-699` |
| 去重命中分支不补 `Notes`（正常创建分支补） | `pkg/api/transactions.go:1402` vs `:1431` |
| `req.Time`（Unix 秒）→ `transaction_time = 秒 × 1000` | `pkg/api/transactions.go:3517` |
| 第二腿不生成 tag index / notes / picture | `pkg/services/transactions.go:2229-2249`（构造）、`:610-621,2851-2857,2866-2878`（子表只绑主腿） |
| `transaction_notes` 主键 = `TransactionId` | `pkg/models/transaction_notes.go:9` |
| 去重检查/写入缓存方法本身无 mutex（仅 GetOrSet 有锁），且 API 为“查→建账→写缓存”三步非原子 | `pkg/duplicatechecker/in_memory_duplicate_checker.go:30-43,51-64`；`pkg/api/transactions.go:1388,1420,1429` |
| 同秒顺延精确边界：仅 `sameSecondLatest == +998` 报 `ErrTooMuch`；主腿可落 `+998`、第二腿落 `+999` 同秒；`+999` 已占则主腿跳下一秒 `+1000`，二次插入再撞报 DB 错 | `pkg/services/transactions.go:2803-2824,2831-2836` |
| 账户自身软删同样不 bump `updated_unix_time` | `pkg/services/accounts.go:756,845`（`.Cols("balance","deleted","deleted_unix_time")`） |
| 硬删只发生在**非镜像表**（2FA / 外部认证 / token / 云设置），镜像表无硬删 | `pkg/services/twofactor_authorizations.go:144,217,243`；`pkg/services/user_external_auths.go:113`；`pkg/services/tokens.go:280,301,336,348,360,372`；`pkg/services/user_app_cloud_settings.go:95` |
| 参考项目 | `/Users/yohan/Dev/opengym/docs/ARCHITECTURE.md:88-110` |
