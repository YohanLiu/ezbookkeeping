# ezBookkeeping 安卓离线记账 + 七牛云同步 · 详细设计 v11

> 状态：设计稿 v11（未实施任何代码改动）
> 日期：2026-12-30
> 分支：`android`（fork: YohanLiu/ezbookkeeping，upstream: mayswind/ezBookkeeping，代码基线 6f694f26）
> 本文档不含任何密钥、真实内网主机名等敏感信息，可自行决定是否提交到 fork。

## v1 → v2 变更记录

> 审核文件归档说明：以下各版变更记录中引用的 `reviews/2026-12-android-offline-sync-review[-vN].md` 分散审核文件，已全部**全文无损合并**进单一总档案 [reviews/2026-12-android-offline-sync-reviews.md](./reviews/2026-12-android-offline-sync-reviews.md)（顶部索引含原文件名、被审设计版本与跳转锚点；也可在总档案中直接搜索原文件名定位）。此处保留历史变更记录原文不改。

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

## v8 → v11 变更记录

依据 `reviews/2026-12-android-offline-sync-review-v10.md`（评审 v8）与 `reviews/2026-12-android-offline-sync-review-v11.md`（落实复核 + 独立审核）修订。经对照源码逐条核实：**v10 的 B1–B3、H1–H2 与 3 项待补充全部属实**；v11 的 N1–N10 全部核实成立。此外，本次修稿端到端联立推演时又自查出一处 v7/v8 遗留的崩溃重发断链缺陷（见 #4 `pending_batch` 事务性发件箱）和 Σ 对照基准被覆盖问题（见 #9），一并闭环。原 v8 已提交在 git commit `72896376`，回退用 git，无需备份文件。（版本编号说明：为与最新审核轮次 `review-v11` 对齐，设计稿版本由 v8 直接升至 **v11**，不占用中间的设计 v9/v10 编号；v8 实际生效的前序修订见上方历史记录。）

| # | 变更 | 来源与核实结论 |
|---|---|---|
| 1 | **补应用过滤条件纠正（修掉“跳过形同虚设”）**：废除 v7/v8 的“补应用遍历全部剩余 deferred、不受条件②约束”。补应用只处理 **`!isPendingRef(r.replay_ref)`** 的 deferred 行（统一谓词 `isPendingRef`，见 #2/D11）；`isPendingRef` 仍为 true 的 deferred 行继续保留并仅在“当前批次信封确实包含该行”时更新 `batch_key`/`batch_seq`（条件②保留原 `replay_ref`）。合并取最大 `batch_seq` → **事务外**按 `batch_key` GET 齐批次信封 → 单事务落库并删已落库 deferred | v10-B1（属实且比审核更重：v8 在同一轮合并就会把刚跳过的行落库删 deferred → 永久双账 + re-key 撞 PK 卡死，review-v8 抽查漏判） |
| 2 | **统一谓词 `isPendingRef` 完整定义**：先按前缀分流——普通 `<deviceId>:<seq>`（真回放）与 `hold:<deviceId>:<seq>`（核查挂起，配套新增 `origin:"hold"` 标记）；两类都先校验 `refDeviceId == sync_state.device_id`（不等返回 false）且查不到本地 outbox 返回 false；普通 ref 查到行返回 `status != 'acked'`，`hold:` 前缀返回 `status IN ('pending','pushed')`（核查一结束无论成败立即释放）；格式非法返回 false 并告警 | v10-H2（属实：原谓词丢 `deviceId`，A 会误跳过 B 同 seq 的回放）+ 修稿对 `unknown` 候选挂起的闭环补充（D19） |
| 3 | **崩溃恢复改为 `unknown` 禁自动重 POST + 快照查证人工确认**：删除“`<300s` 带 `clientSessionId` 自动重试”和“超时未命中/唯一配对自动重放”。`replay_ledger`（只存确定结论 `success`/`failed`）与 `in_flight`（存未决 `posting`/`unknown`）在同一 `state.db` 事务内迁移、互斥；遗留 `in_flight` 先查账本自检。`unknown` 只用 Backup 快照在放宽窗口内查候选供人工确认；确认已落库（指定 serverId）补账本发 ack，确认未落库后才可人工触发重放或退回手机 `failed` | v10-B2（属实：`<300s` 自动重试在服务端 goroutine 仍在跑、容器重启缓存清空、去重开关关闭三种情况必双穿；字段匹配双向误判）；v10-H1（跨秒漏窗并入快照宽窗口）；v10-补充3（事务边界与两表互斥） |
| 4 | **daemon `pending_batch` 事务性发件箱 + 链式哈希指纹（替代“旧指纹重 diff 重发跳号”）**：本次修稿自查发现 v8 的 V7-2 重发规则有 A→B→A 漏洞——批次 k 已 PUT 成功但指纹未提交时崩溃，若某行随后从 B 改回旧值 A，下轮用旧指纹重 diff 会漏掉该行（手机已消费批次 k 的 B 却再也收不到回 A）。改为：在 `state.db` 先落 `pending_batch`（含 `batchSeq`、`object_key`、完整 `envelope_bytes`、`hash_delta`）→ PUT 该固定 `object_key` 与同一份字节 → **PUT 成功后在同一 `state.db` 事务内应用 `hash_delta` 更新行哈希指纹并删 `pending_batch`**；未清 `pending_batch` 前不做新 diff，重发永远 PUT **同 key 同字节**（幂等覆盖、跳号都不需要、打标字节级冻结） | 修稿联立自查（对 v10-B3 同类断链根因在 daemon changes 路径的同源闭环）；V7-2 升级为严格有序不丢链 |
| 5 | **bootstrap 从同一份已发布快照生成 + `epoch` 同步纪元**：daemon 完成一轮正常 diff 发布（`pending_batch` 清空、指纹已推进到 `S_now`）后，直接用内存里同一份 `S_now`（禁止另做 Backup）序列化 bootstrap，内嵌当前已发布游标 `lastChangesKey`/`batchSeq` 与 `epoch`；手机 `last_batch_seq`/`last_changes_key`/`epoch` 只从快照初始化。`manifest.json`/信封带 `epoch`，仅人工处置 daemon `state.db` 全毁时递增；手机每轮 GET `manifest.json` 发现 `epoch` 变化则走 re-bootstrap 并冻结旧未确认 outbox 交人工核对 | v10-B3（属实：新快照 B 绑旧游标 k 导致 A→B→A 漏 diff 或老手机漏 A→B）；v11-N8（`batchSeq` 高水位入桶 `daemon_state.json` + `state.db` 灾备与 `epoch` 兜底） |
| 6 | **daemon 回放 HTTP 契约与结果三分法（代码级硬阻塞修复）**：daemon `POST /api/v1/transactions/add.json` 必须带 `X-Timezone-Offset: <payload.utcOffset>`（分钟；缺省时 `context_web.go` `Atoi("")` 报错导致创建必返回 `ErrClientTimezoneOffsetInvalid`）。结果三分：`success`（200 且 `success:true`）；`failed`（**仅 HTTP 4xx 且合法 JSON 含数字 `errorCode`**——中间件或 `DoTransaction` 提交前拒绝，`database.go:59-62` 回滚未落库；注意 `ErrTooMuch` 是 400 而 `ErrOperationFailed`/`ErrDatabaseOperationFailed` 是 500，故不能按 5xx 笼统判失败，也不能把 5xx 当确定未落库）；其余全部（5xx 含 500 JSON 错误、非 JSON/HTML、超时、断连）→ `unknown` | v11-N1（属实：方案 0 处提时区头）；结果判据源码核实：`utils/api.go:68` 按 `HttpStatusCode` 输出，`errs/transaction.go:14,24,35` 为 400，`errs/global.go:11`、`errs/database.go:12` 为 500 |
| 7 | **回放前快照预检 `MODIFY_BALANCE` 反向时间约束**：源码 `:2755-2769` 规定普通交易（含转账对手账户）时间若 `<=` 账户任一未删 `MODIFY_BALANCE` 的 `transaction_time` 必报 `ErrCannotAddTransactionBeforeBalanceModificationTransaction`（400）。N6 原引 `2737-2769` 只写了禁离线建 `MODIFY_BALANCE`，漏了普通交易受限分支。daemon 预检给出专门失败原因码 `before_balance_modification`，手机提示用户确认改时间到调整之后（新 `seq` 重试）或放弃，**禁止 daemon 静默改时间** | v11-N2（属实：N6 漏读同段 `else` 分支） |
| 8 | **outbox 外层信封 + 失败重试/放弃闭环状态机**：桶内 outbox JSON 明确为 `{v, epoch, deviceId, seq, localId, relatedLocalId, clientSessionId, createdAt, payloadHash, payload}`，`ack.localId/relatedLocalId` 取自外层信封（API 请求/响应无此字段）。手机 outbox 状态机 `pending → pushed → (acked \| failed)`，`abandoned` 仅从 `failed` 进入；**重试分配新 `seq`、沿用原 `local_id`/`related_local_id`、新 `clientSessionId`**（同事务把旧行标 `abandoned` 并置 `pending_confirm=1` 经 `confirm.ignoredSeqs` 通知 daemon 清理），绝不复用旧 `seq` 撞账本空转；**放弃仅限 `failed`**，单事务删本地临时交易/tag_index/notes 并通知 daemon；`unknown` 期间本地保持 `pushed` 显示“同步核查中”，禁直接放弃 | v11-N5（属实：复用旧 seq 命中账本跳过重试报废、`ack.localId` 无来源、放弃未定义） |
| 9 | **ack 携带完整服务端行 + 幂等 re-key + 手机 ack 入口幂等**：ack 除原有 ID/时间/`serverTagIndexes` 外，直接携带 D14 读回的两腿 `transaction` 完整行、全部 `tag_index` 完整行与 `notes` 完整行（零额外 Backup 次数，采纳 V7-1 方案乙）。re-key 单事务内**先删本地临时行与目标 serverId 残留行、再插入 ack 完整行**（不写主键 UPDATE 撞 PK，本地无 `X1` 时同一套代码直接 upsert 落库），写 `id_map` + `outbox acked` + `pending_confirm=1`，**不删 deferred**。手机 PULL acks 先查本地：`status=='acked'/'abandoned'` 或 `id_map` 已有映射则跳过 re-key、幂等置 `pending_confirm=1` 继续处理后续 seq（防 `confirm` 发送失败重收撞 PK 队头阻塞）。`outbox` 增 `pending_confirm` 列，PUT `confirm` 成功才清零 | v10-补充3/1、v11-N6（属实：`confirm` 前崩溃必重收 ack，v8 非幂等 re-key 必撞 PK）；review-v7 V7-1 方案乙 |
| 10 | **S3 LIST 全分页 + changes key `batchSeq` 前置 + `confirm/` 消费即删**：所有 LIST 循环处理 `IsTruncated`/`ContinuationToken`；changes key 改为 `changes/<12位零填充batchSeq>-<13位ms ts>.json`，手机 `LIST` 带 `start-after=last_changes_key` 并按数值 `batchSeq` 排序/合并；手机只在有 `pending_confirm` 行时 PUT `confirm`（载荷含 `ackedSeqs`/`ignoredSeqs`/`epoch`）；daemon 每轮**先处理 `confirm/`**：单事务置 `confirmed=true`（幂等）→ 删对应 `acks` 与 `ignoredSeqs` 残留 `outbox` → DELETE 该 `confirm` 对象 | v11-N3（属实：方案对 LIST 分页 0 提及，`changes/` P1 全保留 + `<ts>` 在前超 1000 后静默卡死，`confirm/` 只增不减约 1 个月超 1000） |
| 11 | **Σ 公式按源码精确到列，且 `account.balance` 列只存服务端对照值**：本地余额 `Σ` 按 DB `type` 分别取 `MODIFY_BALANCE:+RelatedAccountAmount`、`INCOME:+Amount`、`EXPENSE:-Amount`、`TRANSFER_OUT:-Amount`、`TRANSFER_IN:+Amount`，且**每行只计入自身 `AccountId`**（第二腿 `Amount` 已是目的币种金额，其 `RelatedAccountAmount` 是源币种金额）。本地 `account.balance` 列保留 changes 同步的服务端 `balance` 不被本地覆盖（作漂移告警对照基准），UI 与首页聚合读 repo 实时/缓存 Σ，漂移仅告警显示本地 Σ | v11-N4（属实：v8 “两条腿按 `RelatedAccountAmount`”会把源币种金额错加/重复计）；修稿补充 `account.balance` 对照基准不可覆盖（否则漂移告警永远比对自身） |
| 12 | **临时负数 ID（含临时 `TagIndexId`）事务内分配**：废弃 `秒×10^6+自增`（重启归零/时钟回拨撞 `TransactionId` PK，全局计数 >10^6 跨秒重叠），改为在本地 SQLite 写事务内对负 ID 取 `COALESCE(MIN(col),0)-1`（`transaction_id` 与 `tag_index_id` 各自独立分配，首值 -1、-2…严格递减、永不复用） | v10-补充2（属实）+ 补充本地临时 `tag_index_id` 缺失规则 |
| 13 | **前端本地模式单一路由层与资源降级落地**：统一在 `src/lib/services.ts` 拦截本地模式已镜像读 API、`addTransaction` 与 `getProfile` 等并返回 `AxiosResponse<ApiResponse<T>>` 结构（所有适配器函数 `await dbReady`），补齐 `getAllTransactionTemplates`（防 `HomePage` `showToast`）、`getProfile`、`getTransaction`、`getAllUserCustomIcons`（P1 返回成功空列表让自定义图标回退 `f7-icon`）。非 `addTransaction` 的写方法在适配层硬拒绝。图片不在 `services.ts` 拦（`<img>` 不经 axios），改为 repo 返回 VO **省略 `pictures`** 且 `editable:false`（利用 `ListPage.vue:311,315` 原生隐藏编辑/删除按钮），P1 恒不请求 `/pictures/*`。`user` 表导出列白名单剔除 `password`/`salt`/`last_login_unix_time` | v11-N9（属实：`<img>` 与自定义图标绕过 axios、`loadAllNormalTemplates` toast 漏项、密码哈希入快照）；v11-N7（`§10:671` 在线编辑直连残留删除，补 `TransactionInfoResponse` 字段映射契约） |
| 14 | **灾难重建、高水位与文字证据同步**：灾难恢复区分整库备份恢复与全新安装（无本地临时行时 ack 完整行直接 upsert 落库、未确认 outbox 单列“待同步任务”展示不重复计入余额）；`device_state` 在删 `outbox` 前写、404 按 0；`TransactionEditScope` 受限列为回放失败原因；修正 §1.1 软删 `.Cols` 措辞、软删行也占同秒槽位、第二腿 `:2838` 插入无重试、`:2835` 跨秒分支正常路径不可达；新增 D20–D25，同步 D1–D19、§4–§17 与附录 A | v10-补充1、review-v8 §3、v11-N8/N10 及修稿一致性自查 |
| 15 | **需求方拍板定稿补充（版本保持 v11，因最新审核轮次仍为 review-v11）**：① **本地未上传草稿可改删**（D26）——`outbox` 增 `pushed_once` 与 `offline_pictures_json`，`status='pending' AND pushed_once=0`（从未发起过 PUT）的纯本地草稿允许在手机本地改/删，已上传/已入账旧记录仍禁改去网页版；② **离线传图纳入 P1**（D27）——手机先把照片 PUT 到七牛 `staging_pictures/` 暂存再推 outbox（Mac 关机也可传图），daemon 在交易认领前经 `uploaded_picture_map` 幂等搬运到后端 `/transaction/pictures/upload.json` 再把 `pictureIds` 填入实际交易请求体，D14/ack/D19/re-key 覆盖 `transaction_picture_info`；③ **图片查看规则**——本地未同步/已缓存图片用手机本地文件预览（Mac 关机也能看自己拍的图）；历史服务端图片在 Mac 在线可达且会话凭据可用时正常显示、离线/不可达时省略 URL 显示占位（不发请求不破图）；④ **daemon 语言确定 Go**（`sync-daemon/` 独立 `go.mod` 不碰根 `go.mod`）；⑤ **接受 `unknown` 人工核查兜底**；⑥ **方案与审核允许公开但必须严格脱敏**（真实桶名/子账号标识/endpoint 参数/密钥/Tailnet 地址一律只放本地忽略配置，不入公开文档）；⑦ **七牛桶由用户按步骤自配**，最小权限用 IAM 子用户 + Bucket Policy；⑧ **spike 写接口测试在独立测试容器+生产库副本上执行**，生产容器零测试数据污染；⑨ §8.5 补七牛免费额度**账号级共享**（需与 Joplin 合并计量）与图片暂存流量说明；清理若干过程口语为正式定稿陈述 | 2026-12-30 用户逐项确认（见 §16.1“已拍板事项”）；图片上传 API Token 可用性经源码核实（`authorization.go:23-24,147,168`、`transaction_pictures.go:201-203`） |

---

## 1. 背景与现状

### 1.1 现有架构（已核实）

```
手机浏览器 ──Tailscale──> Mac:8081 (Docker, 官方镜像) ──> docker-data/data/ezbookkeeping.db
```

- 后端：Go + Gin + XORM，官方 Docker 镜像（latest 构建于 2026-11-21），`docker-compose.yml` 部署
- 数据库：SQLite 单文件（约 2.7MB，~7000 笔交易，4 账户，114 分类）；**rollback journal 模式**，连接串 `file:%s?cache=shared&mode=rwc`，无任何 PRAGMA（`pkg/datastore/datastore_container.go:146-148`）；XORM 默认 SnakeMapper 列名为 snake_case（`:96` `NewEngineGroup` 未自定义 mapper）
- 前端：Vue3 + TS；移动端 Framework7、桌面 Vuetify；纯 PWA，**零离线业务能力**；统一 axios 出口 `src/lib/services.ts`（约 150 个方法，`ApiResponsePromise<T> = Promise<AxiosResponse<ApiResponse<T>>>`，`:243`），前端每次请求会带 `X-Timezone-Offset` 与 `X-Timezone-Name` 请求头（`services.ts:258,266`）
- 每张业务表自带 `Uid`、`Deleted` 软删除、`UpdatedUnixTime`
- 服务端 ID 生成器：自研 63bit = `unixTime(32) + uuidType(4) + uuidServerId(8) + seq(19)`（`pkg/uuid/internal_generator.go:64`），**不是 snowflake**，服务端 ID 恒为正数
- **服务端创建交易时无条件重分配 ID 和时间戳**（`pkg/services/transactions.go:599-608`）；创建请求体无 id 字段（`pkg/models/transaction.go:165-181`）
- **无期初余额列**：建账户时初始余额生成为一条 `MODIFY_BALANCE` 流水（`pkg/services/accounts.go:259-295`，其中 `Amount` 与 `RelatedAccountAmount` 都等于初始余额）；之后服务端对 `MODIFY_BALANCE` 会把 `Amount` 视为目标余额、把差额 `Amount - 当前balance` 存入 `RelatedAccountAmount`（`transactions.go:2747,2753-2754`）；账户余额由原子增量 SQL 维护（`transactions.go:2959-2981`）
- **普通交易不能早于账户既有余额调整（v11 核实，N6 同源段落的 `else` 分支）**：非 `MODIFY_BALANCE` 交易（收入/支出/转账）若归一后的 `transaction_time` 小于或等于源账户（转账还包含目标账户 `related_account_id`）任一未删 `MODIFY_BALANCE` 的 `transaction_time`，服务端拒绝并返回 `ErrCannotAddTransactionBeforeBalanceModificationTransaction`（`transactions.go:2755-2769`；HTTP 400，`pkg/errs/transaction.go:35`）。`MODIFY_BALANCE` 自身仅允许账户尚无未删流水时创建（`:2738-2744`）
- **服务端从流水重算余额的精确口径**（`transactions.go:145-155,240-250`，与增量维护 `:2887-2951` 一致）：**每一行只计入它自己的 `AccountId`**（不同时对 `RelatedAccountId` 再记一笔），贡献值为——`MODIFY_BALANCE(1): +RelatedAccountAmount`、`INCOME(2): +Amount`、`EXPENSE(3): -Amount`、`TRANSFER_OUT(4): -Amount`、`TRANSFER_IN(5): +Amount`。转账第二腿行的 `AccountId` 是目的账户、`Amount` 是目的币种金额，其 `RelatedAccountAmount` 反而是源币种金额（`GetRelatedTransferTransaction`，`:2237-2241`）；DB 中第二腿 `Type = TRANSFER_IN(5)`（`:2220,2233`），API 请求类型 `type=4` 仅映射主腿为 `TRANSFER_OUT`（`api/transactions.go:3509-3510`）
- **创建/修改请求时区头必填（v11 核实）**：`POST /api/v1/transactions/add.json`（`cmd/webserver.go:323,404`；前端 `services.ts:699`）在 `TransactionCreateHandler` 调 `c.GetClientTimezone()`（`pkg/api/transactions.go:1287-1291`），失败直接返回 `ErrClientTimezoneOffsetInvalid`；`GetClientTimezone` 先读 `X-Timezone-Name`（合法 IANA 名可直接成功），否则读 `X-Timezone-Offset` 并 `strconv.Atoi`（单位分钟，`context_web.go:221-239,258-274`）——**两个头都缺或值非法必报错**
- **创建事务回滚与错误 HTTP 状态码（v11 核实）**：`CreateTransaction` 整体包在 `DoTransaction` 中（`transactions.go:644-646`），`fn` 返回 err 时执行 `sess.Rollback()`（`pkg/datastore/database.go:59-62`），`Commit` 在最后一步（`:64`）。服务端用 `c.AbortWithStatusJSON(err.HttpStatusCode, ...)` 返回带 `errorCode` 的 JSON（`pkg/utils/api.go:59-69`）：参数/业务拒绝为 **HTTP 400**（如 `ErrTooMuchTransactionInOneSecond`、`ErrCannotAddTransactionBeforeBalanceModificationTransaction`、`ErrCannotCreateTransactionWithThisTransactionTime`，`pkg/errs/transaction.go:14,24,35`），而 `ErrOperationFailed` / `ErrDatabaseOperationFailed`（如二次插入仍撞 UNIQUE）为 **HTTP 500**（`pkg/errs/global.go:11`、`database.go:12`）。带图交易由 daemon 先把暂存图上传换取服务端 `pictureId` 后再填入 `pictureIds` 发起创建（D27）；`pictureIds` 非空时 `GetTransactionPictureToken` 在 API Token 下返回 `"", nil` 不报错（`transaction_pictures.go:201-203`），正常创建路径在 `:1420` 提交成功后到返回之间无失败出口
- **无 schema 版本表**：xorm `Sync2` 自动加列/加索引（`pkg/datastore/database.go:92-93`）
- **API Token（`USER_TOKEN_TYPE_API`）为账号全权限**，scope 机制仅对 NORMAL token 生效（`pkg/services/tokens.go:490-529`）
- **clientSessionId 重复提交检查**：受 `EnableDuplicateSubmissionsCheck` 开关控制（`duplicate_submissions_interval > 0` 才启用，`pkg/settings/setting.go:1071-1073`），存**内存 go-cache、有过期时间**（默认 `duplicate_submissions_interval = 300` 秒，`conf/ezbookkeeping.ini:497`；`pkg/duplicatechecker/in_memory_duplicate_checker.go:23,42`）；API 顺序为 `GetSubmissionRemark`（`api/transactions.go:1388`）→ `CreateTransaction`（`:1420`）→ `SetSubmissionRemarkIfEnable`（`:1429`，建账提交后才写缓存），且 `Get`/`Set` 本身无 mutex（`in_memory_duplicate_checker.go:30-43`）
- **图片上传与下载接口的鉴权差异（v11 定稿核实）**：`GET /pictures/*` 走 query token 且 `allowedAPIToken=false`，**禁用 API Token**（`webserver.go:194-198`、`authorization.go:28-30,168-172`）；但图片上传 `POST /api/v1/transaction/pictures/upload.json`（`webserver.go:324,425`）走 Header 鉴权 `TokenAuthorizationByHeader` → `allowedAPIToken=true`（`authorization.go:23-24,147,168`），**允许 API Token**（前提 `enableAPIToken=true`）；handler 的 `GetTransactionPictureToken` 遇到 API Token（非 NORMAL token）只返回 `"", nil` **不报错**、正常返回 `pictureId`（`transaction_pictures.go:129-138,193-213`）。图片上传 `UploadPicture` **先存文件到 storage、再在事务内插入 `transaction_picture_info`（`transaction_id=0` 未关联）**（`services/transaction_pictures.go:211-225`），且也有 `clientSessionId` 内存去重（`transaction_pictures.go:91-127`）——因此 daemon 用 `uploaded_picture_map` 做持久化幂等（D27）。`transaction_picture_info` 表只存元数据（PK `picture_id`、`picture_extension`、`transaction_id` 等），`originalUrl` 是 VO 字段由后端拼上派生 picture token 生成（`transaction_picture_info.go:11-40`、`tokens.go:228-231`）。本部署图片存 Mac 本地硬盘 `docker-data/storage/transaction/<uid>/<pictureId>.<ext>`（`conf/ezbookkeeping.ini` `type=local_filesystem`、`docker-compose.yml` 挂载 `./docker-data/storage`、前缀常量 `transaction` 见 `storage_container.go:11`），**不在七牛**，故 Mac 关机时手机拿不到服务端图片文件
- **软删除不更新 `updated_unix_time`**：软删均不 bump `updated_unix_time`（交易/子表 `.Cols("deleted","deleted_unix_time")`，`transactions.go:1995,2004,2014,2021,2028,1127,1191,1233` 等；账户/子账户软删 `.Cols("balance","deleted","deleted_unix_time")` 同时清零 balance，`accounts.go:564,756,845`；分类/标签/标签组/模板同），全仓软删 0 例外；`DeletedUnixTime` 无 xorm 索引（`pkg/models/transaction.go:148`）；`transaction_tag_index` 仅改时间时也不 bump（`transactions.go:1218`）。全仓 `\.Delete\(` 业务硬删仅在非镜像表（2FA / 外部认证 / token / 云设置），10 张镜像表无硬删
- **创建接口返回体不含第二腿 ID / `TagIndexId` / `Notes`**：`ToTransactionInfoResponse`（`pkg/models/transaction.go:429-451,683-699`）只有主腿视角字段，无 `relatedId`；`Time` 是 Unix 秒、`TimeSequenceId` 才是 `transaction_time`；去重命中分支不补 `Notes`（`pkg/api/transactions.go:1402` vs `:1431`）
- **标签索引/备注/图片只挂主腿**：`transactions.go:610-621`、`:2851-2878`；第二腿由 `GetRelatedTransferTransaction`（`:2215-2252`）构造，不生成子表行
- **列表 API 隐藏/合并第二腿（不能用于分别匹配两腿）**：列表查询固定 `noDuplicated=true`（`api/transactions.go:186`），`type=0` 且无单账户限制时 SQL 只查 `type IN (1,2,3,4)`（`transactions.go:3113-3119`）；即使单账户查出 `TRANSFER_IN` 行，`getTransactionResponseListResult` 也会调 `GetRelatedTransferTransaction` 翻转成主腿视角返回（`api/transactions.go:3413-3415`）。`max_time`/`min_time` 单位是 **`transaction_time` 序列值**，SQL 为 `<=` / `>=` 闭区间（`transactions.go:3073-3081`），单页 `count` 上限 50
- **`user` 表含敏感列**：`Password`（密码哈希）、`Salt`（盐）与 `LastLoginUnixTime`（`pkg/models/user.go:95-96,127`），镜像/导出需列白名单剔除

### 1.2 痛点与约束

痛点：Mac 关机 / 不开 Tailscale / 手机无本地数据 → 记不了账；账本无异地备份。

约束：零成本优先；已有七牛云 Kodo（S3 兼容，免费额度级）；单人使用；主设备安卓；Mac 会关机；上游迭代活跃需可持续合并。

---

## 2. 目标与非目标

### 目标

- G1：安卓 App 完全无网时可查看全量账目、新增记账（含转账）
- G2：联网后自动与七牛云同步，不依赖 Mac 在线
- G3：Mac 开机后 daemon 自动追平，网页版/统计/AI 功能照常
- G4：官方后端与网页版零改动，`docker pull` 享受上游新功能
- G5：账本数据、密钥永不进入 git / 公开 fork
- G6：**任何同步路径不得自动产生重复记账**（宁可把不确定结果转入人工确认，也绝不盲目自动重放 POST）；回放失败可见、可恢复

### 非目标

- N1：iOS App（后续可加壳）
- N2：多用户/家庭共享（协议字段预留 `deviceId` 与 `deviceId` 隔离校验，但 P1 验收按单人设备验证）
- N3：**P1 手机端编辑/删除已同步或已开始上传的旧记录（无论在线离线都禁用，引导去网页版操作）**；**例外放开纯本地从未上传过的草稿（`outbox.status='pending' AND pushed_once=0`）在手机本地改/删**（D26，与双向冲突无关）。离线新建账户/分类/标签仍不在 P1（P2/P3）
- N4：离线复杂统计（**但首页概览有数、隐藏卡片有文案**，见 §6.5）
- N5：**P1 离线状态下不加载历史服务端图片（显示占位，不请求 Mac `/pictures/*`、不破图）**；图片二进制在 Mac 本地硬盘不在七牛，`GET /pictures/*` 禁 API Token 且 `<img>` 按 `originalUrl` 直连不经 axios。P1 **支持离线传新图**（手机先传七牛 `staging_pictures/` 暂存，Mac 开机后 daemon 幂等搬入后端再建交易，D27）；**自己拍的本地图片在手机本地直接预览**（Mac 关机也能看）；**Mac 在线可达且会话凭据可用时正常显示历史服务端图片**（由后端只读接口返回带派生 picture token 的 `originalUrl`，不手拼 token），条件不满足一律降级为本地缓存预览或静态占位
- N6：**离线创建 MODIFY_BALANCE（余额调整）流水**，以及**任何早于账户既有 `MODIFY_BALANCE` 时间的普通交易静默补记**——服务端对其有强约束（`transactions.go:2737-2769`，含 `:2755-2769` 反向时间约束）；回放早于余额调整时间的离线账会确定性失败，只能由用户确认改时间或放弃

---

## 3. 决策记录（v11 修订版）

| # | 决策 | 理由 | 放弃的替代 |
|---|---|---|---|
| D1 | 同步传输用 Joplin 模式（S3 中转，无服务器） | 七牛永远在线、免费额度内 | openGym 模式需在线服务器 |
| D2 | P1 用**双 append-only 日志**（outbox + changes，配 acks/confirm 确认清理）；P2 才上 item-per-record + LWW | P1 同步协议只含新增（手机本地未上传草稿改删在推出去之前就完成，对外仍是纯新增），冲突面小；`pending_batch` + `batchSeq` 保证 changes 链式有序 | P1 直接上全量 LWW/manifest |
| D3 | 手机壳用 Capacitor（不设 `server.url`，资产打进 APK） | 外壳永久离线可用、原生存储不怕驱逐、sideload 免上架 | PWA；TWA |
| D4 | 手机本地库用真 SQLite（`@capacitor-community/sqlite`） | 与服务端同构；本地事务完整支持 re-key/合并原子性 | IndexedDB |
| D5（v11 精确化） | 手机端**恒显示本地重算 Σ**（按 §7.4 精确公式对 `deleted=0` 流水计算，含未 ack 本地临时流水）；本地 `account.balance` 列只保存 changes 同步来的**服务端 balance 作对照基准、不被本地覆盖**；漂移仅告警提示人工核对（引导回网页版），不回切显示值、不改写流水 | 消灭余额双真值跳变（F5），同时保留真实的服务端对照基准用于漂移检测；避免第二腿 `RelatedAccountAmount` 错算（N4） | 同步 balance 当显示值；漂移切服务端值；把本地 Σ 写回 `account.balance` 导致对照基准丢失 |
| D6（v11 补充） | daemon **写走 REST API**（`POST /api/v1/transactions/add.json`，带 `Authorization: Bearer <API Token>` 与 `X-Timezone-Offset: <payload.utcOffset>`）；接受“服务端重分配 ID”并用映射表 + re-key 闭环 | 保留服务端全部业务规则；不带时区头必被拒（N1） | 直写 SQLite；漏带时区头直接 POST |
| D7 | fork 只改前端 + 新增 `src/offline/`、`android-app/`、`sync-daemon/`；后端用官方镜像；前端老文件改动以 §6.4 表为界，读写路由尽量收口在 `src/lib/services.ts` 单一层 | 合并冲突面最小；本地适配器替换 store 内部散改，避免漏掉模板/详情/profile 等调用点 | 全栈 fork；每个 store 各自改 load |
| D8（v11 强化） | daemon **读走 Online Backup API 快照**，用**逐表按主键比行内容哈希 diff**（含 `deleted` 列）生成 changes；**指纹状态由 `state.db.pending_batch` 事务性发件箱推进**（PUT 成功后在同事务提交 `hash_delta`），保证相邻批次构成无断链的 `S_{k-1}→S_k→S_{k+1}` | 后端软删不 bump `updated_unix_time`；旧指纹在 PUT 后未落库时若重 diff 新快照会产生 A→B→A 漏变更（修稿自查），发件箱同 key 同字节重发彻底消除 | 时间戳扫描；先落指纹再 PUT；旧指纹重 diff 跳号重发 |
| D9（v11 精确化） | **幂等主键 = daemon 持久化回放账本 `replay_ledger`**（`(device_id, seq)` → 确定结论 `success`/`failed` + `ack_body` + 行 ID 集合 + `confirmed`）；`replay_ledger` 只存确定结论，未决请求只存 `in_flight`（`posting`/`unknown`），两表在 `state.db` 事务内迁移互斥 | clientSessionId 去重是开关 + 内存缓存 + 过期 + 建账后才写缓存，不能当幂等主键（D9 初心不变）；账本与 `in_flight` 互斥消除“账本已有但 `in_flight` 残留”歧义 | 以 clientSessionId 为主键；账本与 `in_flight` 跨事务双写 |
| D10 | 开工先做**连通性 + 请求契约/时区头/业务错误状态码/备份快照 spike**，再写正式代码 | 七牛 S3 签名/条件写未实测；HTTP 时区头与 4xx/5xx 错误体行为须实测确认 | 直接假设开工 |
| D11（v11 闭环） | 手机同步周期**先 acks 后 changes**；行信封 `origin` 可省略/`"replay"`/`"hold"`；统一谓词 **`isPendingRef(replayRef)`**（同时处理普通 `<deviceId>:<seq>` 与挂起 `hold:<deviceId>:<seq>`，均先校验 `refDeviceId == sync_state.device_id`、查不到本地 outbox 返回 false：普通 ref 返回 `status != 'acked'`，`hold:` 前缀返回 `status IN ('pending','pushed')`，伪代码见 §8.3）；跳过条件① `(origin=="replay" \|\| origin=="hold")` 且 `isPendingRef(replayRef)`、条件② `(table_name, recordId)` 在 `deferred_replay` 且 `isPendingRef(deferred.replay_ref)`；**补应用只处理 `!isPendingRef(r.replay_ref)` 的 deferred 行** | 条件①②防未 re-key/未核查时落库撞 PK/双账；补应用按本行 `replay_ref` 自身挂起状态过滤，既补得上已完成的遗留 deferred（V7-1），又绝不把仍 pending 的行提前落库（B1）；`deviceId` 校验防跨设备误命中（H2）；`hold:` 使归属未定候选在核查结束后立即释放不卡死 | v8“补应用全部剩余行不受条件②约束”（架空跳过）；只解析 `seq` 忽略 `deviceId`；候选行混用真 `origin:"replay"` 导致 `failed` 态误挂 |
| D12 | 时间与数值一律以服务端最终值为准：ack 回传服务端最终 `transaction_time`（含两腿）及完整行，本地不得用自己推算的序号/时间覆盖 | 服务端同秒冲突自动顺延（`transactions.go:2787-2829`），且第二腿为 `main+1` | ack 只带 ID 映射 |
| D13（v11 删插幂等） | 手机单事务 re-key：校验 `ack.localId` 匹配后，**删除本地 `transaction_id IN (X1,X2,Y1,Y2)` 的 tag_index 行与目标 `tag_index_id` 残留行、`transaction_id IN (X1,X2,Y1,Y2)` 的 notes 与 `transaction_picture_info` 行（及目标 `picture_id` 残留）、`transaction_id IN (X1,X2,Y1,Y2)` 交易行（含本地临时 `X1/X2`）** → **插入 ack 携带的两腿 `transaction` 完整行、`serverTagIndexes` 完整行、`serverNotes` 完整行（若有）与 `serverPictureInfos` 完整行数组（若有）** → 写 `id_map` + `outbox.status='acked'`、`server_id`/`related_server_id` 回填、`pending_confirm=1` → **不删 `deferred_replay`**；本地无 `X1`（重建路径）按分支 B 补缺且不覆盖本地已存在更新行（§7.3 第 4 点分支 B）；任一步失败整体回滚 | ack 直接带全量服务端行（D24），删后插零 PK 冲突且 `CreatedUnixTime`/`CreatedIp` 等字段当场写全；deferred 留作跳过窗口内更新的兜底合并，V7-1 不回归 | 逐行 `UPDATE` 主键（撞已存在 PK/非幂等）；re-key 删 deferred（V7-1） |
| D14（v11 扩充载荷） | daemon 整批回放完成后**统一做一次 Backup 快照读回**，从快照读回：主腿 `Id` → 主腿 `transaction` 完整行、按 `RelatedId` 取第二腿 `transaction` 完整行、主腿下全部 `transaction_tag_index` **完整行**、`transaction_notes` **完整行**（若有）、主腿关联的 `transaction_picture_info` **完整行数组**（含图片关联，D27）及行 ID 集合；写入账本后发 ack | 创建接口响应无第二腿 ID/`TagIndexId`/`Notes`；ack 带全量完整行使 re-key 与重建落库自给自足（方案乙） | 只看 POST 响应；逐笔各做一次快照 |
| D15（v11 顺序闭环） | ack 补发**账本驱动**：`replay_ledger` 中 `confirmed=false` 的行（含 `success` 与确定性 `failed`）按每轮分页 LIST `acks/` 结果检查对应 key 是否在桶内，缺失则用账本存的 `ack_body` 重新 PUT；收到 `confirm/` 后按“**`state.db` 单事务置 `confirmed=true` → DELETE 对应 `acks` 对象 → DELETE 该 `confirm` 对象**”处理 | 不依赖 outbox 重传（M2）；先本地提交再删远端对象，崩溃重读 `confirm` 完全幂等；先删 `confirm` 再落库会丢确认 | 依赖 outbox 重传；先删 `confirm/` 后落库 |
| D16（v11 快照同源） | bootstrap 快照由 daemon 在一轮正常 diff 发布完成（`pending_batch` 清空、指纹推进到 `S_now`）后，**直接用内存中同一份 `S_now`** 序列化生成，信封内嵌 `epoch`、当前已发布 `lastChangesKey` 与 `batchSeq`；手机 `epoch`、`last_batch_seq`、`last_changes_key` 只从快照信封初始化 | 新快照 B 绑旧游标 k 会在 A→B→A 或老设备游标上产生永久分叉（v10-B3）；同源快照 + 同轮游标使新旧手机都收敛 | 另做一次独立 Backup 再填“已发出最大 batchSeq”；手机取拉取时 LIST 最新 key |
| D17 | daemon **单机单实例互斥 + 单 seq 原子认领**：入口 `flock` 非阻塞锁（拿不到立即退出）；回放候选按 `(deviceId, 数值seq)` 升序；认领前先查 `replay_ledger` 与 `in_flight`（命中均不 POST），未命中才原子 `INSERT in_flight(state='posting', ...)`（PK `(device_id, seq)`，冲突即跳过）；进程内同 seq 上一 POST 未终结前不并发重发；所有 S3 LIST **循环处理分页**，outbox/acks key 用 **12 位零填充 seq** 且 LIST 后仍按数值排序 | 服务端去重三步非原子且 `Get/Set` 无锁（F1）；LIST 字典序与分页截断（F3、N3）。注意：本决策只防 daemon 侧并发，跨进程遗留 POST 的不确定结果由 D22 `unknown` 兜底 | 仅靠 clientSessionId 去重；依赖 LIST 字典序与单页 1000 条 |
| D18（v11 补强） | outbox `seq` 由 **`sync_state.max_issued_seq` 与插 outbox 同一事务 +1 显式分配**；daemon 有回放时在**删桶内 `outbox` 前**把账本最大已回放 seq 写到固定 key `device_state/<deviceId>.json`；重建时 `max_issued_seq` 取 `max(本地保留 max_issued_seq, device_state.maxReplayedSeq(404 按 0), 桶内未删 outbox 最大 seq/导回 outbox 最大 seq) + 安全余量(100)`；`replay_ledger` 与 `batchSeq` 高水位另有 `state.db` 备份与桶内 `daemon_state.json` 保护 | 防全 ack 后丢库 seq 复用撞账本（F2）；先写 `device_state` 再删 outbox 保证已删 seq ≤ `maxReplayedSeq`（N8） | 依赖 AUTOINCREMENT；删完 outbox 才写 `device_state`；固定余量硬扛大批次崩溃窗口 |
| D19（v11 含 `hold` 挂起标） | **回放/挂起打标纯由 daemon 持久化状态推导并冻结进批次字节**：生成批次 `D` 时按行归属确定两类标记——① **确知归属该 seq 的行**（`replay_ledger` 中 `status='success'` 且 `confirmed=false` 行的 `row_ids`，以及 `in_flight.known_server_id` 非空的未落账请求在当前快照中对应的主腿/第二腿/`tag_index`/`notes`/`picture_info`（按主腿 `transaction_id` 关联）行集合）→ 打 `origin:"replay"` + `replayRef:"<deviceId>:<seq>"`；② **`in_flight` 中 `stage='transaction'`、`state='unknown'` 且 `known_server_id` 为空的记录经快照查证的候选行集合**（归属未定，含候选主腿关联的 `transaction_picture_info` 行）→ 打 `origin:"hold"` + `replayRef:"hold:<deviceId>:<seq>"`（优先命中①则不标②）；其余行（含 `account`）不打这两类标。`replay_ledger` 中 `confirmed=true` 或 `status='failed'` 的行不进①。打标随 `pending_batch.envelope_bytes` 持久化，重发 PUT 完全相同字节，天然不丢标 | 无独立打标布尔状态（F6）+ `pending_batch` 字节冻结；`known_server_id` 区分“已知就是这笔”与“候选未确认”，`hold:` 标防止 `unknown` 已落库候选在人工确认前同步到手机造成 X/Y 双账，又能在核查结论出来后立即释放不卡 deferred | 一次性 `replay_marked` 标志；重发按新时刻状态重算丢标；`unknown` 候选混入真 replay 标导致 `failed` 后永久卡 deferred |
| **D20（v11 新）** | **daemon 回放结果三分法（`replay_ledger` 只收确定结论）**：POST 后按响应判定——① `success`：HTTP 200 且 JSON `success==true`；② `failed`：**仅 HTTP 4xx 且响应为合法 JSON 且含数字 `errorCode`**（含 401/403 鉴权配置错误与 400 业务拒绝，均发生在 `DoTransaction` 提交前，已回滚未落库）；③ `unknown`：**其余一切**（HTTP 5xx 含 500 JSON `errorCode`、非 JSON/HTML 代理错误页、超时、连接重置、进程崩溃遗留 `posting`）。`success`/`failed` 在同一 `state.db` 事务写 `replay_ledger` + 删 `in_flight`；`unknown` 在 `state.db` 事务把 `in_flight.state` 置 `'unknown'` | `DoTransaction` 对 `fn` 错误回滚（`database.go:59-62`），但 500 还可能来自 `Commit` 失败（`:64`）或代理层（原请求仍在跑/已提交），只有 4xx 能严格保证未进入提交阶段；模糊结果绝不误判失败去诱导重试 | 把 4xx/5xx 全部当确定性失败；把 500 业务错误自动重 POST |
| **D21（v11 新）** | **daemon `state.db.pending_batch` 事务性发件箱（单未决批次串行推进）**：`diff(snapshot_row_hash, S_now)` 非空时，分配 `batchSeq = last_issued_batch_seq + 1`、生成 key `changes/<12位batchSeq>-<13位ms ts>.json` 与完整 `envelope_bytes`（含 `epoch`、`batchSeq`、打标行）及 `hash_delta`，在**一个 `state.db` 事务**内写 `pending_batch` 并更新 `last_issued_batch_seq`（提交后才网络 PUT）；随后 `PUT` 该 `object_key` 与该固定字节 → **PUT 成功后在同一 `state.db` 事务内应用 `hash_delta` 到 `snapshot_row_hash`、更新 `last_published_batch_seq`/`last_changes_key`、删除 `pending_batch`**。下一轮先处理遗留 `pending_batch`（用存好的同 key 同字节重 PUT 直到成功并走同一提交事务），**未清空 `pending_batch` 前绝不基于当前指纹发新 diff 批次** | 彻底消除“批次已发出但指纹未推进 → 旧指纹对新快照重 diff 漏掉回退值（A→B→A）”（修稿自查）；同 key 同字节覆盖幂等，连重号与跳号都不会产生；`batchSeq` 仍单调递增且允许因 `state.db` 灾备恢复跳号 | v8“先 PUT → 再更新指纹，崩溃后按旧指纹重 diff 新批次（跳号）” |
| **D22（v11 新）** | **`unknown` 禁自动重 POST + 已知 ID 自动补账 + 候选只读查证人工确认 + `hold` 防双账**：`in_flight` 增 `known_server_id`（拿到 HTTP 200 立即落盘）。恢复时：① `known_server_id` 非空 → 凭快照 D14 读回直接写 `success` 账本删 `in_flight` 发 ack（归属已证，无需人工）；② `known_server_id` 为空的未决 `posting`（启动接管）与 `unknown` → 只用 Backup 快照在 `transaction_time` 宽窗口 `[(req_time_sec-5)*1000, (req_time_sec+5)*1000+999]`（辅以账户/金额/分类/comment/notes 与 `created_unix_time` 区间展示）只读查候选，存 `in_flight.candidate_json` 并给候选行打 **`origin:"hold"` + `replayRef:"hold:<dev>:<seq>"`** 供手机暂缓落库，**未人工确认前绝不发任何 POST、不自动绑候选**。人工指令：A“绑定已入账（选 serverId）”→ D14 读全字段写 `success` 账本删 `in_flight` 发 ack；B1“确认未入账，立即重放一次”（前再即时快照复查）或 B2“退回手机失败”（写 `failed` 账本带 `confirmed_not_created` + 发失败 ack） | G6 宁可人工确认不可自动重复；HTTP 200 + `known_server_id` 已足够证明该笔落库可安全自动补账；`hold:` 标让 `unknown` 候选不在手机造成临时 X/Y 双账，且核查结束立即释放 | `<300s` 内存去重自动重试；超时按字段唯一匹配自动补账本、未命中自动重放；`unknown` 期间候选无标直达手机 |
| **D23（v11 新）** | **手机 `outbox` 失败处理闭环状态机**：本地状态流 `pending → pushed → (acked \| failed)`；**`abandoned` 只从 `failed` 进入**。手机 PUSH 只推 `status='pending'` 的行（同事务置 `pushed`）。**重试**（仅对 `status='failed'` 的行；本地从未上传草稿的直接编辑/删除走 D26 不走本流程）：本地单事务将旧行标 `abandoned` 且 `pending_confirm=1`（走 `confirm.ignoredSeqs`），用 `max_issued_seq+1` 新建 `seq` 插入新 `outbox` 行（**沿用原 `local_id`/`related_local_id`**、新 `clientSessionId`、新 `payload`/`payload_hash`/`req_time_sec`，`pushed_once=0` 可改删，并沿用原 `offline_pictures` 暂存映射以便 `uploaded_picture_map` 复用已上传图片），本地临时交易 `X1` 不重建（若改了时间则同步更新本地临时行 `transaction_time`）。**放弃**（仅 `failed`）：本地单事务删临时交易 `X1/X2`、其 `tag_index`/`notes` 临时行与对应 `id_map`，旧 `outbox` 行标 `abandoned` 且 `pending_confirm=1`（`ignoredSeqs`），重算余额。`unknown` 期间本地保持 `pushed` 显示“同步核查中”，禁重试/放弃 | 复用旧 `seq` 重推必撞 `replay_ledger` 被跳过空转（N5）；限制 `abandoned` 仅从 `failed` 进入彻底消除“放弃飞行中请求”竞态；`abandoned` 不参与正常重推 | 复用原 `seq` 改时间重推；放弃时保留本地临时行导致永久多账；`unknown` 直接放弃 |
| **D24（v11 新）** | **ack 携带完整服务端行 + 手机 ack 应用入口幂等**：ack 载荷（§8.3）含 `status`、`localId`、`relatedLocalId`、成功时的 `serverTransaction`/`relatedServerTransaction`（完整行）/`serverNotes`（完整行或 null）/`serverTagIndexes`（完整行数组）/`serverPictureInfos`（完整行数组）与 `serverTransactionTime` 等，失败时的 `error`（含 `code`/`errorCode`/`message`/`before_balance_modification`/`picture_upload_rejected` 等原因标记）。手机按数值 `seq` 升序处理时**先查本地 `outbox`/`id_map`**：若 `outbox.status` 已是 `'acked'` 或 `'abandoned'`，或 `id_map` 已有相同 `local_id→server_id` 映射 → **跳过 re-key**，仅幂等确保 `pending_confirm=1` 后继续处理下一个 ack（不报错不阻塞后续 seq）；失败 ack 若本地已是 `'failed'`/`'abandoned'` 同样幂等跳过。每次 PUT `confirm` 成功后，在本地单事务把本次上报的 `pending_confirm` 清 0 | `confirm/` PUT 失败/崩溃导致 ack 重收是常态路径，非幂等 re-key 必二次撞 PK 并队头阻塞（N6）；ack 带全量行使 re-key 删插与重建落库统一（D13） | 每次 ack 无条件执行非幂等 `UPDATE` 主键；`confirm` 发送前失败不补发 |
| **D25（v11 新）** | **S3 LIST 全分页 + key 规范 + `confirm/` 消费即删 + `manifest.epoch` 同步纪元**：所有 LIST（两端）均循环读取全部 `IsTruncated` 分页（`ContinuationToken`）。key 规范：outbox/acks 用 `<12位零填充seq>`、changes 用 `<12位零填充batchSeq>-<13位ms ts>`（**`batchSeq` 在前**），手机 PULL changes 用 `start-after = last_changes_key` 增量 LIST 并分页读完，按解析出的数值 `batchSeq` 升序处理。`manifest.json`、bootstrap、changes、outbox、acks、confirm 信封均带 `epoch`；`manifest.epoch` 正常恒为 1，仅在 daemon `state.db` 全毁需人工重建时由运维 +1。手机每轮同步 GET `manifest.json`（可用 `If-None-Match` 省流），若 `epoch != sync_state.epoch` 则执行 **epoch re-bootstrap**（§8.4.2 情形 C），期间暂停自动 outbox 推送 | 单页 LIST 上限导致超 1000 key 静默停摆（N3）；key `<ts>` 在前无法可靠 `start-after`；`state.db` 全毁丢账本和 `batchSeq` 时若无纪元隔离，重推旧 outbox 会双账或旧 `batchSeq` 被手机过滤（N8） | 不处理 LIST 分页；`changes/<ts>-<batchSeq>`；`state.db` 重建后沿用 epoch=1 直接继续 |
| **D26（v11 定稿新增）** | **本地未上传草稿允许改/删，以 `pushed_once` 杜绝在途竞态**：`outbox` 增加 `pushed_once INTEGER NOT NULL DEFAULT 0`。手机 PUSH 在本地事务里把选中 `pending` 行的 `pushed_once` 置 1（落盘提交后）才发起第一次 PUT；`status` 仍在 PUT 成功后转 `'pushed'`、失败保持 `'pending'`（此后重推的是**同一锁定 payload**，幂等安全）。只有 `outbox.status='pending' AND pushed_once=0`（**从未发起过 PUT**，桶和 daemon 绝对没见过该 `seq`）的草稿允许在本地单事务内**改参数**（更新本地临时行/tag_index/notes 与原 `outbox` 行的 `payload`/`payload_hash`/`req_time_sec`，沿用原 `seq` 与 `client_session_id`，不新建行，禁改为 `MODIFY_BALANCE`）或**删除**（同事务删本地临时行/子表行与 `outbox` 行，清理未上七牛的本地暂存图文件）。满足该条件的行在 `TransactionInfoResponse.editable` 返回 `true`；其余行恒 `false`，适配器对不满足条件的 `modifyTransaction`/`deleteTransaction` 一律本地拒绝（不直连后端） | 既解决“地铁上刚记错草稿当场改不了”的体验痛点，又因“从未发起 PUT”铁律保证桶和 daemon 中不存在旧 payload 副本，零竞态、零冲突、零改同步协议 | 完全禁改草稿（体验差）；允许 `pushed_once=1` 未确认行原地改 payload（在途 PUT/账本命中会丢修改）；复用 `modifyTransaction` 直连后端 |
| **D27（v11 定稿新增）** | **离线传图走七牛暂存 + daemon 幂等搬图；看图三层规则**：① **离线传图**（Mac 关机也能传）：手机把所选图片存 App 私有目录并写入本地 `outbox.offline_pictures_json`；手机 PUSH outbox 前**先把未上传的暂存图 PUT 到七牛 `staging_pictures/<deviceId>/<uuid>.<ext>` 并本地标记已传**，全部就绪后再 PUT outbox（外层信封带 `offlinePictures:[{key,sha256,ext,clientSessionId}]`，`payload.pictureIds` 初值为 `[]` 不填假 ID）。daemon 在 **INSERT `in_flight` 认领交易 POST 之前**执行**幂等搬图前置阶段**：逐张查 `state.db.uploaded_picture_map(staging_key → server_picture_id)`，命中直接复用；未命中从七牛 GET 下载并校验 `sha256` → `POST /api/v1/transaction/pictures/upload.json`（API Token + multipart 字段 `picture` + 图片自身 `clientSessionId`）→ 拿到 `pictureId` **立即落盘 `uploaded_picture_map`** → 全部就绪后把 `pictureIds` 填入最终请求体再 INSERT `in_flight` 走正常交易 POST。交易成功入账后删七牛 `staging_pictures` 暂存对象；重试新 `seq` 沿用原 `stagingKey` 免重传已传成功的图。② **看图三层规则**（repo 组装 `pictures`）：本地未 ack 草稿有 `offline_pictures_json` → 用 `Capacitor.convertFileSrc(localPath)` 本地 URI 预览；服务端 `picture_id` 命中本地缓存表 `offline_picture_cache` → 用本地缓存 URI；其余历史服务端图片仅当 Mac 在线可达且有可用会话 token 时经后端只读接口拿带 picture token 的 `originalUrl`，否则省略 `pictures` 显示静态占位 | 图片上传允许 API Token 且 API Token 下 `GetTransactionPictureToken` 返回空串不报错（源码已证）；`uploaded_picture_map` 持久化映射彻底消除图片上传 `clientSessionId` 内存去重失效导致的重复图片；“先搬图、后认领交易”让交易 `in_flight`/`unknown` 逻辑零改动；历史图片不在七牛所以 Mac 关机显示占位符合物理事实，本地拍过的图离线可看 | 离线直接填客户端生成的假 `pictureId` 给后端（必被存在性校验拒）；只靠图片接口内存 `clientSessionId` 去重防重传；自己拼 `<img>` token（会被 scope 校验拒） |

---

## 4. 总体架构

```
┌─────────────────────────────┐
│ 安卓 App（fork 构建）           │
│  Capacitor 壳                │
│  ├─ Vue/Framework7 前端(打进APK)│
│  ├─ 本地 SQLite（全量镜像+离线新增）│
│  └─ 同步引擎（S3 客户端，全分页）   │
└──────────┬──────────────────┘
           │ HTTPS (S3 兼容 API)
           ▼
┌─────────────────────────────┐      ┌──────────────────────────────┐
│ 七牛云 Kodo 私有桶              │◄────►│ Mac sync-daemon（单机 flock）    │
│ outbox/ changes/ acks/ …      │      │  读: Backup API 快照生产库      │
│ 被动存储，无计算                │      │  写: REST API(localhost:8081，带时区头) │
│                              │      │  自有 state.db: 回放账本+in_flight │
└─────────────────────────────┘      │   +pending_batch 发件箱+行哈希指纹 │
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
    D -- "写走 REST API(带时区头)<br/>读走 Backup 快照" --> S["官方后端 Docker<br/>零改动 · SQLite"]
    S --- W["网页版 / 统计 / AI(MCP)"]
```

**一笔账的完整旅程（v11：含 `pending_batch` 与 ack 完整行 re-key）**

```mermaid
sequenceDiagram
    participant U as 你（地铁上，无网）
    participant P as 手机 App 本地库
    participant Q as 七牛云
    participant D as Mac daemon
    participant S as 官方后端
    U->>P: 记一笔 → 单事务分配负数临时ID落库 + outbox(seq 同事务分配)
    Note over P: 恢复网络（P1 写入恒走本地+outbox，不直连后端）
    P->>Q: PUT outbox/<deviceId>/<12位seq>.json → 本地置 pushed
    Note over Q: 数据已安全（Mac 不开机也不丢）
    Note over D: Mac 开机，daemon 拿到 flock
    D->>Q: 先处理 confirm/，再 LIST outbox/（全分页，按 deviceId+数值seq 排序）
    D->>D: 查账本/in_flight 未命中 → INSERT in_flight 认领
    D->>S: POST /api/v1/transactions/add.json（带 X-Timezone-Offset 与 clientSessionId）
    D->>S: Backup 快照统一读回两腿完整行/tag_index/notes（D14）
    D->>D: 单事务写 replay_ledger + 删 in_flight
    D->>Q: PUT acks/<deviceId>/<12位seq>.json（带完整服务端行）→ 写 device_state → DELETE outbox
    D->>Q: 快照 diff → 落 pending_batch → PUT changes/<batchSeq>-<ts>.json → 提交指纹删 pending_batch
    P->>Q: 每轮先 GET manifest 核对 epoch，LIST acks 按数值 seq 升序应用
    P->>P: 单事务删临时行+插 ack 完整行 re-key + outbox acked + pending_confirm=1（不删 deferred）
    P->>Q: LIST changes（start-after=last_changes_key，全分页）→ 未跳行+!isPendingRef 的 deferred 合并落库
    P->>Q: PUT confirm/（含 pending_confirm 的 ackedSeqs/ignoredSeqs）→ 成功后清 pending_confirm
```

---

## 5. 阶段规划

### P1 —— 出远门能记账（最小可用）

范围：
1. Capacitor 安卓壳 + 前端打包进 APK（SW 显式不注册）
2. 本地 SQLite **全量**镜像（账户/分类/标签/标签组/模板/标签索引/备注/图片元信息/模板与本人 `user` 白名单列、**全部流水含 `MODIFY_BALANCE`**）
3. 首次引导：daemon 导出内嵌同轮快照游标与 `epoch` 的 bootstrap → 手机扫码拉取建库
4. 离线/在线**恒定**本地新增交易（收入/支出/转账；仅已镜像未删账户/分类；禁 `MODIFY_BALANCE`；**支持离线传图片附件经七牛暂存（D27）**）；**纯本地未上传草稿（`pending` 且 `pushed_once=0`）可手机本地改/删（D26）；已上传/已同步旧记录手机端禁改删（去网页版）**
5. **本地临时负数 ID（`transaction_id` 与 `tag_index_id` 分别事务内分配）+ 回放后 re-key + `id_map`**（P1 必做）
6. 双 append-only 日志同步（§8）：手机推 outbox、拉 acks/changes；daemon 回放 + `pending_batch` 快照 diff 推 changes；S3 LIST 全分页；`confirm/` 消费即删
7. 首页概览本地聚合与降级（§6.4、§6.5）
8. 本地模式恒定启用 + 鉴权/刷新链路绕开 + `editable` 按草稿条件精确给出 + 适配器写权限闸门（仅放行 `addTransaction` 与满足 `pushed_once=0` 的草稿改删，其余写方法拒绝）+ `services.ts` 单一路由层（§6.4）

验收标准（全部通过才算 P1 完成）：
- [ ] 飞行模式打开 App（含**杀掉进程冷启动**）：全量账户/分类/流水/余额正确，**首页概览有数、无报错 toast、无未捕获 Promise rejection**
- [ ] 飞行模式新增 3 笔收支 + 1 笔带标签有备注的转账，本地临时行/临时 tag_index/notes 写入正确，本地 Σ 余额立即正确；**本地 `account.balance` 列保持服务端值不被改写**
- [ ] 同秒内连续离线新增或重启手机后再于同一秒新增，临时 `transaction_id` 与临时 `tag_index_id` 均不撞 PK
- [ ] 恢复网络后 outbox 对象出现在七牛（12 位零填充 key），重推同 `pending` outbox 不产生服务端重复
- [ ] Mac 开机后 daemon 带 `X-Timezone-Offset` 回放成功，**手机本地 ID 完成 re-key 且无重复记录**，`transaction.timezone_utc_offset` 与离线一致
- [ ] 网页版可见上述 4 笔，余额与手机本地 Σ 一致（含跨币种转账与含非期初 `MODIFY_BALANCE` 的账户）
- [ ] 网页版记 1 笔 → 快照 diff → changes → 手机拉取后可见；网页版删除交易/移除标签/改备注 → 手机同步软删与字段更新且余额一致（无时间戳扫描漏墓碑）
- [ ] **重复回放测试**：daemon 重放同一 outbox 对象命中 `replay_ledger` 不产生第二笔
- [ ] **`unknown` 禁自动重放测试（替代旧自动恢复承诺，v11 强化）**：
  - (a) POST 成功后写账本前 `kill -9` 并**重启容器**（清空内存去重缓存）；
  - (b) 服务端 handler 人为延迟响应时 `kill -9` daemon（旧服务端 goroutine 随后完成建账）；
  - (c) `duplicate_submissions_interval = 0`（去重关闭）；
  - (d) 同秒冲突使服务端顺延（含跳到下一秒 `+1000`）后崩溃；
  - 四种情况下恢复后断言 daemon **0 次自动重 POST**、无重复交易；人工在核查界面选定 serverId 后补账本发 ack 且手机 re-key 成功；另测人工确认“未入账”后触发一次重放成功闭环
- [ ] **`state.db` 两表互斥与账本优先测试**：模拟 `replay_ledger` 已提交成功但 `in_flight` 异常残留 → 恢复直接按账本清 `in_flight`、只补 ack、不 POST
- [ ] **乱序注入测试（v11 核心回归）**：先应用 changes 再应用 acks → 本地**只有临时 `X1/X2`、无 `Y1/Y2`、deferred 保留**；**变体 W2**：被跳过记录在 ack 前收到批次 M 的后续在线编辑（无 replay 标记或带旧 replay 标记）→ 条件②跳过并仅更新 deferred 的 `batch_key`/`batch_seq`（保留原 `replay_ref`），不产生 X/Y 并存；**变体“ack 跨 3 个周期未到”**：deferred 持续保留且 `batch_seq` 跟随包含该行的最新批次刷新，直到 ack 到后才落库删 deferred
- [ ] **多设备 replay 隔离测试**：A、B 都有 `seq=1`（A 的 `seq=1` 分别为 `pending`/`failed`/`acked`），B 的行带 `origin:"replay"` 与 `replayRef="B:1"` 到 A → A 的 `isPendingRef` 恒 false、正常 upsert B 的行；本机 `outbox` 无对应 seq 时返回 false
- [ ] **时间顺延对拍**：构造同秒多笔回放，手机侧最终 `transaction_time` 与标签索引时间与服务端一致
- [ ] **带标签离线转账乱序完整字段测试**：re-key 后两腿 `CreatedUnixTime`/`UpdatedUnixTime`/`CreatedIp`/`ScheduledCreated`、`tag_index` 完整列与 `notes` 与服务端一致，逐表 diff 为零，re-key 不撞 PK
- [ ] **版本不回退回归**：deferred 期间到达更新批次 M、补应用期间又有更新批次 M2 → 手机最终为 `batch_seq` 最大者对应版本；`deferred` 的 `batch_key` 永远指向**实际包含该行**的批次
- [ ] **首页降级与自定义图标降级测试**：飞行模式下首页不出现报错卡片/toast，被隐藏卡片有文案；使用自定义图标的账户/分类冷启动 → `getAllUserCustomIcons` 返回空列表回退默认图标、0 自定义图标远程请求、无破图、无未捕获 rejection
- [ ] **历史图片在线/离线展示规则测试**：存在服务端历史附件图片（本机 `offline_picture_cache` 无缓存）→ Mac 关机/离线时手机不请求 Mac `/pictures/*`、显示占位不破图；Mac 开机且 Tailscale 可达且图片会话凭据有效时正常显示图片（URL 取自后端接口返回的带 picture token `originalUrl`）；会话 token 失效时不触发 `location.reload()` 而是降级占位
- [ ] **本地未上传草稿改/删测试（D26）**：离线新记 1 笔（未连网，`pushed_once=0`）→ 列表/详情出现编辑删除入口（`editable:true`）→ 修改金额/时间/标签/备注或删除 → 本地行与同一 `outbox` 行（`seq` 与 `client_session_id` 不变）同步更新/消失，余额立即重算正确；模拟 PUSH 已把 `pushed_once` 置 1（已发起 PUT）后调用 `modifyTransaction`/`deleteTransaction` → 被适配器拒绝、payload 不被改动、桶与 daemon 不出现两份不同内容；已 `acked` 或已同步正数 ID 行改删同样拒绝且 0 直连后端请求
- [ ] **离线传图端到端测试（D27）**：Mac **关机**时手机选/拍 2 张图记 1 笔支出与 1 笔带图转账 → 手机本地立即可用本地预览看到刚拍的图（Mac 关机也能看预览）、Σ 余额正确 → 手机恢复网络（Mac 仍关机）→ 手机**先把暂存图 PUT 到七牛 `staging_pictures/` 再 PUT outbox** → Mac 开机后 daemon 通过 `uploaded_picture_map` 幂等把图搬进后端并把 `pictureIds` 填入创建请求 → 网页版可见交易与图片正确关联（`transaction_picture_info.transaction_id` = 主腿 serverId，无 `transaction_id=0` 孤儿未用图残留），桶内 `staging_pictures` 对应对象已清理 → 手机 re-key 后本地 `transaction_picture_info` 与服务端一致、本地缓存图仍可离线预览
- [ ] **传图幂等与失败测试（D27）**：模拟 ① 图片已上传后端拿到 `pictureId` 但交易 POST 前 daemon 崩溃 → 重启直接查 `uploaded_picture_map` 复用该 `pictureId`，不重复上传图片；② 交易因分类被删返回 4xx `failed`（图片已传但未关联到交易）→ 用户改时间/分类重试（新 `seq`）沿用同一 `stagingKey` → 复用 `uploaded_picture_map` 中图片 ID 成功建账，不重复传图；③ 图片超限或格式不支持返回 4xx → 交易不发起 POST，直接失败 ack 提示图片原因；④ 图片上传超时 → 进入 `stage='picture_upload'` 的 `unknown` 人工核查、不盲目重传图片
- [ ] **离线期间发生 `MODIFY_BALANCE` 测试**：离线记账后网页版做更晚时间的余额调整 → 回放不盲目 POST，预检/400 返回明确原因码 `before_balance_modification` → 用户在 App 确认改到调整时间之后并用新 `seq` 重试 → 成功入账无重复；或选放弃 → 本地临时行清除、余额回落、daemon 不再补发旧 ack
- [ ] **失败重试/放弃闭环测试**：分类被删导致 4xx 确定性 `failed` → 重试生成新 `seq` 沿用原 `local_id`、旧行 `abandoned`、旧迟到 ack 被忽略、最终服务端仅一笔；放弃清理临时行且桶内残留 `outbox` 被清理
- [ ] **ack 重收幂等与 `confirm` 崩溃恢复测试**：手机 re-key 成功后阻断 `PUT confirm/` → 下轮重收同一 ack 不二次 re-key 不报错、后续更大 `seq` 的 ack 照常应用、`confirm` 补发成功后桶内 ack 清空；daemon 侧模拟“提交 `confirmed=true` 后、删 `confirm/` 前崩溃” → 恢复后幂等重处理，不丢确认不重复建账
- [ ] **确定性失败与 `unknown` 分界测试**：4xx 业务拒绝（含 `ErrTooMuch`、参数/分类错误）直接进 `failed`；HTTP 500 `ErrOperationFailed`、502 HTML、响应超时一律进 `unknown` 而不写 `failed` 账本、不自动重 POST
- [ ] **daemon 并发互斥测试**：同时启动两个 daemon → 第二个拿不到 `flock` 立即退出；同 seq 原子 INSERT `in_flight` 只有一个成功
- [ ] **灾难重建 seq 不复用测试**：正常回放一批并全 ack/清理 acks 后模拟手机丢库重建 → `max_issued_seq` 从 `device_state` 等恢复加余量，新 `seq` 大于历史最大值，不命中旧账本
- [ ] **数值序回放与 >1000 LIST 分页测试**：Mac 关机攒 ≥12 笔离线账严格按 `seq=1..12` 回放；测试桶预置 **>1000 个 changes 对象与 >1000 个 `confirm` 对象**（分页大小 1000）→ 手机用 `start-after` 分页无遗漏追到最新，daemon 分页处理 `confirm/` 无遗漏且处理完桶内 `confirm/` 清空
- [ ] **`pending_batch` 崩溃窗口 A→B→A 测试**：构造批次 k（含行 `r` 从 A 改为 B）已 PUT 成功、尚未提交指纹时 `kill -9` daemon → 重启前把 `r` 从 B 改回 A → daemon 恢复后先重 PUT 完全相同的批次 k，随后基于 `S_k` diff 出新批次 `k+1`（含 `r: B→A`）→ 手机先收到 B 再收到 A，最终为 A（若直接由批次 `k+1` 修正也一致）
- [ ] **bootstrap 同源游标测试（A→B→A）**：生成 bootstrap 期间与之后发生 A→B→A → 新 bootstrap 导入的手机与游标 `< k` 的旧手机同步后均与服务端一致
- [ ] **`daemon` `state.db` 全毁 `epoch` 恢复测试**：备份/重建 `state.db` 并按运维流程递增 `manifest.epoch`、重发 bootstrap → 各手机 GET `manifest` 发现 `epoch` 变化进入 re-bootstrap 对齐镜像，旧未确认 outbox 不自动重推而进入人工核对清单，新 `batchSeq` 大于所有旧 `last_batch_seq`
- [ ] **同秒槽位边界构造测试**：按服务端物理行槽位（**含已软删行**，不能靠软删腾槽）构造：普通交易占满至 `+998` 后报 `ErrTooMuchTransactionInOneSecond`(400)；主腿落 `+998` + 转账第二腿落 `+999` 同秒成功；`+999` 已占时主腿跳下一秒 `+0`（若下一秒 `+0` 或 `+1` 撞行则报 500 → 进 `unknown` 核查，不盲目重放）
- [ ] **余额显示稳定与公式对拍**：含非期初 `MODIFY_BALANCE`（`Amount ≠ RelatedAccountAmount`）与跨币种转账下本地 Σ 与网页版一致；人为制造服务端 balance 与本地 Σ 不一致 → 手机恒显示本地 Σ、只告警不跳变，且 `account.balance` 列仍保留服务端原值可对比
- [ ] 无新账/无新确认时不产生空 `confirm` PUT；有 ack 待确认时即使之后不再记新账 `confirm` 也会补发且 acks 被清理
- [ ] 杀掉 App / 重启手机本地数据完好；`git status` 不含任何数据/密钥文件；`user` 快照/bootstrap/changes 的 `data` 中不含 `password`/`salt`

### P2 —— 完整闭环

- 协议升级 item-per-record + LWW + 墓碑（§8.6 蓝图）
- 已同步旧记录的离线编辑/删除（item-per-record LWW）；冲突副本（conflict_copy）
- 图片附件查看增强（如需把 Mac 历史图片二进制镜像到七牛实现 Mac 关机看历史图；自定义图标如启用另行镜像或打包）
- daemon launchd 常驻 + 同步状态页完善 + 指数退避
- changes 日志压缩（compaction → 定期全量快照；**compaction 前必须确保所有在线设备无未补应用的 deferred，或以压缩点物化快照游标推进，绝不删除仍被 deferred `batch_key` 引用的批次**，见 §8.3）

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
├─ db/                          # SQLite 封装、建表、迁移（PRAGMA user_version）、int64 绑定与列名映射
├─ repo/                        # 本地仓储 + VO 组装 + 首页概览聚合 + Σ 余额计算
├─ sync/                        # S3 客户端（全分页 LIST）、日志协议、re-key、deferred 合并补应用、re-bootstrap
├─ adapter/                     # services.ts 本地模式路由适配器（把 services 请求/响应映射到 repo）
├─ pictures/                    # 选图本地保存、暂存上传队列、本地缓存与 URL 组装辅助
└─ outbox/                      # 离线写入/草稿改删事务（pushed_once 闸门）、重试/放弃状态机、临时负数 ID 分配
sync-daemon/                    # Mac 守护进程（Go）+ state.db（回放账本等，不入 git，定期备份私有桶）
└─ go.mod / go.sum              # 独立 Go module（D7 定稿）：不修改根目录 go.mod/go.sum，用 replace 或锁定上游 models 依赖减少合并冲突
```

### 6.2 关键配置与插件

- `appId: dev.yohan.ezbookkeeping`；`webDir: www`；**不设 server.url**（资产打进 APK）；`allowMixedContent: false`
- 插件：`@capacitor-community/sqlite`、`@capacitor/preferences`、`@capacitor/network`、`@capacitor/app`、`@capacitor/filesystem`、Keystore 封装（secure-storage）；图片选择/拍照优先用标准 `<input type="file" accept="image/*" capture="environment">` + `@capacitor/filesystem` 拷入 App 私有目录（少引原生插件、上游 `EditPage` 本有图片选择交互可参考；若需相册多选/压缩再评估 `@capacitor/camera`）
- **SW 在 Capacitor 内显式不注册**（`EBK_OFFLINE=1` 构建变体）：移动端 SW 由 Framework7 配置注册（`src/MobileApp.vue:68-71`），offline 变体置空/禁用；precache 本就排除 html/js/css（`vite.config.ts:343-355`），壳内不需要 SW（`cache.ts:301-329` 的 SW 缓存更新函数在无 SW controller 时自身有判断跳过，已核实安全）

### 6.3 构建流水线

```
npm run build（EBK_OFFLINE=1）→ build-assets.sh 拷移动端产物入 www/
  （含 server_settings.js 静态兜底文件）
→ npx cap sync android → gradlew assembleRelease（自签 keystore）→ sideload
```

keystore 放仓库外或本地忽略，异地备份（七牛另一私有桶）；丢失无法覆盖升级。

### 6.4 前端侵入点与本地路由边界（v11 单一路由层）

**架构原则（写死）**：P1 手机壳内**本地模式恒定启用（无论在线离线）**。以 **`src/lib/services.ts` 作为唯一本地路由拦截层**——凡本地模式下需离线可用的 `services.*` 方法都在 `services.ts` 内改调 `src/offline/adapter`（内部 `await dbReady` 后再访问本地 SQLite，保证冷启动首页并发 `init()` 不会抢跑），返回符合 `ApiResponsePromise<T>`（`Promise<AxiosResponse<ApiResponse<T>>>`，`services.ts:243`）形状的 Promise（resolve `{ data: { success: true, result: ... } }`，业务拒绝 reject `{ message, response: { data: { success: false, errorCode, errorMessage: message } }, processed: false }`）。store 层默认不改 load 内部，避免双层路由各拦一半。

| 文件 | 改动（P1 限定在此表内） |
|---|---|
| `src/lib/services.ts`（唯一核心适配点） | ① 本地模式路由表拦截下列读/写方法到 `src/offline/adapter`（注意入参是**前端 JS camelCase 对象**而非 HTTP query snake_case，契约见 §7.1.1）：`getAllAccounts`（及账户相关查询）、`getAllTransactionCategories`、`getAllTransactionTags`、`getAllTransactionTagGroups`（`loadAllTags` 链式先后调用这两个，`transactionTag.ts:361,377`）、`getAllTransactionTemplates`（`transactionTemplate.ts:102` 调 `services.ts:888`，参数 `{templateType, scheduledStatus?}`）、`getTransactionTemplate`（单条模板查询，`transactionTemplate.ts:216` 调，供 `EditPage` 模板详情/编辑模板页读取本地模板；写模板仍拒绝）、`getTransactions`、`getAllTransactionsByMonth`、`getTransaction`（`transaction.ts:1231` 详情/编辑页加载，`services.ts:691`）、§6.5 概览中走本地的 5 个方法、`getProfile`（`services.ts:456`）、`getAllUserCustomIcons`（P1 **直接返回成功空列表**，结构含 `items: []` 与未来 `expiresAt`，对齐 `userCustomIcon.ts:71-91` 读取字段）、`addTransaction`（走本地单事务写库 + outbox，返回本地临时行的 `TransactionInfoResponse`，见 §7.1.1；`saveTransaction(isEdit=false)` 无论手工新建还是“从模板新建”都走此方法，因此模板新建在 P1 可用）；写方法闸门（D26/D27）：`modifyTransaction`、`deleteTransaction` **仅在**目标 `id` 为负数临时 ID 且对应 `outbox` 行满足 `status='pending' AND pushed_once=0`（同一本地事务内复核）时执行**本地草稿改/删**（§7.3 第 7 点，绝不直连后端），其余任何目标一律 reject 提示“已开始同步/已入账，请到网页版操作”（批量改/删、`addTransactionBatch` 也一律拒绝）；`uploadTransactionPicture`/`removeUnusedTransactionPicture` 由本地图片模块（`src/offline/pictures`）直接读写七牛暂存与本地私有目录，若被上层 UI 调到则在本地适配层接入该本地图片模块、绝不直连 Mac 后端图片接口；`updateProfile` 等其余写方法显式拒绝；汇率等只读非镜像接口失败由调用方原有 `silent`/catch 处理（`exchangeRates.ts:175` 已用 `silent:true`）。② 响应错误拦截器（`:285-318`）在本地模式对鉴权错误码（`:303-310`）不清 token、不 `location.reload()`。③ 请求拦截器的 token 刷新阻塞队列（`:394-425`）与请求头注入在本地适配路径短路（本地适配直接 Promise 链返回，不经网络 axios） |
| `src/stores/transaction.ts`（核对项，默认零改动） | `loadTransactions`（`:1002-1100`）与 `loadMonthlyAllTransactions`（`:1102-1183`）无缓存短路、分页依赖 `nextTimeSequenceId`（`:1060`）——其请求参数（`max_time`/`min_time`/`page`/`count`/`account_ids`/`type` 等）全部由 `services.ts` 拦截映射到本地 repo，本地 repo 复刻服务端分页语义（§7.1.1）返回 `{ items, nextTimeSequenceId }`；`addTransaction`（`:1276-1317`）调 `services.addTransaction` 后走 `Transaction.of(data.result)` 与失效标记，适配器契约对齐即**无需改本文件**。图片 `originalUrl` 由 repo 按 §6.5 三层规则给出（本地预览 URI / 本地缓存 URI / 在线时后端返回的带 picture token 的 `originalUrl`），离线或不可用时**省略 `pictures`**（`:360` 条件赋值不触发），`getTransactionPictureUrl`（`:1903-1909`）原样返回该 `originalUrl` 或 `undefined`（本地文件 URI 由 `<img>` 直读不请求后端）；仅当联调发现个别 store 参数未在 `services.ts` 层覆盖时，才最小改 `loadTransactions`/`loadMonthlyAllTransactions` 并在此说明 |
| `src/stores/overview.ts`（最小定点改动） | 7 类服务端聚合接口中 5 个（`overview.ts:385,433,634,744,815`）由 `services.ts` 路由到本地 repo；两个复杂统计卡片 `getTransactionStatistics`（`:500`）与 `getTransactionStatisticsAssetTrends`（`:550`）按 §6.5 在 `overview.ts` 对应加载方法开头本地模式短路 resolve 并隐藏/显示“回家看网页版”占位，避免空数据卡片报错 |
| `src/MobileApp.vue` | 启动先触发本地 SQLite 初始化（把 `dbReady` Promise 存入 `src/offline/db` 供 `services.ts` 适配层 `await`），初始化网络监听与同步引擎、启动首同步；本地模式跳过 `refreshTokenAndRevokeOldToken`（`:234-267` 整段 token 刷新及依赖它的登录后拉取，改由本地模式初始化直接读本地 `user` 设置语言/颜色）；不注册 SW（`:68-71` offline 配置置空） |
| `src/lib/userstate.ts` | 本地模式持久化一个本地设备会话标记（配置二维码导入时写入，含 `deviceId` 与本地凭据标识），使 `isUserLogined()`（`:41-43`）、`isUserUnlocked()`（`:45-55`）与 `getCurrentUserInfo` 在本地模式一致返回“已登录”本地会话（不依赖后端 NORMAL token 有效性；`isUserUnlocked` 在应用锁关闭时恒 true）。导入配置时同步写入本地 `user` 基础偏好缓存供 `userStore` 读取 |
| `vite.config.ts` | offline 构建变体（`EBK_OFFLINE=1`），控制 SW 配置与本地模式编译常量；PWA 配置在 `:297-361` |

**纪律**：除上表外不改老文件（后端 `pkg/`、`cmd/` 零改动）；新逻辑全进 `src/offline/`。网络感知用 `@capacitor/network`（全仓无 `navigator.onLine` 监听，但本地模式同步循环本身按“能否连上七牛 S3”驱动，连不上就退避下轮，不需要靠 `navigator.onLine` 决定是否本地记账）。

### 6.5 首页概览与本地聚合降级策略（v11 收口）

`src/stores/overview.ts:71` 引入 services，共 7 个聚合/列表调用点；在 `services.ts` 适配层按如下策略路由到 `src/offline/repo` 或本地降级返回，确保飞行模式与本地模式冷启动**不出现报错卡片/toast、首页有数**：

| 接口（`services.ts` 方法） | 调用点 | 本地模式策略（在线离线一致，保证口径稳定） |
|---|---|---|
| `getTransactionAmounts` | `overview.ts:385` | 本地按 §7.4 Σ 规则与请求的时间段/账户/分类/标签过滤聚合 |
| `getUnreconciledTransactionCounts` | `:433` | 本地按账户 `last_reconciled_time` 与流水 `transaction_time` 计算；无对账数据或不可算时返回 0 并由页面隐藏/显示 0（验收以无报错卡片为准） |
| `getTransactionStatistics` | `:500` | P1 不做复杂统计 → **在 `overview.ts:500` 所属加载方法开头对本地模式直接短路返回已 resolve Promise（不发请求、不置 loading 错误），并将该卡片隐藏/显示固定占位文案“回家看网页版”**（属 §6.4 表内允许的 `overview.ts` 最小适配） |
| `getTransactionStatisticsAssetTrends` | `:550` | P1 不做 → 同上：在 `overview.ts:550` 所属加载方法开头本地模式短路 resolve 并隐藏/占位该卡片，杜绝空数据触发卡片报错 |
| `getTransactions` | `:634` | 走本地 repo（复用 §7.1.1 分页与 `TransactionInfoResponse` 组装语义） |
| `getAllTransactionsByMonth` | `:744` | 走本地 repo（按月范围 `transaction_time` 查询，时区口径对齐前端传入参数） |
| `getTransactionDailyAmounts` | `:815` | 本地按日聚合（Σ 口径同 §7.4） |

**附件图片与自定义图标在本地模式的统一表现**：
- 附件图片（三层规则，D27，所有由 repo/适配器组装的 `TransactionInfoResponse` 统一走这套）：
  1. **本地未同步草稿图片预览（Mac 关机也能看）**：该行为本地临时负数 ID 交易且关联 `outbox` 行 `status != 'acked'` 且 `offline_pictures_json` 非空 → 用 `Capacitor.convertFileSrc(localPath)` 生成 WebView 本地文件 URI 作为每项的 `originalUrl`（`pictureId` 用本地草稿标识字符串），**完全是本地文件读取，不发起任何网络图片请求**，离线/飞行模式立即可见；
  2. **本地已缓存图片（离线也可看）**：该服务端 `picture_id` 在本地 `offline_picture_cache` 表中存在且本地缓存文件仍存在 → 返回本地缓存文件 URI；
  3. **历史服务端图片（在线看图 / 离线占位）**：查本地 `transaction_picture_info` 中 `transaction_id = 主腿id AND deleted = 0` 的图片行——仅当 **`macReachable` 为 true**（同步循环定期探测 Mac 后端可达性的短时缓存布尔值，如 30 秒有效）且本地存有可用的后端会话 token 时，通过后端只读交易查询接口（`transactions/list.json` 或 `get.json` 带 `with_pictures=true`，带会话 token，不经过本地拦截路由而走原始 axios）批量/按需拿到服务端拼好派生 picture token 的 `pictures[].originalUrl` 填充（URL 在内存短时缓存，不在本地 SQLite 建列存储，因为 `transaction_picture_info` 表本身无 `original_url` 列）；会话 token 过期可在 Mac 在线时静默尝试一次标准 `tokens/refresh.json`，失败或 Mac 不可达则**省略 `pictures`** 显示占位文案。全程不在本地手拼 `?token=`（`tokens.go:228-231,490-509` 证明图片 URL 需派生 scope token）。
  - `<img>` 直连注意：图片 URL 一旦由 repo 给出，前端 `<img>` 会按 `originalUrl` 直连（`transaction.ts:1903-1909`），因此**离线或会话失效时绝不给后端 URL**；给本地文件 URI 时 `<img>` 只读本地文件。占位提示文案固定为“Mac 离线/不可达时不显示历史图片，可回网页版查看”（不写死“P1 不看图”因为在线能看）。
- 自定义图标：`user_custom_icon` 表不镜像；`getAllUserCustomIcons` 在本地适配层直接 resolve 成功空列表（`items: []` + 未来 `expiresAt`），使 `allCustomIcons` 为空、`getUserCustomIconUrl` 返回 `undefined`，`ItemIcon.vue`（`:2-6`）自然走 `v-else-if` 默认 `f7-icon` 回退——`ItemIconBase.ts:160` 的调用正常 resolve，不产生未捕获 rejection，不发起远程图标请求、不出破图。

---

## 7. 本地数据层

### 7.1 表结构镜像与 `data` 编码规范（v11 精确化）

- 镜像核心 10 表（主键列严格以 `xorm:"PK"` 字段的 snake_case 为准，`recordId` 一律为该行主键的**十进制字符串**）：

  | `table_name` | PK Go 字段（证据） | PK 列名（`recordId` 取值列） | 备注 |
  |---|---|---|---|
  | `user` | `Uid`（`user.go:91`） | `uid` | 仅本人一行；**列白名单导出，剔除 `password`/`salt`/`last_login_unix_time`** |
  | `account` | `AccountId`（`account.go:77`） | `account_id` | `extend` 按 §8.2 字符串编码 |
  | `transaction` | `TransactionId`（`transaction.go:128`） | `transaction_id` | 本地 PK 仍为 `transaction_id`，**不建 `UNIQUE(uid, transaction_time)`**，改为普通索引（R3） |
  | `transaction_category` | `CategoryId`（`transaction_category.go:20`） | `category_id` | |
  | `transaction_tag` | `TagId`（`transaction_tag.go:5`） | `tag_id` | |
  | `transaction_tag_group` | `TagGroupId`（`transaction_tag_group.go:5`） | `tag_group_id` | |
  | `transaction_tag_index` | `TagIndexId`（`transaction_tag_index.go:5`） | `tag_index_id` | 本地临时 tag_index 行用负数临时 `tag_index_id` |
  | `transaction_template` | `TemplateId`（`transaction_template.go:43`） | `template_id` | 供 `loadAllNormalTemplates` 本地读取 |
  | `transaction_notes` | `TransactionId`（`transaction_notes.go:9`） | `transaction_id` | `content` 按 UTF-8 字符串编码 |
  | `transaction_picture_info` | `PictureId`（`transaction_picture_info.go:15`） | `picture_id` | 注意 PK 是 `picture_id` 不是 `transaction_id`（一笔可多张图）；P1 只镜像元数据不加载图片 |

- **必须全量镜像流水（含 `MODIFY_BALANCE` 与软删墓碑行）**：期初余额就在 `MODIFY_BALANCE` 里；软删行同步进本地 `deleted=1` 供查询/聚合过滤，不做“最近 N 笔”分层
- **int64 ID 处理（防 >2^53 精度丢失）**：
  - JS 侧 ID 一律用**十进制字符串**（服务端 UUID 为 63bit 正数，远大于 `Number.MAX_SAFE_INTEGER = 2^53-1`）；
  - SQLite 列类型 `INTEGER`；给 `@capacitor-community/sqlite` 传参数绑定时，ID 列传**十进制字符串**（依赖 SQLite INTEGER affinity 精确转 64 位整数，禁止先转 JS `Number`），读出 ID 后用字符串/Integer 模式转成字符串处理（插件若返回 number 需用其支持的 string 返回模式或 SQL `CAST(transaction_id AS TEXT)` 读取，实施任务 4 统一封装在 `src/offline/db` 内，禁止散在各处直接 `Number(id)`）；
  - 非 ID 的 `amount`/`related_account_amount`（最大 `±999999999999999 < 2^53`）与 `transaction_time`/Unix 时间戳可安全用 JS number
- 本地 schema 版本：`PRAGMA user_version` + 顺序迁移器（仅本地库适用，服务端无版本表见 §12）；服务端列变化按 §12 列白名单/存在性探测治理

### 7.1.1 本地 repo → `TransactionInfoResponse` 与分页契约（v11 新增）

`services.ts` 适配器把本地 SQLite 行组装成与后端 `ToTransactionInfoResponse`（`models/transaction.go:650-699`）一致的前端 JSON，确保 `transaction.ts` 的 `Transaction.of(...)`（`src/models/transaction.ts:324-342`）与 `addTransaction` 返回处理（`transaction.ts:1284-1317`）不改 store 也能跑通：

| 字段 | 本地组装规则 |
|---|---|
| `id` | `String(transaction_id)`（本地临时行即负数临时 ID 字符串，如 `"-1"`） |
| `timeSequenceId` | `String(transaction_time)`（序列值 `秒×1000+序号`） |
| `time` | `Math.floor(transaction_time / 1000)`（Unix 秒 number，与服务端 `GetUnixTimeFromTransactionTime` 整除一致） |
| `type` | **API `TransactionType`（1–4）**：`ToTransactionType(dbType)`（`models/transaction.go:85-99`），DB `TRANSFER_OUT(4)` 与 `TRANSFER_IN(5)` 均映射为 `4`（`TRANSACTION_TYPE_TRANSFER`）；**不能直接透传 DB `type=5`** |
| `categoryId`、`sourceAccountId`、`sourceAmount`、`destinationAccountId`、`destinationAmount` | 主腿/普通行按 `ToTransactionInfoResponse` `:657-665` 取值（`sourceAccountId=account_id`、`sourceAmount=amount`；`TRANSFER_OUT` 时 `destinationAccountId=related_account_id`、`destinationAmount=related_account_amount`；非转账省略 `destinationAccountId`/`destinationAmount` 或 `destinationAccountId:"0"`，与线上 `omitempty` 一致） |
| `tagIds` | 查本地 `transaction_tag_index WHERE transaction_id = <主腿id> AND deleted = 0`，`tag_id` 转十进制字符串数组 |
| `comment`、`notes`、`hideAmount`、`utcOffset` | `comment` 直接取；`notes` 取 `transaction_notes WHERE transaction_id=? AND deleted=0` 的 `content` UTF-8 字符串（无则 `''`）；其余直接取 |
| `editable` | 该负数临时 ID 行存在关联 `outbox` 行且满足 **`status='pending' AND pushed_once=0`**（纯本地未上传草稿，D26）时返回 **`true`**；其余所有行恒 **`false`**（移动端列表 `ListPage.vue:311,315` 与对账单 `ReconciliationStatementPage.vue:250,253` 原生按 `v-if="transaction.editable"` 控制编辑/删除按钮显示；不满足草稿条件的写调用仍会被适配器二次拒绝） |
| `pictures` | 按 **§6.5 图片三层规则**组装：本地草稿预览用 `convertFileSrc` 本地 URI；命中 `offline_picture_cache` 用本地缓存 URI；历史服务端图片仅在 Mac 在线可达且会话凭据可用时填后端返回的带 picture token 的 `originalUrl`；否则**省略（`undefined`）**显示占位（不返回不可用 URL 导致破图） |
| 嵌入关联对象（`category`/`sourceAccount`/`destinationAccount`/`tags`） | **省略不嵌入**——上游 `services.getTransactions`/`getAllTransactionsByMonth`/`getTransaction` 的 URL 固定带 `trim_account=true&trim_category=true&trim_tag=true`（`services.ts:572,578,696`），线上 VO 就不含这些嵌入对象，页面/store 用 `categoryId`/`accountId`/`tagIds` 自行关联 store 数据，保持一致 |

**各被拦截 `services.*` 方法的精确入参/返回契约（camelCase JS 入参，禁止按 HTTP query snake_case 去收参）**：

- **`getTransactions(req)`**（`services.ts:568`，入参类型 `TransactionListByMaxTimeRequest` `src/models/transaction.ts:632-647`；调用方 `transaction.ts:1012-1026`）：
  - 入参字段：`maxTime: number`、`minTime: number`（**`transaction_time` 序列值**，`transaction.ts:1014` `minTime * 1000` 证实；约 1.7×10¹² 远小于 `2^53` number 精确）、`count: number`、`page: number`（从 1 开始）、`withCount: boolean`、`type: number`（API type 0–4）、`categoryIds: string`（逗号分隔 ID 字符串，可空串）、`accountIds: string`（逗号分隔）、`tagFilter: string`、`amountFilter: string`、`keyword: string`、`matchMode: number`；
  - 过滤与分页：默认只查本地 `deleted = 0` 且 DB `type IN (1,2,3,4)` 行（与列表 `noDuplicated=true` 对齐；若 `accountIds` 恰好只有 1 个账户时按上游 `:3120-3121` 规则可含 `TRANSFER_IN` 并用其 `related_id` 关联主腿行翻转生成 VO，或直接统一只返回主腿避免重复展示——P1 统一**按主腿/普通行去重返回**，多账户/单账户视图语义等价于“以转账主笔展示”，更直观且无重复）；`maxTime > 0` → `transaction_time <= maxTime`、`minTime > 0` → `transaction_time >= minTime`；`type`（API type）过滤规则对齐 `transactions.go:3095-3111`；`categoryIds`/`accountIds` 按逗号拆成整数列表做 `IN` 过滤（`accountIds` 若传父账户需先展开其子账户 ID，对齐 `GetAccountOrSubAccountIds`）；`tagFilter`/`amountFilter`/`keyword` 支持常规值（`keyword` 对 `comment` 与 `notes` 做子串匹配），空串不过滤；
  - 排序 `ORDER BY transaction_time DESC`（同毫秒序号内用 `transaction_id DESC` 稳定次序；服务端分页游标用 `transaction_time <= maxTime` 闭区间配合 `page`/count 语义——本地按上游 `count`/`page` 切片并与 `nextTimeSequenceId` 对齐，确保 `loadTransactions` 的 `hasMore` 行为一致：`services.ts` 线上服务端逻辑 `len > count` 时取前 `count` 条并设 `nextTimeSequenceId` 见 `api/transactions.go:193-199`，本地复刻：**实际查询 `count+1` 条**（`page=1` 常规下拉；若传 `page` 按 offset 兼容），若返回数 > `count` 则 `items` 截前 `count` 条且 `nextTimeSequenceId = String(items[count].transaction_time)`（或对齐上游 `transactions[count].TransactionTime` 原值），否则不带 `nextTimeSequenceId`；`withCount` 为 true 时附 `totalCount: number`）；
  - 返回 `{ data: { success: true, result: { items, nextTimeSequenceId?, totalCount? } } }`。`nextTimeSequenceId` 用十进制字符串（上游 `json:",string"` 运行时即字符串；前端 TS `nextTimeSequenceId?: number` 只是标注，运行时 `transaction.ts:1060` 原样透传回下轮 `maxTime`），适配器下轮读 `maxTime` 时同时兼容 string/number（用 `BigInt` 解析后转安全比较，避免精度问题）。
- **`getAllTransactionsByMonth(req)`**（`services.ts:574`，类型 `src/models/transaction.ts:649-661`，调用方 `transaction.ts:1104-1115`）：
  - 入参：`{ year, month /*1–12*/, type, categoryIds, accountIds, tagFilter, amountFilter, keyword, matchMode, mustHavePictures?, withPictures? }`；
  - 查询：`deleted = 0` 主腿/普通行 + 上述筛选 + **按每笔 `timezone_utc_offset`（分钟）计算其本地年月等于 `(year, month)`**（对齐 `GetTransactionsInMonthByPage` 末尾 `IsUnixTimeEqualsYearAndMonth` 过滤 `transactions.go:485-488`：`((transaction_time / 1000) + timezone_utc_offset * 60)` 按 UTC 格式化出的年月即交易当地时间年月）；按 `transaction_time DESC` 排序；
  - 返回 `result` 形状为 **`{ items: TransactionInfoResponse[], totalCount: number }`**（`TransactionInfoPageWrapperResponse2`，`src/models/transaction.ts:813-816`，**不带 `nextTimeSequenceId`**，月度列表一次性返回整月）。
- **`getTransaction({ id, withPictures, withNotes })`**（`services.ts:691`，调用方 `transaction.ts:1231`）：按 `id`（十进制字符串）查本地 `transaction`（`deleted=0`；若为转账第二腿 DB type=5 则关联主腿后按主腿组装，与线上详情展示一致）→ 组装上表 `TransactionInfoResponse`（`notes` 返回 `notes` 原文 UTF-8 字符串供 `withNotes:true` 使用，`tagIds` 取主腿标签）→ `result` 为该对象（找不到返回业务 reject）。
- **`getAllTransactionTemplates({ templateType, scheduledStatus? })`**（`services.ts:888`，调用方 `transactionTemplate.ts:102` 传 `{ templateType: TemplateType.Normal.type }`）：
  - 查询本地 `transaction_template` 表：`template_type = req.templateType AND deleted = 0`（若传了 `scheduledStatus` 对计划模板按状态过滤，普通模板调用不传 `scheduledStatus` 无需过滤），按 `display_order ASC` 排序；注意模板表 `type` 列存的就是 **API `TransactionType`（1–4）**（`models/transaction_template.go:48`），模板标签存在行内 **`tag_ids` 逗号分隔字符串列**（`:58`），不查 `transaction_tag_index`；
  - 组装 `TransactionTemplateInfoResponse`（`models/transaction_template.go:159-173,367-441`）：`{ id: String(template_id), timeSequenceId: String(created_unix_time * 1000), time: 0, type: row.type /*API type*/, categoryId: String(category_id), utcOffset: (template_type 为计划模板 ? scheduled_timezone_utc_offset : 本机当前时区分钟偏移), sourceAccountId: String(account_id), sourceAmount: amount, destinationAccountId: String(related_account_id)（转账时）, destinationAmount: related_account_amount（转账时，非转账省略或 null）, hideAmount, tagIds: row.tag_ids ? row.tag_ids.split(',') : [], comment, editable: true, templateType: row.template_type, name: row.name, displayOrder: row.display_order, hidden: !!hidden }`（普通模板上游不含 `scheduledFrequencyType` 等 `scheduled*` 字段，省略即可，见 `:382` 仅 SCHEDULE 类型填充；`geoLocation` 省略）；`result` 直接为**数组**（前端 `TransactionTemplate.ofMultiTemplates(data.result)` 逐元素读取，`src/models/transaction_template.ts:123-157`）。`getTransactionTemplate` 按同一映射返回单个对象。

### 7.2 本地新增表（v11 DDL）

```sql
CREATE TABLE sync_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  device_id TEXT NOT NULL,                 -- 本机设备 ID（UUID/hex，不含 ':' 字符，供 replayRef 解析）
  epoch INTEGER NOT NULL DEFAULT 1,        -- v11：同步纪元，只从 manifest / bootstrap 信封读取（D25）
  last_changes_key TEXT,                   -- 已处理最大 batchSeq 批次的完整 changes 对象 key（与 last_batch_seq 同步推进）
  last_batch_seq INTEGER NOT NULL DEFAULT 0, -- 数值游标，只按 batchSeq 数值比较推进
  max_issued_seq INTEGER NOT NULL DEFAULT 0, -- 已分配最大 outbox seq 高水位，同事务分配（F2/D18）
  last_push_at INTEGER,
  bootstrap_done INTEGER DEFAULT 0
);

CREATE TABLE outbox (
  seq INTEGER PRIMARY KEY,                 -- 显式赋 max_issued_seq+1，不用 AUTOINCREMENT
  op TEXT NOT NULL,                        -- add_transaction / add_transfer
  local_id TEXT NOT NULL,                  -- 主腿本地临时负数 ID（字符串）
  related_local_id TEXT,                   -- 转账第二腿本地临时负数 ID（字符串）
  client_session_id TEXT NOT NULL,         -- 本 outbox 行固定 clientSessionId；重试新 seq 时生成新值（v11）
  payload_hash TEXT NOT NULL,              -- canonical payload 的 sha256（与桶内对象一致，防错配）
  req_time_sec INTEGER NOT NULL,           -- = payload.time（Unix 秒），崩溃核查窗口基准；草稿编辑时同步更新
  payload TEXT NOT NULL,                   -- 严格等于 TransactionCreateRequest JSON；time 为 Unix 秒；pictureIds 初值恒 []（由 daemon 解析 offlinePictures 填服务端 ID）
  pushed_once INTEGER NOT NULL DEFAULT 0,  -- D26：PUSH 首次 PUT 前同事务置 1 且永不回 0；=0 才允许本地直接改/删草稿
  offline_pictures_json TEXT,              -- 本地私有列：[{key, ext, sha256, clientSessionId, localPath, uploaded}]；不变式：pushed_once=0 ⇒ 各项 uploaded 必为 0（七牛无暂存副本）
  created_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',  -- 状态机：pending / pushed / acked / failed / abandoned（abandoned 仅从 failed 进入）
  server_id TEXT,                          -- ack 后回填主腿 serverId
  related_server_id TEXT,                  -- ack 后回填第二腿 serverId
  pending_confirm INTEGER NOT NULL DEFAULT 0, -- 置 acked/failed/abandoned 时置 1；PUT confirm 成功后才清 0（D24）
  retry_count INTEGER NOT NULL DEFAULT 0,  -- 用户主动重试次数统计（不用于自动重试）
  last_error TEXT
);
CREATE INDEX idx_outbox_status ON outbox(status);
CREATE INDEX idx_outbox_pending_confirm ON outbox(pending_confirm) WHERE pending_confirm = 1;

CREATE TABLE id_map (                      -- re-key 审计/兜底（P1 即建）
  local_id TEXT PRIMARY KEY,
  server_id TEXT NOT NULL,
  related_local_id TEXT,
  related_server_id TEXT,
  server_transaction_time INTEGER,
  related_server_transaction_time INTEGER,
  acked_at INTEGER
);

CREATE TABLE deferred_replay (              -- 被跳过待补应用的行指针（只存指针不存行数据）
  table_name TEXT NOT NULL,                 -- 所属镜像表名
  record_id TEXT NOT NULL,                  -- 服务端记录主键（十进制字符串，对应上表 PK 列）
  batch_key TEXT NOT NULL,                  -- 最后一个实际包含该行的批次对象 key
  batch_seq INTEGER NOT NULL,               -- 该批次的 batchSeq 数值（取最新一律按此数值比较）
  replay_ref TEXT NOT NULL,                 -- 关联标识：普通 "<deviceId>:<seq>" 或挂起 "hold:<deviceId>:<seq>"；条件②更新时保留原值不变
  created_at INTEGER NOT NULL,
  PRIMARY KEY (table_name, record_id)       -- 每条记录至多一行
);

CREATE TABLE offline_picture_cache (        -- 本地已缓存图片映射：自己拍过/已下载到本地的图片离线也能预览（D27）
  picture_id TEXT PRIMARY KEY,              -- 服务端 pictureId（十进制字符串）
  local_file_uri TEXT NOT NULL,             -- App 私有目录内的图片文件路径/URI
  created_at INTEGER NOT NULL
);

CREATE TABLE conflict_copy (               -- P2 启用
  id TEXT PRIMARY KEY, type TEXT, payload TEXT, loser_device TEXT, detected_at INTEGER
);
```

### 7.3 离线 ID、re-key、补应用与幂等（v11 重写）

**事实**：服务端创建时无条件重分配 ID（`transactions.go:599-608`），创建请求无 id 字段；UUID 位布局 `32+4+8+19` 含 type/serverId 命名空间，任何“客户端预生成服务端同构 ID”都不成立。

**1. 本地临时负数 ID 分配（v11，替代 `秒×10^6+自增`）**：
- 在本地 SQLite **写事务内**直接基于当前表中最小负数 ID 递减分配，不依赖时钟、不依赖内存/持久化计数器：
  - 临时 `transaction_id`：执行 `SELECT COALESCE(MIN(transaction_id), 0) FROM transaction WHERE transaction_id < 0` 得 `m`（无负行时为 0），新 ID = `m - 1`（首个 `-1`，随后 `-2, -3, …`）。**必须用 64 位整数/BigInt 或十进制字符串精确计算**（负数远未达精度问题，`MIN` 在 SQLite 内完成减法 `MIN - 1` 更稳：直接一条 SQL 表达式 `SELECT COALESCE(MIN(transaction_id), 0) - 1 FROM transaction WHERE transaction_id < 0` 让 SQLite 64 位算术计算，再按十进制字符串取出）；
  - 转账第二腿在同一事务内紧接着再执行一次上式，得到下一个更小负数（两腿不同 ID），`related_id` 互指（主腿 `related_id = X2`、第二腿 `related_id = X1`；主腿 `related_account_id` 为目的账户，第二腿按 `GetRelatedTransferTransaction` 规则写全字段，保证本地 VO 与 Σ 查询一致）；
  - 临时 `tag_index_id`：同理 `SELECT COALESCE(MIN(tag_index_id), 0) - 1 FROM transaction_tag_index WHERE tag_index_id < 0`，离线选几个标签就同事务插几行（`tag_index_id` 负数、`transaction_id = X1` 主腿、`uid` 本人、`tag_id` 分类标签 ID、`transaction_time` = 本地主腿时间、`deleted=0`、时间戳为当前秒）；
  - 上述算法**重启不归零、不受 NTP 时钟回拨影响、与 seconds 无关、永不撞 PK**，整库备份恢复后也天然连续。

**2. 离线新增本地落库（单事务）**：
在一个本地 SQLite 事务内完成：分配临时 `transaction_id`（转账再分配第二腿）与本地 `transaction_time`（§7.5）→ 写本地 `transaction` 行（`deleted=0`，`created_unix_time`/`updated_unix_time` 暂记当前秒，`created_ip=''`，`scheduled_created=0`，`hide_amount`/`timezone_utc_offset`/`comment` 按草稿填）→ 写临时 `tag_index`/`notes` 行 → 分配 `seq = max_issued_seq+1` 并更新 `sync_state.max_issued_seq` → 写 `outbox` 行（`status='pending'`，`pushed_once=0`，`payload.time = floor(本地主腿 transaction_time / 1000)`，`clientSessionId` 生成 UUID 持久化，`payloadHash` 计算，`payload.pictureIds` 初值 `[]`；若带了本地图片先把图片拷入 App 私有目录并写 `offline_pictures_json`）。提交后立即重算/失效本地余额缓存，UI 立即可见本地预览图。

**3. daemon 回放与快照读回（D14/D27）——顺序写死如下**：
- **第一步：前置图片搬运阶段（仅当 outbox 外层信封含非空 `offlinePictures` 时执行，在交易 `INSERT in_flight` 认领之前完成）**：对 `offlinePictures` 中每项 `{key, sha256, ext, clientSessionId}` 按序处理——先查 `state.db.uploaded_picture_map` WHERE `staging_key = key`：命中则直接取 `server_picture_id`（可在快照核对仍存在且未删）不重复上传；未命中则从七牛 GET 下载该 `key` 到本地临时文件、计算并核对 `sha256` 与信封一致（不符按确定性错误标 `failed`），再 `POST /api/v1/transaction/pictures/upload.json`（Header `Authorization: Bearer <API Token>`、`X-Timezone-Offset`，`multipart/form-data` 文件字段名 `picture`、表单字段 `clientSessionId` = 该项 `clientSessionId`）→ 返回 HTTP 200 且 `success:true` 且含 `pictureId` → **立即在 `state.db` 写入 `uploaded_picture_map`（落盘提交后才处理下一张）**。图片上传若返回 4xx JSON 确定性错误（超限/格式不支持等）→ 整笔交易**不发起交易 POST**，直接写 `replay_ledger(status='failed')`（`error.code='picture_upload_rejected'`、message 带后端原因，row_ids 为空；已上传成功的前几张图对应暂存文件保留在七牛供重试复用）并 DELETE 桶内该 `outbox` 对象、发失败 ack；若图片上传超时/5xx/断连 → 写入 `in_flight`（`stage='picture_upload'`、`state='unknown'`、记录待核查 `staging_key` 与 `client_session_id` 上下文）并中止本轮后续回放，交 §9.2.1 人工核查（绝不自动重传图片）。全部图片取得 `server_picture_id` 后，取 `payload` 深拷贝并设置 `pictureIds` = 按 `offlinePictures` 顺序排列的 `server_picture_id` 列表（十进制字符串数组）作为**最终交易请求体 `finalPayload`**（无图片时 `finalPayload == payload`）。
- **第二步：认领并串行逐笔 POST**：对完成前置步骤后的队列按数值 `seq` 升序处理——逐项原子 `INSERT in_flight(stage='transaction', state='posting', known_server_id=NULL, payload_json=finalPayload, payload_hash=sha256(finalPayload), ...)` 认领（PK 冲突说明已有记录则跳过），随后对该项 POST `finalPayload`（Header 同 §9.2 带 `X-Timezone-Offset`，串行不并发）。后续 `in_flight.payload_json`/`payload_hash` 与 `replay_ledger.payload_hash` 均指 `finalPayload` 及其哈希（区别于 outbox 外层 `payloadHash` 为未填 `pictureIds` 的原始 `payload` 哈希）。每拿到 HTTP 200 成功响应，立即在 `state.db` 更新该 `in_flight` 行 `known_server_id = <响应主腿 id>` 并把 `{serverId}` 记入本轮内存成功列表，**此时尚不写 `replay_ledger`、不删 `in_flight`**（保证账本 `success` 行必带完整 `ack_body`）。
- **第三步：交易 4xx / `unknown` 分支**：交易返回 HTTP 4xx JSON `errorCode` → 立即在 `state.db` 单事务写 `replay_ledger(status='failed', ack_body=失败响应, confirmed=false, row_ids 为空)` 并删 `in_flight`，提交后 PUT 失败 ack 并 DELETE 桶内该 `outbox` 对象（不中止其他 seq；此时已上传但未关联的图片**保留** `uploaded_picture_map` 映射与七牛暂存对象，供 D23 重试新 `seq` 沿用原 `stagingKey` 直接复用；若用户最终选放弃，由 daemon 在 `confirm.ignoredSeqs` 处理时用账本中记录的已上传 `pictureId` 调后端 `remove_unused.json` 清理——该接口只删 `transaction_id=0` 的行，`services/transaction_pictures.go:246`，绝不误删已关联图——并删七牛暂存对象）。交易返回 `unknown`（5xx/非 JSON/超时/断连）→ `in_flight.state` 改 `'unknown'` 并**立即停止本轮后续所有新 POST**，转入 §9.2.1 人工核查。
- **第四步：整批 D14 快照读回与账本提交**：POST 循环结束（正常跑完或遇 `unknown` 中止）后，若内存成功列表非空，**统一做一次 Backup 快照读回**：按每个主腿 `serverId` 读取主腿 `transaction` 完整行、按主腿 `related_id` 读第二腿 `transaction` 完整行、主腿全部 `transaction_tag_index` 完整行、`transaction_notes` 完整行（若有）以及 **`transaction_picture_info WHERE transaction_id = <主腿serverId>` 完整行数组**，为每笔组装完整 `ack_body`（含 `serverTransaction`、`relatedServerTransaction`、`serverTagIndexes`、`serverNotes`、`serverPictureInfos` 与摘要 ID/时间字段）和 `row_ids`（含 `"transaction_picture_info"` 主键列表）；随后在 `state.db` 事务内写入各笔 `replay_ledger(status='success', ..., confirmed=false)` 并删除对应 `in_flight` → 提交后逐个 PUT `acks/` 对象 → 写 `device_state`（在 DELETE `outbox` 前）→ DELETE 对应桶内 `outbox` 对象，并 DELETE 该 seq 已成功入账对应的 `staging_pictures/...` 七牛暂存对象（图片已正式落入后端 storage）。若快照读回或写账本前崩溃，这些 `in_flight`（`known_server_id` 非空）重启后按 §9.2.1 自动快照读回补账本，绝不盲目重 POST。

**4. 手机应用 ack（单事务删插 re-key + 入口幂等，D13/D24）**：
- 入口幂等（在逐个 ack 处理的事务前/事务内首步判断）：
  - 按 `ack.seq` 查本地 `outbox`：若不存在该 `seq`（或 `ack.deviceId != sync_state.device_id`）→ 记告警跳过不崩；
  - 若本地 `outbox.status == 'acked'` 或 `'abandoned'`，或 `id_map` 已存在 `local_id → 同一 server_id` → **不执行 re-key**；仅在事务内把 `pending_confirm` 置 1（确保桶里仍残留的该 ack 会被再次 confirm 清掉）并直接返回成功，继续处理下一个 seq；
  - 若 ack 为失败（`status != success` / 带 `error`）：仅当本地 `outbox.status != 'abandoned'` 时，在事务内更新 `outbox.status='failed'`、`last_error=error.message`（附加 `errorCode` 供 UI 分支判断）、`pending_confirm=1`；**不改动本地 `X1` 临时交易行**；返回继续下一 seq。
- 成功 ack 的 re-key 单事务（本地 SQLite），先按本地是否存在临时行 `X1` 分两条分支（共用收尾，防重建路径旧 ack 覆盖新快照）：
  1. 公共校验：`ack.localId == outbox.local_id`（不符立即报错回滚该 ack 并告警，不动数据）；记 `Y1 = ack.serverId`、`Y2 = ack.relatedServerId`、`X1 = outbox.local_id`、`X2 = outbox.related_local_id`。
  2. **分支 A（本地 `transaction` 中存在临时行 `X1`——正常 re-key 路径）**：
     - 先删后插清目标（零 PK 冲突）：删除 `transaction_tag_index WHERE transaction_id IN (X1, X2, Y1, Y2)`（或 `tag_index_id` 命中 ack 集合的残留行）→ 删除 `transaction_notes WHERE transaction_id IN (X1, X2, Y1, Y2)` → 删除 `transaction_picture_info WHERE transaction_id IN (X1, X2, Y1, Y2)`（或 `picture_id` 命中 ack 集合的残留行）→ 删除 `transaction WHERE transaction_id IN (X1, X2, Y1, Y2)`；
     - 插入 `ack.serverTransaction`（主腿完整行）、`ack.relatedServerTransaction`（非 null 时）、`ack.serverTagIndexes` 全部完整行、`ack.serverNotes`（非 null 时完整行，`content` UTF-8 写入）、`ack.serverPictureInfos`（非空时完整行）；
     - 因跳过规则（B1 修复后）在 `X1` 未 ack 前服务端行不会落库，此处本地正常只有 `X1` 没有 `Y1`；若有极端残留也已在上一步清掉换 ack 行。紧随其后的补应用会把 deferred 中 `batch_seq` 最大的更新版本覆盖上来（不会回退，见 §7.3 第 6 点）。
  3. **分支 B（本地 `transaction` 中不存在临时行 `X1`——全新安装/重建恢复路径）**：本地 bootstrap/changes 可能已经包含比 ack 快照**更新**的 `Y1` 版本（服务端后续在线编辑已进快照），因此**绝不用 ack 旧行覆盖已存在的 `Y1`**：
     - 若本地不存在 `Y1`（回放发生在 bootstrap 之后）→ 直接插入 ack 的 `serverTransaction`（及非 null 的 `relatedServerTransaction`）；对应子表按主键补缺；
     - 若本地已存在 `Y1`（bootstrap 或此前 changes 已同步到更新或相同版本）→ **保留本地 `Y1`/`Y2` 行不动**，仅对本地尚不存在的 `tag_index_id` 做补缺插入（不覆盖已存在 `tag_index` 行）；
     - `notes` 同理：仅当本地不存在 `Y1` 的 `notes` 且 ack 带 `serverNotes` 时补缺插入，不覆盖已有 `notes`。
  4. 两分支共用收尾：写/更新 `id_map`（`local_id → server_id` 等映射与审计时间，服务端时间字段优先取本地最终落库的 `Y1` 行 `transaction_time`）→ 更新 `outbox`：`status='acked'`、`server_id`、`related_server_id`、`pending_confirm=1` → **不删除 `deferred_replay` 行**；若本 `outbox.offline_pictures_json` 非空且 `ack.serverPictureInfos` 非空，把本地暂存图片文件路径按顺序关联到服务端 `picture_id` 写入本地 `offline_picture_cache`（本地缓存预览，自己拍的图离线也能继续看；本地私有图片文件保留在 App 私有目录）；
  5. 提交后本地临时 Σ 缓存自动按新行重算（金额不变，数值连续性不变，余额不跳变）。
  - 分支 B 补充：本地 `X1` 不存在时，对 `ack.serverPictureInfos` 也按 `picture_id` 主键补缺插入（不覆盖本地已存在的更新行），收尾同样写 `id_map` 与 `outbox` `acked`/`pending_confirm=1`。

**5. 时间以服务端为准**：`transaction_time` 来自 ack 完整行/`transaction_time`（或 D14 快照值），转账第二腿 `transaction_time` 取 `relatedServerTransaction.transaction_time`（服务端写入恒为主腿 `+1`，`transactions.go:2832`，但仍从快照读回核对而非硬算）；本地不得用自己推算的序号/时间覆盖。

**6. 补应用与当轮 changes 合并（v11 精确过滤谓词，D11）**：
- 补应用候选集 = `deferred_replay` 中所有满足 **`!isPendingRef(r.replay_ref)`** 的行（统一谓词 `isPendingRef` 伪代码见 §8.3——普通 ref 检查本地 outbox 是否已 `acked`，`hold:` 挂起 ref 检查本地 outbox 是否仍处于 `pending`/`pushed`；即该 deferred 行对应的 re-key 或核查挂起已解除、但 deferred 行尚未落库清理的行。**条件②只用于决定“新批次行要不要跳过并更新 deferred”，不再决定补应用要不要处理**）；
- 本轮未跳过的批次行（每行自带其所属批次的 `batchSeq` 与 `batchKey`）与该补应用候选集按 `(table_name, record_id)` 合并到 map，**只保留 `batch_seq` 最大的一份**（若同 `batch_seq` 同记录出现，同批次内不会重复 PK，取其一即可）；
- **先在 SQLite 事务外**收集合并结果涉及的所有不同 `batch_key`，去重后逐个 GET 批次信封（同一 `batch_key` 只 GET 一次，从信封 `rows` 中取出对应 `(table, record_id)` 的 `data` 或 `op`）→ 任一所需批次 GET 失败或信封中缺该行 → **本轮 changes/补应用落库整体中止，不写库、不删 deferred、不推进 `last_batch_seq`/`last_changes_key`**（下轮游标未过会自动重拉/重试）；
- 全部数据在内存备齐后，开一个**短 SQLite 写事务**：按顺序统一 upsert 各表完整行（`data` 按 §7.1 编码规则转列绑定；正常 upsert 会覆盖 re-key 写入的行并补齐/刷新为更新版本）或执行 `op='delete'` 的硬删（`DELETE FROM <table> WHERE <pk列> = recordId`）→ **同事务删除本次已落库/已删除对应的 deferred 行** → 失效并重算本地 Σ 缓存一次 → 若有本轮已处理的新批次则把 `last_batch_seq` 推进到本轮处理的最大 `batchSeq`（`last_changes_key` 更新为该 `batchSeq` 对应 key；跳过的批次游标照常越过它们，因为未 re-key 的行指针完整保存在 deferred 中）→ 提交。

**7. 本地未上传草稿的改/删（D26，手机本地单事务，绝不直连后端）**：
- **允许条件（铁律）**：`outbox` 行满足 `status = 'pending' AND pushed_once = 0`（**从未发起过 PUT**——桶里、七牛与 daemon 中绝对不存在该 `seq` 的任何副本）。编辑目标若已 `pushed_once = 1`（PUSH 已发起过上传）、`pushed`/`failed`/`acked`/`abandoned` 或对应正数服务端 ID，一律拒绝本地直改。
- **PUSH 端配合（与上传竞态的唯一防点）**：手机 PUSH 选取 `status='pending'` 的行时，必须在本地写事务内**先把这些行 `pushed_once` 更新为 1 并提交落盘**，然后才发起网络 PUT；PUT 成功后本地事务置 `status='pushed'`，PUT 失败保持 `status='pending'` 下轮重推**同一个 `payload`**（因为 `pushed_once=1` 后草稿已锁定不可本地直改，`payload` 不再变，同 key 同 payload 重推幂等）。`pushed_once` 一旦置 1 永不回 0。
- **本地改草稿（`modifyTransaction` 命中上述允许条件，事务内复核）**：在一个本地写事务里重新 `SELECT` 复核 `status='pending' AND pushed_once=0`（不满足则回滚拒绝）→ 校验新参数（类型只允许收入/支出/转账，禁 `MODIFY_BALANCE`；账户/分类未删、金额/标签合法）→ 更新本地临时主腿行（`transaction_time` 若改时间则按 §7.5 重算本地时间、`account_id`/`related_account_id`/`amount`/`related_account_amount`/`category_id`/`hide_amount`/`timezone_utc_offset`/`comment` 等）与 `related_id` 对应临时第二腿行（转账↔非转账类型切换也支持：非转账改转账则同事务新建临时第二腿负数 ID 并更新 `related_local_id`；转账改非转账则删旧第二腿临时行并将 `related_local_id` 置 null——所有改动与 outbox 更新同事务）→ 重写本地临时 `tag_index`（先按 `transaction_id` 删旧临时行再按新标签分配负数 `tag_index_id` 插入）与 `notes`（UPSERT/删除）→ 更新**同一 `outbox` 行**（`seq` 与 `client_session_id` 不变！）的 `payload`（新参数，`time` 为 Unix 秒，`clientSessionId` 沿用原值，`pictureIds` 恒 `[]`）、`payload_hash`、`req_time_sec` 以及 `op`（`add_transaction`/`add_transfer`）与 `related_local_id`，若 `offline_pictures_json` 图片列表也被用户增删则同步更新该列（只删/加本地暂存文件，此时 `pushed_once=0` 保证七牛上也没有暂存图残留）→ 提交后重算本地 Σ。因为 `seq` 与 `clientSessionId` 都没变，后续只推一次出去，daemon 看到的是一份完整新增参数。
- **本地删草稿（`deleteTransaction` 命中上述允许条件，事务内复核）**：本地单事务内复核 `status='pending' AND pushed_once=0` → 直接**物理 DELETE** 本地临时主/次腿 `transaction` 行、`transaction_tag_index` 临时行、`transaction_notes` 行、对应 `id_map`（若有）以及 **`outbox` 行本身**（不标 `abandoned`、不发 `confirm`，因为 daemon 和桶从未见过它，留下任何记录反而多余；若追求审计可留内存日志但不入库）→ 删除本地暂存图片文件（若文件已不再被其他草稿引用）→ 重算本地 Σ。删除后 UI 列表与余额立即回落。
- **与 D23 `failed` 重试的衔接**：`failed` 行的“重试”仍按 D23 生成**新 `seq`、新 `clientSessionId`**（不复用旧 `seq`）并沿用原 `local_id` 与原暂存图 `stagingKey`（`uploaded_picture_map` 命中免重传已传图片）；新 `outbox` 行 `pushed_once` 初始为 0（故重试任务在首次 PUT 前同样可再改参数，只要 `pushed_once=0` 就尚未产生新的在途上传；注意原 `failed` 行对应的图片可能已在七牛暂存，本地删新草稿文件只删本地路径文件，已上传后端的图片交由 `ignoredSeqs`/`remove_unused` 清理规则处理），若本地暂存文件仍存在，`offline_pictures_json` 各项 `uploaded` 重置为 0（重推同 `key` 同字节到七牛幂等覆盖，sha256 不变）。

**幂等（D9 + D15，daemon 侧）**：daemon `state.db` 的 `replay_ledger` 主键 `(device_id, seq)` 只存确定结论（`status='success'` 含完整行 ID 集合/字段/`ack_body`/`confirmed=false`；`status='failed'` 含失败 `ack_body`/`confirmed=false`/空行集合）。回放前查账本：命中即跳过 POST；对 `confirmed=false` 的账本行，用每轮分页 LIST `acks/` 的结果判断 `acks/<dev>/<12位零填充seq>.json` 是否仍在，缺失则直接用账本 `ack_body` 重新 PUT；收到合法 `confirm`（`epoch` 匹配）后在 `state.db` 单事务把对应 seq `confirmed=true` → 删桶内对应 `acks` 对象 → 删该 `confirm` 对象（`ignoredSeqs` 还会删对应残留桶内 `outbox` 对象）。clientSessionId 仅作服务端短期辅助，不作幂等依据。

### 7.4 余额规则（v11 精确公式，D5）

- **本地账户余额 = Σ 全部未删除流水的有向贡献，且每行只计入它自己的 `account_id`**（与服务端 `transactions.go:145-155,240-250` 完全同构）：

  | DB `type` | 含义 | 对该行 `account_id` 账户 Σ 的贡献 |
  |---|---|---|
  | 1 (`MODIFY_BALANCE`) | 余额调整 | **`+ related_account_amount`**（差额列！不是 `amount` 目标余额） |
  | 2 (`INCOME`) | 收入 | `+ amount` |
  | 3 (`EXPENSE`) | 支出 | `- amount` |
  | 4 (`TRANSFER_OUT`) | 转账转出主腿 | `- amount` |
  | 5 (`TRANSFER_IN`) | 转账转入第二腿 | `+ amount`（`amount` 已是目的币种金额） |

  公式：`localBalance(accId) = Σ contribution(row)`（`row` 取本地 `transaction` 中 `account_id == accId AND deleted == 0` 的行，含本地未 ack 临时负数 ID 行）。**绝不**再往 `related_account_id` 重复记账、**绝不**对第二腿用 `related_account_amount`（那是源币种金额）。
- **前端拿不到 `balanceTime`/`balance_time`**（`src/models/account.ts:605,744-764`），P1 直接全量 Σ 或内存缓存失效重算（7000 笔 < 100ms），不做“基线+增量”。
- **存储与显示分离（D5）**：本地 `account.balance` 列只保存 changes 同步来的**服务端 `balance`**（不在本地写入重算值）；UI 展示与首页资产聚合读取 `localBalance(accId)`（仅统计 `account.deleted == 0` 的账户）。跨币种总资产汇总复用前端现有汇率/汇总逻辑，不把不同币种 `localBalance` 直接相加。
- **校准与单一口径**：每次拉完 changes 或本地重算后可对比 `localBalance(accId)` 与服务端 `account.balance`；不一致（历史漂移或尚未同步到的在途变更）时**手机仍恒显示本地重算 Σ，仅记录/展示告警提示人工核对（引导回网页版）**，不回切显示值、不改写流水。说明：若漂移仅因本地有未回放/未确认离线账造成，属正常在途差额，告警阈值/文案可提示“含待同步流水”而非故障，但对拍验收（待同步清零后）必须与 `account.balance` 一致（无历史漂移前提下）。

### 7.5 本地 `transaction_time` 生成与服务端槽位规则（v11 精确版）

服务端语义（`pkg/utils/datetimes.go:520-532`）：`transaction_time = 秒 × 1000 + 序号`，序号 0–999；`GetUnixTimeFromTransactionTime` 为整数除 1000。

- **本地序号规则**：手机离线创建交易本地 `transaction_time` 按 `秒×1000+序号` 生成，本地约定同秒序号 ≤ 998（转账第二腿 = 主腿 + 1 且不跨秒，序号递增计数用本地临时表/`MAX` 查询保证同秒唯一便于展示排序）。**本地序号不上传**，只是本地排序/展示约定；本地 `transaction` 无 `UNIQUE(uid, transaction_time)`，即使本地序号极端撞了也不会写库失败，但 UI 分页用 `(transaction_time DESC, transaction_id DESC)` 稳定次序。
- **本地序号与服务端落库位置无关**：`outbox.payload.time` **必须是 Unix 秒**（`floor(local_transaction_time / 1000)`）。服务端 `createNewTransactionModel` 用 `GetMinTransactionTimeFromUnixTime(req.Time)` 即 `req.Time × 1000`（`api/transactions.go:3517`），`CreateTransaction` 在 `:605` 再归一为 `秒×1000`；若误传毫秒级 `transaction_time`，服务端会再乘 1000（M1）。
- **服务端插入与同秒顺延精确行为**（`transactions.go:2787-2847`，槽位按**物理行**计算，`:2807` 查 `sameSecondLatest` **不过滤 `deleted`**，已软删行同样占槽——因为 UNIQUE 索引对软删行仍生效）：
  - 先尝试在 `s×1000`（序号 0）插入主腿；**若序号 0 空闲直接成功，不再顺延**（即使该秒 `+999` 已占也不影响序号 0 插入成功，服务端不会主动扫描空位填入）；
  - 插入失败（撞 UNIQUE 或其他错误，`createdRows<1`/err）时查该秒 `[s×1000, s×1000+999]` 最大 `transaction_time`（`sameSecondLatest`）：
    - **仅当 `sameSecondLatest == s×1000 + 998`（`maxTransactionTime - 1`）** 时返回 `ErrTooMuchTransactionInOneSecond`（HTTP 400，`pkg/errs/transaction.go:14`；`:2815-2816`）——典型顺序填满下普通交易最多占 `+0..+998` 共 **999 行**；
    - 否则主腿重试插入位置为 `sameSecondLatest + 1`（`:2819`）一次：典型顺序下主腿最高落 `+998`；若主腿落 `+998` 且是转账，第二腿 = `main + 1` = `+999`，`:2834` 比较 `GetUnixTimeFromTransactionTime`（同秒）不报错，第二腿插入成功则占满 1000 槽；
    - 若 `sameSecondLatest = +999`（例如前一笔转账第二腿已占 `+999`），`≠ +998` 不触发 2815 → 主腿重试位置为 `+1000`（**跳到下一秒序号 0**）；若下一秒序号 0 空闲则主腿落下一秒 `+0`、第二腿落下一秒 `+1`（同秒）；
    - **二次插入失败不重试第三次**：主腿在 `sameSecondLatest+1` 二次插入仍撞行（`:2822-2824`）→ 返回原始 DB 错误（`errs.Or` 包装为 HTTP 500 `ErrOperationFailed`）；**第二腿 `sess.Insert(relatedTransaction)`（`:2838`）本身也没有重试循环**，若主腿已插入但第二腿在目标位置撞行（`:2840-2845`）→ 返回错误并由 `DoTransaction` 整体回滚两腿（`database.go:59-62`），对客户端表现为 **HTTP 500** → 按 D20 进入 **`unknown`** 快照核查（不盲目重放），不当作 4xx 确定性失败；
    - `:2834-2836` 的“第二腿跨秒报 `ErrTooMuch`”分支在正常新建路径下**不可达**（主腿落点只可能是 `+0`、`sameSecondLatest+1`（`sameSecondLatest ≤ +997` → 主腿 ≤ `+998`）或下一秒 `+0`，主腿永不落在 `+999`）。
- `transaction_tag_index.transaction_time` = 主腿最终时间（`transactions.go:2855`），只挂在主腿 `transaction_id` 下。
- **最终 `transaction_time` 一律以 ack 完整行/快照读回的服务端值为准**，本地不得用自己推算的序号覆盖；`outbox.req_time_sec` 冗余存请求 Unix 秒供 `in_flight` 核查时间窗使用。

---

## 8. 同步协议（P1：双 append-only 日志）

### 8.1 存储桶与访问

- **桶由用户在七牛控制台自配（已拍板）**：新建**专用私有桶**（标准存储，与 Joplin 桶分开，桶内**只存同步数据与临时暂存图**）；存储区域选就近国内区域（如华南-广东 `cn-south-1`、华东-浙江 `cn-east-1`）；访问权限**私有读写**；保持 Referer 防盗链/IP 白名单默认不拦截。桶内前缀根为 `<协议根>/`（默认 `ebk-sync/v1/`）。
- **官方 S3 域名与 S3 空间名规则（已按七牛官方服务域名文档核实）**：
  - S3 endpoint 官方格式为点号形式 `https://s3.<region>.qiniucs.com`（`cn-east-1` → `https://s3.cn-east-1.qiniucs.com`、`cn-south-1` → `https://s3.cn-south-1.qiniucs.com`、`cn-north-1` → `https://s3.cn-north-1.qiniucs.com`、`cn-east-2` → `https://s3.cn-east-2.qiniucs.com`），S3 Region 参数填 Region ID（`cn-east-1` 等）；官方明确**不支持匿名访问、必须 AWS Signature**，且**同时支持 path-style（`https://s3.<region>.qiniucs.com/<S3空间名>/<key>`）与 virtual-host**——方案默认 **path-style**（spike 实测确认）；
  - **S3 空间名注意**：七牛官方说明“空间名称全局唯一时 S3 空间名 = 空间名称；**全局不唯一时系统会自动生成一个 S3 空间名**”——必须从桶的**空间概览**里读取实际 S3 空间名填入配置，不能盲信用户输入的空间名称。真实桶名/endpoint/region 只写本机私有配置，不写进公开 `plans/` 文档（§11.1）。
- **签名版本/条件写支持：spike 实测确认**（§16）。仓库现有 S3 实现用 aws-sdk-go-v2 SigV4（`pkg/storage/s3_storage.go`）可作参照；注意其启动会 HeadBucket/CreateBucket（`:60-98`），同步桶客户端**不要**复用这段初始化副作用逻辑（且最小权限子账号没有 CreateBucket 权限，启动时不得尝试建桶！）。
- 手机侧 S3 客户端只需 PUT/GET/LIST/DELETE；spike 确认 SigV4 可行后自研轻量 `s3.ts`（WebView fetch + 自实现 SigV4，或用成熟兼容库），否则按实测调整。
- **S3 LIST 强制全分页（D25，P1 正确性底线）**：两端所有 `LIST` 封装函数必须循环处理响应直到 `IsTruncated == false`，携带 `ContinuationToken`/`continuation-token` 拉取后续页并合并结果；支持 `start-after` 参数（用于手机 changes 增量 LIST）。**禁止**任何调用方直接拿单页 `Contents` 当全量结果使用。spike 同时实测七牛 S3 `list-type=2`（`continuation-token`）与传统 `marker` 兼容性，客户端封装对两者做好适配（标准 AWS SDK/兼容库自动处理时仍须验证分页参数透传）。
- **最小权限凭据（桶级隔离，已拍板）**：IAM 子用户（仅编程访问 AK/SK）+ 同步桶 **Bucket Policy** 授权（`Principal` 为该子用户 `iam::...` ID）：桶级 Action `s3:ListBucket`、`s3:GetBucketLocation` 绑定 Resource `arn:aws:s3:::<S3空间名>`，对象级 Action `s3:GetObject`、`s3:PutObject`、`s3:DeleteObject` 绑定 Resource `arn:aws:s3:::<S3空间名>/*`（官方规范要求 Bucket/Object 级 Action 与 Resource 分层写，避免 `Action does not apply` 报错）。密钥：手机存 Keystore（配置二维码导入）；daemon 存 `chmod 600` 配置文件（如 `~/.config/ebk-sync/credentials.env`）或 macOS Keychain（不入 git、不贴聊天、不写公开文档）。spike 必须验证这对子账号 AK/SK **跨桶访问被拒绝**。

### 8.2 对象布局、key 与信封编码（v11 统一规范）

```
ebk-sync/v1/
├─ manifest.json                      # {v:1, uid, epoch, schemaVersion, bootstrapKey, updatedAt}（epoch 正常恒为 1，仅人工灾备重建时 +1）
├─ outbox/<deviceId>/<12位零填充seq>.json  # 手机→daemon：待回放操作外层信封（见下）
├─ acks/<deviceId>/<12位零填充seq>.json    # daemon→手机：回放结果 + 完整服务端行（见下）
├─ confirm/<deviceId>/<13位毫秒ts>-<4位序号>.json  # 手机→daemon：已应用 ack 确认/放弃忽略通知（消费即删）
├─ device_state/<deviceId>.json       # daemon→手机：{deviceId, epoch, maxReplayedSeq, updatedAt}（固定 key 覆写）
├─ daemon_state.json                  # daemon 高水位：{epoch, lastIssuedBatchSeq, lastChangesKey, updatedAt}（固定 key 覆写）
├─ changes/<12位零填充batchSeq>-<13位毫秒ts>.json  # daemon→手机：快照 diff 批次（batchSeq 在前，字典序 == 数值序）
├─ snapshot/bootstrap-<13位毫秒ts>.json.gz   # 全量快照（gzip）；信封内嵌同轮快照游标与 epoch
└─ staging_pictures/<deviceId>/<图片uuid>.<ext>  # 手机→daemon：离线/在线暂存图片中转（成功后由 daemon 删除，不占长期存储）
```

**信封 `data` 编码规范（changes、bootstrap、ack 内嵌完整行统一遵守，防序列化漂移与精度丢失）**：
1. **键名**：行对象 `data` 的键一律用**服务端 SQLite/XORM snake_case 列名**（`transaction_id`、`tag_index_id`、`related_account_amount`、`transaction_time` 等），daemon 用显式列映射（与 `pkg/models` 一致，不用 map 随意拼驼峰）。
2. **值类型**：
   - 所有**语义为 ID 的列**（`uid`、`*_id`、`related_id`、`parent_account_id`、`default_account_id` 等 int64 ID 列）在 JSON 中一律为**十进制字符串**（防 JS >2^53 精度丢失）；手机写本地 SQLite INTEGER 列时以字符串绑定（SQLite affinity 转 64 位整数）；
   - 非 ID 的整数列（`amount`、`related_account_amount`、`transaction_time`、`*_unix_time` 等，均在安全整数范围内）用 JSON number（NULL 为 `null`）；
   - 布尔列（`deleted`、`hidden`、`scheduled_created` 等）用 JSON boolean（手机写 SQLite 时映射 1/0）；
   - 普通文本列用 JSON string（NULL 为 `null`）；
   - **两个 BLOB 特例（禁止 Go `[]byte` 默认 base64 编码）**：`transaction_notes.content` 与 `account.extend` 一律取数据库原始字节的 **UTF-8 字符串**放入 JSON string（`account.extend` 不做 `Marshal`/`Unmarshal` 重排键，直接原字节 `string(b)`，保证写回字节与哈希完全一致；为 NULL 时传 `null`）。手机写回本地 SQLite 时以 UTF-8 原样写入对应 BLOB/文本列，给前端 `notes` 字段时转 JS string。
3. **行哈希与 `recordId`**：daemon 计算行 diff 哈希时对上述规范化后的 `data` 做 **canonical JSON 序列化（键名字典序排序）后 SHA-256**；`hash_delta` 与 `snapshot_row_hash` 存的就是这同一个哈希，与 PUT 到 changes 的 `data` 严格同源，不产生“序列化不同但哈希口径不同”的假差异。
4. **行信封**：`{table, recordId, op, origin?, replayRef?, data?}`：
   - `op: "upsert"`（默认，可省略但建议显式写）：含完整 `data`（软删行也是 `op:"upsert"` 且 `data.deleted=true`，手机照常 upsert 到本地保留墓碑）；
   - `op: "delete"`：仅未来硬删墓碑用（P1 服务端全软删用不到），**不含或忽略 `data`**，手机执行物理 `DELETE`（绝不把空 `data` upsert 成空行）；
   - `origin`/`replayRef` 按 D19 打两类之一（也可都不带）：
      - **确知回放归属**：`origin:"replay"`，`replayRef:"<deviceId>:<seq>"`（对应 `replay_ledger` `success` 且 `confirmed=false` 的行集合，或 `in_flight.known_server_id` 非空请求的快照行集合），覆盖 `transaction` 主腿/第二腿、`transaction_tag_index`、`transaction_notes`、`transaction_picture_info`（PK 为 `picture_id`）行；
     - **归属未定的核查挂起**：`origin:"hold"`，`replayRef:"hold:<deviceId>:<seq>"`（对应 `in_flight` `state='unknown'` 且 `known_server_id` 为空时的快照候选行集合）；若某行已命中确知回放归属则优先用 `origin:"replay"`；
     - 其余行不带 `origin`/`replayRef`（`account` 等表永不打这两类标）。注意：`origin` 与 `replayRef` 只存在于 changes 批次信封包装层，**不写入本地 SQLite 镜像表列**。

**关键对象载荷字段**：
- **`outbox/<deviceId>/<12位seq>.json`**：
  `{ "v":1, "epoch":1, "deviceId":"...", "seq":123, "localId":"-1", "relatedLocalId":"-2" /*非转账为 null*/, "clientSessionId":"<uuid>", "createdAt":<unix秒>, "payloadHash":"<sha256>", "offlinePictures":[{ "key":"staging_pictures/<deviceId>/<uuid>.jpg", "sha256":"<hex>", "ext":"jpg", "clientSessionId":"<uuid>" }], "payload": { ...TransactionCreateRequest... } }`
  - `payload` 严格对齐 `TransactionCreateRequest`（`models/transaction.go:165-181`）：`type`（API 1–4，禁 1 `MODIFY_BALANCE`）、`categoryId`（字符串，转账也带分类，注意服务端要求非 MODIFY_BALANCE `categoryId != 0`）、`time`（**Unix 秒**）、`utcOffset`（分钟）、`sourceAccountId`、`destinationAccountId`（非转账 `"0"`）、`sourceAmount`、`destinationAmount`（非转账 0）、`hideAmount`、`tagIds`（字符串数组）、`pictureIds`（**恒 `[]`**——手机端不在 `payload` 里填暂存或假图片 ID）、`comment`、`notes`、`geoLocation`（可选）、`clientSessionId`（与外层一致）。`localId`/`relatedLocalId` 与 `offlinePictures` **不放进 `payload`**，只放外层信封（手机本地额外保留 `localPath`/`uploaded` 状态在本地 `offline_pictures_json` 列，桶内 `offlinePictures` 只含上述 4 个机器所需字段；无图片时 `offlinePictures` 省略或 `[]`）。
  - **`payloadHash` 与 `in_flight` 哈希区分**：桶内 outbox 外层 `payloadHash` = canonical `payload`（含 `pictureIds:[]` 的原始请求体）的 sha256；daemon 前置搬图后生成 `finalPayload`（填入服务端 `pictureIds`），`in_flight.payload_hash` 与 `replay_ledger.payload_hash` 存 `finalPayload` 的 sha256。
- **`acks/<deviceId>/<12位seq>.json`**（`ack_body` 与账本持久化的字节一致）：
  - 公共字段：`{ "v":1, "epoch":1, "deviceId", "seq", "status":"success"|"failed", "localId", "relatedLocalId", "serverId"?, "relatedServerId"?, "serverTransactionTime"?, "relatedServerTransactionTime"? }`（`deviceId/seq/localId/relatedLocalId` 由 daemon 从 outbox 外层信封读取回填；ID 与时间字段在 JSON 中除 `seq` 外统一用**十进制字符串**，`serverTransactionTime` 取完整行 `transaction_time` 而非 POST `time` 秒）。
  - `status=="success"` 时额外包含：
    - `serverTransaction`：主腿 `transaction` **完整行**（`data` 编码规范）；
    - `relatedServerTransaction`：第二腿 `transaction` **完整行**（非转账 `null`）；
    - `serverTagIndexes`：主腿下全部 `transaction_tag_index` **完整行数组**（每行 `data` 编码全字段，含 `tag_index_id, tag_id, transaction_id, transaction_time, created_unix_time, updated_unix_time` 等）；
    - `serverNotes`：`transaction_notes` **完整行**（无则 `null`，`content` 为 UTF-8 字符串）；
    - `serverPictureInfos`：主腿关联的 `transaction_picture_info` **完整行数组**（每项 `data` 编码全字段含 `picture_id, picture_extension, transaction_id, created_unix_time` 等；无图片为 `[]`）。
  - `status=="failed"` 时包含 `error: { "code":"before_balance_modification" | "picture_upload_rejected" | "server_rejected" | "confirmed_not_created" | ..., "errorCode":<int或null>, "message":"..." }`。
  - `relatedServerId` 取快照主腿行的 `related_id`，`serverTransactionTime` 取快照主腿 `transaction_time`（不要取响应 `time` 秒字段，会小 1000 倍，M1/B2）。
- **`confirm/<deviceId>/<13位ms ts>-<4位序号>.json`**：`{ "v":1, "epoch":1, "deviceId", "createdAt":<unix秒>, "ackedSeqs":[<int seq>,...], "ignoredSeqs":[<int seq>,...] }`（空数组可省略；只有至少一个数组非空时才 PUT 此对象）。
- **changes 批次信封**：`{ "v":1, "epoch":1, "batchSeq":<int>, "rows":[<行信封>,...] }`（P1 只在 `diff` 非空时生成批次，不发空批次；`batchSeq` 必须与 key 前缀 12 位数字数值相等，daemon 写 `pending_batch` 前自检）。
- **bootstrap 信封（gzip 压缩）**：`{ "v":1, "epoch":1, "batchSeq":<int>, "lastChangesKey":"<string或空>", "createdAt":<unix秒>, "tables": { "<table_name>": [ <完整行 data（编码规范同上）>, ... ] } }`（bootstrap 内行可不逐行包 `op`，统一视为 upsert 全量基线）。

### 8.3 完整同步流程与协议要点（v11 定稿口径）

```
【手机离线/在线新增（P1 恒本地写路径）】
  本地 SQLite 单事务：分配负数临时 ID（MIN-1）与本地 transaction_time → 写临时 transaction/tag_index/notes（有图片先拷本地私有目录记 offline_pictures_json）
  → max_issued_seq+1 写 sync_state 并作为 seq 插 outbox(status='pending', pushed_once=0, client_session_id, payload_hash, req_time_sec, payload)
  提交后本地 UI 立即显示本地 Σ 与本地图片预览（不含网络等待）；pushed_once=0 期间用户可本地改/删草稿（D26）

【手机 PUSH outbox】
  先 GET manifest.json（If-None-Match 可 304）：若 manifest.epoch != sync_state.epoch → 执行 §8.4.2 情形 C（epoch re-bootstrap）后本轮不再推
  1. 本地事务选取 status='pending' 的行（按数值 seq 升序，仅本机 device_id），同事务先置 pushed_once=1 落盘提交（此后草稿锁定不可本地直改）
  2. 逐行检查 offline_pictures_json：凡 uploaded=0 的暂存图，读取本地文件按声明 key PUT 到七牛 staging_pictures/...（同 key 同字节幂等覆盖）
     → 每张 PUT 成功后在本地事务把该项 uploaded 置 1（全部成功前绝不 PUT outbox，保证 daemon 见到 outbox 时暂存图已在桶内）；
     若暂存图 PUT 失败/无网 → 该行保持 status='pending' 跳过本轮（下轮继续先补图再推 outbox）
  3. 所有暂存图就绪后：PUT outbox/<deviceId>/<12位seq>.json（信封 epoch=sync_state.epoch、offlinePictures 来自已 uploaded 项、payloadHash 为当前锁定 payload 的 sha256）
     → HTTP 成功后本地事务置 status='pushed'
     （若 PUT 成功但本地置 pushed 前崩溃：本地仍 'pending'、pushed_once 已为 1 故 payload 未变，下轮重推同 key 同 seq 同 payload → daemon 账本/in_flight 拦截不重复回放，幂等安全）

【daemon 单轮主流程（全程持 flock，严格按以下顺序执行）】
  0. 启动/每轮入口先恢复 state.db 内部未决项（全程持 flock，确保无其他 daemon 进程存活）：
     - 自检互斥：凡 replay_ledger 已存在的 (device_id, seq)，若异常残留在 in_flight 则直接删除该 in_flight（账本优先）
     - 遗留 in_flight(state='posting')（上次进程遗留）：若 known_server_id 非空（说明之前已收到 HTTP 200，服务端必已建账）→
       直接按 known_server_id 做一次 D14 快照读回，在 state.db 单事务写 success 账本 + 删 in_flight（自动闭环无需人工，发 ack 在步骤 3/5 统一做）；
       若 known_server_id 为空（POST 响应未拿到）→ 改 state='unknown' 交步骤 1 只读快照查证
     - state.db.pending_batch 非空 → 用其保存的固定 object_key 与固定 envelope_bytes 重新 PUT changes →
       PUT 成功后在 state.db 单事务应用 hash_delta 到 snapshot_row_hash、更新 last_published_batch_seq/last_changes_key、删除 pending_batch
       （若 PUT 失败则跳过后续 changes 发布步骤，本轮仍可做只读快照/回放结束收尾，但绝不发新 diff 批次）
  1. 处理 in_flight 中 state='unknown' 且 known_server_id 为空的记录（§9.2.1 / D22）：只做 Backup 快照只读查证更新候选缓存（含 hold 打标数据源），
     供人工确认；未收到人工指令前绝不自动 POST（known_server_id 非空的已在步骤 0 自动闭环或本轮内已转入账本）
  2. 先分页 LIST confirm/（整个前缀全分页；因消费即删平时对象极少）→ 逐个 GET confirm 对象读取信封：核对信封 epoch == 当前 manifest.epoch
     且外层目录 deviceId == 信封 deviceId（epoch 不符的旧纪元 confirm 直接 DELETE 清理、不触碰当前账本；deviceId 不符的记告警跳过不处理，防跨设备误确认）→ 对每个校验通过的 confirm 对象：
     a. 在 state.db 单事务内：将 ackedSeqs ∪ ignoredSeqs 中 device_id == 信封 deviceId 且账本已存在的行 confirmed=true
        （账本不存在的 seq 忽略不报错，幂等；绝不动其他 device_id 的行）→ 提交
     b. DELETE 对应 acks/<信封deviceId>/<12位seq>.json（幂等）
     c. 对 ignoredSeqs 额外 DELETE outbox/<信封deviceId>/<12位seq>.json（清理残留未回放 outbox）→ 若账本存在该行且记录了“已上传但未关联”的图片 ID，逐个调后端
        POST /transaction/pictures/remove_unused.json 清理（只删 transaction_id=0 的安全范围）并 DELETE 对应 staging_pictures/... 暂存对象 → DELETE 该 confirm 对象
  3. 回放 outbox（当前 epoch）：分页 LIST outbox/（全分页）→ 只保留能解析出 deviceId 与 12 位数字 seq 的 .json 对象 key（其余忽略告警）→
     按 (deviceId, 数值 seq) 升序排列 → 对全列表先做一次 state.db 预过滤，得出本轮“待回放候选队列”：
       - replay_ledger 已有该 (deviceId, seq) → 不入回放队列；顺手 DELETE 桶内残留 outbox 对象（ack 存在性由步骤 5 D15 统一保证）
       - in_flight 已有该 (deviceId, seq)（unknown/posting）→ 不入回放队列；若 state='unknown' 顺手 DELETE 桶内 outbox 防堆积（参数已在 in_flight）
       - 都未命中 → GET outbox 对象校验外层 epoch == 当前 epoch（不等则跳过并告警，不跨纪元回放）且 seq/deviceId 与 key 一致 → 加入本轮待回放候选队列
     然后按队列顺序执行 §7.3 第 3 点的批次回放流程：先对含 offlinePictures 的项执行前置图片搬运（uploaded_picture_map 幂等 + 写 finalPayload，
     图片阶段 unknown 写 in_flight(stage='picture_upload') 并中止本轮后续回放）→ 再对就绪项原子 INSERT in_flight(stage='transaction', state='posting') 认领
     （PK 冲突跳过该项）→ 保序串行逐笔 POST finalPayload（遇 unknown 立即中止后续新 POST）→ 本轮内存成功列表统一一次 D14 快照读回（含 picture_info）→
     state.db 单事务写账本删 in_flight → PUT acks → 写 device_state → DELETE 对应桶内 outbox 与已入账的 staging_pictures 暂存对象
  4. 生成并发布 changes（D8/D19/D21）：
     - 若 state.db.pending_batch 仍非空（步骤 0 的 PUT 未成功）→ 跳过本步（不累积新批次，下轮先重发旧 pending_batch）
     - Backup 快照 S_now → diff(snapshot_row_hash, S_now)（按各表 PK 列与规范化行哈希比较；新增/哈希变 → upsert，行消失 → op:'delete'）
     - diff 为空 → 不发新批次、不推进指纹；直接进入步骤 5
     - diff 非空 → 按 D19 生成打标映射（确知回放行集合打 origin:'replay' + replayRef '<dev>:<seq>'；
       unknown 且 known_server_id 为空的候选行集合打 origin:'hold' + replayRef 'hold:<dev>:<seq>'；前者优先）→
       state.db 单事务：分配 batchSeq = last_issued_batch_seq + 1、生成 key changes/<12位batchSeq>-<13位ms ts>.json、序列化 envelope_bytes、
       计算 hash_delta，写入 pending_batch(batchSeq, object_key, envelope_bytes, hash_delta_json) 并更新 last_issued_batch_seq → 提交 →
       PUT object_key（内容为固定 envelope_bytes）→ PUT 成功后在 state.db 单事务：应用 hash_delta 到 snapshot_row_hash、
       更新 last_published_batch_seq = batchSeq 与 last_changes_key = object_key、删除 pending_batch → 提交；
       同时更新桶内固定 daemon_state.json（lastIssuedBatchSeq = 当前 state.db last_issued_batch_seq，可在 PUT changes 前一并写，超前允许）
  5. D15 ack 补发（账本驱动）：分页 LIST acks/（全前缀或按设备前缀汇总）→ 对 replay_ledger 中所有 confirmed=false 的行，
     若其 acks/<dev>/<12位seq>.json 不在本轮 LIST 完整集合中 → 用账本持久化的 ack_body 重新 PUT（成功/失败 ack 均按此恢复桶内可见性）

【手机 PULL acks（每个同步周期必须先于 PULL changes）】
  前提 epoch 已核对一致。LIST acks/<本机 deviceId>/（全分页）→ 解析 key 得数值 seq 按数值升序排列 → 逐个 GET ack：
    - 信封 epoch 不等于 sync_state.epoch → 跳过并告警（旧纪元 ack 不应用到新纪元状态）
    - 按 §7.3 第 4 点“入口幂等 + 单事务删插 re-key（或 failed 状态更新）+ pending_confirm=1（不删 deferred）”处理
    - 单个 ack 失败（如校验异常）只回滚该条本地事务并记日志，不阻塞后续 seq 处理

【手机 PULL changes + deferred 合并补应用（必须在当轮 acks 应用完成之后）】
  1. 分页 LIST changes/：当 sync_state.last_changes_key 非空时带 start-after = last_changes_key；为空字符串/null 时省略 start-after 从首批开始分页读完 →
     从 key 解析 12 位 batchSeq，筛选 batchSeq > sync_state.last_batch_seq，按数值 batchSeq 升序排序得到候选新批次 key 列表（批次不可变，key 含唯一 batchSeq）
  2. 逐个 GET 候选批次信封（只保留信封 epoch == sync_state.epoch 的批次；若遇旧 epoch 批次直接忽略其行，游标也不采用其 key——同 epoch 正常递增时不会遇到）：
     按 batchSeq 升序遍历有效批次行信封，同时记下每行 (table, recordId) 所属有效批次的 batchSeq/batchKey：
     满足任一条件即“跳过”——不放入本轮直接落库集，并 UPSERT deferred_replay 单行：
       ① (row.origin == 'replay' || row.origin == 'hold') 且 isPendingRef(row.replayRef) 为 true
       ② (row.table, row.recordId) 已在 deferred_replay 且 isPendingRef(当前 deferred 行的 replay_ref) 为 true
     写入/更新 deferred_replay 规则：
       - 新插入（只可能由条件①产生）：{table_name, record_id, batch_key=当前批次 key, batch_seq=当前批次 batchSeq, replay_ref=row.replayRef, created_at}
       - 已存在行：仅更新 batch_key = 当前批次 key、batch_seq = 当前批次 batchSeq；replay_ref 保持原 deferred 行的 replay_ref 不变
         （条件①的 replayRef 对同一 deferred 来源恒定；条件②命中的后续无标记编辑或不同来源标记行都沿用原关联 ref 来判定释放时机——
           补充说明：若 deferred 原为 hold: 挂起 ref，后续确认绑定 re-key 后本地 outbox 变 acked，hold: 的 isPendingRef 同样变 false 释放，语义一致）
     其余未跳过的行放入本轮“未跳行集合”（携带该行的 batchSeq 与 batchKey；op='delete' 同样参与按 batch_seq 合并）
  3. 计算补应用集 = deferred_replay 中全部满足 !isPendingRef(r.replay_ref) 的行（遍历 SQL 查出后在内存按谓词过滤或逐行判断；
     注意：这里检查的是 deferred 行自己的 replay_ref 当前是否还 pending，不是条件②）
  4. 将“本轮未跳行集合”与“补应用集”合并：按 (table_name, record_id) 为键，仅保留 batch_seq 最大的一份
     （batch_key 取胜出行所属批次的 key；若补应用集胜出的行指向旧批次 N 而本轮新批次也有该行且 batch_seq 更大，则新批次胜出，绝不回退）
  5. 事务外取数：对合并结果按 batch_key 去重分组，GET 每个需要的批次信封（包括上面第 2 步已 GET 过的新批次可直接复用缓存，旧 deferred 批次才额外 GET），
     按 (table, recordId) 从对应信封 rows 中取出完整行对象（含 op 与 data）。若任一所需批次 GET 失败或在信封里找不到该 recordId：
       → 本轮 changes 落库整体放弃，不开写事务、不删 deferred、不推进 last_batch_seq/last_changes_key（下轮自动重试）
  6. 单个短 SQLite 写事务统一落库：
     - 对每个待应用项：op=='upsert' → 按主键 UPSERT 完整行到对应镜像表；op=='delete' → 按主键物理 DELETE
     - 同事务删除本次已成功应用的项所对应的 deferred_replay 行（DELETE FROM deferred_replay WHERE (table_name, record_id) IN 本次落库键集合；
       另外兜底：凡是本轮以“未跳行”身份直接 upsert 的 (table_name, record_id)，若 deferred 里还有它的旧行也一并同事务删除）
     - 失效并重算本地 Σ 缓存一次
     - 若本轮处理了有效新批次：推进 last_batch_seq = 本轮处理的有效批次（epoch == sync_state.epoch）中的最大 batchSeq，last_changes_key = 该最大 batchSeq 批次的完整 key（若本轮无有效新批次只做了补应用，游标保持不变）
     → 提交

【手机 PUSH confirm（在当轮 acks 应用之后执行，可与 changes 同周期末尾或 acks 后立即做）】
  查询本地 outbox WHERE pending_confirm = 1：
    - 若为空 → 不 PUT 任何 confirm 对象（无空确认）
    - 非空 → ackedSeqs = 其中 status IN ('acked', 'failed') 的行的 seq 列表；ignoredSeqs = 其中 status == 'abandoned' 的行的 seq 列表
      （'failed' 行放入 ackedSeqs 表示“失败 ack 也已在本地落库、桶内失败 ack 对象可清理”，daemon 对账本存在行置 confirmed=true 并删 acks，不改变本地 status）
    → PUT confirm/<deviceId>/<13位ms ts>-<4位随机/自增>.json（含 epoch）→ PUT HTTP 成功后开本地单事务：
      仅对本次上报且当前 status 仍与上报时一致的 outbox 行清 pending_confirm = 0
      （若在上报后又变为新状态则保留 1 下轮再确认，安全）
```

**协议要点（与上面流程块同效力，消除歧义）**：

- **统一谓词 `isPendingRef(ref)`（写死，D11——跳过条件①、条件②、补应用过滤三处共用这一个函数）**：
  ```text
  输入 ref（非空字符串；deferred.replay_ref 与信封 replayRef 都走此函数）
  若 ref 以 "hold:" 开头：
    body = 去掉前 5 个字符后的子串
    按最后一个 ':' 分割 body 得到 (refDev, seqStr)；分割失败/refDev 为空/seqStr 非正整数 → 记告警并返回 false
    若 refDev != sync_state.device_id → 返回 false
    查本地 outbox WHERE seq = 十进制整数(seqStr)：
      查到行 → 返回 (row.status == 'pending' || row.status == 'pushed')  // 只有仍在推送/核查未决中才挂起；acked（已绑定 re-key）或 failed（已退回失败）立即释放
      查不到 → 返回 false
  否则（普通回放 ref，格式 "<deviceId>:<seq>"，deviceId 不含 ':'）：
    按最后一个 ':' 分割 ref 得到 (refDev, seqStr)；无 ':'、refDev 为空或 seqStr 非正整数 → 记告警并返回 false
    若 refDev != sync_state.device_id → 返回 false
    查本地 outbox WHERE seq = 十进制整数(seqStr)：
      查到行 → 返回 (row.status != 'acked')   // 真回放行：未 re-key 完成前保持跳过；re-key 与置 acked 同事务完成
      查不到 → 返回 false
  ```
  说明：真 `origin:"replay"` 行只属于服务端已成功落库的 seq（账本 `success` 或 `in_flight.known_server_id` 已拿到 HTTP 200 的 ID），这类 seq 在手机上只会收到 success ack（不会先变 `failed`），故 `status != 'acked'` 精确等价于“尚未 re-key”；`hold:` 只挂在归属未定候选上，一旦核查结论出来（无论绑定成功 ack 还是退回失败 ack）都立即释放。
- **顺序（D17/V7-3）**：`outbox` 由 daemon 按 `(deviceId, 数值seq)` 升序回放；手机 `acks` 按数值 `seq` 升序应用；`changes` 按 `batchSeq` 数值升序处理；deferred 合并“最新”与版本比较一律用 **`batchSeq` 数值**，绝不比较 key 字符串大小（changes key 虽然 `<12位batchSeq>` 在前字典序已等于数值序，仍统一用 `batchSeq` 字段/解析数值做判断）。
- **S3 LIST 全分页（D25）**：两端所有 LIST 必须读到 `IsTruncated == false`（含 `outbox/`、`acks/`、`changes/`、`confirm/`）。手机 changes 增量 LIST 带 `start-after = last_changes_key`，因 changes key 以 12 位零填充 `batchSeq` 开头且 `batchSeq` 严格递增不复用（含 `pending_batch` 重发同 key），新批次 key 字典序恒大于旧 `last_changes_key`，与 NTP 时钟回拨无关（`<13位ts>` 仅作尾部可读后缀，不影响排序与 `start-after` 正确性）。
- **重试与人工处理路径（D23/D20/D22）**：
  - 手机 `PUSH` 只推 `status='pending'` 的行（先 `pushed_once=1` 再按上面流程先传暂存图、后推 outbox；`pushed`/`failed`/`acked`/`abandoned` 均不由 PUSH 重传）。**P1 写死不提供自动或一键重推 `pushed` 的按钮**：`pushed` 超过阈值时间（如 30 分钟仍未 ack）时在 UI 提示用户到同步页/daemon 核查状态（含 `unknown` 人工核查），杜绝绕过账本重推 `pushed` 或修改在途 `pushed` payload；对 `pushed_once=1` 但 `status='pending'` 的行（PUT 失败留下）重推的是锁定未变的原 `payload`，天然幂等。
  - 确定性 `failed`（仅 4xx JSON 拒绝或 `unknown` 经人工确认未入账后退回 `failed`）：手机本地标 `failed`，App 展示错误码与原因文案（`ErrTooMuch`、`before_balance_modification`、分类/账户已删、`TransactionEditScope` 时间范围限制、token 配置错误等），提供“改时间/参数重试”（D23 新 `seq` 沿用 `local_id`）或“放弃”（D23 删临时行）。`before_balance_modification` 提供一键建议时间 `max(原时间秒, floor(最晚MODIFY_BALANCE.transaction_time/1000)+1)` 供用户确认，不自动改。
  - `unknown`：手机本地 `outbox` 保持 `pushed`（UI 显示“同步核查中，请勿重复记账”），由 daemon 同步状态页（P1 简版网页/CLI 状态输出 + 手机同步页提示）展示 `in_flight` 候选供用户确认（§9.2.1）；`unknown` 状态不允许在手机上直接重试或放弃。人工在 daemon 侧确认“已入账”后正常发 success ack 让手机 re-key；人工确认“未入账并退回手机失败”后 daemon 写 `failed` 账本并发 `code='confirmed_not_created'` 的失败 ack，手机收到后把该 `pushed` 行转为 `failed`（仍不删 `X1`，走 D23 重试/放弃）。
- **打标与 `state.db` 状态联动（D19）**：`origin:"replay"` 严格只打给确知属于某次成功回放的行（`replay_ledger` `status='success'` 且 `confirmed=false` 的 `row_ids` ∪ `in_flight.known_server_id` 非空行在快照中的对应行集合）；`origin:"hold"` 只打给 `state='unknown'` 且 `known_server_id` 为空的未决请求经快照查证的候选行集合（`replayRef` 用 `hold:` 前缀与真回放区分）。打标在生成 `pending_batch` 时一次写入 `envelope_bytes`，崩溃重发 PUT 同一字节不丢标；新批次则按当前最新 `state.db` 状态计算（候选核查解除后旧 `hold` 批次已在手机跳过由 deferred 的 `isPendingRef` 释放机制兜住，新批次不再打 `hold` 正常下发）。`account` 等其他镜像表行不打这两类标，正常参与合并 upsert（`account.balance` 是服务端对照列，覆盖它不影响本地恒显 Σ 的 D5 口径）。
- **P1 `changes/` 保留与 deferred 依赖**：P1 `changes/` 对象全保留不删除（保证 deferred `batch_key` 指向的旧批次永远可 GET）。P2 做 compaction 前必须先保证所有在线设备已确认推进（或 compaction 生成物化快照并把最低可用 `batchSeq` 写入 `manifest.json`，设备落后则走快照重建而非逐批 GET 已删批次），届时再改保留策略。

### 8.4 首次引导、灾难恢复与 `epoch` 重建（v11 重写）

#### 8.4.1 同源 bootstrap 导出与手机首启（D16）

- **`manifest.json` 初始化**：daemon 首次运行时若桶内无 `manifest.json`，写入 `{v:1, uid:<本账号uid字符串>, epoch:1, schemaVersion:1, bootstrapKey:"", updatedAt:<unix秒>}`（固定 key 覆写，之后仅 `bootstrapKey` 更新或人工灾备改 `epoch` 时写）。桶内已有 `manifest` 时**沿用其 `epoch` 绝不重置为 1**。
- **daemon 导出同源 bootstrap 的固定顺序（全程持 `flock`）**：
  1. 先确保 `state.db.pending_batch` 已清空（有遗留则按 §8.3 步骤 0 用原 key 原字节 PUT 并提交 `snapshot_row_hash` 与游标后才继续）；
  2. 新做一份 Backup 快照 `S_boot` → 对 `S_boot` 执行一次标准 diff 发布（与 §8.3 步骤 4 完全相同：若 `diff(snapshot_row_hash, S_boot)` 非空 → 分配新 `batchSeq = k` 落 `pending_batch` → PUT changes(k) 成功 → 同事务应用 `hash_delta` 到 `snapshot_row_hash`、更新 `last_published_batch_seq = k` 与 `last_changes_key`、删 `pending_batch`；若 diff 为空 → `S_boot` 与 `snapshot_row_hash` 本就一致，不生成新批次，`last_published_batch_seq` 与 `last_changes_key` 保持上一已发布值）；
  3. **用内存中这同一份 `S_boot`（严禁再调一次 Backup 另取状态）**序列化为 bootstrap 信封并 gzip：`batchSeq = 当前 last_published_batch_seq`、`lastChangesKey = 当前 last_changes_key`、`epoch = manifest.epoch`、`tables = S_boot` → `PUT snapshot/bootstrap-<13位ms ts>.json.gz` 成功 → 更新 `manifest.json` 的 `bootstrapKey` 为该 key 并 PUT `manifest.json`（`epoch` 不变）；
  4. bootstrap PUT 失败不改变任何 `state.db` 指纹（指纹在第 2 步已正确推进到 `S_boot`，与桶内已发出的 changes 批次仍保持一致），下轮重新走本流程导出即可，幂等安全。
  - 不变式证明：`S_boot` 的字面内容 == 游标 `batchSeq` 所对应已发布快照状态（第 2 步刚把 `snapshot_row_hash` 推进到 `S_boot`，游标即 `last_published_batch_seq`）。因此：新手机导入 `S_boot`、游标置 `batchSeq` 后拉 `batchSeq' > batchSeq` 的新批次正好衔接；旧手机游标 `< batchSeq` 会正常拉到中间已发布批次（含第 2 步刚发的批次 k）幂等 upsert 到 `S_boot`，两类设备都收敛。
- **手机首次引导建库**：
  1. 扫 daemon 生成的配置二维码（桶名/区域 endpoint/AK/SK/初始 `deviceId`/`uid`；避免手敲和聊天记录泄露）→ 本地生成并持久化本机 `device_id`（二维码给 `deviceId` 则用它，首台手机固定即可；要求不含 `:`）；
  2. GET `manifest.json` → 校验协议版本 `v`/`schemaVersion` 与 `uid` → 按 `bootstrapKey` GET bootstrap `.json.gz` 解压；
  3. 单事务写入本地 10 张镜像表（`data` 编码按 §8.2 解码，ID 字符串绑定 SQLite INTEGER）并重建 `sync_state`：`device_id` = 本机 deviceId、`epoch` = **信封 `epoch`**、`last_changes_key` = **信封 `lastChangesKey`**、`last_batch_seq` = **信封 `batchSeq`**（两者只从快照信封读取，绝不取当前 LIST 最新 key，M3）、`bootstrap_done=1`；
  4. 初始化 `max_issued_seq`：纯新设备为 0；属于换机/重建恢复则按 §8.4.2 规则抬升。完成后才对外提供本地读写（`dbReady` resolve）。

#### 8.4.2 手机端灾难恢复（区分整库恢复、全新安装与 `epoch` 重置）

**通用高水位恢复（任何保留 `device_id` 的恢复路径都要做）**：
- 先 GET 固定 key `device_state/<deviceId>.json`（**404 按 `maxReplayedSeq = 0` 处理**，不中断）；
- 分页 LIST `outbox/<deviceId>/`（防未清理 outbox 的最大 `seq`）；
- 若本地可读/有导出，取本地 `sync_state.max_issued_seq` 与导回 outbox 最大 `seq`；
- 将 `sync_state.max_issued_seq` 初始化为 **`max(本地保留 max_issued_seq, device_state.maxReplayedSeq, 桶内或导回 outbox 的最大 seq) + 安全余量 100`**，此后新记账用 `max_issued_seq + 1` 同事务分配，**绝不复用任何历史 `seq`**（桶里删过的 outbox 历史 seq 一定 ≤ `device_state.maxReplayedSeq`，因 D18 先写 `device_state` 再删 `outbox`）。

**情形 A：本地 SQLite 整库文件级备份恢复（本地临时行仍在）**：
- 直接整库恢复本地 SQLite 文件（临时 `transaction` 行及 `related_id` 互指、临时 `tag_index`、`notes`、`outbox`、`id_map`、`sync_state`、`deferred_replay` 全部随库回来）→ 不手工清 `deferred`；
- 先核对桶内 `manifest.epoch`：等于本地 `epoch` → 执行通用高水位恢复抬升 `max_issued_seq` → 正常 PULL acks / PULL changes 收敛（本地临时 `X1` 在，收到 ack 走 §7.3 re-key **分支 A**；`pending` 且 `pushed_once=0` 的草稿在恢复后仍是可本地改删的草稿）。
- **整库备份早于 ack、恢复时 ack 已被确认清理的孤儿临时行兜底核对**：若某 `outbox.status='pushed'` 的行恢复后超过一轮同步仍未收到 ack，且桶内 `outbox/<dev>/<seq>.json` 与 `acks/<dev>/<seq>.json` 均已不存在（说明 ack 可能在备份后被确认并清理，或推送未到达），App 同步页给出人工核对提示：用户可在“云端已同步账目”中点选对应交易执行“关联已有服务端记录”（本地单事务按分支 A 清理临时行、以选定 serverId 写入 `id_map` 与 `outbox.status='acked'`），或在网页版确认未入账后走人工清理；P1 不自动按字段猜绑。
- 若恢复时 `manifest.epoch` 与本地不等 → 按情形 C 处理。

**情形 B：全新安装（本地完全丢失，只能从 bootstrap + 桶内对象重建，`manifest.epoch` 未变）**：
- 先按 §8.4.1 第 2–4 步拉 bootstrap 建库（沿用原 `device_id` 以恢复原 seq 连续性）并执行通用高水位恢复 `max_issued_seq`；`epoch`、`last_changes_key`、`last_batch_seq` 从 bootstrap 信封读取；
- **重建本地 `outbox` 中未确认的远端任务**：分页 LIST `outbox/<本机 deviceId>/`（全分页），对每个桶内仍存在的 outbox 对象 GET 读取外层信封（含 `epoch`、`seq`、`localId`、`relatedLocalId`、`clientSessionId`、`payload`）→ 在本地 `outbox` 表按原 `seq` 原样插入（`local_id`、`related_local_id`、`client_session_id`、`payload`、`payload_hash`、`req_time_sec` 均取对象原值，`status='pushed'`、`pending_confirm=0`；若本地已有同 `seq` 行跳过不覆盖）→ **不在本地 `transaction` 镜像表伪造 `X1` 临时行**（由 PUSH 是否重推：桶内对象已存在，`status='pushed'` 且 `pushed_once` 恢复为 1 不会重推；daemon 若尚未处理桶内该 outbox 自然会 LIST 到并回放，若 daemon 已回放且已写账本只是还没 PUT ack，D15 会从账本补发 ack——两种路径手机都会收到 ack）。恢复行的 `offline_pictures_json` 从对象 `offlinePictures` 重建基础字段（`localPath` 为空表示本地无文件，不再本地改删，预览走服务端图/占位）；
  - 若用户本地另有未导出的 `pending` 草稿（从未推上桶，桶里也没有）：全新安装无法找回纯内存未落盘数据，但**本地文件备份里有**的场景应走情形 A 整库恢复；若有导出的 `outbox` 行，可一并导回（保留原 `device_id` 与原 `seq`，若该 `seq` 小于当前 `max_issued_seq` 也没关系——它是显式 `seq` 的已有行而非新分配，桶内 key 不冲突，daemon 按 `(deviceId, seq)` 处理；`status` 按导出原值非终态置 `'pending'` 推一次后转 `'pushed'`）。重申：**导回的是 outbox 任务行，不改已抬高的 `max_issued_seq` 下限**（新任务仍从抬高后的 `max_issued_seq+1` 分配）。
- **UI 展示与 ack 落库**：对上述“本地 `outbox` 有任务但本地 `transaction` 无 `local_id` 临时行”的条目，在 App 同步状态页单独显示为“从云端恢复的待同步任务”（金额/账户/时间从 `payload` 展示，**不计入本地已镜像流水 Σ**，避免与已回放进快照的交易重复算钱）；对应 ack 到达时走 §7.3 re-key **分支 B**：本地有 `Y1` 不覆盖、无 `Y1` 插入 ack 完整行，完成后置 `outbox='acked'` 并正常计入 Σ。若该任务最终在 daemon 回放失败收到 `failed` ack：本地无 `X1` 临时行可留，直接把该 `outbox` 标 `'failed'` 展示错误，用户放弃时只清 `outbox` 状态为 `'abandoned'`（D23 删临时行语句影响 0 行，安全）并 `pending_confirm=1` 通知 daemon；用户重试时按 D23 新 `seq` 重试——此时若 payload 在本地 `transaction` 无对应临时行，重试新 outbox 行继续沿用“无本地临时行的待同步任务”展示方式直到 ack 落库（逻辑天然兼容，无需特殊分支）。

**情形 C：`manifest.epoch` 变化触发的手机 re-bootstrap（唯一由 daemon `state.db` 人工灾备触发，见 §8.4.3）**：
1. 手机每轮同步首步 GET `manifest.json` 发现 `manifest.epoch != sync_state.epoch` → 立即**暂停 outbox PUSH**（当前正在推送的已提交本地事务不影响，但后续不再推旧纪元任务）；
2. 本地单事务把 `outbox` 中所有 `status IN ('pending', 'pushed')` 的行（本地未终态任务）标记为 `status='abandoned'`、`pending_confirm=0`、`last_error='epoch_reset_quarantine'`（**不删其 `payload`/`local_id`**，专供 UI 人工核对列表查询，且绝不作为 `pending` 重推、不通过 `confirm` 上报）；
3. 按 `manifest.bootstrapKey` GET 新纪元 bootstrap → 本地单事务**清空 10 张镜像表并用新 bootstrap 重建**，更新 `sync_state`：`epoch` = 新信封 `epoch`、`last_changes_key`/`last_batch_seq` = 新信封游标、`bootstrap_done=1`；`max_issued_seq` 取 `max(本地当前 max_issued_seq, 新 bootstrap 对应 device_state 恢复值) + 100`（保证大于所有被隔离旧任务的 seq）；`deferred_replay` 与 `id_map` 一并清空（新快照已是最新服务端状态，旧 deferred 关联已废弃）；
4. 在 App 同步状态页显示持久提示“账本同步纪元已重置（daemon 重建），以下 N 条此前未确认的任务需人工核对”，列表展示第 2 步隔离保存的 `payload` 摘要（时间/账户/金额/备注），提供每行两个按钮：
   - “核对网页版已有此账” → 用户确认后把该留存行 `last_error` 改为 `'epoch_reset_resolved'` 从待办列表隐藏（服务端已有，后续 changes 自然同步进镜像，不新建本地交易）；
   - “服务端没有，重新记为新账” → 用该行 `payload` 走**正常的全新离线新增本地事务**（分配当前最小负数的**新临时 ID**、当前本地 `transaction_time` 或用户确认保留原时间——若保留原时间仍取 `payload.time`，新 `seq = max_issued_seq+1`、新 `clientSessionId`、新 `outbox` 行 `status='pending'`），并把旧隔离行标为 `'epoch_reset_resolved'`；之后完全走正常同步与 re-key。
5. 未人工逐笔处理完上述待办前，App 顶部保留提醒但不阻塞其他新记账（新记账使用新 `max_issued_seq` 高水位、新纪元 `epoch` outbox 信封，正常同步）。

#### 8.4.3 daemon `state.db` 损坏/丢失的恢复（运维流程，D25/N8）

- **常规保护（降低丢失概率与损失）**：
  - `state.db` 高水位每轮镜像到桶内固定 `daemon_state.json`（`{epoch, lastIssuedBatchSeq, lastChangesKey, updatedAt}`）；
  - daemon 每天一次（检测到距上次备份超过 24h 且有变更时）用 SQLite Backup API 把自身 `state.db` 在线备份并 gzip 上传到**同一私有桶** `daemon-backup/state-<YYYY-MM-DD>.db.gz`（含回放账本与 `ack_body`，属账本敏感数据，仅限私有桶权限，桶内 `.git` 无关；保留最近 7 份滚动清理，清理用 DELETE 计入配额，量极小）。
- **有 `state.db` 备份时的恢复**：从最新 `daemon-backup/` 恢复 `state.db` → 启动 daemon 走 §8.3 正常未决恢复（`pending_batch` 重发同 key 同字节、`in_flight` 按阶段/known_server_id 恢复、指纹已随账本一致）。由于备份可能早于最近几笔回放，恢复出的 `replay_ledger` 可能缺最近记录，桶内残留 `outbox` 若直接 POST 有双账风险。因此从备份恢复的 `state.db` 必须在 `daemon_meta` 置 `state_db_restored_from_backup = true`：置位期间 daemon 对桶内 LIST 到的任何未命中 `replay_ledger`/`in_flight` 的 `outbox` **不直接 POST**，而是先原子 `INSERT in_flight(stage='transaction', state='unknown', ...)`（记录 `payload`/`payload_json`）走 §9.2.1 只读快照查证交人工确认（人工绑定已入账 ID 或确认未入账后重放）。已不在桶内且不在账本里的未决任务由手机同步页提示与网页版人工核对。待桶内残留核对清理完且人工确认账本追平后，清除该恢复标记。
- **无 `state.db` 备份（彻底丢失回放账本）的人工重建流程（必须人工按步骤执行，不自动跑）**：
  1. 停止 daemon 所有实例，确认 `flock` 无人持有；先备份桶内当前 `outbox/`、`acks/`、`in_flight` 相关对象清单到本地文件供核对；
  2. **隔离桶内全部未回放 `outbox/` 对象**：逐个 GET 后移存到桶内 `quarantine/<date>/...`（或下载本地保存后 DELETE 桶内 `outbox/` 下对象），**确保新 daemon 启动时 `outbox/` 前缀下没有任何未经人工核对的对象**；桶内 `acks/` 与 `confirm/` 残留对象也备份后清空（旧纪元 ack/confirm 不应用到重建后的账本）；
  3. 新建全新空 `state.db` → 从桶内 `daemon_state.json`（404 按 0）与分页 LIST `changes/` 解析出的最大 `batchSeq` 计算起点：`last_issued_batch_seq = max(两者) + 1000` 写入新 `state.db`（`snapshot_row_hash` 由第 5 步生成 bootstrap 时基于当前快照建立）；
  4. 读取并改写桶内 `manifest.json`：`epoch = 原 epoch + 1`（单调递增，绝不复用旧纪元）、`updatedAt` 更新（`bootstrapKey` 下一步更新）→ PUT `manifest.json`；
  5. 在当前生产库拍一份新 Backup 快照 `S_boot`（注意：第 4 步已先把 `manifest.epoch` 更新为 `e+1` 落桶，手机看到新 `epoch` 会进入情形 C 拉 bootstrap，因此本步骤应尽快一气呵成完成 bootstrap 与 `manifest.bootstrapKey` 更新）：
     - 取第 3 步起点值 `k0`（已含 +1000 余量，远大于桶内一切历史批次 `batchSeq`）；
     - 在 `state.db` 单事务内：令 `snapshot_row_hash` = `S_boot` 全表行哈希基线（首轮基线直接建立，无需对空库发 diff 批次）、`last_issued_batch_seq = k0`、`last_published_batch_seq = k0`、`last_changes_key = ''`（空字符串），提交；
     - 用同一份 `S_boot` 序列化 bootstrap 信封：`epoch = e+1`、`batchSeq = k0`、`lastChangesKey = ''`、`tables = S_boot` → PUT 到 `snapshot/bootstrap-<13位ms ts>.json.gz` → 更新 `manifest.json` 的 `bootstrapKey` 为该 key 并 PUT `manifest.json`（`epoch = e+1`）；
     - 后续正常运行时，下一轮 diff 新批次 `batchSeq = k0 + 1` 严格大于 bootstrap 游标 `k0`，手机从新 bootstrap 读游标 `k0` 与 `lastChangesKey=''` 后只拉 `batchSeq > k0` 的新纪元批次，无缝衔接（`k0` 前的旧纪元批次 `batchSeq` 都 `< k0`，即使被 LIST 到也会被数值筛选与信封 `epoch` 双重排除）；
  6. 启动新 daemon：恢复正常运行；各手机下一轮 GET `manifest.json` 发现 `epoch` 增大 → 自动执行 §8.4.2 **情形 C** 对齐新 bootstrap，并把手机本地此前未确认的任务转入人工核对列表，由用户逐笔核对网页版后决定“标记已入账”或“重新记为新账”；第 2 步隔离到 `quarantine/` 的桶内残留 outbox 也由运维对照人工核对清单处理（若人工核查发现其中某笔已入账则对应手机点“核对已有”，未入账则手机端用对应任务“重新记为新账”）。

### 8.5 容量与成本（v11 修正 LIST 前缀口径）

七牛官方口径（此前审核查阅；外网流出按保守口径取无免费额度）：

| 计费项 | 免费额度 |
|---|---|
| 标准存储 | 10 GB/月 |
| PUT/DELETE（**含 LIST**） | 10 万次/月 |
| GET | 100 万次/月 |
| CDN 回源流出 | 10 GB/月 |
| 外网流出 | 无免费额度，约 0.26 元/GB（保守口径） |

本协议结构化数据总量 < 10MB（7000 笔级镜像快照 gzip 后约数百 KB 级），对象基本为小 JSON。**月成本量级：几分钱以内，≈0 但不承诺绝对 0**。

- **免费额度按账号级共享（定稿补充，重要）**：七牛的 10GB 存储、10 万次 PUT/DELETE/LIST、100 万次 GET 免费额度按**账号月度维度共享**——你已有的 **Joplin 同步（同账号）也在消耗同一额度**。下面估算的是本同步协议自身占用（约 4 万次/月 PUT/DELETE/LIST），**上线后必须把 Joplin 的月度请求量合并计算，确保两者合计仍 < 10 万次/月**（可在七牛控制台“用量统计/计费”核对当月已用请求数；若接近上限，优先把 daemon cron 从 5 分钟放宽到 10–15 分钟，LIST 次数直接减半以上）。
- **离线图片暂存对费用/流量的影响（D27）**：暂存图片在 `staging_pictures/` 中**只短暂停留**（交易成功入账后即由 daemon DELETE，失败待重试期间才保留），平时不占长期 10GB 存储额度；手机 PUT 图片到七牛属上行流量不计外网流出费，**Mac daemon 从七牛下载暂存图会产生外网下行流量**（按约 0.26 元/GB 保守估，每张原图 2–5MB，旅行 50 张约 100–250MB → 约 **3–7 分钱**；若手机上传前适度压缩到如 2000px 宽则流量与费用再降一个量级）。手机 GET 下载图片预览（若本地无缓存）消耗 GET 次数，但量级极小（< 几万次/月免费额度）。图片大小须 ≤ 后端 `max_transaction_picture_size`（默认 10MB，`conf/ezbookkeeping.ini:638`），超限后端返回 4xx 确定性拒绝（按 D27 提示用户，不自动重传）。

**LIST / PUT / DELETE 请求次数换算（计费按请求次数，不按单页返回条数）**：

- 计费前提：daemon cron 每 **5 分钟**一轮 = **288 轮/天 ≈ 8,640 轮/月**（按 30 天）；约束 **cron 间隔不得 < 5 分钟**。
- daemon 每轮固定 LIST：`outbox/`、`confirm/`、`acks/`（D15 补发检查）= **3 个前缀**（daemon **不需要** LIST `changes/`——自己 PUT 的 `last_changes_key` 就在 `state.db`）：`288 × 3 = 864 次/天 ≈ 2.6 万次/月`；未触发分页时就是 2.6 万（`confirm/` 消费即删、`acks/` 正常及时清理，平时每桶内只有个位数/几十个小对象，稳定在单页内，不产生分页额外 LIST）。
  - 若改 1 分钟 cron：3 前缀 × 1440 次/天 ≈ **13 万次/月 LIST，直接超 10 万额度**（故 ≥5 分钟是硬约束，不是软建议）。
- daemon 条件性 PUT/DELETE：有回放/变更/确认时才产生（PUT `acks`/`changes`/`device_state`/`daemon_state.json`、DELETE `outbox`/`acks`/`confirm`、每日备份 `state.db` 1 次 PUT）；按单人每天几十笔离线新增 + 若干网页编辑估算，条件性 PUT/DELETE 合计 **< 1.5 万次/月**。
- 手机侧每次同步：LIST `acks/<dev>/` + LIST `changes/` = 2 个 LIST（推送 outbox 只 PUT `pending` 不 LIST；GET `manifest.json` 是 GET 不是 LIST，可用 `If-None-Match` 304 省流量，GET 月免费 100 万次完全无压力）。按每天 30 次同步估算：`2 × 30 × 30 ≈ 1,800 次 LIST/月`（按 3 前缀宽估也才 ~2,700 次/月）；手机 PUT `outbox`/`confirm` 按每天几十到一百次估算 ≈ 几千次/月。
- **合计保守估算约 4 万次/月（PUT/DELETE/LIST）**，在 10 万次/月免费额度内；超出部分单价按七牛最新价格页核对（几分钱级）。外网流出按每次拉取增量几 KB–几十 KB 估，月流量几十 MB 级（约几分钱）。

### 8.6 P2 协议蓝图（保留 v1 设计方向）

离线编辑/删除需要：item-per-record（`items/<type>/<id>.json`）+ 墓碑 + LWW 三元组 `(updatedUnixTime, hlc, deviceId)` + 转账打包单元 + conflict_copy。**变更发现仍用 Backup 快照逐表 diff（D8/D21）**——`UpdatedUnixTime` 扫描抓不到软删墓碑；LWW 只用于冲突裁决，不承担“发现变更”职责。届时从日志协议平滑迁移：changes 日志/快照 diff 体系即天然的迁移数据源。

---

## 9. Mac 端 sync-daemon

### 9.1 形态与 `state.db` 表结构（v11 明确状态归属）

- Go 小工具，`sync-daemon/`（语言 Go 已拍板）；**`sync-daemon/` 内建独立 `go.mod`**（独立 Go module，不修改仓库根目录 `go.mod`/`go.sum`，可通过 `replace` 指向根模块或直接依赖上游对应版本的 `pkg/models` 结构体定义，若上游 `go.mod` 版本路径特殊则以编译实测为准），最大限度减少合并上游时依赖文件冲突。P1 手动运行或 cron 每 5 分钟触发，P2 launchd 常驻（P1 也提供可选 `--loop` 常驻模式，循环内仍按 ≥5 分钟间隔）。
- **单实例互斥（D17）**：入口先对本地锁文件（如 `state.db.lock`）做非阻塞 `flock`（macOS 本地文件系统）；拿不到锁**立即退出本轮（exit 0）**，不等待、不堆积；所有回放、`pending_batch`/指纹更新、`confirm` 处理、`state.db` 写操作与本地 HTTP 管理操作都在持锁保护下（P1 状态查询只读，人工核查指令处理也获取同一把锁或串行入 daemon 主循环处理，避免与在跑轮次并发写 `state.db`）。**注意 `flock` 仅约束同一台 Mac 本机进程**，因此同步桶与 `state.db` 限定只在一台 Mac 上跑 daemon（禁止在两台 Mac 同时跑同一个同步桶的 daemon）。
- 自有 `state.db`（SQLite，**启用 WAL + busy_timeout=5000 仅作用于 daemon 自有库**，不碰生产库）包含以下表（结构自解释，迁移用 `PRAGMA user_version`）：
  1. **`replay_ledger`（回放账本，只存确定结论）**：
     `device_id TEXT`、`seq INTEGER`、`status TEXT`（`'success' | 'failed'`）、`local_id TEXT`、`related_local_id TEXT`、`payload_hash TEXT`、`server_id TEXT`、`related_server_id TEXT`、`ack_body TEXT`（完整 ack JSON 字节，重发原样 PUT）、`row_ids_json TEXT`（`{"transaction":[...],"transaction_tag_index":[...],"transaction_notes":[...],"transaction_picture_info":[...]}` 各表 `recordId` 字符串集合，`failed` 时各数组为空）、`uploaded_picture_ids TEXT`（本次 `finalPayload.pictureIds` JSON 数组，供放弃时 `remove_unused` 清理与反查暂存 key）、`confirmed INTEGER DEFAULT 0`、`replayed_at INTEGER`，**主键 `(device_id, seq)`**。
  2. **`in_flight`（只存尚无确定结论的请求，与 `replay_ledger` 互斥）**：
     `device_id TEXT`、`seq INTEGER`、`stage TEXT NOT NULL DEFAULT 'transaction'`（`'picture_upload' | 'transaction'`——图片搬运阶段与交易创建阶段区分）、`state TEXT`（`'posting' | 'unknown'`）、`client_session_id TEXT`、`local_id TEXT`、`related_local_id TEXT`、`payload_hash TEXT`、`payload_json TEXT`（`stage='transaction'` 时存最终发送体 `finalPayload` JSON 副本；`stage='picture_upload'` 时存图片阶段上下文 JSON 含 `staging_key`、原 `payload` 与 `offlinePictures` 列表）、`known_server_id TEXT`（收到交易 HTTP 200 主腿 ID 后立即落盘的主腿 serverId 十进制字符串，可空）、`req_time_sec INTEGER`、`submitted_at INTEGER`、`candidate_json TEXT`（快照只读查证候选缓存）、`last_error TEXT`、`updated_at INTEGER`，**主键 `(device_id, seq)`**。
     **两表互斥不变式**：同一 `(device_id, seq)` 绝不允许同时存在于两表——由“写 `replay_ledger` + 删 `in_flight` 在同一个 `state.db` 事务提交”保证；daemon 每轮入口再做一次防御性清理（若异常残留两边都有，以 `replay_ledger` 为准删 `in_flight`）。
  3. **`snapshot_row_hash`（已发布快照行哈希指纹）**：`table_name TEXT`、`record_id TEXT`（主键字符串）、`row_hash TEXT`，**主键 `(table_name, record_id)`**；**含义严格等于“最后一个已提交发布状态 `S_last_published` 的行哈希集合”**，只由 `pending_batch` 成功 PUT 后的提交事务推进（见 D21）。
  4. **`pending_batch`（changes 事务性发件箱，最多一行）**：`id INTEGER PRIMARY KEY CHECK (id = 1)`、`batch_seq INTEGER NOT NULL`、`object_key TEXT NOT NULL`、`envelope_bytes BLOB/TEXT NOT NULL`（完整序列化批次 JSON 字节）、`hash_delta_json TEXT NOT NULL`（`[{table, recordId, hash 或 null(删除)}, ...]`）、`created_at INTEGER`。非空时必须先重发它直到成功并提交，才能产生下一批。
  5. **`daemon_meta`（KV 元数据）**：`key TEXT PRIMARY KEY, value TEXT`，存 `last_issued_batch_seq`、`last_published_batch_seq`、`last_changes_key`、`epoch`、`state_db_restored_from_backup`（灾备恢复标记）、`last_backup_at` 等。
  6. **`uploaded_picture_map`（图片搬运幂等映射表，D27）**：`staging_key TEXT PRIMARY KEY`（七牛暂存图片 key）、`server_picture_id TEXT NOT NULL`、`sha256 TEXT NOT NULL`、`uploaded_at INTEGER NOT NULL`；普通索引建在 `server_picture_id` 上（供按图片 ID 反查暂存 key 清理）。命中即复用 `server_picture_id` 绝不重传，解决图片上传接口自身内存去重不可靠的问题。
- 配置 `config.yaml`（七牛凭据、桶名、endpoint、region、API 地址 `http://127.0.0.1:8081` 或容器映射 localhost 端口、API Token、生产 `db` 路径、本地状态页监听地址）→ 放仓库外或本地 `.git/info/exclude` 忽略；API Token 优先存 macOS Keychain，配置文件引用 keychain 条目名。
- **本地核查/状态入口（P1 简版）**：daemon 提供 `--status` CLI 打印 `in_flight`(`unknown`) 与候选摘要，及可选 `--serve-status` 监听 `127.0.0.1` 本地端口的状态页（显示未决 `unknown` 列表、候选明细与“绑定已入账 serverId / 确认未入账”操作按钮）；所有人工指令**写入本地命令队列由持 `flock` 的 daemon 主循环串行执行**（CLI 通过 Unix domain socket 或本地文件锁内命令文件传递给持锁主循环，避免独立 CLI 进程绕过 `flock` 直接改 `state.db` 或并发 POST）。

### 9.2 读写策略（v11）

| 方向 | 方式 |
|---|---|
| 读生产库 | **SQLite Online Backup API**（mattn/go-sqlite3 原生支持）快照到临时文件再读（每次读完关闭并清理临时文件）→ ① 与 `snapshot_row_hash` 做**逐表按主键行哈希 diff** 生成 changes；② D14 整批回放后统一快照读回完整行；③ `unknown` 只读核查候选。生产库是 rollback journal 且无 busy_timeout（A3），外部直读长查询会撞锁/遇 hot journal；Backup 短暂持共享锁得到一致性快照 |
| 写生产库 | **仅 REST API**（均走 `localhost` + Header `Authorization: Bearer <API Token>` + `X-Timezone-Offset`）：① 交易创建 `POST /api/v1/transactions/add.json`（`cmd/webserver.go:404`），`Content-Type: application/json`，Body 为 `finalPayload`（含持久化的 `clientSessionId` 与解析后的 `pictureIds`）；② 前置图片上传 `POST /api/v1/transaction/pictures/upload.json`（`webserver.go:425`，支持 API Token，`authorization.go:23-24,168`），`multipart/form-data` 文件字段 `picture` + `clientSessionId`；③ 放弃时清理未关联图片 `POST /api/v1/transaction/pictures/remove_unused.json`（`webserver.go:426`，只作用于 `transaction_id=0`） |

备选（spike 后若 Backup 有意外）：① `VACUUM INTO`（R7 备选）；② 严格 `mode=ro` + busy_timeout + 短查询（仅快照备选，不直写）；不采用改生产库为 WAL 的默认方案，**默认 Backup，不碰生产库写模式**。

**Backup / 指纹与并发细节**：
- **cgo 依赖**：mattn/go-sqlite3 需 cgo 编译环境；备选 `VACUUM INTO 'file'`（单语句、只读源）可用纯 Go 驱动执行，spike 对比；
- **并发后果**：后端无 busy_timeout，Backup 持共享锁窗口内后端并发写会收到 SQLITE_BUSY 报错；窗口毫秒级但非零，因此避免高频轮询（cron ≥ 5 分钟），失败本轮跳过下轮重试；
- **hot journal**：源库存在异常 `-journal` 残留导致快照失败 → 本轮跳过记日志下轮重试，不自行删生产库 journal 文件；
- **快照 `user` 表列白名单（N9）**：daemon 导出 `user`（bootstrap 与 changes diff）时只取白名单列（`uid`、`username`、`nickname`、`default_account_id`、`use_last_reconciled_time`、`transaction_edit_scope`、`language`、`default_currency`、`first_day_of_week`、`fiscal_year_start`、`calendar_display_type`、`date_display_type`、`long_date_format`、`short_date_format`、`long_time_format`、`short_time_format`、`decimal_separator`、`fiscal_year_format`、`currency_display_type`、`numeral_system`、`digit_grouping_symbol`、`digit_grouping`、`coordinate_display_type`、`expense_amount_color`、`income_amount_color` 等前端偏好所需列），**剔除 `password`、`salt`、`last_login_unix_time`**；`snapshot_row_hash` 也只对这些白名单列计算哈希。其余 9 表按现有列全量（§12 未知新列探测提示评估）。
- **硬删墓碑信封**：`snapshot_row_hash` 中有而本轮快照中消失的 PK（未来若上游出现硬删）→ 行信封 `op:'delete'`，`hash_delta` 对应 `hash=null`（提交时从 `snapshot_row_hash` 删除该行哈希），手机按主键物理 DELETE。

### 9.2.1 回放崩溃恢复与 `unknown` 人工核查（v11 重写，G6 零自动重放保证）

服务端 `clientSessionId` 去重不可作跨进程/跨重启幂等依据（`api/transactions.go:1388` 查缓存 → `:1420` 建账提交 → `:1429` 写缓存，中间窗口非原子；go-cache 在容器重启即清空，开关可关闭，条目 300s 过期）。因此 **daemon 任何恢复路径都不依赖内存去重自动重 POST**。

1. **回放前认领与首次执行（已持 `flock`）**：
   - 候选 outbox 先过 `replay_ledger` 与 `in_flight` 检查（§8.3 步骤 3）→ 未命中者**先执行 §7.3 第 3 点的前置图片搬运阶段**（用 `uploaded_picture_map` 保证图片不重复上传）→ 拿到 `finalPayload` 后才原子 `INSERT` `in_flight(stage='transaction', state='posting', known_server_id=NULL, payload_json=finalPayload, payload_hash=sha256(finalPayload), ...)`（PK `(device_id, seq)`，含 `local_id`/`related_local_id`/`req_time_sec`/`submitted_at`/`client_session_id`）；插入成功才发交易 POST。若图片前置阶段已产生 `in_flight`（`stage='picture_upload'` 失败或未知），后续循环看到该 `seq` 在 `in_flight` 会直接跳过不重复搬图/POST。
   - 进程内维护“当前正在执行的 HTTP POST `(device_id, seq)`”集合，同一 seq 上一 POST 未收到终结响应前**绝不发第二个 POST**（HTTP 客户端设明确超时，如 60s；超时视为未拿到确定响应 → 该笔转 `unknown`，**绝不立即重试**）。
   - POST 结果按 **D20 三分法**处理：拿到 HTTP 200 → 立即持久化 `in_flight.known_server_id`（见 §7.3 第 3 点），随后统一 D14 快照读回写 `success` 账本删 `in_flight`；`failed`（仅 4xx JSON `errorCode`）→ 写 `failed` 账本删 `in_flight` 发失败 ack；`unknown` → `in_flight.state` 改 `'unknown'` 并中止本轮后续新 POST。
2. **启动/每轮恢复处理（在 §8.3 步骤 3 新 outbox 回放之前执行）**：
   - **自检互斥**：若某 `(device_id, seq)` 已在 `replay_ledger`，删除其 `in_flight` 残留（并顺手 DELETE 已入账的 `staging_pictures` 暂存对象），绝不进入核查或 POST（正常两表迁移同事务提交不会出现，此处为双保险）。
   - **先按 `in_flight.stage` 分流**：
     - **`stage='picture_upload'`（前置图片上传阶段未决）**：
       - 若图片上传接口已返回 HTTP 200 但还没写 `uploaded_picture_map` 就被杀的极端窗口——由于我们规定“拿到响应后**先写 `uploaded_picture_map` 再做下一步**”，崩溃只可能发生在“收到 200 与写 map 之间”的微秒级窗口：重启时先查 `uploaded_picture_map`（若已落盘直接删该 `in_flight` 恢复正常流程）→ 未命中则只读 Backup 快照查询 **`transaction_picture_info WHERE transaction_id = 0 AND uid = 本人 AND deleted = 0` 且 `created_unix_time ∈ [submitted_at - 60, 当前]`**（服务端刚上传尚未关联的图片，未关联图片在 `transaction_picture_info` 里特征非常干净）作为候选写入 `candidate_json`，**不自动重传也不自动绑**。人工指令针对图片阶段为：“指定候选 `pictureId` 为这张图”（写入 `uploaded_picture_map` + 单事务删除该 `in_flight`）或“确认图片未上传成功，继续原上传流程”（删除该 `in_flight` 恢复正常认领，回到前置图片搬运阶段用 `uploaded_picture_map` 控制后续；若选择放弃整张交易则把 `in_flight` 转为 `replay_ledger` `failed` 记录 `code='confirmed_not_created'` 并发失败 ack）。
       - `stage='picture_upload'` 的 `unknown` **不打 `origin:"hold"` 交易标**（此阶段交易尚未 POST，服务端不会有这笔交易行；已上传未关联图片 `transaction_id=0` 在手机端不会被任何交易详情查询带出，不会引起交易双账）。
     - **`stage='transaction'`（交易 POST 阶段）**：按下面规则恢复与核查（其中 `hold:` 挂起标**只作用于 `stage='transaction'`** 的未决记录，§8.3 与 D19 已对齐）。
   - **`stage='transaction'` 遗留 `state='posting'` 按 `known_server_id` 有无分流**（此刻已持有 `flock`，证明无其他 daemon 进程存活）：
     - `known_server_id` **非空**（上一进程在收到 HTTP 200 后已把主腿 ID 落盘，只是没来得及写账本）：**该笔已被服务端成功创建（或去重返回已存在 ID），归属确定**。直接对该 `known_server_id` 做 Backup 快照 D14 读回（含两腿/`tag_index`/`notes`/`transaction_picture_info`），在 `state.db` 单事务写 `replay_ledger(status='success', ...)` + 删 `in_flight` → 发 ack 给手机 re-key、删七牛 `staging_pictures` 暂存对象，**无需人工确认、不重 POST**。
     - `known_server_id` **为空**（没收到 HTTP 200 响应或进程在写 ID 前被杀）：结果不确定 → 把 `state` 改为 `'unknown'`，进入下面的只读快照查证与人工确认，**绝不自动重 POST**。
   - **`stage='transaction'` 且 `unknown` 且 `known_server_id` 为空 的只读快照查证（每轮最多一次 Backup 快照服务全部此类行）**：在快照原始表（不用列表 API，因其隐藏/翻转第二腿且无第二腿 ID）中筛候选：
     - **`transaction_time` 时间窗**：`[ (req_time_sec - 5)*1000, (req_time_sec + 5)*1000 + 999 ]`（覆盖同秒顺延与 `+999` 占满跳到下一秒 `+1000` 的情况）；时间窗基准是 **`req_time_sec`（请求 `payload.time`）**，不是 `submitted_at`（离线 3 天前的账 `transaction_time` 在 3 天前，M1/V4 教训）；
     - **辅助筛选与展示特征**（帮助用户辨认，不作自动绑定依据）：`uid` 本人、`deleted = 0`、`account_id` = 源账户、`type` 对应 DB 类型、`amount` 精确相等、（转账时 `related_account_amount` 与目标账户核对）、`category_id`、`comment` 相等；从 `transaction_notes` 按候选主腿 `transaction_id` 读出 `content`（`notes`）与请求 `notes` 一并展示；**`created_unix_time`**（服务端建账墙钟时刻，`transactions.go:577,607`）应落在 **`[submitted_at - 60, 当前时间]`** 区间（`submitted_at` 是请求发出时刻，服务端建账时刻在其附近，与请求代表的业务发生时间 `req_time_sec` 是两个维度，两者分别正确使用）；
     - 候选集先剔除**已被 `replay_ledger` 绑定的主腿 `server_id`**；
     - 将候选列表（每条候选主腿 `server_id`、第二腿 id、两腿 `transaction_time`、账户、金额、分类、`comment`、`notes`、`created_unix_time`）持久化到 `in_flight.candidate_json` 并更新 `updated_at`（快照查询失败则保留上一轮候选不清空）。**全程只读快照，不发任何 POST，也不自动把唯一候选写入账本。**
   - **未决期间手机侧表现与 `hold` 挂起防双账（D19 配套规则）**：
     - 手机本地该 `seq` 的 `outbox` 保持 `'pushed'`（UI 显示“同步核查中，请勿重复记账”，禁重试/放弃）；
      - 对 `stage='transaction'`、`state='unknown'` 且 `known_server_id` 为空的记录，其快照查证出的**每个候选主腿对应的行集合**（主腿行、按主腿 `related_id` 关联的第二腿行（若有）、`transaction_tag_index WHERE transaction_id = 候选主腿id`、`transaction_notes WHERE transaction_id = 候选主腿id`、`transaction_picture_info WHERE transaction_id = 候选主腿id`）在生成 changes 批次时打 **`origin:"hold"` + `replayRef:"hold:<deviceId>:<seq>"`**（D19）；`known_server_id` 非空的行打真 `origin:"replay"`（优先于 `hold`）；
     - 手机 `isPendingRef("hold:<deviceId>:<seq>")` 在本地 `outbox` 为 `pending`/`pushed` 时返回 true → **这些候选行被手机按条件①跳过写入 deferred，不会与本地临时 `X1` 并存导致双账**；
     - 核查结论出来后自动释放：用户走指令 A 绑定（或选定了其中某候选）→ daemon 写 `success` 账本发 success ack → 手机 re-key 后 `outbox.status='acked'` → `isPendingRef` 对真 `replayRef` 和 `hold:` ref 都变 false → 补应用把 deferred 中最新 `batch_seq` 版本落库并删除 deferred；若用户走指令 B2 退回失败 → 手机收到 `confirmed_not_created` 失败 ack 将 `outbox` 置 `'failed'` → `hold:` 的 `isPendingRef` 变 false → 补应用把那些**实际存在于服务端的独立候选交易**正常落库（它们本就该出现在手机镜像里），本地失败的 `X1` 保留为 `failed` 草稿由用户后续 D23 处理（本地 Σ 含未成功草稿，与 D5/§7.4 在途差说明一致）。若用户点“确认未入账并立即重放”（指令 B1）→ 重放成功发 success ack 后同样释放；重放仍 `unknown` 则保持挂起继续保护。

3. **人工确认处理（由持 `flock` 的 daemon 串行执行用户指令）**：
   - **指令 A：绑定已入账（用户选定候选主腿 `serverId`）**：
     - 校验该 `serverId` 未被其他 `replay_ledger` 行的 `server_id` 占用（若是转账且已绑主腿 id 冲突则拒绝）；
      - 用当前 Backup 快照按该主腿 `serverId` 执行 D14 同一读取函数，读出两腿 `transaction` 完整行、`tag_index` 完整行、`notes` 完整行与 `transaction_picture_info` 完整行并构造 `ack_body`（`localId`/`relatedLocalId` 取自 `in_flight` 持久化字段，`serverId` 用选定的主腿 id，`uploaded_picture_ids` 取自 `in_flight` `finalPayload` 的 `pictureIds`）→ 在 `state.db` **单事务**写入 `replay_ledger(status='success', ..., confirmed=false)` + 删除该 `in_flight` → 提交后 PUT `acks` 对象、DELETE 对应七牛 `staging_pictures` 暂存对象（走统一发 ack 与 D15 补发）；手机收到 ack 后正常 re-key + 补应用落库。
   - **指令 B1：确认未入账 → 立即重放一次**：
     - daemon 先即时拍一份新 Backup 快照，复查该请求窗口内是否刚出现了新的匹配候选（覆盖“用户看页面期间旧 goroutine 刚好完成落库”竞态）→ 若发现新候选则中止重放并提示用户改用指令 A 绑定；
      - 复查仍无候选 → 用 `in_flight` 持久化的 `payload_json`（即 `finalPayload`）重发一次交易 POST（同 `clientSessionId`）→ 按 D20 三分处理：成功 → 走 D14 写 `success` 账本删 `in_flight` 并清理七牛暂存图；4xx → 写 `failed` 账本删 `in_flight` 发失败 ack；再次 `unknown` → 保持 `in_flight.state='unknown'` 更新 `last_error`，**本轮到此为止绝不循环重试**，回到人工核查列表。
   - **指令 B2：确认未入账 → 退回手机人工修改**：
     - 构造失败 `ack_body`（`status='failed'`，`error.code='confirmed_not_created'`，message 提示“核查未在服务端找到该笔，请确认后修改重试或放弃”）→ 在 `state.db` 单事务写 `replay_ledger(status='failed', ..., confirmed=false)` + 删除该 `in_flight` → PUT 失败 ack → 手机收到后将该 `outbox` 从 `pushed` 转为 `failed`（`pending_confirm=1`），由用户在 App 走 D23 重试（新 `seq`）或放弃。
4. **若 `state.db` 从旧备份恢复（`state_db_restored_from_backup=true`）的额外保险**：
   - 因账本备份时点之后已回放并删除 outbox 的记录不在备份账本里，桶内若残留对应 outbox（如恢复后重推）直接回放可能重复：恢复模式下 daemon 对**桶内 LIST 到的所有未命中账本 outbox** 不直接 POST，而是先原子插入 `in_flight(state='unknown', ...)`（记录 `payload`）走上面的只读快照查证交人工确认；已不在桶内的未决任务只能依赖手机本地 `outbox` 未确认状态，由用户在手机同步页提示或人工对账（若手机也有本地备份走 §8.4.2 情形 A 恢复对账）。待桶内残留核对清理完且人工确认账本追平后，清除该恢复标记。

### 9.3 边界

- API 不可用（容器没起/连不上 localhost:8081）：凡已执行 `POST` 调用后发生的任何网络/连接/超时异常**一律归 `unknown`**（不做“连接拒绝一定没发出去”的复杂区分，统一走只读快照核查最稳妥，代价只是极端冷启动连不上时多一次人工确认）；未执行 POST 之前的预检失败不动 `in_flight` 不产生认领。读快照 diff 与推 `pending_batch` changes **不依赖 REST API，照常执行**（容器停时生产库无新写，通常 diff 为空；但之前 `unknown` 已落库的行仍可在快照 diff 中作为 `hold` 行正常跟踪）。
- 网页版软删/编辑 → **快照逐表行哈希 diff 捕获**（`deleted` 或内容哈希变化）→ `pending_batch` changes → 手机软删/更新。
- 上游改表结构 → 关键列/白名单列缺失探测失败 → **停同步并告警**（§12）；出现未知新增列 → 告警提示评估是否纳入镜像/白名单。
- Mac 长期关机：手机独立运转（本地库 + 七牛 outbox 日志）；开机后按 §8.3 顺序自动追平，遇到 `unknown` 只暂停回放新 POST 并提示人工核查，不影响已确定成功项发 ack 与 changes 推送。

---

## 10. 冲突与失败处理（v11 全量对齐）

| 场景 | 规则 |
|---|---|
| 两端新增不同交易 | 无冲突（ID 不同），手机本地 Σ 与服务端流水各自累加、同步后一致 |
| P1 手机改/删已上传或已同步旧记录（在线或离线） | **一律不允许**：本地 repo 返回 VO `editable:false`（列表原生隐藏按钮）+ `services.ts` 适配器拒绝 `modifyTransaction`/`deleteTransaction`/批量改删并提示去网页版；不直连后端写 |
| P1 手机改/删纯本地未上传草稿 | **允许但严格限制在 `outbox.status='pending' AND pushed_once=0`**（D26）：repo 给这类行 `editable:true` 显示入口；PUSH 首次 PUT 前先本地事务置 `pushed_once=1` 永久锁定 payload；编辑/删除在本地单事务内复核条件后更新/删除同一 `seq` 的 outbox 与本地临时行/子表，不新建 seq 不改 `clientSessionId`；桶与 daemon 绝无旧 payload 残留 |
| 离线/在线传图片附件（Mac 关机也可传） | **D27 七牛暂存 + `uploaded_picture_map` 幂等搬运**：手机先把本地图片 PUT 到七牛 `staging_pictures/` 并标记 `uploaded` 后才推 outbox；daemon 在认领交易 `in_flight` 前按 `staging_key` 查表复用已传 `pictureId`，未传则从七牛下载并上传后端 `/transaction/pictures/upload.json`（API Token 可用），拿到 ID 立即落盘 map；全部就绪后填 `pictureIds` 进 `finalPayload` 再走交易回放；交易成功后删七牛暂存对象，D14/ack/D19/re-key 同步 `transaction_picture_info` 到手机 |
| 图片上传失败（4xx / 超时 unknown） | 图片上传返回 **4xx JSON**（超限 `max_transaction_picture_size` 默认 10MB、格式不支持等）→ 不发起交易 POST，直接标确定性 `failed`（`code='picture_upload_rejected'`）提示用户，已传成功的部分图片映射保留供重试免重传；图片上传超时/5xx → 写 `in_flight(stage='picture_upload', state='unknown')`，快照查 `transaction_picture_info WHERE transaction_id=0` 近期候选交人工指定或确认重传，**不自动重传图片、不打交易 `hold` 标** |
| 用户放弃 `failed` 行时清理已上传未关联图片 | daemon 处理 `confirm.ignoredSeqs` 时按账本 `uploaded_picture_ids` 调后端 `remove_unused.json`（后端只删 `transaction_id=0` 的图片，`services/transaction_pictures.go:246`，不误删已关联图）并 DELETE 对应七牛 `staging_pictures` 对象 |
| 回放撞 `UNIQUE(uid, transaction_time)`（`:129,134`） | 服务端按 `sameSecondLatest+1` 重试一次（`transactions.go:2787-2829`）：`sameSecondLatest == +998` 报 400 `ErrTooMuchTransactionInOneSecond` → 确定性 `failed`；`+999` 已占跳到下一秒 `+0` 时若主腿二次插入撞行、或第二腿 `:2838` 插入撞行（无重试）→ 报 **500** → 进 **`unknown`** 核查（不盲目自动重放，F4/N10 精确口径） |
| 离线记账时间早于账户既有 `MODIFY_BALANCE` | 服务端 `:2755-2769` 拒绝（400）。daemon 回放前快照预检给出明确原因码 `before_balance_modification`，命中预检或收到该 400 均标确定性 `failed`；App 提示用户确认改时间到最晚调整时间之后（一键建议值）后走 D23 新 `seq` 重试，或选放弃；**禁止 daemon 静默改时间** |
| 回放参数/分类/账户/标签无效、`TransactionEditScope` 限制 | HTTP 4xx JSON `errorCode` → `replay_ledger(status='failed')` → 手机本地 `outbox` 标 `failed` → App 展示原因，用户改参数/时间走 D23 重试或放弃 |
| daemon API Token 失效（401/403） | HTTP 4xx → 确定性未落库（中间件拒绝），账本记 `failed` 并发失败 ack（message 标注 `auth_error`）→ App 提示检查 daemon Token 配置；配置修好后用户对 `failed` 项点重试（新 `seq`）即可，不自动用坏 token 刷重试 |
| POST 超时/断连/5xx（含 500 JSON）/非 JSON 响应或进程崩溃遗留 `in_flight` | 一律 **`unknown`**（D20/D22）：不自动重 POST；`known_server_id` 非空的直接按快照读回补 `success` 账本闭环；无 `known_server_id` 的只读快照宽窗口查候选存 `in_flight.candidate_json`，候选行在 changes 打 **`origin:"hold"` + `hold:` ref** 让手机挂起防临时双账，人工选 A 绑定 / B1 重放一次 / B2 退回手机 `failed` |
| daemon 并发运行 / cron 重叠触发 | 入口非阻塞 `flock` 未拿到立即退出；`in_flight` PK `(device_id, seq)` 原子 INSERT 认领 + 认领前查 `replay_ledger`/`in_flight` + 进程内同 seq 无并发在途 POST；单 Mac 运行约束（D17） |
| LIST 字典序（`10<2`）或 LIST 超 1000 分页截断 | 所有 LIST **循环处理 `IsTruncated`/`ContinuationToken` 全分页**；outbox/acks key 12 位零填充 seq；daemon 按 `(deviceId, 数值seq)`、手机 acks 按数值 `seq` 排序；changes key 用 `<12位batchSeq>-<13位ts>` 配 `start-after=last_changes_key` 并按 `batchSeq` 数值处理 |
| 灾难重建后 outbox `seq` 复用撞旧账本 | `max_issued_seq` 与插 outbox 同事务持久化分配；`device_state` 在删桶内 `outbox` 前更新；重建取 `max(本地保留, device_state.maxReplayedSeq(404 按 0), 桶内/导回 outbox 最大 seq) + 100`（D18） |
| daemon `state.db` 损坏/丢失（账本或 `batchSeq` 丢失） | 防：`state.db` 每日私有桶备份 + `daemon_state.json` 高水位；有备份恢复置 `state_db_restored_from_backup` 对残留未命中 outbox 先走 `unknown` 核查；无备份全毁 → **人工**隔离桶内残留 outbox、新建 `state.db`（`batchSeq` 取历史最大+1000）、`manifest.epoch +1` 导新 bootstrap；手机发现 `epoch` 变化走情形 C re-bootstrap 并把本地未确认任务转人工核对列表（不自动重推旧任务、不复用旧 seq），见 §8.4.2/§8.4.3 |
| daemon 重复收到同一 outbox（重推/残留） | `replay_ledger` 命中（`success` 或 `failed`）→ 跳过 POST，按账本 `ack_body` 确保 ack 对象存在并清理残留 outbox（D9/D15） |
| ack 丢失 / 桶内 ack 对象异常缺失 | 账本存完整 `ack_body` + `confirmed`；每轮全分页 LIST `acks/`，对 `confirmed=false` 而桶内缺失的从账本重 PUT（D15） |
| 手机应用 ack 成功但 `PUT confirm/` 失败/崩溃 → 下轮重收同一 ack | 手机入口幂等（`outbox.status=='acked'/'abandoned'` 或 `id_map` 已有映射 → 跳过重放 re-key、幂等置 `pending_confirm=1` 继续下一 seq）+ 删插 re-key 可重入 + `pending_confirm` 持久化直到 PUT `confirm` 成功才清（D24） |
| `confirm/` 对象堆积或清理顺序错误丢确认 | 手机仅在有 `pending_confirm` 行时 PUT；daemon 每轮**先处理 `confirm/`**：`state.db` 单事务置 `confirmed=true` → DELETE `acks` →（`ignoredSeqs` 删残留 `outbox`）→ DELETE 该 `confirm` 对象（崩溃重读完全幂等，绝不先删 `confirm`） |
| changes 先于 acks 到达（乱序） | 手机周期内先 acks 后 changes；条件① `(origin in ('replay','hold')) && isPendingRef(replayRef)` 跳过并写 deferred；**补应用只处理 `!isPendingRef(deferred.replay_ref)` 的行**，与本轮未跳行按 `(table_name, record_id)` 取最大 `batch_seq` 合并、事务外取齐批次信封、单事务落库并删已落库 deferred（D11，杜绝同轮无条件落库 B1） |
| 多设备/换机 `replayRef` 误命中 | `isPendingRef` 先校验解析出的 `refDeviceId == sync_state.device_id`，不等直接返回 false；本机查不到对应 `outbox` 行也返回 false（D11/H2） |
| 回放记录在 re-key 前收到后续在线编辑（W2/V1） | 条件② `(table_name, recordId)` 在 deferred 且 `isPendingRef(deferred.replay_ref)` → 跳过并更新 `batch_key`/`batch_seq`（保留原 `replay_ref`）到**实际包含该行的最新批次**；re-key 后补应用按最大 `batch_seq` 落库为最新编辑版本；re-key 完成后的后续编辑（已 acked）正常合并 upsert（V1/V4/V7-1） |
| re-key 撞 PK / 缺服务端字段 / 提前删 deferred | ack 携带 D14 读回的两腿 `transaction` 完整行、`tag_index` 完整行、`notes` 完整行与 `transaction_picture_info` 完整行；re-key 单事务**先删临时行再插 ack 完整行** + `id_map` + `outbox acked`（图片本地缓存写 `offline_picture_cache`），**不删 deferred**；重建路径本地无 `X1` 走分支 B 不覆盖本地已有更新行（D13/V7-1/B3） |
| 补应用版本回退或跨网络持锁失败半落库 | 合并只取 `batch_seq` 最大者（数值比较）；所需批次信封在**事务外**先全部 GET 齐（失败整轮中止、游标不动）再开短事务一次落库删 deferred 推游标（B4/N10） |
| changes 发布在 PUT 后、指纹落库前崩溃（含回退值 A→B→A） | **`pending_batch` 事务性发件箱**（D21）：`pending_batch` 先落 `state.db` 提交后才 PUT；未提交指纹前崩溃则下轮用**同 `object_key` 同 `envelope_bytes`** 重 PUT 直到成功，成功后同事务应用 `hash_delta` 到 `snapshot_row_hash` 并删 `pending_batch`；`pending_batch` 未清前不发新 diff 批次 → `S_{k-1}→S_k→S_{k+1}` 链式不断、打标字节冻结（V7-2/F6 升级） |
| bootstrap 快照与游标错配 / 换机丢增量（M3/B3） | bootstrap 直接序列化完成同轮 diff 发布后的同一份 `S_boot` 内存快照，内嵌当前已发布 `lastChangesKey`/`batchSeq` 与 `epoch`；`manifest.json` 记录 `bootstrapKey`；手机游标只从信封初始化（D16） |
| 本地重算余额 ≠ 服务端 `balance` / 公式错算 / 显示跳变 | 本地 Σ 按 §7.4 精确表（`MODIFY_BALANCE` 用 `related_account_amount`、每行只计自身 `account_id`）；`account.balance` 列保留服务端原值不改写；UI **恒显示本地 Σ**，不一致仅提示（在途含未确认草稿或人工核对，引导回网页版），不回切显示值（D5/N4） |
| 飞行模式首页报错卡片/toast、图片或自定义图标破图 | `services.ts` 单一路由层覆盖模板/账户/分类/详情/profile/概览 5 接口等，2 个复杂统计卡片在 `overview.ts` 本地短路隐藏+文案；图片按 §6.5 三层规则（本地预览/本地缓存用本地 URI；历史图仅 Mac 在线可达且会话凭据有效时填后端 `originalUrl`，否则省略显示占位不发 `/pictures/*`）；`getAllUserCustomIcons` 返回成功空列表回退默认图标（N5/F8/N9/D27） |
| P2 两端改同一笔 | LWW 三元组，败方进 conflict_copy；删除优先；转账整单元 LWW（P2） |

---

## 11. 安全与隐私

### 11.1 git / fork 卫生（已落实）

- `.git/info/exclude` 已含：`docker-data/`、`docker-compose.yml`（签名密钥）、`backup/`、工具目录；新增敏感文件（Android `keystore`、`sync-daemon/config.yaml`、`sync-daemon/state.db*`、APK 构建产物、本地 daemon 快照临时文件）一律加入 `.git/info/exclude` 或确认在 `.gitignore` 内
- **文档公开许可与严格脱敏规则（已拍板：方案与 `plans/reviews/` 允许提交公开 fork）**：可以公开方案与审核报告，但 `plans/` 下文档**只允许写占位符与官方公开示例域名**，严禁写入：
  - 任何真实 **AK/SK、SecretKey、API Token、签名密钥**、JWT/密码；
  - **真实七牛桶名 / S3 空间名 / 子账号 ID / 私有 endpoint 查询串 / 二维码内容**（统一写 `<S3空间名>`、`<子账号AK>` 等占位符；真实值只放本地 `chmod 600` 或 `.git/info/exclude` 忽略的配置文件）；
  - 真实 **Tailscale 主机名（`*.ts.net`）、内网/公网固定 IP、个人邮箱/真实姓名**（本文示例统一 `localhost`/`127.0.0.1` 与占位符）；
  - spike 若把实测结论写进 `plans/`（含审核文件），**只写泛化技术结论**（如“path-style 支持”、“list-type=2 分页实测结论”），不写真实桶名、请求签名串、AccessKey 片段或生产账本里的真实交易明细；
  - push 公开 fork 前用脚本扫一遍 `plans/` 是否匹配密钥模式/`ts.net`/真实桶名并执行 `git status` + `git show --stat` 复核。

### 11.2 凭据、数据最小化与权限（v11 补充）

- **七牛侧**：桶级最小权限子账号密钥（限定专用私有同步桶读写）；手机存 Keystore（通过配置二维码导入，避免手敲与聊天工具明文传输）；可随时在七牛后台吊销轮换
- **API 侧**：API Token 是**账号全权限**（scope 只对 NORMAL token 生效），最小权限在 API 侧做不到。缓解：daemon 只访问 `localhost`（容器映射到本机回环地址，不暴露公网）；token 存 macOS Keychain；可选启用 API Token IP 白名单（`pkg/middlewares/api_token_ip_limit.go`）；发现 401/403 不自动重试刷接口
- **数据最小化**：`user` 表在 daemon 导出快照/changes 时使用 §9.2 列白名单，**绝不把 `password`（密码哈希）、`salt` 同步到七牛或手机本地库**；离线暂存图片经私有桶 `staging_pictures/` 中转，交易成功入账后由 daemon 即删暂存对象，桶内不长期堆积原始图片；自定义图标不镜像
- 泄露影响面：桶内仍有账本明文账目（流水金额/账户/备注）与 `ack_body`，桶必须**私有**、全链路 HTTPS；`daemon-backup/state-*.db.gz` 备份也必须在同一私有桶内，不入 git、不开公开读

### 11.3 设备丢失

应用锁（P2 加 Capacitor 侧锁屏，前端原有 applicationLock 依赖 NORMAL token 加解密，本地模式需单独适配后再开启，P1 不开启应用锁）；手机丢失时立即在七牛后台吊销子账号 AK/SK 切断同步桶访问，并吊销/更换 ezBookkeeping API Token（防 daemon 配置泄露，手机本身不存 API Token——手机只持有七牛桶密钥与配置导入信息，后端 API Token 只在 Mac daemon 本地，攻击面更小）；Android FBE 覆盖本地文件加密。

### 11.4 可选 E2EE（P3）

payload AES-256-GCM，口令派生密钥；信封预留 `enc` 字段。P1 不做（桶私有 + HTTPS）。

---

## 12. Schema 演进治理（v2 框架 + v11 白名单探测）

**事实**：服务端无版本表，xorm `Sync2` 只加列/加索引不删列（审核 B3）。

| 层 | 机制 |
|---|---|
| 服务端 / daemon | daemon 启动对 10 张镜像表做**关键列与列集合探测**（对照 `pkg/models` 编译时已知列集合）：关键列（PK、`uid`、`deleted`、`transaction_time`、`account_id`、`amount`、`related_account_amount` 等）缺失 → **立即停同步并告警**（宁可停不可写坏数据）；发现未知新列 → 记告警提示评估是否纳入镜像/`user` 白名单（未知列不影响快照按已知导出列读取与哈希计算，但手机本地按现有列读写；若上游新业务依赖新列语义则人工评估后升版） |
| 本地 App | `PRAGMA user_version` + 顺序迁移器；本地新增表/列变更必须写迁移并在 §14 测覆盖旧库升级 |
| 协议 | `manifest.json` 的 `schemaVersion` 与信封 `v`：不兼容协议版本 → 停同步提示升级 APK/daemon，不强行解析；`epoch` 负责状态世代隔离（§8.4），与 `schemaVersion`（结构格式版本）职责分开 |

上游合并流程（每 1~2 个月）：`git -c http.proxy= -c https.proxy= fetch upstream` → main 快进 → `android` merge upstream/main（前端冲突主要在 §6.4 允许的文件；`sync-daemon` 因独立 `go.mod` 不碰根 `go.mod`/`go.sum`，Go 依赖合并面最小）→ 检查 `pkg/models` 变更（尤其图片表/交易约束）并补 `src/offline/db` 迁移/白名单/列映射与 `sync-daemon` 编译适配 → 构建 APK + 跑 §14 回归 → push origin `android`（`plans/` 公开前跑 §11.1 脱敏扫描）。原则：**宁可停同步，不可写坏数据。**

---

## 13. Git 工作流（已就绪）

origin = 用户 fork（YohanLiu/ezbookkeeping，push 目标）、upstream = 官方（push 已禁用）；`main` 保持纯净跟上游、`android` 承载 Capacitor + 离线同步开发；代码基线已同步至上游 `6f694f26`（其上仅有 `plans/` 下文档提交，业务代码零改动）。git 全局代理 `127.0.0.1:7897` 未运行时，网络操作用单次 `git -c http.proxy= -c https.proxy= ...` 绕过直连，不改用户全局 git 配置。`plans/2026-12-android-offline-sync.v*.bak.md` 类本地备份若存在勿提交公开 fork（v11 起直接靠 git commit 留档，不再生成未跟踪 `.bak.md`）。

---

## 14. 测试与验收（v11）

- **单测（纯逻辑可脱离真机跑）**：
  - 临时负数 ID 分配（`MIN-1`：连续分配、跨表 `tag_index_id` 独立、重启后、时钟回拨后、删除中间行后均不撞 PK）与 int64 字符串往返（>2^53 的 63bit ID 精确不丢位）；
  - `isPendingRef` 全分支（普通 ref 与 `hold:` 前缀；本机/他机 `deviceId`；outbox 状态 `pending`/`pushed`/`failed`/`acked`/`abandoned`/查无此行；非法 ref 格式）；
  - 跳过条件①/②与 deferred UPSERT（条件②保留原 `replay_ref`、只在实际含该行的批次更新 `batch_key`/`batch_seq`）+ **补应用谓词 `!isPendingRef`** + 按 `batch_seq` 数值合并去重（构造 `batch_key` 字典序与 `batchSeq` 不一致的输入验证只用数值）；
  - re-key 分支 A（有 `X1` 删插，含 `picture_info` 与 `offline_picture_cache` 关联）与分支 B（无 `X1` 不覆盖本地已有更新行、缺行插入）与重复 ack 入口幂等；`outbox` 状态机（`failed` 才可重试/放弃、重试新 `seq` 沿用 `local_id` 与 `offlinePictures`、旧行 `abandoned`）与 `pending_confirm` 清零条件；
  - **D26 草稿改删闸门（`pushed_once`）**：`pushed_once=0 AND status='pending'` 时改金额/时间/标签/图片列表（含转账↔非转账切换）只更新同一 `seq` 行；`pushed_once` 一旦置 1 即使 PUT 失败保持 `status='pending'` 也不允许改 `payload`、删草稿被拒；模拟 PUSH 与编辑并发交错验证锁顺序无竞态；
  - **D27 图片幂等映射与三层预览 URL**：`uploaded_picture_map` 命中不重传、`finalPayload.pictureIds` 按声明顺序填入、`payloadHash`（原始 `payload`）与 `in_flight.payload_hash`（`finalPayload`）区分；`pictures` 组装对“本地草稿预览/本地缓存/在线历史图/离线省略”四种情形输出正确的 `originalUrl` 或省略，绝不手拼 token；
  - **Σ 精确公式**（非期初 `MODIFY_BALANCE` 用 `related_account_amount`、跨币种转账两腿 `Amount` 按各自 `account_id` 计、软删行排除、本地临时行包含）且 `account.balance` 列不被改写；
  - `TransactionInfoResponse` 组装映射（DB type 5→API type 4 与字段映射、`time` 秒 vs `timeSequenceId`、按 `pushed_once` 条件给 `editable`）；
  - `isTooMuch` / 顺延逻辑对拍构造（用物理行包括软删行占槽）与 D20 结果分类器（200 success、400 JSON、401 JSON、500 JSON `ErrOperationFailed`、502 HTML、超时 EOF → 前三类非 5xx 4xx 进 `failed`、后三类进 `unknown`）；
  - `pending_batch` 状态机（同 key 同字节重发、`hash_delta` 只在 PUT 成功后提交、`last_issued_batch_seq` 单调）；`user` 白名单过滤与 BLOB 列 UTF-8 原字节往返哈希稳定。
- **集成与故障注入（双端模拟 + 测试桶/MinIO + 本地测试容器）**：
  - §5 P1 验收中全部加粗专项测试逐项自动化/半自动化（重复回放、容器重启去重失效、服务端 goroutine 延迟完成、`unknown` 全程 0 自动重 POST、`hold` 挂起防 X/Y 与确认后释放、两表互斥、`pending_batch` A→B→A、bootstrap 同源游标 A→B→A、乱序 ack 跨多轮未到 + 批次 M 新编辑合并、ack 重收与 `confirm` 崩溃恢复、>1000 LIST 分页与 `confirm/` 消费清空、`epoch` 重置隔离与人工核对重记、整库恢复与全新安装两条恢复路径）；
  - LIST 分页分页大小强制设为 2 或小页模拟 `IsTruncated` 多页（不用真造百万数据也能全覆盖分页逻辑，再补一次真 >1000 对象测试桶验证）；
  - 进程 kill 点矩阵：daemon 在**图片上传返回 200 后、`uploaded_picture_map` 落盘前/后**各 kill 一次（验证图片阶段 `unknown` 快照查 `transaction_id=0` 候选核查、不盲目重传）、在 `in_flight` INSERT 后 POST 前、POST 响应收到后 `known_server_id` 落盘前/后、`pending_batch` 落盘后 PUT 前/PUT 成功后提交 `snapshot_row_hash` 前/提交后各 kill -9 一次；手机在本地 re-key 提交后 PUT `confirm` 前、PUSH 置 `pushed_once=1` 后 PUT outbox 前被杀、changes 合并事务外 GET 中途断网各测一次（验证 `pushed_once=1` 后草稿锁定、暂存图已 `uploaded` 的下次跳过补传直接推 outbox）。
- **对拍**：N 轮同步（含正常顺序、乱序注入、`unknown` 人工处理后、重试/放弃后）且所有 `outbox` 进入终态无在途后，手机本地镜像表与官方库快照**逐表逐行按主键 diff 为零**（`deleted`、两腿字段、`tag_index`、`notes`、`created_unix_time` 等全部一致；`user` 按白名单列 diff），各账户本地 Σ 与 `account.balance` 一致（无历史漂移时），手机 UI 显示余额与服务端一致。
- **手工回归**：§5 P1 清单全过 + 网页版完全正常未受影响 + APK 冷启动飞行模式可进且**对未缓存历史图无任何 Mac 图片请求**（本地草稿图/本地缓存图只读本地文件）+ 断网重连自动追平。

---

## 15. 风险登记册（v11）

| 风险 | 等级 | 缓解（对应决策/章节） |
|---|---|---|
| ID 映射缺失 / re-key 失败 → 重复记账 | 高 | 临时负数 ID（事务内 `MIN-1`）+ 持久化 `replay_ledger` + 删插式幂等 re-key（D13/D24）+ ack 完整行自给 + 重复回放验收 |
| **乱序 changes/ack 导致双账或卡死（v8 曾被无条件补应用击穿）** | 高 | 先 acks 后 changes + 统一 `isPendingRef`（含 `deviceId` 校验）条件①② + **补应用仅处理 `!isPendingRef` 的 deferred** + `batch_seq` 最大合并单事务落库（D11）；§5 多轮乱序强测 |
| **崩溃恢复盲目重 POST → 重复记账（内存去重不可靠）** | 高 | D20/D22 `unknown` 禁自动重 POST；`known_server_id` 已知 ID 自动补账；未知结果快照只读查候选 + `hold:` 挂起防手机临时双账 + 人工确认（§9.2.1）；G6 对齐 |
| **daemon 回放漏时区头必被服务端拒（N1）** | 高→已闭环 | D6/D20 强制 `X-Timezone-Offset: <payload.utcOffset>`（分钟）；§16.2 第 2 项 spike 与 §5 验收实测确认 |
| **离线账早于账户 `MODIFY_BALANCE` 被拒（N2）** | 高→已闭环 | §1.1/N6/§10 写明 `:2755-2769` 约束；daemon 快照预检原因码 `before_balance_modification`；用户确认改时间新 `seq` 重试或放弃，禁静默改时间 |
| **deferred 清理时机错误 → 字段缺失或提前落库（V7-1/V10-B1）** | 高 | re-key 永不删 deferred（D13）；补应用过滤 `!isPendingRef(r.replay_ref)`（D11）落库后同事务删 deferred；ack 完整行双保险 |
| **补应用把新编辑覆盖回旧版（B4）** | 高 | `(table_name, record_id)` 主键单行 UPSERT + 按 `batch_seq` 数值取最大合并 + 事务外取齐信封再单事务落库 + 游标单调推进 |
| **changes 发布崩溃窗口漏批/丢 replay 标/A→B→A 断链（V7-2/F6 升级）** | 高 | `pending_batch` 事务性发件箱（D21）：同 key 同字节重发至 PUT 成功 → 同事务推进 `snapshot_row_hash`；打标冻结在 `envelope_bytes` 中 |
| **bootstrap 快照与游标不一致（M3/v10-B3）** | 高 | 同源 `S_boot` 直接序列化 + 内嵌当前已发布游标与 `epoch`（D16）；`manifest.bootstrapKey` 定位；手机只从信封初始化游标 |
| **`state.db` 全毁丢账本或 `batchSeq` 回退锁死手机（N8）** | 中-高 | `state.db` 每日私有桶备份 + `daemon_state.json` 高水位 + `state_db_restored_from_backup` 未命中项走 `unknown` 核查 + 无备份时人工 `epoch+1` 隔离重建与手机 re-bootstrap 人工核对（D25/§8.4.3） |
| **灾难重建 outbox `seq` 复用撞账本（F2）** | 高→低 | `max_issued_seq` 同事务分配 + `device_state` 先写后删 outbox（404 按 0）+ 多源 max + 100 余量（D18） |
| **失败重试撞旧账本空转 / 放弃残留脏行（N5）** | 高→低 | D23 闭环状态机：重试新 `seq` 沿用 `local_id`、旧行 `abandoned` 通知 `ignoredSeqs`；放弃仅限 `failed` 清临时行；`unknown` 禁直接重试/放弃 |
| **ack 重收非幂等撞 PK 队头阻塞（N6）** | 高→低 | D24 入口幂等短路 + 删插可重入 re-key + `pending_confirm` 持久化清零闭环 |
| **`unknown` 候选在人工确认前同步到手机造成临时双账（修稿自查）** | 中→低 | `origin:"hold"` + `replayRef:"hold:<dev>:<seq>"`（D19）配合 `isPendingRef`（`status IN ('pending','pushed')`），核查结论出来立即释放不卡死 |
| **多设备 `replayRef` 误命中（v10-H2）** | 中→低 | `isPendingRef` 首查 `refDeviceId == sync_state.device_id`、查不到 `outbox` 返回 false（D11） |
| **S3 LIST 超 1000 单页截断静默漏同步 / `confirm/` 堆积（N3）** | 高→低 | 全 LIST 强制分页（§8.1）+ changes key `batchSeq` 前置与 `start-after` + `confirm/` 有确认才发、消费即删按序清理（D25） |
| **daemon 并发/重叠运行 → 双 POST 或 `batchSeq` 争抢（F1）** | 高→低 | 单机 `flock` 非阻塞 + `in_flight` 原子 INSERT + 账本/`in_flight` 双查 + 进程内同 seq 无并发在途 POST（D17）；`batchSeq` 由单实例串行 `pending_batch` 分配 |
| **软删抓不到 → 手机永不删账（B1）** | 高→低 | 快照逐表行哈希 diff（含 `deleted` 列）生成 changes（D8），不用 `updated_unix_time` 扫描 |
| **ack 缺字段 / 时间取错秒字段（B2/M1）** | 高→低 | D14 整批后统一快照读回完整行；`serverTransactionTime` 取 `transaction_time` 序列值不取秒 `time`；`payload.time` 恒 Unix 秒 |
| **服务端顺延时间未回传 / 同秒槽位边界误判** | 中 | D12/D14 ack 回传服务端最终 `transaction_time`；§7.5 精确槽位口径（含软删占槽、第二腿无重试）+ §5 物理行槽位测试 |
| **余额两套真值跳变或 Σ 列引用错算（F5/N4）** | 中→低 | D5/§7.4 恒显示本地精确 Σ，`account.balance` 仅作服务端对照基准不被覆盖，漂移仅告警；跨币种 Σ 单测对拍 |
| **前端适配漏调用点 / 鉴权 reload / 图片或图标破图（F8/N9）** | 中→低 | `services.ts` 单一路由层 + 模板/profile/详情/自定义图标全清单覆盖（§6.4）；适配器 `await dbReady`；本地模式短路鉴权清态 reload 与 token 刷新；图片三层规则只在本地 URI 或在线有效 `originalUrl` 时给值、否则省略显示占位 + 自定义图标空列表回退（§6.5/D27） |
| **本地草稿改与在途 PUT 并发导致旧内容入账（D26）** | 中→低 | `pushed_once` 在 PUT 发起前本地事务先置 1 且永不回 0；编辑/删除事务内复核 `status='pending' AND pushed_once=0` 不满足即拒绝；PUT 失败后重推的是锁定未变的 `payload`（§7.3 第 7 点） |
| **离线暂存图在 daemon 重试/崩溃时重复上传或成孤儿图片（D27）** | 高→低 | 手机端先传齐暂存图再推 outbox；daemon 用 `uploaded_picture_map` 按 `staging_key` 持久化幂等，拿到 ID 立即落盘；`picture_upload` 阶段 `unknown` 查快照 `transaction_id=0` 候选人工确认不盲传；重试沿用 `stagingKey`；放弃时 `remove_unused` 清理（只限 `transaction_id=0`） |
| **Mac 在线看图时 `<img>` 图片 token 非法 401 破图（D27）** | 中→低 | 不手拼 `?token=`：通过后端只读交易查询接口拿服务端拼好派生 picture token 的 `originalUrl`；会话 token 失效只降级为占位不 `reload`；离线一律省略 URL（§6.5） |
| **密码哈希/盐进入七牛或手机库（N9）** | 中→低 | `user` 表列白名单剔除 `password`/`salt`（§9.2）+ 验收断言不含敏感列（§11.2/§5） |
| **七牛 S3 签名/分页/覆盖语义兼容性不确定** | 中 | spike 先行（D10）；`pending_batch` 重发依赖“同 key PUT 覆盖语义”（标准 S3 覆盖写，spike 实测确认；若开启桶版本控制需确认 LIST 默认行为只返回最新版本） |
| **cron 频率过高或与 Joplin 共用账号额度超限** | 中 | cron ≥ 5 分钟硬约束（1 分钟仅本协议 3 前缀 LIST 约 13 万次/月）；七牛免费额度为**账号级共享**需与 Joplin 合并计量（§8.5），必要时把 daemon cron 放宽至 10–15 分钟 + 配额监控 |
| **外部直读生产库撞锁 / hot journal** | 高→低 | Backup API 快照到临时文件（D8/§9.2），失败本轮跳过下轮重试，不碰生产库 journal |
| **上游重构前端/改表结构** | 中 | 改动收口 `services.ts` + 少量定点 store 适配（§6.4 表）+ 列探测停同步（§12）+ 小步勤合并 |
| **手机时钟错乱** | 低 | 临时 ID 用 `MIN-1` 不依赖时钟；P1 无 LWW 时间裁决不受影响；本地序号仅展示；P2 LWW 用 HLC |
| **API Token 泄露（账号全权限）** | 中 | 仅存 Mac localhost + Keychain + IP 白名单可选（§11.2）；手机不持有 API Token |
| **keystore 丢失 / Mac 磁盘损坏** | 中 | keystore 异地备份私有桶（§6.3）；任务 1 先手动备份生产库 db 上七牛（立即做），落地后桶内天然有快照/changes/私有备份 |

---

## 16. 已拍板确认事项与 spike 验证项（v11 定稿）

### 16.1 需求方已拍板事项（2026-12-30 全部确认完毕，不再待定）

1. **七牛桶与凭据（用户自配，步骤已提供）**：在七牛控制台新建**专用私有桶**（标准存储、私有读写、不开防盗链/IP 白名单拦截，与 Joplin 桶隔离），配 **IAM 子用户（编程访问）+ Bucket Policy 最小权限**（仅授权该桶的 List/Get/Put/Delete，跨桶拒绝，模板见 §8.1）；S3 Endpoint 用官方 `https://s3.<region>.qiniucs.com` 格式、Region 填 Region ID、桶访问名以空间概览的 **S3 空间名** 为准。密钥放本机非仓库 `chmod 600` 文件（建议 `~/.config/ebk-sync/credentials.env`），**不贴聊天、不入 git、不进公开文档**；手机端经配置二维码导入 Keystore。
2. **P1 功能范围（已确认）**：
   - 手机新增收入/支出/转账（含模板新建），在线离线恒走本地库 + outbox；**禁离线新建 `MODIFY_BALANCE`**；
   - **纯本地未上传草稿（`status='pending' AND pushed_once=0`）允许手机本地改/删**（D26）；已开始上传或已同步旧记录手机端禁改删（去网页版改）；
   - **离线传图纳入 P1**（D27：手机先传七牛 `staging_pictures/` 暂存再推 outbox，daemon 用 `uploaded_picture_map` 幂等搬进后端再填 `pictureIds` 建交易，Mac 关机也可传图）；
   - **看图规则（已确认）**：本地未同步草稿图与本地已缓存图用手机本地文件预览（自己拍的图 Mac 关机也能看）；**历史服务端图片在 Mac 在线可达且会话凭据可用时正常显示，离线/不可达时显示占位**（不发 Mac 图片请求、不破图）；
   - 首页 5 个概览/列表接口走本地 repo，2 个复杂统计卡片本地短路隐藏/占位。
3. **daemon 语言与零侵入边界（已确认）**：**Go**（自择最优且易维护）；`sync-daemon/` 使用**独立 `go.mod`** 不修改根目录 `go.mod`/`go.sum`；后端官方 Docker 镜像与 `docker-compose.yml` 零改动。
4. **`unknown` 人工核查兜底（已接受）**：接受为守住 G6“零自动重复记账”的 `unknown` 人工核查交互——`known_server_id` 已知 ID 崩溃恢复全自动补账；只有未拿到 HTTP 200 的未决请求需用户在 Mac 本地核查页点一次确认。
5. **文档公开范围与脱敏（已确认）**：方案文档与 `plans/reviews/` 审核报告**都可以公开提交到公开 fork**，但必须严格按 §11.1 脱敏：真实桶名/S3 空间名/子账号标识/AK/SK/API Token/签名密钥/真实 Tailnet 主机名/IP/个人身份明细/真实账目明细一律不入公开文档（真实值只留本地私有配置）。
6. **spike 环境隔离（已确认）**：任务 1 用 Online Backup API 把生产库快照备份上七牛（生产容器不停机）；任务 2 的所有写接口 spike 在**独立临时 Docker 测试容器**（挂生产库副本与独立 `storage` 目录、映射 `127.0.0.1` 独立端口）上执行，生产容器**零测试交易、零测试墓碑污染**；生产容器只做只读 Backup 快照测试。
7. **当前阶段执行边界（已确认）**：本次先把上述确认项写回方案定稿并本地 commit；**本轮不执行备份上传、spike 或开发编码**，待用户配好七牛桶并提供非敏感参数、放好本地密钥后明确开工再启动任务 1–2。

### 16.2 spike 必须实测清单（D10；写接口一律在独立测试容器跑，记录结论时脱敏）

1. **七牛 S3 与子账号权限实测**（在专用同步桶的隔离测试前缀下或测试桶做，测完清理测试对象）：SigV4 签名、path-style（默认）与 virtual-host、Region 填法、`If-Match` 条件写支持情况；`LIST` 单页上限、`list-type=2` 与 `continuation-token`/`start-after` 分页实测（同时观察传统 `marker` 行为）；同 key PUT 覆盖写语义（确认未开启版本控制导致 LIST 重复版本）；DELETE 不存在 key 返回码；Bucket Policy 是否准确放行 `s3:ListBucket`/`s3:GetBucketLocation`/`s3:GetObject`/`s3:PutObject`/`s3:DeleteObject` 且**跨桶访问（如 Joplin 桶）返回 403**；daemon 配置不含建桶权限时不会尝试 CreateBucket；核对七牛控制台当月**账号级**已用免费请求额度（含 Joplin）。
2. **回放交易 HTTP 契约与 D20 判据实测**（独立测试容器）：带 `X-Timezone-Offset` 创建成功、缺头报 `ErrClientTimezoneOffsetInvalid`；响应 `id`/`timeSequenceId`（序列值）/`time`（秒）；`EnableDuplicateSubmissionsCheck` 实测配置值与去重命中返回体；人为构造 **4xx**（分类不存在/金额非法/账户类型不符）确认返回 JSON `errorCode` 且快照无残留行；确认 `ErrOperationFailed`（500）路径按 D20 归 `unknown` 不误自动重放；带服务端 `pictureIds` 创建交易在 API Token 下返回成功且 `originalUrl` 为空串不报错（验证 `GetTransactionPictureToken` 非 NORMAL 返回空逻辑）。
3. **图片上传与清理接口实测**（独立测试容器）：API Token 调 `POST /api/v1/transaction/pictures/upload.json`（multipart `picture` + `clientSessionId`）返回 200 与 `pictureId`；超 `max_transaction_picture_size` 与非法扩展名确认返回 4xx JSON `errorCode`；`remove_unused.json` 只软删 `transaction_id=0` 图片；先传图再建交易后快照 `transaction_picture_info.transaction_id` 正确绑定到主腿；模拟图片上传超时故障注入后快照查 `transaction_id=0` 近期候选的准确性；确认 `max_transaction_picture_size` 在当前测试容器配置中的具体数值。
4. **`MODIFY_BALANCE` 反向约束与 `TransactionEditScope` 实测**（独立测试容器）：账户存在一条 `MODIFY_BALANCE` 后回放更早时间普通交易确认返回 400 `ErrCannotAddTransactionBeforeBalanceModificationTransaction`；确认当前账号 `transactionEditScope` 值（默认 `ALL`）及受限值对老时间回放的拒绝行为。
5. **Backup 快照实测**：mattn/go-sqlite3 Online Backup 与 `VACUUM INTO` 对比（cgo、锁窗口、耗时、临时文件清理）；生产容器正常在线时**只读快照**与后端并发写的 SQLITE_BUSY 概率实测（不写测试数据）；D14 快照一次读出两腿/`tag_index`/`notes`/`picture_info` 全字段核对。
6. **SQLite 本地驱动与 int64/分页实测**：`@capacitor-community/sqlite` 对十进制字符串参数绑定到 INTEGER 列、`CAST(id AS TEXT)` 读取是否精确支持 63bit ID；`notes.content` 与 `account.extend` BLOB UTF-8 字节往返一致；7000 行 bootstrap 建库与全量 Σ 耗时实测。
7. **前端本地适配契约实测**：§6.4/§7.1.1 方法清单 camelCase 入参与 result 结构核对（模板 `tag_ids`、月度 `{items,totalCount}`、草稿 `editable` 与本地 `modifyTransaction`/`deleteTransaction` 分流、图片三层 `pictures` 组装）；浏览器/真机飞行模式冷启动抓包确认无 Mac `/api` 写请求、未缓存历史图无 `/pictures/*` 请求、无自定义图标远程请求、无 toast/未捕获 rejection；Mac 在线模式下实测用有效会话 token 调后端只读查询接口拿到的 `originalUrl` 能被 `<img>` 正常加载、token 失效时刷新一次失败降级占位且不触发 `location.reload()`。

---

## 17. P1 实施任务分解（v11 重排）

复杂度：S（小）/M（中）/L（大）。执行顺序按“先备份、再 spike、按实测微调后并行开发”：轨道 A（前端离线核心）、轨道 B（Capacitor 壳）、轨道 C（daemon）在任务 3 完成后**并行推进**，避免把 daemon 排在 APK 之后串行等待。

| # | 任务 | 轨道/复杂度 | 具体交付内容（对应章节） |
|---|---|---|---|
| 1 | **手动备份生产 db 上传七牛私有桶**（在线 Backup API 快照后上传，不停生产容器，不直拷正写 db 文件） | 前置 / S | 生产账本异地备份落私有桶（本地私有配置读凭据，不进 git）；验证备份文件可打开完整性（`PRAGMA integrity_check`）并记录当月账号级额度基线（§8.5/§15） |
| 2 | **spike 实测（§16.2 第 1–7 项）** | 前置 / M | 用生产库副本 + 独立 `storage` 目录启动**独立测试容器**跑全部写接口 spike（时区头/4xx vs 500/去重开关/图片上传 API Token 与 4xx/`remove_unused`/`MODIFY_BALANCE` 反向约束/同秒槽位），生产容器只做只读快照测试；七牛 S3 签名/分页/覆盖写/Bucket Policy 跨桶拒绝实测；SQLite 63bit 字符串绑定精度验证；结论脱敏记录（不写真实桶名/密钥） |
| 3 | 按 spike 结果定稿 S3 客户端实现、图片选择/压缩参数与 daemon 快照读取库，必要时微调本稿 | 前置 / S | 更新 §8.1 S3 客户端选型、§6.2 图片参数（如是否需要压缩控流量）与 §9.2 快照实现细节；若实测推翻假设同步更新 §3 决策 |
| 4 | **`src/offline/db` 本地库与迁移器** | A / M | 10 张镜像表建表（列名 snake_case 对齐，`transaction` 不建 `UNIQUE(uid,transaction_time)`、保留 `transaction_id` PK；`user` 按白名单列建表）、`sync_state`/`outbox`（含 `pushed_once`、`offline_pictures_json`、`pending_confirm`）/`id_map`/`deferred_replay`/`offline_picture_cache`/`conflict_copy` 建表 DDL（§7.2）、`PRAGMA user_version` 迁移器、int64 字符串绑定与 `CAST(... AS TEXT)` 读取封装、`dbReady` Promise（§7.1/§7.2） |
| 5 | **`src/offline/repo`、图片组装与聚合映射** | A / L | 本地流水查询与 §7.1.1 精确分页/筛选/月度时区过滤、`TransactionInfoResponse`（`editable` 按 `pushed_once` 条件、`pictures` 按 §6.5 三层规则与 `originalUrl` 在线获取缓存、DB/API `type` 转换）与模板 VO 组装、`macReachable` 探测与会话 token 只读刷新降级（不 reload）、§7.4 精确 Σ 计算与缓存失效（不改 `account.balance` 列）、首页概览本地聚合 5 接口 |
| 6 | **本地模式路由与生命周期接入（`services.ts` / `MobileApp.vue` / `userstate.ts` / `vite.config.ts` / `overview.ts` 定点）** | A / M | `EBK_OFFLINE=1` 构建变体与 SW 不注册；`userstate.ts` 本地设备会话与二维码配置持久化导入（及可选后端在线会话 token 存 Keystore 供在线看图）；`services.ts` 本地路由表（§6.4 全部读方法 + `getAllUserCustomIcons` 空列表 + `getProfile` + `addTransaction` + **仅满足 D26 条件的草稿 `modifyTransaction`/`deleteTransaction`**）、其他写方法硬拒绝、鉴权错误清态 reload 与 token 刷新队列短路、适配方法 `await dbReady`；`MobileApp.vue` 跳过启动强制 `refreshTokenAndRevokeOldToken`、初始化本地库与网络/同步触发；`overview.ts` 2 个统计卡片本地短路 |
| 7 | **`src/offline/outbox` 与 `src/offline/pictures` 本地草稿、改删与暂存图队列** | A / M-L | 离线新增单事务（`MIN-1` 临时 ID、本地 `transaction_time`、选图拷入私有目录与 `offline_pictures_json`、`max_issued_seq+1` 同事务分配 seq、写 `outbox`）；D26 本地草稿改/删事务（事务内复核 `status='pending' AND pushed_once=0`）；PUSH 认领先置 `pushed_once=1` 锁定 payload 的状态流转与暂存图补传队列；D23 `failed` 重试（新 `seq` 沿用 `local_id` 与暂存图 `key`、旧行 `abandoned`）与放弃状态机；“含未确认/失败草稿”余额提示与本地图片预览集成 |
| 8 | **`src/offline/sync` S3 客户端与同步协议引擎** | A / L | S3 客户端（PUT/GET/LIST/DELETE 含二进制对象、SigV4、**所有 LIST 全分页封装**）；每轮 GET `manifest` 核对 `epoch`（`If-None-Match`）与 epoch re-bootstrap；首启拉同源 bootstrap 建库；PUSH outbox（**先把 `offline_pictures_json` 未传暂存图 PUT 七牛并标记 `uploaded`，全部就绪后再推 outbox**，外层带 `offlinePictures`）；PULL acks（入口幂等、`pending_confirm`、含 `picture_info` 与 `offline_picture_cache` 的分支 A/B re-key）；PULL changes（含 `picture_info` 的 `isPendingRef`/合并补应用/游标推进）；PUSH `confirm`（`ackedSeqs`/`ignoredSeqs` 与成功清零）；§8.4.2 灾难恢复 |
| 9 | **`android-app/` Capacitor 工程、构建与签名** | B / M | `capacitor.config.ts`（不设 `server.url`、SW 禁、`allowMixedContent:false`——注意历史图片 `originalUrl` 为 HTTPS 后端域名，本地文件 URI 用 Capacitor 白名单允许 scheme）、`cap add android`、`build-assets.sh`（含 `server_settings.js` 兜底）、自签 keystore（仓库外保管+异地备份）、`assembleRelease` 与 sideload 安装验证（§6.2/§6.3） |
| 10 | **`sync-daemon/` daemon 核心（独立 Go module）** | C / L | 独立 `go.mod` 与 Go 工程配置（Keychain/600 权限）；`flock` 与持锁主循环；自有 `state.db` 含 `replay_ledger`（含 `uploaded_picture_ids`）/`in_flight`（含 `stage`、`known_server_id`）/`pending_batch`/`snapshot_row_hash`/`daemon_meta`/`uploaded_picture_map` 与互斥事务迁移；**前置图片搬运阶段**（从七牛 GET 校验 sha256 → 调后端图片上传 → 落 `uploaded_picture_map` → 组装 `finalPayload`）与 `ignoredSeqs` 时 `remove_unused` 清理；保序串行 POST `finalPayload`（时区头、60s 超时、MODIFY_BALANCE 预检）与 D20 三分；`known_server_id` 自动补账 + D14 含 `picture_info` 快照读回发完整 ack；D15/D18/D21/D19（含 `picture_info` 与 `stage` 分流）与 `confirm/` 顺序处理；§9.2.1 交易与 `picture_upload` 两类 `unknown` 快照查证与人工指令执行；每日 `state.db` 备份私有桶与恢复保护 |
| 11 | **配置二维码 + daemon 本地核查状态页 + 手机同步状态简版页** | C / S-M | daemon 生成导入二维码（含桶参数/AK/SK/deviceId/uid，二维码图片本地显示不落 git 不打印公开日志）；`127.0.0.1` 本地状态页/CLI（分类展示交易 `unknown` 与图片阶段 `unknown` 候选、人工指令经持锁主循环执行）；手机同步状态页展示 outbox 计数（可改本地草稿数/上传中/核查中/failed 可重试放弃）、“从云端恢复的待同步任务”与 `epoch` 重置待核对列表（§8.4.2/§10） |
| 12 | **单测 + 双端集成对拍 + §5 P1 全量验收 + 公开前脱敏审查** | 汇合 / M | §14 单测与故障注入矩阵全过、N 轮后逐表 diff 为零（含 `transaction_picture_info`）与 Σ 对拍、§5 全部验收（含 D26 草稿改删、D27 离线传图与三层看图）勾完；`git status` 与 `.git/info/exclude` 复查无数据/密钥/keystore/`state.db` 泄漏；按 §11.1 规则扫描 `plans/` 脱敏后提交 |

依赖关系：任务 **1 → 2 → 3** 串行前置；3 完成后 **轨道 A（4 → 5 → 6/7 可并行 → 8，6 与 7 依赖 4/5 的接口契约）**、**轨道 B（9）**、**轨道 C（10 → 11 的 daemon 部分，手机侧 UI 与 6/8 对接）** 并行推进；任务 **8、10** 完成后进入 **11 联调整合 → 12 全量验收**（12 必须 1–11 全部就绪）。

---

## 附录 A：关键代码证据（行号按 `6f694f26` 校正；当前 HEAD 业务代码与 `6f694f26` 完全一致）

| 事实 | 证据 |
|---|---|
| 服务端强制重分配 ID/时间戳 | `pkg/services/transactions.go:599-608` |
| 创建请求无 id、有 `clientSessionId`/`utcOffset`/`time` | `pkg/models/transaction.go:165-181` |
| UUID 位布局 32+4+8+19 | `pkg/uuid/internal_generator.go:64,132-138` |
| 期初余额 = `MODIFY_BALANCE` 流水（`Amount == RelatedAccountAmount`） | `pkg/services/accounts.go:279-294`（`:283,287-289`） |
| 非期初 `MODIFY_BALANCE` 差额计算：`RelatedAccountAmount = Amount - 当前balance` | `pkg/services/transactions.go:2747-2754` |
| **普通交易不能早于账户既有 `MODIFY_BALANCE`（转账含目标账户）** | `pkg/services/transactions.go:2755-2769`（`:2759` 含 `(account_id=? OR account_id=?)`，`:2761` `transaction_time>=?`，`:2768` 返回错误）；错误定义 HTTP 400 见 `pkg/errs/transaction.go:35` |
| 账户余额增量维护（`:2890` `MODIFY_BALANCE` 加 `RelatedAccountAmount`，`:2903/2916/2929/2942` 加减 `Amount`/`RelatedAccountAmount`） | `pkg/services/transactions.go:2887-2954,2959-2981` |
| **服务端从流水 Σ 余额口径：每行只计入自身 `AccountId`；`MODIFY_BALANCE` 加 `RelatedAccountAmount`，`TRANSFER_IN` 加 `Amount`** | `pkg/services/transactions.go:145-155,240-250`；删除时反向回滚 `:2035-2085` |
| 转账第二腿行字段：`Type=TRANSFER_IN(5)`、`AccountId=原RelatedAccountId`、`Amount=原RelatedAccountAmount`、`RelatedAccountAmount=原Amount`、`RelatedId=原TransactionId` | `pkg/services/transactions.go:2215-2252`（`:2220,2230,2233,2237-2241`）；DB 常量 `pkg/models/transaction.go:59-64` |
| `TransactionInfoResponse` 无 `relatedId`/`TagIndexId`；`Time` 秒、`TimeSequenceId` 序列值；`TRANSFER_IN` 翻转 source/destination | `pkg/models/transaction.go:429-451`（struct 无 relatedId），`:657-699`（`:651` `ToTransactionType`、`:663-672` 映射、`:685,688` `TimeSequenceId`/`Time`）；`TransactionDbType.ToTransactionType` `:85-99` |
| 前端 `Transaction` 同时含 `timeSequenceId`（string）与 `time`（number），`Transaction.of` 从 `timeSequenceId`/`time` 赋值，`toCreateRequest.time` 为秒 | `src/models/transaction.ts:15-22,47-51,235-252`（`:239` `time: this.time`），`:324-342`（`:327` `timeSequenceId`、`:330` `time`、`:360` `if (transactionResponse.pictures)`） |
| `UNIQUE(uid, transaction_time)`；`transaction_id` PK | `pkg/models/transaction.go:128-134`（本地只去掉 UNIQUE 时间索引保留 `transaction_id` PK） |
| 10 张镜像表 PK 字段与列名（`user.uid`/`account.account_id`/`transaction.transaction_id`/`category.category_id`/`tag.tag_id`/`tag_group.tag_group_id`/`tag_index.tag_index_id`/`template.template_id`/`notes.transaction_id`/`picture_info.picture_id`） | `pkg/models/user.go:91`、`account.go:77`、`transaction.go:128`、`transaction_category.go:20`、`transaction_tag.go:5`、`transaction_tag_group.go:5`、`transaction_tag_index.go:5`、`transaction_template.go:43`、`transaction_notes.go:9`、`transaction_picture_info.go:15` |
| `time` 秒与 `transaction_time` 序列换算 | `pkg/utils/datetimes.go:520-532` |
| SQLite 连接串零 PRAGMA（非 WAL）与默认 SnakeMapper（未 SetMapper） | `pkg/datastore/datastore_container.go:96,146-148` |
| 无版本表，`Sync2` 演进 | `pkg/datastore/database.go:92-93`、`cmd/database.go:45-201` |
| clientSessionId 去重：开关 `duplicate_submissions_interval > 0`、默认 300s、go-cache 内存、`Get`/`Set` 无 mutex、API 查→建账→写缓存顺序 | `pkg/settings/setting.go:1071-1080`、`conf/ezbookkeeping.ini:497`、`pkg/duplicatechecker/in_memory_duplicate_checker.go:23,30-43,42`、`pkg/api/transactions.go:1387-1429`（`:1388` Get、`:1420` Create、`:1429` Set） |
| 去重命中分支不补 `Notes`（正常创建分支 `:1431` 补） | `pkg/api/transactions.go:1402` vs `:1431` |
| `CreateTransaction` 包在 `DoTransaction`，`fn` 报错 `Rollback`、`Commit` 在最后 | `pkg/services/transactions.go:644-646`、`pkg/datastore/database.go:59-66` |
| 错误响应按 `HttpStatusCode` 输出 JSON；业务拒绝 400，`ErrOperationFailed`/`ErrDatabaseOperationFailed` 为 500 | `pkg/utils/api.go:59-69`（`:68`）、`pkg/errs/transaction.go:14,24,35`（400）、`pkg/errs/global.go:11`、`pkg/errs/database.go:12`（500） |
| 创建接口强校验时区头：`X-Timezone-Name` 优先、否则 `X-Timezone-Offset`（分钟，`Atoi` 失败报错） | `pkg/api/transactions.go:1287-1291`、`pkg/core/context_web.go:28,31,221-239,258-274`；前端 axios 发送这两个头 `src/lib/services.ts:258,266` |
| 创建交易路由 `POST /api/v1/transactions/add.json` | `cmd/webserver.go:323`（`apiV1Route := apiRoute.Group("/v1")`）、`:404`；前端调用 `src/lib/services.ts:698-699`（`v1/transactions/add.json`） |
| 插入冲突→`sameSecondLatest+1` 重试一次；`sameSecondLatest == max-1`(`+998`) 报 `ErrTooMuch`；`:2807` 查槽不过滤 `deleted`（软删占槽） | `pkg/services/transactions.go:2803-2824`（`:2804-2807,2815-2816,2819-2824`）、`pkg/utils/datetimes.go:525-526` |
| 第二腿 = 主腿 + 1、跨秒分支（正常路径不可达）、第二腿插入无重试直接报错 | `pkg/services/transactions.go:2831-2847`（`:2832,2834,2838-2845`） |
| 标签索引/备注/图片子表只挂主腿，标签时间取主腿最终时间 | `pkg/services/transactions.go:610-621,2851-2884`；第二腿不生成子表（`:2215-2252`） |
| 软删不 bump `updated_unix_time`（交易/子表 `.Cols("deleted","deleted_unix_time")`；账户软删额外清零 `balance`） | `pkg/services/transactions.go:1995,2004,2014,2021,2028,1127,1191,1233`；`pkg/services/accounts.go:564,756,845`（`.Cols("balance","deleted","deleted_unix_time")`）；分类/标签/标签组/模板 `transaction_categories.go:406,440`、`transaction_tags.go:421,455`、`transaction_tag_groups.go:176,210`、`transaction_templates.go:251,277` |
| 镜像表无业务硬删（硬删只在 2FA/外部认证/token/云设置） | `pkg/services/twofactor_authorizations.go:144,217,243`、`user_external_auths.go:113`、`tokens.go:280,301,336,348,360,372`、`user_app_cloud_settings.go:95`（全仓 `\.Delete\(` 检索） |
| 标签索引仅改时间时不 bump `updated_unix_time`；`DeletedUnixTime` 无索引 | `pkg/services/transactions.go:1218`；`pkg/models/transaction.go:148` |
| 账户创建时间校验受 `TransactionEditScope` 限制（默认 `ALL`） | `pkg/api/transactions.go:1363-1367`、`pkg/models/user.go:233-287`、`pkg/api/users.go:93` |
| 列表 API `noDuplicated=true`、`TRANSFER_IN` 翻转主腿视角、`max_time`/`min_time` 为闭区间序列值、`count` 上限 50 | `pkg/api/transactions.go:186`、`pkg/services/transactions.go:3073-3081,3113-3131`、`pkg/api/transactions.go:3413-3415`、`pkg/models/transaction.go:240-257` |
| 模板标签存行内 `tag_ids` 逗号字符串；模板 `type` 为 API `TransactionType`；模板 VO 结构 | `pkg/models/transaction_template.go:43-65`（`:46` `TemplateType`、`:48` `Type TransactionType`、`:58` `TagIds`）、`:159-173,413-441`；前端消费 `src/models/transaction_template.ts:123-157`、`src/stores/transactionTemplate.ts:90-124` |
| `user` 表含 `Password`/`Salt`/`LastLoginUnixTime`；profile 映射 | `pkg/models/user.go:91-128`（`:95-96` Password/Salt、`:127` LastLogin）、`:226-230,290-335` |
| `account.extend` 为 JSON BLOB、`transaction_notes.content` 为 `[]byte` MEDIUMBLOB | `pkg/models/account.go:91,261-268`（`json.Marshal`/`Unmarshal`）、`pkg/models/transaction_notes.go:10` |
| 两个 BLOB 之外镜像列均为标量（无其他 `[]byte` 列） | 10 模型文件检索 `BLOB`/`[]byte` 仅命中上述两列 |
| API Token 全权限（scope 只对 NORMAL 生效） | `pkg/services/tokens.go:132-158,490-529`、`pkg/middlewares/token_restriction.go:11-32` |
| 图片**下载**接口禁 API Token（`allowedAPIToken=false`），走 query token `NormalTokenScopeTransactionPicture` | `cmd/webserver.go:194-198`、`pkg/middlewares/authorization.go:28-30,147,168-172` |
| 图片**上传**接口允许 API Token（Header `allowedAPIToken=true`），路由 `POST /api/v1/transaction/pictures/upload.json` | `cmd/webserver.go:324,425`、`pkg/middlewares/authorization.go:23-24,147,168` |
| API Token 调图片上传时 `GetTransactionPictureToken` 返回 `"", nil` 不报错，正常返回 `pictureId` | `pkg/api/transaction_pictures.go:129-138,193-213`（`:201-203`） |
| 图片上传有内存 `clientSessionId` 去重；`UploadPicture` 先存 storage 文件再事务插 `transaction_id=0` 行 | `pkg/api/transaction_pictures.go:82-127`（`:120` UploadPicture 在 `:127` 写缓存前）、`pkg/services/transaction_pictures.go:205-225`（`:211` `TransactionId=0`、`:216` 先 Save、`:222-224` 后 Insert） |
| `remove_unused.json` 只软删 `transaction_id=0` 的未关联图片（清理不会误删已入账图片） | `cmd/webserver.go:426`、`pkg/services/transaction_pictures.go:229-246`（`:246` `WHERE ... AND transaction_id=?` 参数为 `TransactionPictureNewPictureTransactionId`=0） |
| `transaction_picture_info` 只含元数据（PK `picture_id`、`picture_extension` 等），`originalUrl` 为 VO 拼派生 token | `pkg/models/transaction_picture_info.go:11-40`、`pkg/services/tokens.go:228-231`（`DeriveTransactionPictureToken`）、`pkg/api/transactions.go:3455-3475` |
| 本部署图片存储为 Mac 本地文件系统 `local_filesystem`，挂载于 `docker-data/storage/transaction/<uid>/<pictureId>.<ext>`（不在七牛） | `conf/ezbookkeeping.ini:634-638`（`enable_transaction_picture=true`、上限默认 10485760=10MB）、`pkg/settings/setting.go:67,891-892`、`docker-compose.yml` volumes `./docker-data/storage:/ezbookkeeping/storage`、实际 `docker inspect` 挂载核对与目录内 2 个 `.jpg` 实测、`pkg/storage/storage_container.go:11`（前缀 `"transaction"`）、`pkg/services/base.go:175-177`（路径 `<uid>/<pictureId>.<ext>`） |
| S3 实现 SigV4/HeadBucket/CreateBucket 副作用 | `pkg/storage/s3_storage.go:11-16,34,60-98` |
| 唯一 axios 出口与 `ApiResponsePromise<T> = Promise<AxiosResponse<ApiResponse<T>>>` | `src/lib/services.ts:243`、`:568-579`（列表/月度 URL 固定带 `trim_account=true&trim_category=true&trim_tag=true`）、`:691-696`（`getTransaction` 同样 trim_* 且带 `with_notes`）、`:698-699`（`addTransaction`）、`:888`（`getAllTransactionTemplates`） |
| 鉴权错误码清态 + `location.reload()`；刷新阻塞队列 | `src/lib/services.ts:285-318`（清态 `:300-315`），`:245-246,268-278,394-425` |
| 前端 `toCreateRequest` 入参单位与 `addTransaction` 返回消费 | `src/models/transaction.ts:235-253`；`src/stores/transaction.ts:1276-1317`（`:1282-1294` 需 `data.success && data.result` 并 `Transaction.of(data.result)`，`:1297` 读 `sourceAccountId`） |
| 列表 JS 入参为 camelCase（`maxTime`/`minTime` 序列值/`categoryIds`/`accountIds` 逗号字符串）与分页游标透传 | `src/models/transaction.ts:632-661,807-816`、`src/stores/transaction.ts:1012-1027,1048-1061,1104-1115`（`:1014` `minTime*1000`，`:1060` 透传 `nextTimeSequenceId`）；`getTransaction` 调用 `src/stores/transaction.ts:1231-1244` |
| `ListPage` / 对账单按 `transaction.editable` 控制编辑/删除入口显示 | `src/views/mobile/transactions/ListPage.vue:311,315`、`src/views/mobile/accounts/ReconciliationStatementPage.vue:250,253` |
| 详情/编辑页 `EditPage` 加载账户/分类/标签/标签组/模板与 `getTransaction` | `src/views/mobile/transactions/EditPage.vue:980-995`；`src/stores/transactionTag.ts:349-377`（先 `getAllTransactionTagGroups` 后 `getAllTransactionTags`）、`src/stores/transactionTemplate.ts:216` |
| 概览服务端聚合 7 接口调用点 | `src/stores/overview.ts:71,385,433,500,550,634,744,815` |
| 前端拿不到 `balanceTime` | `src/models/account.ts:605,744-764` |
| 移动端 SW 注册配置与启动 token 刷新/本地缓存更新 | `src/MobileApp.vue:68-71`（SW 配置）、`:234-267`（`refreshTokenAndRevokeOldToken` 与初始化）；`src/lib/cache.ts:301-329`（缓存过期更新已有 SW controller 判断，无 SW 安全跳过） |
| 首页 `HomePage.init()` `Promise.all` 含账户/分类/模板加载，失败 `showToast` | `src/views/mobile/HomePage.vue:155-180`（`:161-164` 含 `loadAllNormalTemplates`，`:174-179` `.catch` 中 `if (!error.processed) showToast(...)`） |
| 自定义图标挂载即触发 `loadAllCustomIcons`（无 `.catch`），URL 直连 `<img>` 无回退 | `src/components/base/ItemIconBase.ts:158-162`、`:34-40`；`src/stores/userCustomIcon.ts:54-113`（`:64` `getAllUserCustomIcons`、`:106-111` reject）、`:242-258`；`src/components/mobile/ItemIcon.vue:2-6`（`v-if="customIconUrl"` `<img>`，`v-else-if="!customIconUrl"` `f7-icon`） |
| 附件图片 `getTransactionPictureUrl` 直接返回 `originalUrl`（`<img>` 不经 axios）；`services.ts` 只有上传/清理图片接口 | `src/stores/transaction.ts:1903-1909`、`src/models/transaction.ts:360`；`src/lib/services.ts:812,820` |
| 汇率自动更新为静默模式（不弹错） | `src/stores/exchangeRates.ts:173-176`（`silent: true`） |
| 本地登录判定与解锁逻辑（`isUserLogined` 查 localStorage token） | `src/lib/userstate.ts:41-55` |
| 参考项目（opengym 架构文档） | `/Users/yohan/Dev/opengym/docs/ARCHITECTURE.md:88-110` |
