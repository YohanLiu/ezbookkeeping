# Android 本地优先 + 混合模式同步 — P06 脱敏 Spike 结论汇总与参数定稿建议

> 对应方案：`plans/2026-12-android-offline-sync.md`（设计稿 v11，基线分支 `android`）
> 数据来源：P03（真桶 S3 + 生产库手动备份 + 副本并发快照压测）与 P05（独立 Docker 写接口 spike）实跑输出，以及 Z02/Z03/Z04 真后端 E2E 旁证。
> 脱敏声明：本文不含真实桶名 / S3 空间名、AK/SK、API Token、Tailnet 域名、公网或内网真实 IP（仅出现回环地址 `127.0.0.1`）、真实账目明细。桶内测试 key 仅写相对路径与日期。
> 实测时间：2026-12-31（UTC+8）。生产容器 `ezbookkeeping` 的 `StartedAt` 在所有测试前后均为 `2026-12-27T08:12:17.229846459Z`，未重启、未停止、未改库、未触碰其 journal 文件。

---

## 1. 总结论一览（逐项对应 P03 / P05 实测）

| 主题 | 实测结论 | 证据（实跑测试 / 结果） | 对设计方案的影响 |
|---|---|---|---|
| S3 SigV4 + path-style | **直接可用**。PUT/GET 正常且 GET 字节一致；附加验证 virtual-host 域名形式同样被接受（已当场清理测试对象）。 | P03 `TestSpikeS3RealBucket` ① PASS | §8.1 默认 `path-style`（`usePathStyle=true`）维持不变，无需兼容模式补丁。 |
| S3 LIST 分页与游标 | **`list-type=2`（continuation-token）与 `start-after` 均直接支持**；跨页 LIST 完整返回（造 12 个对象验证；`start-after` 指定第 4 个 key 后精确返回后续 7 个且首 key 正确）。两端现有 `ListObjects` 已循环处理全分页。 | P03 `TestSpikeS3RealBucket` ② PASS；既有单测 `s3Client.test.ts`（29 项）、Go `TestListObjectsThreePagesPaginationAndEncoding` | §8.1 D25 维持：`continuation-token` 为主，`start-after` 用于 changes 增量 LIST，无兼容性阻碍。 |
| S3 同 key 覆盖写 | **支持覆盖写**。同 key 二次 PUT 后 GET 返回新内容，LIST 仅出现 1 个条目（桶未开版本控制重复项干扰）。 | P03 `TestSpikeS3RealBucket` ③ PASS | 支持 daemon 同 key 幂等重发与 `manifest.json` 原地更新；仍需保持“先写批次对象、最后更新 manifest 指针”的顺序。 |
| S3 DELETE 幂等 | **幂等**。删除不存在 key 连续两次均返回 HTTP `204`；删除真实对象后再 GET 返回 `404`（`ErrNotFound`），再次 DELETE 仍返回 `204`。 | P03 `TestSpikeS3RealBucket` ④ PASS | 客户端将 `204`/`404` 统一归一为删除成功即可。 |
| 跨桶隔离与最小权限 | **桶级隔离生效**。子账号采用 `IAM-` 开头的 IAM 子用户密钥（非主账号密钥），凭据文件权限 `0600`。在专用桶上 List/Put/Get/Delete 全部正常；**对另一个桶执行只读 LIST 返回 HTTP `403 AccessDenied`**。对另一个桶中**不存在的探测文件名**执行 GET 返回 `404` 而非 `403`：这是 S3 在调用方无该桶 `s3:ListBucket` 权限时的标准“隐藏对象存在性”行为，不代表能读到数据。代码审计确认无任何 POST / bucket-root PUT，客户端从不发 CreateBucket / HeadBucket。 | P03 `TestSpikeS3RealBucket` ①-⑤、⑦ PASS（其中 ⑥ 的严格 `GET==403` 断言因上述 404 语义报 FAIL，随后补充只读 LIST 跨桶探针实测返回 `403` 证实隔离；探针临时文件已删除） | 最小权限配置正确。跨桶权限验收以 **LIST 返回 403** 为准，不以“对不存在 key 的 GET 必须返回 403”为判据（避免误判）。测试前缀 `ebk-spike-test/` 下对象已全部清理，无残留。 |
| 生产库手动备份上传/下载回校 | **通过**。对生产库只读执行 Online Backup 快照并 `PRAGMA integrity_check=ok`；gzip 后上传到专用私有桶 `backup/` 前缀下 `backup/manual-<YYYYMMDD-HHMMSS>.db.gz`（未压缩快照约 2.74 MB，gzip 后约 496 KB），再 GET 下载解压，sha256 与上传前完全一致，`integrity_check=ok`。 | P03 `TestProductionManualBackupUpload` PASS | **确认手动备份位置规范**：放入私有桶 `backup/` 前缀下（独立于同步根前缀 `ebk-sync/v1/`），命名 `manual-<日期时间>.db.gz`；生命周期清理策略不与同步 `outbox/`、`acks/` 等前缀混用。 |
| 副本并发快照压测（Online Backup vs `VACUUM INTO`） | **发现重要差异**：在 2 个连续写 goroutine + 1 个连续读 goroutine 不间断施压的副本上（仅本地临时副本，不碰生产库），`OnlineBackupSQLite` 6 轮**全部失败**（`min=3.031s median=3.142s max=3.246s`），`VacuumIntoSnapshot` 6 轮**全部成功且完整性通过**（`min=24ms median=129ms max=210ms`）。压测结束后静止源副本上再做 Online Backup 与 VACUUM 快照，核心表行数三方完全一致（D14 一致性核对通过）。 | P03 `TestSpikeBackupConcurrency` PASS（测试自身断言通过；OnlineBackup 高失败率是其如实记录的压测结果） | 原因：Online Backup 分批（每批 256 页）拷页，批间遇到源库写入会返回 BUSY/LOCKED，代码设定的 stall 上限为 3s（`backupStallLimit`），在“无间隙持续写”下反复等锁直至 3s 放弃；`VACUUM INTO` 单语句持有稳定读快照一次拷完（~130ms）。真实个人记账写频率远低于压测（本日 4 次非持续写压力下生产库 Online Backup 单次均一次成功），但**建议补充 BUSY 失败回退策略**，见 §2。 |
| 时区头必传 | **必传确认**。缺 `X-Timezone-Offset` 请求返回 HTTP `400` + JSON `errorCode=200008`（`ErrClientTimezoneOffsetInvalid`），分类为确定性 `failed`，DB 中标记残留行数 `=0`。 | P05 `TestSpikeBackend` `01-missing-timezone` PASS | §9.2 所有写请求必须携带 `X-Timezone-Offset`，维持不变；缺少该头不会静默成功。 |
| 交易创建与双腿结构 | 收支/转账均 HTTP `200`；转账返回主腿 `type=4`（而非第二腿类型），DB 中主腿 `type=4`、第二腿 `type=5`，互相关联与 `time+1s` 等约束全部符合预期。 | P05 `TestSpikeBackend` `01-expense` / `01-income` / `01-transfer` / `01-transfer-legs-db` PASS | §9.2 `POST /api/v1/transactions/add.json` 参数契约可直接使用。 |
| 4xx 错误码与 D20 分类 | 实测的确定性业务错误**全部返回 HTTP 400 + 合法 JSON `errorCode`**：不存在分类 `206001`、金额超限 `200000`、不存在源账户 `204011`、缺时区头 `200008`、重复 MODIFY_BALANCE `205010`、普通交易早于/等于改余额时间 `205028`、图片超 10KB 上限 `211006`、非法扩展名 `.exe`/`.svg` `100006`、对已关联图片调 `remove_unused` `211001`。全部判为 `failed` 且**无残留行**（`residueRows=0`）。**未出现 4xx 非 JSON 的情况。** | P05 `TestSpikeBackend` ①②④⑤⑧ 全部 PASS | **D20 规则在实测范围内完全成立，不需要修改 `4xx 非 JSON` 的分类规则**（无需引入 errorCode 白名单特判）；维持“HTTP 4xx + JSON errorCode → failed；400 非 JSON / 5xx / 超时 / 网络断 → unknown”。 |
| 500 错误与 D20 分类（重要） | 实测 HTTP `500` 即使响应体**带 JSON `errorCode=200001`**（`ErrOperationFailed`），分类器也正确归为 **`unknown`** 且**不自动重发**（同一请求 hits=1）。同秒槽位压满场景真实触发了 1 次 HTTP `500`（非 JSON 体），同样归 `unknown`。 | P05 `TestSpikeBackend` `09-wire-500-json-d20`、`09-slot-boundary-live` PASS | D20 中“`ErrOperationFailed`（500）→ unknown”不能仅凭 `errorCode` 字符串把 500 改判为 failed，现有分类实现已正确处理，维持方案不变。 |
| 去重行为（`clientSessionId`）与返回体差异 | ① 后端按 `(type, uid, clientSessionId)` 在**内存 go-cache** 去重（窗口由 `duplicate_submissions_interval` 控制，测试容器设 `300s`，后端默认/配置见 `conf/ezbookkeeping.ini` 默认 300s）。② 同一 `clientSessionId` 重发：HTTP `200` 且返回**同一个主腿 ID**，DB 内标记行数仍为 1；**但重放返回的 `result` 里不含 `notes` 字段**（`omitempty` 未回填备注），`tagIds` 取的是本次请求里的值。③ 换**不同 `clientSessionId`** 重发完全相同 body：**会创建新交易**（实测产生不同主腿 ID，需测试软删清理），证明后端去重键**不是 body 哈希**。④ `disableDuplicateSubmissionCheck` 查询参数后端**不读取**，无效（客户端从不发送，无影响）。 | P05 `TestSpikeBackend` `03-*` PASS（源码定位 `pkg/api/transactions.go:1387-1429`） | **重要参数定稿**：`clientSessionId` 必须按 `(device_id, seq)` 持久化、绝不跨次随机生成；去重窗口靠 `clientSessionId` 兜底，不依赖 body 相似度。daemon 判成功以 HTTP 200 返回主腿 `id` 为准，不依赖重放返回体里的 `notes` 是否齐全（D14 快照读回才是完整字段依据）。**注意内存缓存边界**：容器重启后内存 go-cache 清空，去重不再生效——已由 Z03 的 kill -9 重启 0 重 POST 测试兜底验证。 |
| 图片上传、`originalUrl` 与 `remove_unused` | ① API Token multipart 上传合法 PNG 返回 `200` + 非空 `pictureId`；**`originalUrl` 非空串**（由后端 `RootUrl + pictures/<id>.<ext>` 拼出；API Token 上传时图片专属 `pictureToken` 为空）。同一 `clientSessionId` 重复上传图片也命中去重返回同一 `pictureId`。② 超限（20KB > 10KB）与非法扩展名均返回 `400` + JSON `errorCode`。③ `remove_unused` 只软删 `transaction_id=0` 的未关联图片（返回 200，`deleted=1`）；对已关联图片调用返回 `400` `errorCode=211001` 且保持 `deleted=0` 与关联不变。④ 传图后建交易成功，图片关联到主腿（实测约 6ms），无 `transaction_id=0` 残留。 | P05 `TestSpikeBackend` `04-*` / `05-*` / `06-*` PASS | `originalUrl` 非空，手机端“Mac 可达时展示历史图片”链路按原方案使用后端 URL 即可（仍需携带有效会话鉴权，A13 已覆盖）；`remove_unused` 安全性得到真后端验证。 |
| 图片上传超时与 `transaction_id=0` 候选 | 反向代理对 `upload.json` 延迟 3s、客户端超时设 200ms：分类为 **`OutcomeUnknown`**，客户端尝试次数 `=1`（无自动重试）；随后按 `transaction_id=0 AND created_unix_time >= now-120` 窗口在副本中查到 1 条刚落库的候选记录。 | P05 `TestSpikeBackend` `07-upload-timeout` PASS | 方案 D20 + C07/C08 “图片超时归 unknown 并用时间窗查 `transaction_id=0` 候选、绝不盲目重传/重 POST”的策略在真后端上成立。 |
| `MODIFY_BALANCE` 实际行为 | ① 空账户可建首笔 `MODIFY_BALANCE`（200）；已有流水后新增第二笔被拒：HTTP `400` `errorCode=205010`（`ErrBalanceModificationTransactionCannotAddWhenNotEmpty`），同类型行数仍为 1。② 事后调整金额用 `modify.json` 差额语义修改成功（200，DB 差额核对一致）。③ 普通交易 `time*1000 <= modify.transaction_time` 被拒：HTTP `400` `errorCode=205028`（`ErrCannotAddTransactionBeforeBalanceModificationTransaction`），且纯预检已拦截、0 残留。④ 改到 `floor(modify.time/1000)+1` 秒后立即建账成功（200）。 | P05 `TestSpikeBackend` `08-*` PASS | 与任务 §1.4 第 6 点源码核实完全一致：预检 `ExtractModifyBalanceBlockers` 与 `floor(modify.time/1000)+1` 顺延规则定稿可用；绝不由 daemon 静默改时间，须经用户确认（A09 / C08 已按此实现）。 |
| 同秒槽位边界（`+998`/`+999`/溢出/软删占槽） | 纯 API 并发触发同秒建账：命中 `+998`、`+999` 槽位，溢出后写入下一秒（下一秒新增 2 行）；`distinct=1000/1000` 槽位被占满。**软删行同样占槽**（因 `UNIQUE(uid,transaction_time)` 约束且槽位查询未过滤 `deleted`）。同秒极端冲突下后端返回 **HTTP 500**（未返回 `205007 ErrTooMuch`），被 D20 正确归为 `unknown` 且不自动重 POST。 | P05 `TestSpikeBackend` `09-slot-boundary-live` PASS | **参数定稿**：槽位上限按 `+0..+999`（含软删占槽）理解；`+998/+999` 极值与同秒溢出逻辑与真后端一致。不要假设服务端会返回业务码 `205007` 表示槽满——实际触发的是 500 → `unknown` 查证链路（与 C08 一致）。 |

---

## 2. 参数定稿与建议修改项

### 2.1 无需修改、直接定稿的参数
1. **S3 客户端**：`usePathStyle=true`、`list-type=2` + `ContinuationToken` 全分页 + `start-after` 增量 LIST、DELETE 对 204/404 幂等返回成功。客户端保持只发 PUT/GET/LIST/DELETE，启动时**严禁**复用会 HeadBucket/CreateBucket 的初始化逻辑。
2. **写请求头与分类（D20 / §9.2）**：必带 `Authorization: Bearer <API Token>` 与 `X-Timezone-Offset`；4xx + JSON errorCode 判 `failed`（本批实测错误码 100006、200000、200008、204011、205010、205028、206001、211001、211006 全部覆盖且行为符合预期）；5xx（含带 JSON `200001` 的 500）、400 非 JSON、超时、EOF、连接失败一律判 `unknown` 且自动重 POST 次数为 0。
3. **去重参数（§8.5 / §9.2）**：`duplicate_submissions_interval` 生产默认/配置值为 **300 秒**；客户端 `clientSessionId` 按 `(device_id, seq)` 生成后**持久化固定**，daemon 重试/重发同一 outbox 项必须沿用原 `clientSessionId`（D23 用户主动重试 failed 时才按 D23 新建 seq 并生成新 UUID，二者不要混淆）。对 daemon 串行回放的影响：串行单线程顺序 POST 天然避免同账户瞬时并发写冲突，无需调小去重窗口；但须牢记后端去重表是**内存缓存**，容器重启即失效，因此“unknown 不自动重 POST、先 D14 快照查证”的红线不可放松。
4. **手动备份规范**：生产库快照先本地 Online Backup + `integrity_check` 通过后，gzip 上传至私有桶 `backup/manual-<YYYYMMDD-HHMMSS>.db.gz`（与同步协议根前缀隔离），下载回校 sha256 确认可用。

### 2.2 建议调整的参数 / 工程策略（供 yohan 拍板是否立项改动）
- **【已采纳并实现（commit `23cbbb3c`）】Online Backup 遇 BUSY 回退 `VACUUM INTO`（原「建议 1」）：**
  - 现状：压测中不间断持续写下 Online Backup 因 3s `backupStallLimit` 连续 6/6 超时失败，`VACUUM INTO` 6/6 成功（中位 129ms）。
  - 建议：保持 **Online Backup 为首选**（非持续写的正常记账场景本日已多次一次成功，且目标库统一显式重置为 `journal_mode=DELETE` 无副作用），但当 daemon 快照返回 BUSY/stall 超时时，**本轮立即回退执行一次 `VACUUM INTO`（或下一次轮询优先重试一次 Online Backup 失败后再回退）**；仍失败才按现方案“跳过本轮、下轮再试”。同时把 cron 间隔下限 `>=300s` 保持不变，避免高频快照加重后端锁竞争。此项若采纳需改动 `sync-daemon/internal/snapshot/backup.go` 或调用方快照封装（属新增代码任务，本次 P06 报告不擅自改实现）。
- **【建议 2】D14 / 快照一致性口径**：压测与单测均已证明静止源上 Online Backup 快照与 `VACUUM INTO` 快照的核心表行数完全一致，因此无论用哪种快照方式，后续逐表主键行哈希 diff 与 D14 读回逻辑无需改动。

---

## 3. 建议回填方案 v11 的条目清单（仅建议，本次不改方案原文）

> 引用任务文档 §1.4 及本报告实测结论。回填动作须由 yohan 本人明确授权后执行；本报告未修改 `plans/2026-12-android-offline-sync.md`。

1. **回填 §1.4 已核实的 6 点源码补充**（来自任务文档 §1.4）：
   - §6.4 读接口表补列 `getScheduledTransactionsInMonth`（U03/A25 本地 resolve `result: []`）。
   - 账户余额展示口径：`SQLite account.balance` 列保持服务端对照值不改写，UI VO 的 `balance` 由本地 Σ 计算。
   - `services.ts` 收口方式改为 Proxy 包装（`wrapOfflineServices`），绕过 axios token 刷新与 401/鉴权错误 `location.reload()` 拦截器。
   - D26 本地草稿改删条件明确为 `status='pending' AND pushed_once=0`（且 `editable` 与该条件一致）。
   - 离线选图闭环采用 `draftpic:` 本地标识 → 写入 `outbox.offline_pictures_json` 暂存项，强制 `payload.pictureIds=[]`，绝不把本地 token 发给后端。
   - `MODIFY_BALANCE` 两处细节：有流水账户禁新增第二条（错误码 `205010`）、普通交易时间必须严格晚于 `modify.transaction_time`（同毫秒拒绝 `205028`，改期建议 `floor(ms/1000)+1` 秒）。
2. **回填本报告实测对 §16 / §8.1 的确认结果**：S3 path-style、virtual-host、`list-type=2` 全分页、`start-after`、同 key 覆盖写、DELETE 204 幂等均已实测可用；跨桶隔离判据写为“跨桶 LIST 返回 403”，并注明“无 ListBucket 权限时 S3 对不存在 key 的 GET 返回 404 属正常防探测行为”。
3. **回填 §9.2 / §6.2 图片 `originalUrl` 描述**：实测 API Token 上传图片后返回体 `originalUrl` **非空**（`RootUrl + pictures/<id>.<ext>`），与方案中“关注是否为空串”的待验证项闭环；API Token 场景图片 URL 访问依赖有效登录会话。
4. **回填 §9.2 同秒冲突错误形态**：补充“真后端同秒槽位占满时返回 HTTP `500`（非 JSON 体）而非业务码 `205007`”，与 D20 `500 → unknown` 规则衔接说明。
5. **回填去重返回体细节（§9.2 / D14 读回）**：补充“同一 `clientSessionId` 去重重放时 HTTP 200 返回同主腿 ID，但 `result.notes` 字段缺省不返回，`tagIds` 取自本次请求；去重表为后端内存 go-cache，容器重启即失效”。
6. **（待 yohan 拍板是否采纳）回填 §9.2 快照备选策略**：补充“Online Backup 因持续写 BUSY 超过 stall 上限（当前 3s）失败时，回退 `VACUUM INTO` 再试一次”的备选触发条件（压测依据见 §1 表第 6 行）。
7. **#35 首次配置导入方式范围确认（2026-12-31 yohan 已拍板）**：不实现手机摄像头扫码解码导入；首次配置采用已实现的「粘贴配置文本 / 文件导入」（密钥写入 SecureStore），摄像头扫码不作为 P1 必过项。方案 §相关扫码描述可按此范围裁剪回填。

---

## 4. 真机与正式运行补充记录（P06 后补充，2026-12-31 ~ 2027-01-01）

- **WebView CORS 必需**：桶未开 CORS 时手机 `fetch`（origin `https://localhost`）预检返回 403（`CORS is not enabled`）报 `Failed to fetch`。已为桶配置 `AllowedOrigin=https://localhost`（及 `capacitor://localhost`）、`Methods=GET/PUT/HEAD/POST/DELETE`（不含 OPTIONS）、白名单头 `authorization, content-type, content-md5, if-match, if-none-match, x-amz-*` 后，预检 HTTP 200，手机 bootstrap 与同步链路全通。`PutBucketCORS` 需带签名 `Content-MD5` 头，亦可在控制台直接配。
- **真机（vivo Android 16）原生 SQLite 桥 4 处实测修复**：
  1. `485ddf19`：官方 `CapacitorSQLite.createConnection` 只返回 `void`，改用共享单例 `SQLiteConnection` 管理类与 `SQLiteDBConnection` 句柄（`close` 用 `closeConnection`），修复 `Connection ebk_offline already exists`；同步修正自定义 d.ts。
  2. `0a973909`：`run`/`execute` 默认 `transaction=true` 与外层事务冲突，统一传 `false`，修复 `Already in transaction`。
  3. `da7b77ea`：`toPluginParams` 将 `integer[]` 字节参数按原生要求的 `{type:'Buffer', data:[...]}` 传输（BLOB 列），修复 `No value for type`；查询 BLOB 返回字节数组由 `normalizeQueryCell` 转 `Uint8Array`，真机探针 4/4 通过（大整数 ID 与含 NUL/中文/emoji BLOB 往返无损）。
  4. `1e4e4eb4`：兼容未建 `transaction_notes` 表（备注功能未启用/旧 schema）的生产库快照读取，修复导出 bootstrap 失败。
- **UI 样式**：`5c5e7479`覆盖 Framework7 全局 `button{width:100%}` 对悬浮球与关闭按钮的撑宽。
- **回退上线与正式部署**：`23cbbb3c` 回退逻辑已上线本机 daemon；正式环境使用前缀 `ebk-sync/v1`、macOS LaunchAgent（label `com.yohan.ebk-sync-daemon`）`--loop` 常驻自启运行。完整从零部署步骤、CORS 配置与故障排查见 `README.android.md` 与 `docs/android-offline-deployment.md`。

  - 追加补充（列表/详情 ID 精度）：`SELECT t.*` 未对 `transaction_id`/`category_id`/`account_id` 做 `CAST AS TEXT` 时，原生桥把 >2^53 的 63 位 ID 作为 float64 舍入，导致列表账户/分类挂载失败（金额与月合计不显示）且详情按错误 ID 报「Transaction not found」。修复为显式 `t` 前缀全列投影并对 `id` 列 `CAST AS TEXT`（`recoverInstall` 一处读回同步加 CAST），单测补了非 float64 精确值的 `...1857` ID 往返用例。
