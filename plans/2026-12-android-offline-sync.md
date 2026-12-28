# ezBookkeeping 安卓离线记账 + 七牛云同步 · 详细设计 v4

> 状态：设计稿 v4（未实施任何代码改动）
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
- N5：附件图片离线上传（P2，且需另设路径，见 §15 风险）
- N6（v2 新增）：离线创建 MODIFY_BALANCE（余额调整）流水——服务端对其有强约束（`transactions.go:2737-2769`），只允许在线操作

---

## 3. 决策记录（v3 修订版）

| # | 决策 | 理由 | 放弃的替代 |
|---|---|---|---|
| D1 | 同步传输用 Joplin 模式（S3 中转，无服务器） | 七牛永远在线、零成本 | openGym 模式需在线服务器 |
| D2 | P1 用**双 append-only 日志**；P2 才上 item-per-record + LWW | P1 只新增不改旧，冲突面≈0，协议复杂度塌缩（审核 §4） | P1 直接上 LWW/hlc/manifest（v1 方案，过度设计） |
| D3 | 手机壳用 Capacitor | 外壳永久离线可用、原生存储不怕驱逐、sideload 免上架 | PWA（外壳依赖曾在线、存储可被清）；TWA |
| D4 | 手机本地库用真 SQLite（@capacitor-community/sqlite） | 与服务端同构 | IndexedDB |
| D5 | 余额永不参与同步，本地 = **Σ全部流水（含 MODIFY_BALANCE）**，并以服务端 balance 做校准兜底 | 消灭余额冲突；服务端余额是增量维护的派生值，可能有历史漂移（审核 A2） | 同步 balance 字段；"期初余额+增量"（无期初列，前提不成立） |
| D6 | daemon **写走 REST API**；接受"服务端重分配 ID"的后果，用**映射表 + re-key** 闭环 | 保留服务端全部业务规则；ID 问题可解（§7.3） | 直写 SQLite（需复刻业务规则，上游升级即碎） |
| D7 | fork 只改前端 + 新增目录；后端用官方镜像 | 合并冲突面最小 | 全栈 fork |
| D8（新） | daemon **读走 Online Backup API 快照**：把生产库在线备份到临时文件再读 | 生产库是 rollback journal 且无 busy_timeout，外部直读会撞锁/读失败/阻塞写（审核 A3）；Backup API 只短暂持共享锁，快照随便读 | 直读（v1 错误假设 WAL）；改生产库为 WAL（改变生产行为，备选）；读走 API 分页（无 updated_after 过滤，笨重，备选） |
| D9（新） | **幂等主键 = daemon 持久化回放账本**（deviceId+seq → serverId）；clientSessionId 仅作短期辅助 | clientSessionId 去重是开关控制+内存缓存+会过期，Mac 关机一周/容器重启后失效（本稿对审核的修正） | 以 clientSessionId 为主键（审核建议2，不可靠）；以客户端预生成 ID 去重（服务端不保留，A1） |
| D10（新） | 开工先做**连通性 + ID 回放 spike**，再写正式代码 | 七牛 S3 签名版本/条件写资料冲突未实测（审核 B2）；ID/时间戳行为需实机确认 | 直接按文档假设开工（v1 的教训） |
| D11（v4 修正） | 手机同步周期**先 acks 后 changes**；changes 中**仅跳过"带 `origin:"replay"` 且 outbox 未 acked"的记录**，其余一律按 ID upsert | v3 的"命中 `id_map`/`outbox.server_id` 永久跳过"在窗口期失效（两表此时为空）、在 ack 之后永久误跳过（吞掉后续在线编辑）（审核 V1） | v3 的永久跳过规则 |
| D12（v3 新） | ack 回传**服务端最终 `transaction_time`**（转账含两腿） | 服务端同秒冲突会自动顺延时间（`transactions.go:2819-2820`），不回传则手机镜像与服务端错位、分页错乱（审核 R9） | ack 只带 ID 映射（v2） |
| D13（v4 新） | 被跳过的 replay 记录**必须补应用**；re-key 覆盖 `transaction_tag_index.TagIndexId` | daemon watermark 已推进、ack 不带完整记录 → 跳过即永久丢失服务端侧字段与标签索引行（审核 V1 修复缺口 + 补充核实） | 跳过即丢弃 |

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
    P->>Q: PUT outbox/<deviceId>/<seq>.json
    Note over Q: 数据已安全（Mac 不开机也不丢）
    Note over D: 回家 Mac 开机
    D->>Q: 拉 outbox，查回放账本去重
    D->>S: POST /transactions/add（服务端分配新ID）
    D->>D: 回放账本记录 seq→serverId（持久化）
    D->>Q: PUT acks/<deviceId>/<seq>.json（含ID映射）
    P->>Q: 拉 ack → 本地 re-key（临时ID→serverId）
    D->>Q: 增量扫描生产库 → PUT changes/ 日志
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
- [ ] **乱序注入测试**（v3）：先应用 changes 再应用 acks，手机端不产生重复记录（R1）
- [ ] **kill -9 恢复测试**（v3）：daemon 在 POST 成功后、写账本前被杀，恢复后不产生重复（R2）
- [ ] **时间顺延对拍**（v3）：构造同秒多笔回放，手机侧最终 `transaction_time` 与服务端一致（R9）
- [ ] **首页无报错卡片**（v3）：飞行模式下首页不出现报错卡片，被隐藏的卡片有明确文案（§6.5）
- [ ] **回放记录后续编辑同步测试**（v4）：离线记账 → ack/re-key 完成 → 网页版编辑该笔 → 手机能收到该编辑（V1）
- [ ] **无新账时 acks 清理测试**（v4）：ack 应用后不再记新账，acks 对象仍被清理（V2）
- [ ] **顺延后崩溃恢复测试**（v4）：构造同秒冲突使服务端顺延时间，kill -9 后恢复不重放（V4）
- [ ] 回放失败（如撞唯一索引）时 outbox 标记 failed，App 内可见可重试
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
| `src/lib/services.ts` | 本地模式分发（读走 repo、写走 outbox）；**离线模式整体绕开鉴权链路**：响应拦截器遇鉴权错误码会清 token + `location.reload()`（`:285-318`，清态在 `:300-315`），token 刷新阻塞队列（`:394-425`）在离线模式必须短路，否则界面被反复重载 |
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

P1 验收要求：飞行模式下首页**不出现报错卡片**，被隐藏的卡片需有明确文案。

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
  last_changes_key TEXT,            -- 已应用的最新 changes 日志对象 key
  last_push_at INTEGER,
  bootstrap_done INTEGER DEFAULT 0
);

CREATE TABLE outbox (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,   -- 设备内单调递增，幂等键的一半
  op TEXT NOT NULL,                        -- add_transaction / add_transfer
  local_id TEXT NOT NULL,                  -- 本地临时ID（负数字符串）
  payload TEXT NOT NULL,                   -- 与 API 创建请求体对齐的参数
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
  batch_key TEXT NOT NULL,                  -- changes 对象 key
  record_id TEXT NOT NULL,                  -- 服务端记录 ID
  local_id TEXT NOT NULL,                   -- 对应本地临时 ID
  created_at INTEGER NOT NULL,
  PRIMARY KEY (batch_key, record_id)
);

CREATE TABLE conflict_copy (               -- P2 启用
  id TEXT PRIMARY KEY, type TEXT, payload TEXT, loser_device TEXT, detected_at INTEGER
);
```

### 7.3 离线 ID 与 re-key（v2 核心修正）

**事实**：服务端创建时无条件重分配 ID（`transactions.go:599-608`），创建请求无 id 字段；UUID 位布局 `32+4+8+19` 含 type/serverId 命名空间。**任何"客户端预生成服务端同构 ID"的设想都不成立。**

**方案**：
1. 离线新增用**本地临时 ID = 负数**（服务端 ID 恒正，天然不撞）：`-(当前秒 × 1_000_000 + 设备内自增)`，字符串传递（v3：位宽由 1000 加宽到 10^6，避免同秒自增 >1000 时与下一秒撞号，审核 R4）
2. 转账两条腿各一个临时 ID，本地 `RelatedId` 互指，同一 SQLite 事务写入
3. daemon 回放成功 → ack 携带 `local_id → server_id`、**服务端最终 `transaction_time`**（转账含两腿）**以及服务端生成的 `transaction_tag_index.TagIndexId` 列表**（v4：服务端创建交易时新生成 tag index ID，`transactions.go:592-593,610-622`）
4. 手机应用 ack 时**原子 re-key**：交易主键、转账 `RelatedId` 互指、`transaction_tag_index.TransactionId` **与 `TagIndexId`**、notes/picture 引用一并替换；**并把本地 `transaction_time`（及 `transaction_tag_index.TransactionTime`）更新为服务端最终值**；写 `id_map`；outbox 标记 acked
5. re-key 前该记录在 UI 标"待同步"；re-key 失败（如本地库损坏）可从 `id_map` + changes 日志重建
6. **时间以服务端为准**（v3）：服务端在同秒冲突时自动把 `transaction_time` 顺延为"同秒内最新 + 1"（`transactions.go:2787-2829`），转账第二腿固定为主腿 + 1（`:2831-2836`）→ 本地**不得**用自己推算的时间覆盖服务端值
7. **补应用被跳过的 replay 记录**（v4）：re-key 完成后按 `deferred_replay` 重新 GET 对应 changes 对象并 upsert 这些记录（服务端 `CreatedUnixTime`/`UpdatedUnixTime`/`CreatedIp`/`ScheduledCreated` 及标签索引行以服务端为准），随后清除对应 `deferred_replay` 行

**幂等（D9）**：daemon 的 `state.db` 持久化回放账本 `(device_id, seq) → server_id(s), status, replayed_at`。回放前查账本，命中即跳过（直接补发 ack）。clientSessionId 仅作短期辅助（且需确认 `EnableDuplicateSubmissionsCheck` 已启用——spike 验证项）。

### 7.4 余额规则（v2 修正）

- 本地余额 = **Σ 全部未删除流水的有向金额（含 MODIFY_BALANCE）**；跨币种转账按 `RelatedAccountAmount` 分别计入两条腿；子账户/多币种聚合本地实现
- 前端拿不到 `balanceTime`（`src/models/account.ts:744-764`），做不了"基线+增量"，P1 直接全量重算（7000 笔 < 100ms）
- **校准兜底**：服务端 balance 是增量维护的派生值，可能有历史漂移。每次拉到 changes 中的账户对象时，对比本地重算值与服务端值；不一致 → 以服务端为准显示 + 记录告警（不静默改写流水）
- 离线禁止创建 MODIFY_BALANCE（N6）

### 7.5 本地 transaction_time 生成规则（v3 新增，审核 R3）

服务端语义（`pkg/utils/datetimes.go:520-532`）：`transaction_time = 秒 × 1000 + 序号`，序号范围 0–999。

- 手机离线创建交易按上式生成；**同一秒内序号必须 ≤ 998**（转账第二腿需占 +1），否则回放会被服务端以 `ErrTooMuchTransactionInOneSecond` 拒绝（`transactions.go:2815-2816`、`:2831-2836`）
- 转账两条腿：第二腿 `transaction_time = 主腿 + 1`，且**不得跨秒**
- `transaction_tag_index.TransactionTime` = 主腿时间（`transactions.go:2855`）
- 服务端会把请求的秒级 `time` 归一为 `秒 × 1000`（`transactions.go:605`），并可能顺延 → **最终值以 ack 回传为准**（§7.3 第 6 条）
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
├─ outbox/<deviceId>/<seq>.json       # 手机→Mac：待回放操作（含完整创建参数+临时ID）
├─ acks/<deviceId>/<seq>.json         # Mac→手机：回放结果 + ID 映射 + 服务端时间/tagIndexIds（或失败原因）
├─ confirm/<deviceId>/<ts>.json       # 手机→Mac：已应用的 ackedSeqs 确认（v4，独立前缀，不混入 outbox/）
├─ changes/<ts>-<seq>.json            # Mac→手机：生产库增量信封批次（按 UpdatedUnixTime 扫描）
│                                    #   回放记录首次进入批次时必须带 origin:"replay" + local_id（v4）
└─ snapshot/bootstrap-<ts>.json.gz    # 全量快照（首启/灾难恢复）
```

### 8.3 流程

```
手机 PUSH: outbox pending → PUT outbox/<dev>/<seq>.json（seq 单调）
daemon:   LIST outbox/ → 查 state.db 回放账本去重 → 写 in_flight → POST API 回放
          → 写账本（+服务端时间/tagIndexIds）→ 删 in_flight → PUT acks/<dev>/<seq>.json → DELETE outbox 对象
手机 PULL acks: 成功 → 原子 re-key（含 TagIndexId）+ id_map + outbox acked（含服务端 transaction_time）
                失败 → outbox failed + last_error，App 内提示（可重试/放弃）
          → PUT confirm/<dev>/<ts>.json（ackedSeqs；daemon 据此清理 acks）
daemon PUSH changes: Backup 快照 → 扫 UpdatedUnixTime > watermark（含墓碑）
          → 批量信封 PUT changes/<ts>-<seq>.json（key 单调有序；回放记录首次带 origin:"replay"）
手机 PULL changes: 必须在本周期 acks 应用完成之后 → 按 key 序应用新批次
          → 带 origin:"replay" 且 outbox 未 acked 的记录：跳过并写 deferred_replay
          → 其余记录一律按 ID upsert 覆盖（幂等）→ 重算余额
          → re-key 完成后补应用 deferred_replay 中的记录
```

要点：
- **请求数**：每次同步 = 几个 LIST + 仅新增对象的 GET/PUT。成本≈0 的前提是增量（审核 B1 修正）
- **顺序**：outbox 按 seq 顺序回放（转账原子性依赖）；changes 按 key 序应用
- **手机不改旧记录**（P1），故 changes 直接覆盖、无需合并——冲突面≈0
- **回放失败路径**（审核 B4，v3 修正）：撞 `UNIQUE(uid, transaction_time)`（`transaction.go:129,134`；time=秒×1000+序号，`utils/datetimes.go:520-532`）时服务端**会自动顺延为"同秒内最新 + 1"**（`transactions.go:2787-2829`），仅同秒写满（序号 998）才返回 `ErrTooMuchTransactionInOneSecond`（`:2815-2816`）；分类/账户已删、参数校验失败等 → ack 携带错误码 → outbox failed → App 内人工处理（改时间重试/放弃）。daemon 不静默丢弃
- **ack 丢失兜底**：daemon 已回放但手机没拉到 ack → 下次 daemon 见 outbox 重传时查账本命中，直接补发 ack（幂等闭环）
- **同步周期顺序（v3 新增，审核 R1）**：手机每个同步周期**必须先拉并应用 acks，再应用 changes**
- **changes 跳过规则（v4 修正，审核 V1）**：**仅**当记录带 `origin:"replay"` 且其 `local_id` 在 outbox 中**尚未 acked** → 跳过并写入 `deferred_replay`（等 ack re-key）；**其余一律按 ID upsert 覆盖**（含已 acked 记录的重投递、后续在线编辑）。**删除** v3 的"命中 `id_map.server_id` / `outbox.server_id` 永久跳过"规则——窗口期内这两处为空（规则失效），ack 之后又永久误跳过（吞掉后续在线编辑）
- **`origin:"replay"` 为必需字段（v4）**：daemon 回放产生的记录**首次**进入 changes 批次时必须携带 `origin:"replay" + local_id`；后续在线编辑产生的变更**不带**该标记。daemon 在 `state.db` 记 `replay_marked` 标志避免重复打标
- **补应用（v4）**：跳过不是丢弃——re-key 完成后按 `deferred_replay` 重新 GET 该 changes 对象并 upsert（P1 changes 全保留）；否则 daemon watermark 已推进、ack 又不带完整记录，服务端侧字段（`CreatedUnixTime`/`UpdatedUnixTime`/`CreatedIp`/`ScheduledCreated`）与标签索引行会永久缺失
- **ack 载荷（v3，v4 扩充）**：`{deviceId, seq, status, localId, serverId, serverTransactionTime, relatedLocalId, relatedServerId, relatedServerTransactionTime, serverTagIndexIds?, error?}`
- **acks 清理（v4 修正，审核 V2）**：手机应用 ack 后 PUT **独立前缀** `confirm/<deviceId>/<ts>.json`（仅含 `ackedSeqs`，无操作），daemon 据此删除对应 `acks/<dev>/<seq>.json`；**不依赖"有新一轮 outbox 推送"**（否则无新账时永不清理）；确认对象**不要**混进 `outbox/`（会破坏"按 seq 顺序回放"的解析假设）
- changes 日志保留策略：P1 全保留（量小）；P2 compaction

### 8.4 首次引导

1. daemon 首跑：Backup 快照 → 全量导出 `snapshot/bootstrap-<ts>.json.gz`
2. 手机首启：扫 daemon 生成的配置二维码（桶/端点/AK/SK，避免手敲与聊天记录泄露）→ 拉快照建库 → 记录游标
3. 之后只走增量；换机/库损坏重放快照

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
- 合计约 3 万次/月（v4 含 `confirm/`），在免费额度内；超出部分按 0.01 元/万次计

### 8.6 P2 协议蓝图（保留 v1 设计）

离线编辑/删除需要：item-per-record（`items/<type>/<id>.json`）+ 墓碑 + LWW 三元组 `(updatedUnixTime, hlc, deviceId)` + 转账打包单元 + conflict_copy。扫描游标用 **LIST 返回的 LastModified**（信封内时间戳 LIST 不可见，审核 B1）。届时从日志协议平滑迁移：changes 日志即天然的迁移数据源。

---

## 9. Mac 端 sync-daemon

### 9.1 形态

- Go 小工具，`sync-daemon/`；P1 手动/cron 每 5 分钟，P2 launchd 常驻
- 自有 `state.db`（SQLite）：**回放账本**（D9）、**`in_flight` 意图记录**（v3，审核 R2）、推送 watermark、设备注册表
- 配置 `config.yaml`（七牛凭据、API 地址、API Token、db 路径）→ 本地忽略

### 9.2 读写策略（v2 修正）

| 方向 | 方式 |
|---|---|
| 读生产库 | **SQLite Online Backup API**（mattn/go-sqlite3 原生支持）快照到临时文件再读。生产库是 rollback journal 且无 busy_timeout（A3），外部直读会撞锁/hot journal 读失败/长读阻塞写；Backup 只短暂持共享锁，快照任意读 |
| 写生产库 | REST API（Bearer API Token，localhost:8081），保留全部业务规则 |

备选（spike 后若 Backup 有意外）：① 一次性 `PRAGMA journal_mode=WAL`（持久化、需先备份、改变生产行为）；② 读也走 API 分页（7000 笔可行但笨重，需处理 trim 参数与 timeSequenceId 分页）；③ 严格 `mode=ro` + busy_timeout + 短查询 + 重试。**默认 Backup，不碰生产库。**

v3 补充（审核 R7）：

- **cgo 依赖**：mattn/go-sqlite3 需 cgo 编译环境；备选 `VACUUM INTO 'file'`（单语句、只读源、同样持读锁），可用纯 Go 驱动执行以避免 cgo —— spike 时两者对比
- **并发后果**：后端无 busy_timeout，快照持共享锁的窗口内后端并发提交会**直接返回 SQLITE_BUSY 报错**（不是等待重试）；窗口毫秒级但非零
- **hot journal**：源库存在 `-journal` 残留时只读快照会失败 → 需重试策略（下一轮再试）

### 9.2.1 回放崩溃恢复（v3 新增，审核 R2）

账本在 POST **之后**写，因此存在"POST 成功、账本未写"的崩溃窗口。流程：

1. 回放**前**写 `in_flight`（`device_id, seq, client_session_id, payload 摘要, submitted_at`）
2. POST 成功 → 写账本 `(device_id, seq) → server_id(s)` + 服务端 `transaction_time` → 删 `in_flight` → PUT ack
3. 启动 / 每轮先处理遗留 `in_flight`：
   - 距 `submitted_at` < 去重间隔（默认 300 秒，`conf/ezbookkeeping.ini:497`）：带同一 `clientSessionId` 重试 → 服务端命中去重并返回**已存在**交易（`pkg/api/transactions.go:1390-1415`），ID 一致，闭环成立
   - 已超时：**不盲目重放** → 先用 Backup 快照 / API 按 **(账户, 秒级时间窗, 金额, 备注)** 查是否已落库（v4 修正，审核 V4）：时间按 `秒×1000 ~ 秒×1000+999` **范围**匹配（服务端同秒冲突会顺延 `transaction_time`，精确匹配必然漏配 → 误判"未落库" → 重放重复）；列表 API 有 `max_time`/`min_time` 可直接做范围查询（`pkg/models/transaction.go:240-241`）；转账两腿分别匹配；命中则补账本 + 补 ack，未命中才重放
   - 判不准则标 failed 交人工确认（App 内可见）
4. 服务端**不持久化** clientSessionId（仅内存 go-cache，`in_memory_duplicate_checker.go:23,42`），因此超时后只能按业务字段比对

### 9.3 边界

- API 不可用（容器没起）：本轮跳过写入，下轮重试；读/推 changes 不受影响
- 网页版删除（软删）→ 快照扫描捕获墓碑 → changes → 手机软删
- 上游改表结构 → 列存在性探测失败 → **停同步告警**（§12）
- Mac 长期关机：手机独立运转；开机一次性追平

---

## 10. 冲突与失败处理

| 场景 | 规则 |
|---|---|
| 两端新增不同交易 | 无冲突（ID 不同），余额重算自然一致 |
| P1 手机改旧记录 | 不允许（离线只新增）；在线编辑走服务端，changes 覆盖回手机 |
| 回放撞唯一索引（v3 修正） | 服务端**自动顺延**为"同秒内最新 + 1"，通常不失败；仅同秒写满才报错 → ack 带错误 → outbox failed → 人工处理 |
| 回放参数校验失败 | ack 带错误 → outbox failed → App 提示人工处理（改时间重试/放弃），不静默丢 |
| 离线交易引用的分类/账户被另一端删除 | 本地保留墓碑副本供显示（标"已删除"）；回放被拒 → failed 人工处理 |
| daemon 重复收到同一 outbox | 回放账本命中 → 跳过回放、补发 ack |
| ack 丢失 | 同上，幂等闭环 |
| changes 先于 acks 到达（v4 修正） | 先应用 acks；带 `origin:"replay"` 且 outbox 未 acked 的记录跳过并写 `deferred_replay`，其余 upsert；re-key 后补应用（V1） |
| 回放记录的后续在线编辑（v4） | 不带 replay 标记 → 按 ID upsert 覆盖，正常同步到手机（V1 反例场景） |
| 被跳过的 replay 记录缺服务端字段（v4） | re-key 后按 `deferred_replay` 重新 GET 并 upsert；标签索引行以服务端 `TagIndexId` 为准 |
| daemon 在 POST 后崩溃（v3） | 走 §9.2.1 `in_flight` 恢复：窗口内带同 clientSessionId 重试，超时先查服务端再决定（R2） |
| 同秒写满（序号到 998）（v3） | 服务端返回 `ErrTooMuchTransactionInOneSecond` → ack 带错误 → outbox failed → 人工改时间重试（R3） |
| 服务端顺延了 transaction_time（v3） | 以 ack 回传的服务端最终时间为准更新本地记录与标签索引（R9） |
| 本地重算余额 ≠ 服务端 balance | 以服务端为准显示 + 告警记录（§7.4） |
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

- 单测：re-key 原子性（含转账互指/tag index/notes）、余额重算（含 MODIFY_BALANCE/跨币种/子账户）、outbox 保序幂等、int64 字符串往返、回放账本去重
- 集成（双设备模拟 + 测试桶/MinIO）：并发新增、断网重连、ack 丢失补发、容器重启后重复回放、撞唯一索引失败路径、bootstrap 恢复
- 对拍：N 轮同步后手机库与官方库逐表 diff 为零（余额、标签索引一并核对）
- 手工回归：§5 P1 清单全过 + 网页版正常 + APK 冷启动离线可进

---

## 15. 风险登记册（v3 扩充）

| 风险 | 等级 | 缓解 |
|---|---|---|
| **ID 映射缺失/re-key 失败 → 重复记账** | 高 | 临时负数 ID + 持久化回放账本 + ack 幂等闭环 + 重复回放测试（P1 验收项） |
| **changes/acks 乱序 → 手机端重复**（v4 修正） | 高 | 先 acks 后 changes + 仅跳过"replay 标记且未 acked" + `deferred_replay` 补应用 + 乱序注入测试（R1/V1） |
| **回放记录后续编辑被吞**（v4） | 高 | 删除 id_map/outbox.server_id 永久跳过；其余一律 upsert；新增"后续编辑同步"验收（V1） |
| **跳过导致服务端字段/标签索引缺失**（v4） | 中 | `deferred_replay` 补应用 + re-key 覆盖 `TagIndexId` + ack 回传 `serverTagIndexIds` |
| **acks 清理空转**（v4） | 低 | 独立 `confirm/` 前缀确认对象，不依赖新 outbox 推送（V2） |
| **崩溃恢复按精确时间漏配**（v4） | 中 | 匹配键改秒级时间窗 + 判不准转人工（V4） |
| **daemon 崩溃窗口 → 重复记账**（v3） | 高 | `in_flight` 预写 + 窗口内 clientSessionId 重试 + 超时先查服务端（R2） |
| **服务端顺延时间未回传 → 镜像错位**（v3） | 中 | ack 回传最终 `transaction_time`（含两腿）+ 时间顺延对拍（R9） |
| **回放撞 UNIQUE(uid, transaction_time)** | 中 | 失败 ack + 人工处理路径；spike 实测服务端时间归一行为 |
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
8. ~~回放撞唯一索引时服务端实际行为~~ **已由代码得出结论（v3）**：自动顺延为"同秒内最新 + 1"（`transactions.go:2787-2829`），仅同秒写满（序号 998）报 `ErrTooMuchTransactionInOneSecond`（`:2815-2816`）→ 仅需实测确认该分支被触发
9. `clientSessionId` 去重命中时返回体是否含完整 id 与字段（预期返回已存在交易，`transactions.go:1390-1415`）
10. 本地 `transaction_time` 生成规则与服务端归一 / 顺延行为对拍（§7.5）

---

## 17. P1 实施任务分解（v3 重排）

复杂度：S/M/L。顺序按审核 §5：先备份、再 spike、后开发。

| # | 任务 | 复杂度 |
|---|---|---|
| 1 | **手动备份 db 上传七牛**（零成本兜底，立即做） | S |
| 2 | **spike**：七牛连通性（签名/path-style/region/条件写）+ API 创建/去重/ID 行为 + Backup 快照验证（§16 5-8） | M |
| 3 | 按 spike 结果定稿 S3 客户端与读取方案，必要时微调本稿 | S |
| 4 | `src/offline/db`：建库/镜像表/迁移器/int64 处理（浏览器调试用 sql.js） | M |
| 5 | `src/offline/repo` + adapter：本地读 + **首页概览聚合** + 分页语义复刻 | L |
| 6 | 鉴权/刷新链路离线绕开 + SW 禁用 + userstate 本地判定 | M |
| 7 | `src/offline/outbox`：临时负数 ID + 转账原子写入 + 余额重算 | M |
| 8 | `src/offline/sync`：S3 客户端 + outbox 推送 + acks 应用 + **原子 re-key（含 `TagIndexId`）** + changes 应用（replay 跳过 + `deferred_replay` 补应用）+ `confirm/` 确认对象 | L |
| 9 | `android-app/`：Capacitor 工程/构建/签名/APK | M |
| 10 | `sync-daemon/`：state.db 回放账本 + `in_flight` 崩溃恢复（§9.2.1）+ Backup 快照读 + API 回放去重 + ack（含服务端 `transaction_time` 与 `serverTagIndexIds`）+ changes 推送（回放记录首次打 `origin:"replay"`）+ `confirm/` 处理 + 失败路径 | L |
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
| 参考项目 | `/Users/yohan/Dev/opengym/docs/ARCHITECTURE.md:88-110` |
