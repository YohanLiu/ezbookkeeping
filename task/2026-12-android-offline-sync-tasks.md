# Android 本地优先 + 混合模式同步 — 编码任务拆分（tasks）

> 对应方案：`plans/2026-12-android-offline-sync.md`（**设计稿 v11**，基线分支 `android`）
> 本文档性质：执行用任务清单与目录/契约约束。**按分工惯例，本拆分不修改方案原文**；源码核对出的方案补充/修正点集中在 §1.4 列出，建议由 yohan 本人决定是否回填方案。
> 存放约定（2027-01-01 按 yohan 拍板更新为四类平级目录）：任务清单放 `task/`；纯设计方案放 `plans/`（不再混入 Spike 或子目录）；评审报告统一放顶层 `reviews/`；Spike 与实测报告统一放顶层 `reports/`。

---

## 1. 总则、环境事实与目录规范

### 1.1 任务粒度与并行规则（执行者与调度器必读）

1. **1–3 个实现文件**：每个任务列出 1–3 个主要实现/配置文件路径；配套单元测试集中放在 **1 个对应的测试文件**（`*_test.go` 或 `*.test.ts`）中单独列出，不计入实现文件数；集成测试单独用 `*_integration_test.go`（Go 需带 `//go:build integration` 标签）或独立 `.e2e.test.ts` 列出。`*.d.ts` 纯类型声明与 `package-lock.json` / `go.sum` 派生锁文件随所属主清单任务一并生成，单独注明。
2. **全项目“一个文件只有一个写者任务”**：上方“实现文件 + 测试文件 + 共享测试工具文件”列出的路径，在全 66 个任务中**绝不重复出现**（文末校验脚本已核验）。后续任务只能 `import` / 调用前面任务已建好的函数，**不得跨任务改别人的文件加 helper**。跨包共享查询统一通过 `Store.WithTx` / 直接 SQL 在调用方自己的文件里完成。
3. **老文件最小收口（严格守方案 D7 / §6.4）**：全程只改这 5 个代码老文件，且每个文件只有 1 个写者任务：
   - `vite.config.ts` → `B01`
   - `src/lib/userstate.ts` → `U02`
   - `src/lib/services.ts` → `U03`
   - `src/stores/overview.ts` → `U04`
   - `src/MobileApp.vue` → `U07`
   - 本地忽略文件 `.git/info/exclude`（不入 git）只由 `P01` 写；本文档的验收勾选只由 `Z05`（或用户本人）写，其余任务一律不改本文档。
   - **`src/stores/transaction.ts` 零改动**；根 `package.json` / `package-lock.json`、根 `go.mod` / `go.sum`、`tsconfig.json`、`src/router/*`、其他 `.vue` 页面/卡片文件 **全部零改动**。
4. **前置依赖 vs 可并行**：
   - `前置依赖` 中的任务必须全部完成且验收通过后才开工。
   - `可并行` 列表由文末校验脚本按依赖 DAG 与文件集合计算生成：**凡与本任务互不为祖先/后代、且实现文件与测试文件均无交集的任务全部列入**（连续编号自动压缩为区间）。未列入 `可并行` 的任务不要并行开工。
   - 实操并行度建议：同一时刻并行子任务 3–4 个为宜（避免多个 `vite build` / `go test -race` / `vitest` 同时抢 CPU）；Go 任务共用 `sync-daemon/` 目录跑 `go test ./...` 本身不会写仓库文件（Go build cache 在系统缓存目录），安全。
5. **调度循环**：领取任务 → 核对依赖完成 → 在独立 git worktree 或同一工作区无冲突文件中开发（注意：**不要同时用多个 worktree 改 `src/offline` 后手动合并未对齐，直接按文件不相交在同一工作区并行最稳**；若用 worktree 必须各自跑测试后再串行合回）→ 跑该任务全部验收命令 → 全绿再标完成。

### 1.2 本机环境实测事实（2026-12-30 实测，非猜测）

- **已就绪**：Node `v22.17.1` / npm；Node 内置 `node:sqlite` 可直接 `require('node:sqlite')` 使用（`DatabaseSync` 可用，仅打 ExperimentalWarning，**单测不需要装 `better-sqlite3`**）；Node 内置全局 `fetch`、`crypto.subtle`、`crypto.randomUUID`、`CompressionStream`/`DecompressionStream`。`clang` 17 与 Xcode CLT（`/Library/Developer/CommandLineTools`）已就绪，支持 Go `mattn/go-sqlite3` cgo。Docker 正在运行。
- **生产容器（只读保护对象）**：容器名 `ezbookkeeping`，镜像 `docker.m.daocloud.io/mayswind/ezbookkeeping:latest`，端口映射 `0.0.0.0:8081->8080`，挂载 `/ezbookkeeping/data`、`/ezbookkeeping/log`、`/ezbookkeeping/storage`。生产库文件为仓库下 `docker-data/data/ezbookkeeping.db`（**非 WAL / rollback journal 模式**，直接拷贝文件或用 `sqlite3` 裸读有热日志风险，必须用 Online Backup API）。容器环境变量 `EBK_SECURITY_ENABLE_API_TOKEN=true` 已设置（即生产 API Token 实际已启用，尽管容器内 ini 文件写的是 `false`）。
- **配置环境变量覆盖规则（已从 `pkg/settings/setting.go:1644` 核实）**：`EBK_<大写SECTION>_<大写KEY>`，直接覆盖 ini 项。常用：
  - `EBK_SECURITY_ENABLE_API_TOKEN=true`（`[security]`）
  - `EBK_USER_ENABLE_TRANSACTION_PICTURE=true`、`EBK_USER_MAX_TRANSACTION_PICTURE_SIZE=<字节>`（**注意图片配置在 `[user]` section**，`conf/ezbookkeeping.ini:618` 起）
  - `EBK_DUPLICATE_CHECKER_DUPLICATE_SUBMISSIONS_INTERVAL=<秒>`（`[duplicate_checker]`）
- **未就绪（需在对应前置任务补齐）**：
  1. 仓库根 `node_modules` **尚未安装** → `P01` 执行 `npm ci`（不修改 `package.json` / `package-lock.json`）。
  2. **Go 未安装**（`PATH`、Homebrew、常见目录均无 `go`）→ `P01` 执行 `brew install go`（需用户批准软件安装）。
  3. **Android SDK、`adb`、Android Studio 均未安装**；当前 Homebrew Java 为 **OpenJDK 24.0.1**（Gradle 8.x / AGP 8.x 运行时不兼容 JDK 24）→ `B02` 安装 JDK 21、`android-commandlinetools`（含 `platform-tools`/`adb`）与 SDK platform 35。
  4. **七牛专用私有桶、IAM 子用户与 S3 空间名尚未提供** → 属用户侧前置（方案 §16.1.1）。桶空间名 ≠ 显示名，必须从七牛 S3 空间概览页抄录。
  5. **本机私有凭据文件尚未创建**（`~/.config/ebk-sync/` 不存在）。按方案由用户本地放好：`~/.config/ebk-sync/credentials.env`（`chmod 600`，含 `EBK_QINIU_AK` / `EBK_QINIU_SK` / `EBK_QINIU_BUCKET`（S3 空间名）/ `EBK_QINIU_REGION=cn-south-1` / `EBK_QINIU_ENDPOINT=https://s3.cn-south-1.qiniucs.com` / `EBK_QINIU_TEST_PREFIX=ebk-spike-test/`）与 API Token（`~/.config/ebk-sync/ezb.env` 或 macOS Keychain，权限 600）。**绝不在聊天、git 或公开文档中粘贴这些值。**

### 1.3 测试与命令通用约定

- **前端单测**：仓库根目录执行 `npx vitest run <路径>`（`vitest.config.ts` 为 `environment: 'node'`）。涉及 DOM / `localStorage` / `window` 的老模块测试，复用 `src/stores/__tests__/overview.test.ts` 开头的 `vi.hoisted` mock 写法。离线全局开关 `__EBK_OFFLINE__` 在代码中一律通过 `src/offline/env.ts` 的 `isOfflineMode()`（内部读 `typeof __EBK_OFFLINE__ !== 'undefined' && __EBK_OFFLINE__`）判断，测试中可用 `globalThis.__EBK_OFFLINE__ = true/false` 切换。
- **本地 SQLite 单测策略**：`src/offline/db/driver.ts` 定义平台无关 `SqliteDriver` 接口；Vitest 用 `A03` 提供的 `node:sqlite` 内存驱动跑**同一份真实 SQL 与迁移 DDL**，无需原生模块重编译。Capacitor 原生驱动只在 `platform/capacitor.ts` 中出现，并经 `A04` 提供的 `capacitor-types.d.ts` 类型声明通过根 `vue-tsc`。
- **类型与 lint 验收**：
  - `npx vue-tsc --noEmit` 必须通过（注意根 `tsconfig.json` 开了 `noUnusedLocals`、`noUncheckedIndexedAccess`、`noPropertyAccessFromIndexSignature`、`strict`）。
  - **并行开发期间禁止跑 `npm run lint` 或全目录 `eslint . --fix`**；每个任务在收尾时只对自己拥有的新增/修改文件跑 `npx eslint --fix <本任务文件列表>`（不带全局路径），最后验收再跑 `npx eslint <本任务文件列表>`（不带 `--fix`）确认零报错。
- **Go 验收**：一律 `cd sync-daemon && go test ./...`（需要竞态检查加 `-race`）。普通 `go test ./...` **不得**访问七牛、Docker 或生产库；触网/触容器测试统一放 `//go:build integration` 文件，用 `go test -tags=integration ...` 显式运行。
- **防误打生产红线**：
  - 所有写接口 spike / E2E 集成测试启动时硬断言目标 URL 的 host 是 `127.0.0.1`/`localhost` **且端口不是 `8081`**（生产映射端口），否则立即 `t.Fatal`。
  - 独立测试容器固定名 `ebk-spike-*` / `ebk-e2e-*`，映射 `127.0.0.1:<非8081端口>:8080`，数据用**生产库的 Online Backup 副本**挂到临时目录（`os.MkdirTemp` / Go `t.TempDir()` / `mktemp -d`），退出或测完用 `docker container rm -f <测试容器名>` 与测试框架临时目录清理回收；**脚本与验收命令中禁止出现 `rm -rf`**。绝不重启、改写或删除生产容器 `ezbookkeeping` 的任何文件与 journal。
- **公开仓库脱敏**：文档、注释、fixture、脚本里不出现真实桶名 / S3 空间名 / 子账号 ID / AK/SK / API Token / 真实 Tailnet 主机名（如真实 `*.ts.net` 主机名）/ 内网真实 IP / 真实账目明细；测试占位统一用 `example-bucket`、`dev-test-1`、`http://127.0.0.1:18081` 等。由 `Z05` 的 `check-privacy.sh` 兜底扫描。

### 1.4 源码核对出的方案补充与修正（已在代码中逐行核实；建议 yohan 决定是否回填方案 v11）

以下 6 点均来自对当前 `android` 分支源码的直接阅读，任务已按**不改方案允许文件清单**的方式给出兼容实现：

1. **`getScheduledTransactionsInMonth` 漏列于 §6.4 读接口表**：首页 `overview.ts:856` `loadCurrentMonthScheduledTransactions` → `transactionTemplate.ts:190` 会调 `services.getScheduledTransactionsInMonth`（`services.ts:891`）。方案只列了 `getAllTransactionTemplates`。若不在 `services.ts` 路由它，开启“本月计划交易”卡片时飞行模式会 reject 并触发 toast。**处理**：`U03`/`A25` 将其本地路由为 resolve `result: []`（`transactionTemplate.ts:189` 对 `[]` 正常通过），零改 `overview.ts` 该方法或 `transactionTemplate.ts`。
2. **UI 账户余额读的是 VO `balance`，不是直接读 SQL Σ**：`Account.of`（`src/models/account.ts:601`）把 `accountResponse.balance` 存入 `_initialBalance`，账户列表/净资产/`AccountBalanceListWidget` 都读 `accountStore.getAccountBalance` → `account.balance`。若 `getAllAccounts` 直接返回 SQLite 的服务端 `balance`，离线新记流水不会体现在账户页余额上。**处理（同时满足 D5）**：SQLite `account.balance` 列**绝不改写**（保持服务端对照值），由 `A11` 在组装 `getAllAccounts` 的 `AccountInfoResponse`（含 `subAccounts`）VO 时把 `balance` 字段填为 `String(localBalance(account_id))`。`transaction.ts:1309` 的 `updateStoreInvalidState({accountList:true, overview:true,...})` 已保证增改删后自动刷新，故无需改 `account.ts` store。`SyncStatusPanel` 另展示“本地 Σ vs 服务端 `account.balance` 对照”漂移提示。
3. **`services.ts` 可用 Proxy 收口，无需逐个改 30 个方法、也不触发鉴权 `location.reload()`**：`services.ts:251` 的请求拦截器会把非 `ignoreAuth` 请求排进 token 刷新队列，`:300` 的响应拦截器在鉴权错误码（如 202003）时 `clearCurrentTokenAndUserInfo` + `location.reload()`（`:300` 条件含 `!error.response.config.ignoreError`）。**处理**：本地 adapter 方法在 `wrapOfflineServices` 中直接返回本地 Promise，**完全不经过 axios 拦截器**，因此不碰刷新队列也不会触发 reload；`services.ts` 只改 `export default {` → `const baseServices = {` 与末尾 `export default wrapOfflineServices(baseServices)`（加 import 共 ≤5 行 diff）。非镜像只读接口（如汇率）在本地模式返回 reject `{processed:true}`，调用方原有 `silent`/catch 静默处理（与 §6.4 括号内说明一致）。全表采用 **default-deny**：未显式列入本地路由的方法一律本地拒绝，绝不透传 axios 写后端。
4. **D26 草稿改删按钮链路（已核实 `transaction.ts`）**：`saveTransaction`（`transaction.ts:1276-1317`）调 `services.addTransaction` 或 `services.modifyTransaction`；`TransactionInfoResponse.editable` 被 `ListPage.vue:369` 用来显隐编辑/删除按钮（`deleteTransaction` 返回 `ApiResponsePromise<boolean>`，`services.ts:735`）。因此 adapter 的 `modifyTransaction`/`deleteTransaction` 对本地负数临时行先查 `outbox`：满足 `status='pending' AND pushed_once=0` 走本地草稿改删；不满足（含 `pushed_once=1` 的 pending、`pushed`、`failed`、已入账）**本地 reject 提示不可改**，绝不转发后端。
5. **离线选图链路可零改 `EditPage.vue` 闭环（重要）**：上游选图后先调 `services.uploadTransactionPicture` 拿 `pictureId` 放进 `Transaction.pictures`，保存时 `getPictureIds()` 组装 `req.pictureIds`（`transaction.ts:166,247,274`），另有 `removeUnusedTransactionPicture({id})`（`transaction.ts:1885`）。因此本地 `uploadTransactionPicture` 把图存入私有目录与本地“草稿图片池”并返回本地标识 `pictureId = "draftpic:<sha256前24位>"` 与 `convertFileSrc` 预览 URL；`addTransaction`/`modifyTransaction` 收到 `req.pictureIds` 后把这些本地标识解析成图片暂存项写入 `outbox.offline_pictures_json`，同时强制 `payload.pictureIds = []`；`removeUnusedTransactionPicture` 删除池内未关联项。**绝不能把本地 `draftpic:` token 原样塞进 `payload.pictureIds` 发给 daemon。**
6. **`MODIFY_BALANCE` 与配置的两处源码细节**：
   - `transactions.go:2738-2744` 核实：**账户存在任何未删流水时不能再新增 `MODIFY_BALANCE`**（`ErrBalanceModificationTransactionCannotAddWhenNotEmpty`，HTTP 400，`pkg/errs/transaction.go:17`），网页版事后“调整余额”改的是已有那条初始 `MODIFY_BALANCE`（所以同一账户至多一条 `MODIFY_BALANCE`）。
   - `transactions.go:2759,2761` 核实普通交易反向约束 SQL 为 `type=MODIFY_BALANCE AND deleted=false AND (account_id=? 或目标账户) AND transaction_time >= 新交易transaction_time`——即 **新交易 `transaction_time`（秒×1000）必须严格大于最晚未删 `MODIFY_BALANCE` 的 `transaction_time`**（同秒 `>=` 也会被拒）。本地预检用 `payload.time * 1000` 与该 SQL 完全一致比较；建议改期值 `floor(最晚modify.transaction_time/1000)+1`（下一秒）必然满足。
   - 常见错误码 HTTP 状态已核实：`ErrTooMuchTransactionInOneSecond`（400）、`ErrBalanceModificationTransactionCannotAddWhenNotEmpty`（400）、`ErrCannotAddTransactionBeforeBalanceModificationTransaction`（400）、`ErrClientTimezoneOffsetInvalid`（400，`global.go:18`）、`ErrOperationFailed`（500，`global.go:11`）。

### 1.5 项目目录全景（保证“项目目录清晰”）

```text
task/                                                 # 独立任务文件夹（本文档所在目录）
└── 2026-12-android-offline-sync-tasks.md              # 本文档

plans/                                                # 只放纯设计方案
└── 2026-12-android-offline-sync.md                    # 方案 v11（冻结约定，本拆分不改）

reviews/                                              # 顶层评审报告目录（原 plans/reviews/ 已提升至此）
└── 2026-12-android-offline-sync-reviews.md            # 主项目审核合并档案

reports/                                              # 顶层实测报告目录（新建）
└── 2026-12-android-offline-sync-spike.md              # P06 产出的脱敏 Spike 结论与参数定稿（已移至本目录）

src/offline/                                          # 前端全部新逻辑（D7）
├── env.d.ts / env.ts                                 # __EBK_OFFLINE__ 类型声明与 isOfflineMode()
├── protocol/                                         # types.ts, codec.ts（纯类型/常量/canonical JSON/sha256/key/ref）
├── db/                                               # driver.ts, columns.ts, migrate.ts, codec.ts, database.ts, deviceProbe.ts
│   └── __tests__/                                    # 本目录测试（Vitest 自动发现）
├── platform/                                         # ports.ts, memory.ts, capacitor.ts, capacitor-types.d.ts
├── outbox/                                           # create.ts, ids.ts, rows.ts, draftEdit.ts, retryAbandon.ts
├── pictures/                                         # localStore.ts, uploadQueue.ts, urlResolver.ts
├── repo/                                             # balance.ts, localTime.ts, transactionVo.ts, transactionQuery.ts,
│                                                     # accountVo.ts, catalogVo.ts, profileVo.ts, templateVo.ts,
│                                                     # onlinePictures.ts, overviewAmounts.ts, overviewUnreconciled.ts
├── sync/                                             # sigv4.ts, s3Types.ts, s3Client.ts, replayRef.ts, mergeChanges.ts,
│                                                     # pushOutbox.ts, applyAck.ts, pullAcks.ts, applyChanges.ts,
│                                                     # pushConfirm.ts, bootstrap.ts, seqRecovery.ts, recovery.ts,
│                                                     # recoverInstall.ts, engine.ts, syncStore.ts, macSession.ts, configStore.ts
├── adapter/                                          # response.ts, routeTable.ts, readRoutes.ts, draftPicturePool.ts,
│                                                     # writeRoutes.ts, pictureWriteRoutes.ts, route.ts
├── ui/                                               # OfflineRootOverlay.vue, OnboardingPanel.vue,
│                                                     # SyncStatusPanel.vue, OutboxTasksSection.vue, QuarantineSection.vue
├── runtime.ts                                        # 离线运行时组合根（懒单例，严禁 import services.ts）
├── index.ts                                          # 对外精简出口
└── __tests__/
    ├── helpers/node-sqlite.ts                         # 全局唯一共享 node:sqlite 测试驱动（A03 建，其余只 import）
    └── e2e/                                           # Z 轨道跨端集成/故障注入测试与台架

android-app/                                          # Capacitor 壳与 APK 脚本（独立 npm 包）
├── package.json / package-lock.json                  # 独占全部 @capacitor/* 与插件依赖（根 package.json 零改动）
├── capacitor.config.ts                               # webDir:'www'，不设 server.url，server.androidScheme:'https'
├── .gitignore                                        # 忽略 www/、node_modules/、keystore、build
├── scripts/                                          # build-assets.sh, make-apk.sh, install-apk.sh, verify-apk.sh
└── android/                                          # npx cap add android 生成的原生工程（纳入 git，忽略构建产物）

sync-daemon/                                          # Mac 常驻/定时同步端（独立 Go module，不 replace 根模块）
├── go.mod / go.sum                                   # 只由 P01 写（预置 mattn/go-sqlite3、yaml.v3、skip2/go-qrcode）
├── .gitignore                                        # 忽略 state.db*、*.local.yaml、二进制、临时快照
├── cmd/
│   ├── sync-daemon/                                  # main.go, rebuild.go（正式二进制唯一入口）
│   └── fake-s3/                                      # main.go（Z01 联调/E2E 测试辅助 S3 服务，仅听回环）
├── scripts/                                          # run-e2e-docker.sh（Z04）、check-privacy.sh（Z05）
└── internal/
    ├── config/    protocol/    state/    s3/    snapshot/    ezapi/
    ├── replay/    changes/     daemon/   status/
    └── （各包测试与源码同目录 *_test.go；触网/容器测试为 *_integration_test.go 带 integration build tag）
```

**为什么 Capacitor 依赖只放 `android-app/package.json`，根 `package.json` 零改动？**
- 前端 `src/offline/` 业务代码只依赖 `platform/ports.ts` 接口与 `db/driver.ts` 接口，**不直接 import `@capacitor/*`**。唯一 import `@capacitor/*` 的文件是 `src/offline/platform/capacitor.ts`，且只由 `runtime.ts` 在 `if (isOfflineMode())` 分支内 `await import('./platform/capacitor')` 动态加载。
- `B01` 在 `vite.config.ts` 中：非离线构建 `define.__EBK_OFFLINE__ = false`（Rollup 死代码消除会剔除 `if(false)` 内的动态 import，网页产物不含任何 Capacitor 代码）；`EBK_OFFLINE=1` 时 `define.__EBK_OFFLINE__ = true` 且用 `resolve.alias` 把各 `@capacitor/*` 包名映射到 `<repo>/android-app/node_modules/<pkg>` 目录（Vite 解析其 `package.json` 入口），因此根 `vite build` 能正常打包 APK 前端包，同时根 `package.json` 完全不用加依赖。`tsconfig.json` 也不用改：模块类型由 `A04` 的 `src/offline/platform/capacitor-types.d.ts` 本地声明提供。
- `cd android-app && npx cap sync android` 在 `android-app/` 本地 `package.json` 中直接找到 `@capacitor/core` 与所有插件，Capacitor CLI 检测零问题。

---

## 2. 跨端 / 跨包共享契约（实现各任务前必读，字段名钉死）

以下契约是手机（TS）与 daemon（Go）共同遵守的唯一事实源，单元测试与 Z02/Z03 对拍测试都会校验这些字面结构。

### 2.1 桶内相对 key 与前缀规则

- 两端 Client 都接受配置 `rootPrefix`（默认 `ebk-sync/v1`，桶内根前缀）与桶 `S3空间名`（Bucket Policy 绑定用桶名）。
- **两端 Client 的 `putObject/getObject/deleteObject/listObjects` 入参一律使用“相对 key”（不含 `rootPrefix`）**；Client 内部拼 `<rootPrefix>/<相对key>` 发 HTTP；`listObjects` 返回结果的 `key` **统一剥掉 `<rootPrefix>/` 前缀返回相对 key**。所有 key 解析函数只对相对 key 操作。
- `deviceId` 只允许 `[A-Za-z0-9_-]`（**严禁含 `:`**）。`seq` 与 `batchSeq` 文件名部分**严格 12 位十进制数字零填充**；时间戳 `tsMs` 为 **13 位 Unix 毫秒**；随机/序号后缀 `rand4` 为 4 位数字或字母数字。

| 用途 | 相对 key（模板） | 备注 |
|---|---|---|
| 协议清单 | `manifest.json` | 全桶唯一固定 key |
| daemon 高水位 | `daemon_state.json` | 全桶唯一固定 key |
| 设备已回放高水位 | `device_state/<deviceId>.json` | 每设备一份 |
| 手机 outbox | `outbox/<deviceId>/<seq:12位>.json` | 推上即不可变 |
| daemon ack | `acks/<deviceId>/<seq:12位>.json` | daemon 只写不删，手机先删 |
| 手机 confirm | `confirm/<deviceId>/<tsMs:13位>-<rand4>.json` | 消费即删 |
| changes 批次 | `changes/<batchSeq:12位>-<tsMs:13位>.json` | key 前 12 位 == 信封 `batchSeq` |
| bootstrap 全量 | `snapshot/bootstrap-<tsMs:13位>.json.gz` | `Content-Type: application/gzip` |
| 图片暂存 | `staging_pictures/<deviceId>/<uuid>.<ext>` | daemon 入账后清理 |
| 手动生产库备份 | `backup/manual-YYYYMMDD-HHmmss.db.gz` | `P03` 任务 1 上传 |
| daemon `state.db` 备份 | `daemon-backup/state-YYYY-MM-DD.db.gz` | 滚动保留 7 份（放私有备份桶或同桶独立前缀由 `config.BackupBucket` 决定，默认同桶 `daemon-backup/` 仅私有桶内部） |
| 无备份重建隔离区 | `quarantine/<YYYY-MM-DD>/<原相对key>` | `C16` 清空前先把残留 outbox 复制到此 |

### 2.2 JSON 信封与编码（外层字段 camelCase；`RowData` 内 snake_case 列名）

- **`RowData` 编码**（`columns.ts` 与 `tables.go` 列 kind 显式声明，不靠字段名后缀猜）：
  - `kind='id'`（整数主键/外键列，如 `uid`/`account_id`/`transaction_id`/`related_id`/`category_id`/`tag_id`/`tag_index_id`/`picture_id`/`parent_account_id`/`group_id` 等）→ **十进制字符串**（禁止 JS `Number` 转换）；SQLite 读取用 `CAST(col AS TEXT)`，绑定参数传字符串。注意 `client_session_id` 是 UUID 字符串，kind 是 `text` 不是 `id`！
  - `kind='bool'` → JSON `boolean`；绑定 SQLite 写 `1`/`0`，读出非 0 转 `true`。
  - `kind='int'`（`amount`、`related_account_amount`、`transaction_time`、`created_unix_time`、`display_order`、`type` 等）→ JSON `number`（金额是整数分/最小单位；`transaction_time` 毫秒级 < 2^53 安全整数）。
  - `kind='text'` → JSON `string`（或 `null` 若原列为 NULL）。
  - `kind='blobText'`（`notes.content`、`account.extend` 等 BLOB 列）→ 按 UTF-8 原字节解码为 JSON `string`，写回 SQLite 用 UTF-8 字节 BLOB；保证字节级往返一致（测试含中文/emoji/换行/NUL）。
- **列清单唯一来源纪律**：前端 `src/offline/db/columns.ts` 与 daemon `sync-daemon/internal/snapshot/tables.go` 的列名/列序实现时**必须对照 `pkg/models/` 对应 `.go` struct 的 `xorm` tag 逐一核对生成**，并在各自单测中对照 `PRAGMA table_info` 或 model tag 断言无遗漏/拼写错误（不要凭记忆写列名）。`transaction` 表列对齐 `pkg/models/transaction.go`，PK 仅 `transaction_id`（普通非唯一索引建在 `transaction_time` 等查询列上，**绝不建 `UNIQUE(uid, transaction_time)`**）。
- **`user` 白名单**：仅含组装 `UserBasicInfo`/`UserProfileResponse` 所需且非敏感列（对照 `pkg/models/user.go` `User` 的 `xorm` tag 与 `ToUserProfileResponse` 逐字段选定，如 `uid`/`username`/`email`/`default_currency`/`avatar` 等模型实际存在且非密列）；**`password`、`salt`、`last_login_unix_time` 绝不进白名单、绝不读入快照内存或哈希**。`profileVo` 组装 `UserProfileResponse` 时 `lastLoginAt: 0`、`noPassword: true`。
- **信封结构**：
  - `OutboxEnvelope`：`{v:1, epoch, deviceId, seq, localId, relatedLocalId|null, clientSessionId, createdAt, payloadHash, offlinePictures?:[{key,sha256,ext,clientSessionId}], payload:{...TransactionCreateRequest, pictureIds:[]}}`。其中 `payloadHash = sha256Hex(canonicalJson(payload))`；外层 `clientSessionId == payload.clientSessionId`（均非空）；`payload.time` 为 Unix **秒**（业务原始时间，重推不改）；`offlinePictures` 元素**只含上述 4 个字段**（不含 `localPath`/`uploaded`）。
  - `AckEnvelope`（成功）：`{v:1, epoch, deviceId, seq, status:"success", localId, relatedLocalId:null|string, serverId, relatedServerId:null|string, serverTransactionTime:number, relatedServerTransactionTime:null|number, serverTagIndexIds:string[], serverTransaction:RowData, relatedServerTransaction:RowData|null, serverTagIndexes:RowData[], serverNotes:RowData|null, serverPictureInfos:RowData[], replayedAt:number, error:null}`。
    - **内嵌完整行统一为扁平 `RowData` 对象**（如 `serverTransaction.transaction_id` 为十进制字符串）；`serverNotes` 为 `transaction_notes` 的完整 `RowData`（PK `transaction_id` = 主腿服务端 ID）。
  - `AckEnvelope`（失败）：同上外层公共字段，`status:"failed"`，`serverId:null` 及各 server 字段省略或为 null/空数组，`error:{code:"before_balance_modification"|"server_rejected"|"picture_upload_rejected"|"confirmed_not_created"|"auth_error", errorCode:number, message:string}`。前端 `outbox.last_error` 存 JSON 字符串 `JSON.stringify({code, errorCode, message})`，UI 解析后展示。
  - `ConfirmEnvelope`：`{v:1, epoch, deviceId, createdAt, ackedSeqs?:number[], ignoredSeqs?:number[]}`（**空数组字段省略；两者皆空绝不 PUT**）。
  - `ChangeEnvelope`：`{v:1, epoch, batchSeq, rows:[{table, recordId, op:"upsert"|"delete", data?:RowData, origin?:"replay"|"hold", replayRef?:string}]}`（`recordId` 为表主键十进制字符串；`transaction` 的 `recordId` 是 `transaction_id`，`transaction_notes` 的 `recordId` 是 `transaction_id`，`transaction_picture_info` 的 `recordId` 是 `picture_id`，`transaction_tag_index` 的 `recordId` 是 `tag_index_id`；`delete` 省略 `data`；无标行省略 `origin`/`replayRef`）。
  - `BootstrapEnvelope`（gzip 内 JSON）：`{v:1, epoch, batchSeq, lastChangesKey, createdAt, tables:{[table]: RowData[]}}`。
  - `Manifest`：`{v:1, uid, epoch, schemaVersion, bootstrapKey, updatedAt}`（`schemaVersion = 1`）。
  - `DeviceState`：`{v:1, epoch, deviceId, maxReplayedSeq, updatedAt}`；`DaemonState`：`{v:1, epoch, lastIssuedBatchSeq, lastChangesKey, updatedAt}`。
  - `rowIdentityKey(table, recordId)`（TS/Go 两端一致）：`table + "\u0000" + recordId`；`parseReplayRef` 结果 `{dev, seq}`，支持普通 `<dev>:<seq>` 与 `hold:<dev>:<seq>` 两种前缀。
- **内嵌 `inbox` 人工命令 JSON（`C14` 消费、`C15` 生产）**：
  `{id, type:"bind_tx"|"replay_once"|"return_failed"|"bind_pic"|"retry_pic_upload"|"abandon_pic_and_fail", deviceId, seq, serverId?, pictureId?, stagingKey?, createdAt}`，写入 `inbox/<unixMs>-<id>.json`（先写隐藏 `.tmp` 再原子 rename）。

### 2.3 关键 TypeScript 接口签名锚点（跨任务按签名调用，不改对方文件）

- `db/driver.ts`：`SqliteDriver` 含 `query<T>(sql: string, params?: SqlValue[]): Promise<T[]>`、`run(sql: string, params?: SqlValue[]): Promise<void>`、`exec(sql: string): Promise<void>`、`withTransaction<T>(fn: (tx: SqliteTx) => Promise<T>): Promise<T>`（`SqliteTx` 提供 `query/run`，实现用 Promise 互斥锁串行化所有事务，`withTransaction` 内嵌套调用抛错或复用当前 tx 由接口参数显式传递，禁止异步间隙交错）。`SqlValue = string | number | Uint8Array | null`。
- `db/database.ts`：导出 `setLocalDatabaseDriver(d: SqliteDriver): Promise<void>`（建库/迁移完成后 resolve `dbReady`）、`getDbReady(): Promise<SqliteDriver>`（返回当前 `dbReady`，支持测试重置）、`resetLocalDatabaseForTests(): void`。所有 `readRoutes`/`writeRoutes` 入口先 `const driver = await getDbReady()`。
- `sync/s3Types.ts`：`S3Client` 接口（参数为相对 key）：
  - `putObject(key, body: Uint8Array | string, opts?: {contentType?: string; ifMatch?: string; ifNoneMatch?: string}): Promise<{status: number; etag?: string}>`
  - `getObject(key, opts?: {ifNoneMatch?: string}): Promise<{body: Uint8Array; etag?: string; notModified?: boolean} | null>`（404 返回 `null`，304 返回 `{notModified:true, body:new Uint8Array(), etag}`）
  - `deleteObject(key): Promise<void>`（204/200/404 均幂等成功，其余抛错）
  - `listObjects(prefix: string, opts?: {startAfter?: string}): Promise<{key: string}[]>`（**内部循环读完所有分页**，返回相对 key）
- `db/codec.ts`：导出 `decodeRowForBind(table, rowData)` / `rowDataFromRawRow(table, rawDbRow)` / `selectAllRowsSql(table)`（自动为 `id` 列拼 `CAST(col AS TEXT)`）/ `upsertRowSql(table, rowData)` / `deleteRowByPkSql(table, pkValue)` 等纯 SQL/参数构造函数（A03 定签名，调用方按其导出使用）。
- `snapshot`（Go）：`type RowData map[string]any`；`type Snapshot map[string]map[string]RowData`（`table -> recordId -> RowData`）；`OnlineBackupSQLite(srcPath, dstPath) error`（`backup.go`）；`ReadSnapshotTables(ctx, db) (Snapshot, error)` 与 `NewReadbackIndex(snap)`（`reader.go`）；`BuildAckFields(mainServerID string, idx *ReadbackIndex)`（`readback.go`，返回完整行字段与 `row_ids` 四表 map 的 `AckReadback` 结构）。
- `outbox/create.ts`：同时导出 `createLocalTransaction(driver, input)` 与 `createLocalTransactionInTx(tx, input)`，返回 `{localId: string, relatedLocalId: string | null, seq: number}`。
- `protocol/codec.ts`：导出 `isOfflineMode`?（放 `env.ts`）、`canonicalJson(v): string`、`sha256HexSync(data: Uint8Array | string): string`（纯同步实现，保证 SQLite 事务内零异步）、`sha256Hex(data): Promise<string>`、`rowIdentityKey(table, recordId)`、`parseReplayRef(ref): {dev: string, seq: number, hold: boolean} | null`、各相对 key 构造函数与解析函数（key 格式严格按 §2.1 校验位数）。

---

## 3. 分轨道任务明细

> 阅读说明：每任务给出 `实现文件`（1–3 个）、`测试文件`（或共享测试工具）、`前置依赖`、`可并行`（脚本回填，保证对称且无文件重叠）、`内容要点` 与 `验收信号`。所有验收命令默认在仓库根 `/Users/yohan/Dev/ezbookkeeping` 执行（Go 命令注明 `cd sync-daemon`）。

### Track P：前置环境、备份与 Spike（方案 §17 任务 1–3、§16.2 第 1–5 项）

> 用户侧硬前置（不阻塞 `P01`，但阻塞 `P03` 真桶集成验收与 `P05` 集成验收）：用户已在七牛建好专用私有桶、IAM 子用户 AK/SK 与 Bucket Policy，提供桶名/S3 空间名/region，并在 `~/.config/ebk-sync/credentials.env`（chmod 600）放好凭据、放好 API Token。安装 Go / 运行 `npm ci` / 安装 JDK21 与 Android SDK 涉及软件安装，执行前向用户简要确认即可。

#### P01 · 开发环境初始化、`sync-daemon` module 与忽略规则基线
- 规模：S
- 实现文件（2）：
  - `sync-daemon/go.mod`（新增）
  - `sync-daemon/.gitignore`（新增）
  - 本地配置与派生产物（不另占实现文件数）：`.git/info/exclude`（本地追加，不入 git）、`sync-daemon/go.sum`（`go mod tidy` 生成）
- 测试文件：无（命令验收）
- 前置依赖：无
- 可并行：无
- 内容要点：
  - 根目录执行 `npm ci`（禁止改 `package.json`/`package-lock.json`）；执行 `brew install go`（若系统未装 Go），确认 `go version` 可用且 `go env CGO_ENABLED` 为 1。
  - `cd sync-daemon && go mod init sync-daemon`（module 名 `sync-daemon`，Go 版本按 brew 安装版本写），预置依赖（**此后所有 Go 任务不得再改 `go.mod`/`go.sum`**）：`github.com/mattn/go-sqlite3`、`gopkg.in/yaml.v3`、`github.com/skip2/go-qrcode`。拉取依赖后先各写一个 1 行 `import` 临时编译或 `go mod download` + `go list -m all` 确保进入 `go.mod`（后续任务首次 import 对应包时执行一次 `cd sync-daemon && go mod tidy` 属同一 P01 派生锁文件维护，需在无其他任务同时 tidy 时做；推荐 P01 用一个未跟踪的 `/tmp` 小 main 临时引用三依赖后 `go mod tidy` 生成完整 `go.sum`，随后删该临时 main 于 `/tmp`，仓库内不留）。
  - `sync-daemon/.gitignore`：`state.db*`、`*.db-shm`、`*.db-wal`、`*.local.yaml`、`config.yaml`、`inbox/`、`*-rebuild-*`、`sync-daemon`（编译二进制名）。
  - `.git/info/exclude` 追加（幂等检查后再追加）：`*.keystore`、`*.jks`、`keystore.properties`、`sync-daemon/config.yaml`、`sync-daemon/state.db*`、`android-app/www/`、`.env.local*`。
- 验收信号：
  - `go version` 正常输出；`cd sync-daemon && go list -m all | grep -E 'mattn/go-sqlite3|yaml.v3|skip2/go-qrcode'` 三行全有。
  - 根目录 `npx vitest run` 基线全绿（现有 `src/lib/__tests__`、`src/stores/__tests__` 全部通过）；`git diff --exit-code package.json package-lock.json` 无输出（未改动）。
  - `git check-ignore -q sync-daemon/state.db sync-daemon/config.yaml test.keystore android-app/www/index.html` 全部返回退出码 0；`git status --short` 不含 `docker-data`、`docker-compose.yml`、`backup`、`credentials` 字样。

#### P02 · daemon S3 SigV4 签名、S3 客户端与相对 key 构造/解析
- 规模：M
- 实现文件（3）：
  - `sync-daemon/internal/s3/sigv4.go`（新增）
  - `sync-daemon/internal/s3/client.go`（新增）
  - `sync-daemon/internal/s3/keys.go`（新增）
- 测试文件：`sync-daemon/internal/s3/client_test.go`
- 前置依赖：P01
- 可并行：A01–A27、B01–B05、C01–C06、C15、P04、P05、U01–U07、Z01
- 内容要点：
  - `sigv4.go`：AWS Signature V4 实现（HMAC-SHA256 派生签名 key、`Authorization` / `x-amz-date` / `x-amz-content-sha256` 头，payload 先算 sha256 hex；URI path 按 RFC 3986 分段编码——保留 `/` 分隔符、逐段编码特殊字符，query 参数排序编码）。默认 **path-style**（`https://<endpoint-host>/<bucket>/<key>`），可配置 virtual-host 模式；endpoint 允许带路径或裸域名。
  - `client.go`：`type API interface` 供上层与测试 mock 使用：`PutObject(ctx, relKey string, body []byte, contentType string) (etag string, err error)`、`GetObject(ctx, relKey string) (body []byte, err error)`（404 返回哨兵错误 `ErrNotFound`，可用 `errors.Is(err, ErrNotFound)` 判定；304/If-None-Match 可选支持）、`DeleteObject(ctx, relKey string) error`（200/204/404 均返回 nil）、`ListObjects(ctx, relPrefix string, startAfterRel string) ([]ObjectInfo, error)`（**接口承诺返回全分页完整列表**，`ObjectInfo` 含 `Key`（**相对 key，剥掉 `<rootPrefix>/`**）、`Size`）。`Client` 持 `http.Client{Timeout: 60s}` 与 `RootPrefix`（默认 `ebk-sync/v1`，去掉尾部 `/`）。`ListObjects` 用 `?list-type=2&prefix=<编码>&continuation-token=...` 循环直到 `IsTruncated` 为 `false`（同时兼容解析 `NextContinuationToken` 与回退 `marker` 配置开关）；支持首页 `start-after`。**绝不调用 `HeadBucket`/`CreateBucket`**。XML 解析用 `encoding/xml` 标准库并处理命名空间。`PutObject` 仅在显式传 `Content-Type` 时设置该头，签名包含实际发出的头。
  - `keys.go`：严格按 §2.1 实现相对 key 构造函数（`ManifestKey`、`DaemonStateKey`、`DeviceStateKey(dev)`、`OutboxKey(dev, seq)`、`AckKey(dev, seq)`、`AckPrefix(dev)`、`ConfirmKey(dev, tsMs, rand4)`、`ConfirmPrefix()`、`ChangesKey(batchSeq, tsMs)`、`ChangesPrefix()`、`BootstrapKey(tsMs)`、`StagingPictureKey(dev, uuid, ext)` 等）与严格解析函数：`ParseOutboxKey(relKey) (dev string, seq int64, ok bool)`（要求 `.json` 且文件名部分恰为 12 位数字、`seq>0`）、`ParseAckKey`、`ParseChangesKey`（12 位数字 + `-` + 13 位数字 + `.json`，返回 `batchSeq` 与完整 key）、`ValidateDeviceID(dev)`（非空且不含 `:`、仅 `[A-Za-z0-9_-]`）。
- 验收信号：
  - `cd sync-daemon && go test ./internal/s3 -v` 全过；`go vet ./internal/s3` 无输出。
  - 单测断言：SigV4 签名与标准库/手算 HMAC 参考向量一致；`httptest.Server` 返回 **3 页 `IsTruncated=true`** 的 XML → `ListObjects` 发出 3 次请求、`continuation-token` 正确 URL 编码、合并返回全部 key 且剥掉了 `RootPrefix`；`start-after` 只在首页 query 出现；同 key PUT 两次收到两次 PUT；DELETE 404 返回 nil；GET 404 `errors.Is(err, ErrNotFound)`；`ParseOutboxKey` 拒绝 11 位/13 位 seq、非数字、缺 `.json` 及含 `/` 多余层级；`ParseChangesKey` 拒绝 `batchSeq` 前缀与格式不符的 key；测试 server 收到的请求路径中**从无**裸桶根 `HEAD`/`POST ?create` 请求。

#### P03 · Online Backup 快照、S3 真桶 Spike（§16.2.1/5）与生产库手动备份上传（任务 1）
- 规模：M
- 实现文件（1）：
  - `sync-daemon/internal/snapshot/backup.go`（新增）
- 测试文件：`sync-daemon/internal/snapshot/backup_test.go`、`sync-daemon/internal/snapshot/backup_integration_test.go`（文件首行 `//go:build integration`）
- 前置依赖：P02
- 可并行：A01–A27、B01–B05、C01–C07、C10、C12、C15、P04、P05、U01–U07、Z01
- 内容要点：
  - `backup.go`：
    - `OnlineBackupSQLite(srcPath, dstPath string) error`：用 `mattn/go-sqlite3` 原生 Online Backup API（`database/sql` `Conn.Raw` 取 `*sqlite3.SQLiteConn`，目标连接 `dest.Backup("main", src, "main")` → 循环 `Step` 直到完成 → `Finish()`，API 具体签名以本地 `go doc github.com/mattn/go-sqlite3.SQLiteConn.Backup` 实测为准；目标库**不开启 WAL**，保持 rollback journal，普通 `journal_mode` 不改动源库）。源库以只读方式打开（`file:<path>?mode=ro&_query_only=1`，**不加 `_busy_timeout` 高重试卡住**，设短超时如 3s 遇锁直接报错返回由上层本轮跳过，严禁删除或改动源库 `-journal` 文件）。
    - `VacuumIntoSnapshot(srcPath, dstPath string) error`：备选 `VACUUM INTO` 实现，供 §16.2.5 对比。
    - `CheckIntegrity(dbPath string) error`：打开快照执行 `PRAGMA integrity_check` 必须为单行 `ok`。
    - `SnapshotToTempGzip(srcPath, innerName string) (gzPath string, cleanup func(), err error)`：在 `os.MkdirTemp("", "ebk-snap-")` 下生成快照并 gzip 压缩，返回的 `cleanup` 清理整个临时目录（调用方 `defer cleanup()`）。
    - `UploadGzipObject(ctx, s3Client s3.API, srcPath, innerName, relKey string) (sha256Hex string, err error)`：生成临时快照 gzip → PUT 指定相对 key → 删除本地临时文件，返回压缩前 SQLite 文件 sha256 供校验。
  - 单测 `backup_test.go`：用 `t.TempDir()` 建非 WAL 测试源库并插入多表数据、另起 goroutine 并发写入源库 → 快照文件 `integrity_check` 通过且数据一致；模拟源库被排他锁占用（另一连接 `BEGIN EXCLUSIVE` 持有）→ `OnlineBackupSQLite` 在超时内返回错误且不残留半成品临时文件；源库临时目录放入伪造 `-journal` 文件验证源目录文件列表调用前后不变（绝不删源 journal）；gzip 往返 sha256 一致。
  - 集成测试 `backup_integration_test.go`（从环境变量或 `~/.config/ebk-sync/credentials.env` 读 `EBK_QINIU_*` 与 `EBK_PROD_DB_PATH`（默认 `../docker-data/data/ezbookkeeping.db`），缺凭据时 `t.Skip`）：
    - `TestSpikeS3RealBucket`（§16.2.1）：只用 `EBK_QINIU_TEST_PREFIX`（如 `ebk-spike-test/`）隔离前缀下对象实测：① SigV4 认证与 path-style 是否被七牛接受；② `list-type=2` 全分页（造 > 单页条数对象或用 `start-after` 验证翻页游标）与 `start-after` 行为；③ 同一 key 二次 PUT 是否覆盖成功且 GET 到新内容；④ 删除不存在 key 的 HTTP 状态码（204/404）与重复 DELETE 幂等；⑤ 检查 `ListObjects` 后无遗留测试 key（逐个 DELETE 测试前缀下本轮自造对象）；⑥ 若凭据可指定另一个非本桶名做 GET → 预期 403 AccessDenied（跨桶隔离，**只读 GET 试探，绝不向其他桶 PUT/DELETE**；其他桶名仅由本地 env `EBK_QINIU_OTHER_BUCKET_FOR_403_CHECK` 可选提供，未提供则记“未实测跨桶，已在 IAM 控制台核对 Policy 资源范围”）；⑦ **验证对专用桶无建桶权限/代码从不建桶**；⑧ 提醒用户在七牛控制台记录账号级当月已用请求数基线（测试输出打印当前时间供对照）。
    - `TestProductionManualBackupUpload`（**任务 1 正式验收**）：对 `EBK_PROD_DB_PATH`（生产 `docker-data/data/ezbookkeeping.db`）做只读 `OnlineBackupSQLite` → `CheckIntegrity` 通过 → gzip 上传私有桶 `backup/manual-<YYYYMMDD-HHmmss>.db.gz` → 从桶 GET 下载回临时目录解压 → 再跑 `CheckIntegrity` 通过 → 打印脱敏结果（对象相对 key 的日期部分可记录，桶名打码）。**只读生产库，不重启生产容器，不删生产 journal。**
    - `TestSpikeBackupConcurrency`（§16.2.5 只读部分）：对生产库副本（`t.TempDir()` 内先做一次 Online Backup 作为基准副本，后续压测全在副本上进行）模拟并发读写下 `OnlineBackupSQLite` 与 `VacuumIntoSnapshot` 的耗时分布与失败概率、D14 读回（大事务量下 `transaction`/`tag_index`/`notes`/`picture_info` 一致性）记录脱敏数据。
- 验收信号：
  - `cd sync-daemon && go test ./internal/snapshot -v` 全过；`go test -race ./internal/snapshot` 无竞态。
  - 用户配好七牛凭据后：`cd sync-daemon && EBK_QINIU_ENV_FILE=~/.config/ebk-sync/credentials.env go test -tags=integration ./internal/snapshot -run 'TestSpikeS3RealBucket|TestProductionManualBackupUpload' -v` 通过，输出各项 S3 实测结论（含 403/覆盖/分页是否支持）及桶内备份对象 `integrity_check=ok`；`docker ps --format '{{.Names}}'` 确认生产容器 `ezbookkeeping` 一直在运行未被重启（对比前后 `docker inspect -f '{{.State.StartedAt}}' ezbookkeeping` 时间戳不变）。

#### P04 · 快照 10 表列元数据、`user` 白名单、行编码/canonical hash 与 PK diff
- 规模：M
- 实现文件（3）：
  - `sync-daemon/internal/snapshot/tables.go`（新增）
  - `sync-daemon/internal/snapshot/encode.go`（新增）
  - `sync-daemon/internal/snapshot/diff.go`（新增）
- 测试文件：`sync-daemon/internal/snapshot/encode_test.go`
- 前置依赖：P01
- 可并行：A01–A27、B01–B05、C01–C05、C07、C12、C13、C15、P02、P03、P05、P06、U01–U07、Z01
- 内容要点：
  - `tables.go`：10 张镜像表名常量与清单：`account`、`transaction_category`、`transaction_tag`、`transaction_tag_group`、`transaction_template`、`transaction`、`transaction_tag_index`、`transaction_notes`、`transaction_picture_info`、`user`（键名固定与方案 §9.2 一致，注意确认 `transaction_tag` vs `transaction_tags`——**以 `pkg/models/*.go` `TableName()` 或默认 snake_case 表名实际为准并在常量注释写明来源文件**，10 张表的逻辑键名与 bootstrap `tables` map 键、changes `table` 字段、手机本地 SQLite 表名**必须两端完全一致**：统一使用本地镜像 SQLite 表名与 changes `table` 逻辑名同一份字符串！建议 10 个键统一用：`account`、`transaction_category`、`transaction_tag`、`transaction_tag_group`、`transaction_template`、`transaction`、`transaction_tag_index`、`transaction_notes`、`transaction_picture_info`、`user`）。每张表 `TableSpec` 含 `Name`、`PKCol`、`Columns []ColumnSpec{Name, Kind(id|int|bool|text|blobText)}`、`CriticalCols []string`（用于 §12 关键列探测）与 `SelectCols`（`user` 只列白名单列，其余表列全部列）。**所有列名与 PK 列名先读 `pkg/models/` 对应 struct 的 `xorm` tag 和 `TableName()` 核实**（如 `transaction_picture_info` 主键是 `picture_id` 还是其他列，以 model 实际为准）。
  - `user` 白名单排除 `password`/`salt`/`last_login_unix_time`。提供 `RowKey(table, recordID string) string`（`table + "\x00" + recordID`）。
  - `encode.go`：SQLite 行扫描（`[]sql.RawBytes` 或 `any`）→ `RowData`（`kind=id` → `strconv.FormatInt(v,10)` 十进制字符串；`kind=bool` → `v != 0`；`kind=int` → `int64`/`float64` 保持整数语义（time/amount 用 `int64`）；`kind=text`/`blobText` → UTF-8 `string`；NULL → `nil`）；`RowData` ↔ JSON 序列化用 `canonicalJSON`（递归按 key 字典序输出、HTML 字符不转义 `<` `>` `&` 以免与 JS `canonicalJson` 不一致——**用 `json.Encoder` 配 `SetEscapeHTML(false)` 并对 map key 排序或先写自排序序列化器**，保证 Go 与 TS `canonicalJson` 对同一 `RowData` 输出**逐字节相同**的 UTF-8 字符串！）；`SHA256HexBytes` / `RowHash(row RowData) string`；反向 `BindValue` 辅助（测试/恢复用）。
  - `diff.go`：`Diff(prevHashes map[string]string, snap Snapshot) []DiffRow`（纯函数，`DiffRow{Table, RecordID string, Op string, Data RowData, Hash string}`，`op` 为 `"upsert"` 或 `"delete"`）：① `prevHashes` 有而 `snap` 无 → `delete`；② `snap` 有且（`prevHashes` 无或 `hash` 不同）→ `upsert`（软删 `deleted` 翻转属于哈希变化走 `upsert`）；排序按 `(table, recordID)` 稳定输出，同输入必得同输出；`HashDelta` 提取（`upsert` → hash，`delete` → `""` 表示删除）。
- 验收信号：
  - `cd sync-daemon && go test ./internal/snapshot -run 'TestTables|TestEncode|TestCanonical|TestDiff' -v` 全过。
  - 单测硬断言：`tables.go` 10 表 PK 列与用 `tables.go` 列定义建出的临时 SQLite 表 `PRAGMA table_info` 一致；插入 `uid=9007199254740993`（>2^53）行编码后 `data` 中 ID 是字符串 `"9007199254740993"`；`notes.content` 写入含中文、emoji、换行、NUL 的 BLOB 字节读出为同 UTF-8 字符串；`user` 白名单含测试构造的 `password`/`salt`/`last_login_unix_time` 三列时 `RowData` **不含这三个键**；Go `canonicalJSON` 输出与预先由 Node `JSON.stringify(排序后对象)` 算出的固定黄金字符串**逐字节相等**（内嵌一个固定黄金 hash 常量）；`Diff` 对“仅 `deleted` 从 false 变 true 且 `updated_unix_time` 不变”与“行彻底从快照消失”分别产出 `upsert`（`data.deleted=true`）与 `delete`。

#### P05 · 后端 REST 客户端、D20 分类器、预检辅助与写接口 Spike（§16.2.2–4）
- 规模：M
- 实现文件（2）：
  - `sync-daemon/internal/ezapi/client.go`（新增）
  - `sync-daemon/internal/ezapi/result.go`（新增）
- 测试文件：`sync-daemon/internal/ezapi/result_test.go`、`sync-daemon/internal/ezapi/spike_integration_test.go`（首行 `//go:build integration`）
- 前置依赖：P01
- 可并行：A01–A27、B01–B05、C01–C06、C10、C11、C13、C15、P02–P04、U01–U07、Z01
- 内容要点：
  - `client.go`：`Client`（`BaseURL` 形如 `http://127.0.0.1:8081`、`APIToken`、`HTTPClient` 超时默认 60s、`Transport` 可注入测试代理）；接口 `type API interface { AddTransaction(ctx context.Context, finalPayload []byte, utcOffsetMinutes int) Result; UploadPicture(ctx context.Context, ext string, data []byte, clientSessionID string) Result; RemoveUnusedPicture(ctx context.Context, pictureIDs []string) Result }`（统一返回下面的 `Result` 结构）。请求细节：
    - `AddTransaction`：`POST {BaseURL}/api/v1/transactions/add.json`，Header `Authorization: Bearer <APIToken>`、`Content-Type: application/json`、`X-Timezone-Offset: strconv.Itoa(utcOffsetMinutes)`（**分钟整数，必带**）。
    - `UploadPicture`：`POST {BaseURL}/api/v1/transaction/pictures/upload.json`（路径以 `services.ts:1845` 实际 URL 常量核对一致！），`multipart/form-data` 文件字段名按 `services.ts` 实际 formData key（核对后写准，通常为 `picture`）+ `clientSessionId` 字段，`X-Timezone-Offset` 同带。
    - `RemoveUnusedPicture`：`POST {BaseURL}/api/v1/transaction/pictures/remove_unused.json`（同样以 `services.ts:1858` 路径和请求体 JSON 字段核对一致——前端 `req` 是 `{id}` 还是 `{pictureIds}` 以 `services.ts` 实际发送的 body 为准，写进注释）。
  - `result.go`：`Outcome` 枚举 `OutcomeSuccess / OutcomeFailed / OutcomeUnknown`；`Result{Outcome, StatusCode int, MainServerID string, RelatedServerID string, TimeSequenceID string, ServerTimeSec int64, ErrorCode int, ErrorMessage string, RawBody []byte, Err error, AuthError bool}`。`Classify(statusCode int, body []byte, transportErr error, timeout bool) Result`：
    - 仅当 **HTTP 200 且 body 是合法 JSON 且 `success == true`**（或 `result` 对象存在，按上游 `ApiResponse` 结构判定）→ `OutcomeSuccess`；解析 `result.id` / `result.timeSequenceId` / `result.time`（兼容字符串数字）与 `result.relatedTransaction`（若有）。
    - **仅当 HTTP 4xx（400–499）且 body 能解析为 JSON 对象且含数字 `errorCode`**（`json.Number` 或 float64 整数）→ `OutcomeFailed`；若 HTTP 401/403 或 `errorCode` 属鉴权错误码集合（202001–202099 段按 `pkg/errs` 鉴权子类区间核对）→ `AuthError=true`（上层记告警，**不停循环 panic 也不自动刷 token**）。
    - 其余一切（含 HTTP 500 即使 JSON 含 `errorCode`、HTTP 4xx 但返回 HTML/纯文本/空 body、超时、EOF、`connection reset`、连接拒绝）→ `OutcomeUnknown`。注意：**不设置 `disableDuplicateSubmissionCheck` 或绕过参数**。
  - `result.go` 另导出纯函数 `ExtractModifyBalanceBlockers(rows []RowDataLite, payloadTimeSec int64, sourceAccountID, destAccountID string) bool`（输入轻量结构含 `Type`、`Deleted`、`AccountID`、`TransactionTime`：存在未删 `Type==1` 且 `AccountID` 为源或目标账户且 `TransactionTime >= payloadTimeSec*1000` 即返回 true，严格对齐 `transactions.go:2759,2761`）。
  - 单测 `result_test.go`（`httptest.Server`）：200 success、200 `success:false`（判 unknown 或非 success 按规则断言并注明）、400 合法 JSON `errorCode`（`before_balance_modification` 对应码 / `ErrTooMuch` 码）、400 非 JSON HTML → unknown、401/403 → failed 且 `AuthError=true`、500 JSON `ErrOperationFailed` → **unknown**、502 HTML → unknown、handler sleep 超过客户端 50ms 超时 → unknown、连接中途关闭 → unknown；断言所有发出的请求都带 `Authorization` 和正确的 `X-Timezone-Offset`；multipart 字段名/文件名扩展名正确；`ExtractModifyBalanceBlockers` 覆盖“`modify.time == tx.time` 被拦截”“`modify.time < tx.time` 放行”“软删 modify 不算”“目标账户 modify 拦截转账”四种边界。
  - 集成测试 `spike_integration_test.go`（`//go:build integration`，§16.2.2/3/4 与部分 5）：
    - 开头硬断言 env `EBK_SPIKE_API_URL`（如 `http://127.0.0.1:18081`）的端口**不是 8081** 且 host 是回环地址；读取 env `EBK_SPIKE_API_TOKEN` 与 `EBK_SPIKE_DB_COPY_PATH`（测试容器挂载的数据目录中的库文件路径）。
    - 先 `GET /api/v1/user/profile/get.json` 用该 Token 确认身份，查本地测试库副本拿到真实存在的账户 ID、分类 ID、标签 ID（只读查询测试容器 SQLite 副本用 `mode=ro`）。
    - 测试项：① 正常建收支/转账 200 返回 `id`/`timeSequenceId`/`time`（`time` 为秒），转账主腿 `type=4`、第二腿落库（只读查副本核对 `related_id`）；缺 `X-Timezone-Offset` 验证服务端返回码；② 分类 ID 填不存在值 → 4xx JSON `errorCode` 判 failed，读副本确认无残留；账户归属不符或 `amount` 非法 → 4xx failed；③ 去重窗口内用**不同 `clientSessionId`** 重发完全相同 body 或带 `disableDuplicateSubmissionCheck`（对比测试）记录实际行为，并用 `duplicate_submissions_interval` 配置说明记录命中去重时返回体形状（记录返回的 `result` 是否完整包含 `notes`/tag 字段）；④ 图片上传：API Token multipart 上传合法小 PNG → 200 `pictureId`（**记录 `originalUrl` 是否为空串**）；超限测试通过测试容器启动 env `EBK_USER_MAX_TRANSACTION_PICTURE_SIZE=10240` 上传 20KB 文件 → 4xx JSON `errorCode`（判 failed，**若实测七牛/后端返回非 JSON 则记录并按 D20 归 unknown 反馈给用户修订方案**）；非法扩展名（如 `.exe`/`.svg`）→ 记录状态码与分类；⑤ `remove_unused.json` 只软删 `transaction_id=0` 图片（已关联交易的图片不被误删，只读副本核对）；⑥ 先传图 → 创建带 `pictureIds` 交易成功 → 快照/副本查 `transaction_picture_info.transaction_id` 已关联主腿 ID、无 `transaction_id=0` 残留，记录总耗时；⑦ 图片上传超时：在客户端与测试容器间插一个本地 `httptest` 反向代理对 `upload.json` 延迟 3s 而 `Client` 超时设 200ms → `OutcomeUnknown`，随后只读副本按 `transaction_id=0 AND created_unix_time >= now-120` 能查到刚落库或稍后落库的候选；⑧ `MODIFY_BALANCE` 约束：在测试容器上对空账户建首笔 `MODIFY_BALANCE` 成功 → 再尝试新增第二笔 `MODIFY_BALANCE` 预期 400 码 `...NotEmpty`（记录实际行为，验证源码 `:2740`）→ 用 `modify.json` 修改该 `MODIFY_BALANCE` 的 `amount`（差额语义）成功 → 以 `time <= modify.transaction_time` 建普通交易预期 400 `ErrCannotAddTransactionBeforeBalanceModificationTransaction` → 以 `floor(modify.time/1000)+1` 建普通交易 200 成功；⑨ 同秒槽位边界：在测试库副本上（先 `docker stop` **测试容器**再写 SQLite 副本再 `docker start` 测试容器，绝不碰生产容器）预置同秒含软删占槽行验证 `+998`、`+999` 与溢出下一秒，或直接用连续 API 请求构造同秒转账第二腿冲突触发 500 → 断言 `Classify` 归 `OutcomeUnknown` 且不自动重发，记录脱敏触发方式。⑩ 测试结束清理本测试创建的临时图片/数据可选（测试库反正是临时副本，销毁测试容器即彻底清理）。
- 验收信号：
  - `cd sync-daemon && go test ./internal/ezapi -v` 全过（无需网络/容器）。
  - 独立测试容器启动流程（写进集成测试的运行说明注释，验收时照做）：
    1. 用 `P03` 快照函数或 `sqlite3` 对生产库做一次安全 Online Backup 到 `mktemp -d` 目录（例如 `/tmp/ebk-spike-XXXX/data/ezbookkeeping.db`），另建 `storage` 子目录；把 `.ini` 非密配置通过 `EBK_*` env 注入，不必改仓库 `conf/`。
    2. `docker run -d --name ebk-spike-api -p 127.0.0.1:18081:8080 -e EBK_SECURITY_ENABLE_API_TOKEN=true -e EBK_USER_ENABLE_TRANSACTION_PICTURE=true -e EBK_DUPLICATE_CHECKER_DUPLICATE_SUBMISSIONS_INTERVAL=300 -v "<TMPDIR>/data:/ezbookkeeping/data" -v "<TMPDIR>/storage:/ezbookkeeping/storage" docker.m.daocloud.io/mayswind/ezbookkeeping:latest`；循环 `curl -fsS http://127.0.0.1:18081/api/v1/server_settings` 或 TCP 探测直到就绪（镜像内启动命令与数据文件相对路径若因 cwd 不同报错，用 `-w /ezbookkeeping` 显式指定工作目录后重试）。
    3. 运行 `EBK_SPIKE_API_URL=http://127.0.0.1:18081 EBK_SPIKE_API_TOKEN=<本地token文件读取> EBK_SPIKE_DB_COPY_PATH=<TMPDIR>/data/ezbookkeeping.db go test -tags=integration ./internal/ezapi -run TestSpike -v` 全过并输出脱敏实测表（每项 HTTP 码、是否 JSON errorCode、`originalUrl` 是否空、超时后 `transaction_id=0` 是否查到）。
    4. 测完 `docker container rm -f ebk-spike-api`，确认生产容器 `ezbookkeeping` 的 `StartedAt` 未变、仍正常响应。

#### P06 · Spike 脱敏结论汇总与 §8.1 / §6.2 / §9.2 参数定稿建议（任务 3 收尾）
- 规模：S
- 实现文件（1）：
  - `reports/2026-12-android-offline-sync-spike.md`（新增，全项目唯一写者；2027-01-01 已随目录归档迁至 `reports/`）
- 测试文件：无
- 前置依赖：P03, P05
- 可并行：A01–A27、B01–B05、C01–C16、P04、U01–U07、Z01–Z04
- 内容要点：
  - 汇总 `P03`（S3 真桶、手动生产库备份）与 `P05`（HTTP 时区头/错误分类/去重行为/图片上传与 `originalUrl`/超时与 `transaction_id=0`/`MODIFY_BALANCE`/同秒槽位）及 `P03` 并发 Backup 测试输出，写成**完全脱敏**的结论报告（不含桶名、S3 空间名、AK/SK、Token、Tailnet 域名、真实 IP、真实账目明细）。
  - 给出明确结论表：S3 path-style 与 `list-type=2` 全分页是否直接可用（不可用则写明需用的兼容模式）；跨桶 403 证据；手动备份在私有桶的位置规范确认；时区头必传确认；图片 API Token 上传状态码/`originalUrl` 空串表现/4xx 是否 JSON（若出现 4xx 非 JSON 导致 D20 误归 unknown，给出明确提示：`4xx 非 JSON` 是否需按 errorCode 白名单或 `StatusCode` 细分，列出方案修改建议供 yohan 拍板）；`duplicate_submissions_interval` 生产值与对 daemon 串行回放的影响；`MODIFY_BALANCE` 实际行为（含新增被拒只能改已有初始调整行的源码核实结论）；`VACUUM INTO` vs Online Backup 推荐。
  - 明确列出“建议回填方案 v11 的条目清单”（引用 §1.4 与本报告结论），**不自行编辑 `2026-12-android-offline-sync.md`**（除非 yohan 当场明确授权）。
- 验收信号：
  - `test -s reports/2026-12-android-offline-sync-spike.md`，`grep -E '结论|参数定稿|建议回填'` 均命中。
  - 对 `P03`、`P05` 实测记录逐项有结论（不留“待定”空项）；文件不含真实桶名/S3 空间名/密钥/Tailnet 域名（用 `~/.config/ebk-sync/forbidden-terms.txt` 中的禁止词列表逐个 `grep -F` 校验 0 命中，若该文件尚未创建则由用户先写入真实桶名等敏感词）。
  - `git diff --exit-code plans/2026-12-android-offline-sync.md` 无输出（确认方案原文未被动）。

### Track A：前端离线核心 `src/offline/`（方案 §17 任务 4、5、7、8 与本地读写/同步协议核心）

> 本轨道所有生产文件都在 `src/offline/` 内；除 `A04` 的 `platform/capacitor.ts`（动态加载）外，任何文件不得直接 import `@capacitor/*`。测试统一放 `src/offline/<模块>/__tests__/` 下，仅 import `A03` 的共享测试 helper（不改它），测试夹具直接 SQL 插入最小行，避免模块间循环依赖与虚假串行。

#### A01 · 协议类型、canonical JSON/sha256、相对 key 与 ref 工具、离线开关
- 规模：M
- 实现文件（3）：
  - `src/offline/protocol/types.ts`（新增）
  - `src/offline/protocol/codec.ts`（新增）
  - `src/offline/env.ts`（新增；另含纯声明 `src/offline/env.d.ts` 声明 `declare const __EBK_OFFLINE__: boolean;`）
- 测试文件：`src/offline/protocol/__tests__/codec.test.ts`
- 前置依赖：P01
- 可并行：A02–A14、A20–A22、A24–A27、B01–B04、C01–C16、P02–P06、U03
- 内容要点：
  - `types.ts`：严格按 §2.2 定义所有 TS 类型与常量（`SCHEMA_VERSION = 1`、`PROTOCOL_V = 1`、`DEFAULT_ROOT_PREFIX = 'ebk-sync/v1'`、`OutboxEnvelope`、`OfflinePictureRef`（4 字段）、`OfflinePictureLocalItem`（本地持久化结构含 `key, ext, sha256, clientSessionId, localPath, uploaded`）、`AckEnvelope`、`AckError`、`ConfirmEnvelope`、`ChangeRow`、`ChangeEnvelope`、`BootstrapEnvelope`、`Manifest`、`DeviceStateFile`、`DaemonStateFile`、`RowData = Record<string, unknown>`、`RowTag` 与 10 张镜像表名联合类型 `MirrorTableName`）。
  - `codec.ts`：`canonicalJson`（递归字典序排 key、数字/布尔/null/数组标准 JSON、非有限数字抛错，输出与 Go `P04` 完全一致的 UTF-8 字符串）；`sha256HexSync(input: Uint8Array | string)`（纯同步紧凑 SHA-256 实现，供 SQLite 事务内计算 `payloadHash` 零异步）与 `sha256Hex(input)`（WebCrypto）；`rowIdentityKey(table, recordId)`（`table + '\u0000' + recordId`）与逆解析；`parseReplayRef(ref)`（返回 `{dev, seq, hold}` 或 `null`：支持 `<dev>:<seq>` 与 `hold:<dev>:<seq>`，`seq` 为十进制正整数字符串可安全转 number、`dev` 非空且不含 `:`）；全部 §2.1 相对 key 构造函数与严格解析函数（12 位零填充 seq/batchSeq、13 位 tsMs，`validateDeviceId` 禁 `:`）。
  - `env.ts`：`export function isOfflineMode(): boolean { return typeof __EBK_OFFLINE__ !== 'undefined' && __EBK_OFFLINE__; }`。
- 验收信号：
  - `npx vitest run src/offline/protocol/__tests__/codec.test.ts` 全过；`npx vue-tsc --noEmit` 通过。
  - 单测：`canonicalJson` 与 Go 同构输出黄金字符串一致（内嵌固定期望字符串与 sha256 值）；`sha256HexSync` 与 Node `crypto.createHash('sha256')` 在空串/中文/长 10KB 字节/含 NUL 字节上对拍一致；`seq=7` key 为 `outbox/dev-1/000000000007.json`，`Parse` 拒绝 6 位/13 位数字；`parseReplayRef` 覆盖 `dev1:12`、`hold:dev1:12`（`hold:true`）、`a:b:c`、`hold:x:`、`dev:abc`、空串（后五种返回 null）；`rowIdentityKey` 分隔符为 `\u0000`；`globalThis.__EBK_OFFLINE__` 切 true/false 时 `isOfflineMode()` 对应切换。

#### A02 · 本地库驱动接口、10 镜像表列元数据唯一真源、新增表 DDL 与迁移器
- 规模：M
- 实现文件（3）：
  - `src/offline/db/driver.ts`（新增）
  - `src/offline/db/columns.ts`（新增）
  - `src/offline/db/migrate.ts`（新增）
- 测试文件：`src/offline/db/__tests__/schema.test.ts`
- 前置依赖：P01
- 可并行：A01、A24、B01–B03、C01–C16、P02–P06、U02、U04
- 内容要点：
  - `driver.ts`：`SqlValue = string | number | Uint8Array | null`；`SqliteTx { query<T>(sql, params?): Promise<T[]>; run(sql, params?): Promise<void> }`；`SqliteDriver` 含 `query/run/exec` 与 `withTransaction<T>(fn: (tx: SqliteTx) => Promise<T>): Promise<T>`、`close?(): Promise<void>`。定义并导出通用 `Mutex` 类（Promise 链串行执行器），供驱动实现保证同一时刻只有一个写事务在执行，`withTransaction` 内 `tx` 执行自动复用当前连接且**禁止嵌套开新事务**（嵌套调用抛明确错误）。
  - `columns.ts`：10 张镜像表 `TableSpec`（表名与 `A01`/`daemon tables.go` 完全一致的 10 个键；每列 `{name, kind: 'id'|'int'|'bool'|'text'|'blobText', pk?: boolean, notNull?: boolean, defaultSql?: string}`；`PKCol`；`PKType`）——**列清单逐一对照 `pkg/models/` 对应 struct 的 `xorm` tag**（先 `grep -n "xorm:" pkg/models/*.go` 核对：`account`/`transaction`/`transaction_category`/`transaction_tag`/`transaction_tag_group`/`transaction_template`/`transaction_tag_index`/`transaction_notes`/`transaction_picture_info`/`user`，注意软删列 `deleted`、时间列 `*_unix_time`、tags 的 `tag_ids` 等真实列名）；`user` 列白名单不含 `password`/`salt`/`last_login_unix_time`；`transaction` 表 PK 仅 `transaction_id`，**不建 `UNIQUE(uid, transaction_time)`**。提供 `buildCreateMirrorTableSql(table)`、`buildMirrorIndexSqls(table)`、`selectProjectionSql(table)`（自动对所有 `kind='id'` 列生成 `CAST(col AS TEXT) AS col`）。
  - `migrate.ts`：本地新增表 DDL（严格按方案 §7.2 字段）：`sync_state`（单行 `id=1 CHECK (id=1)`，`device_id`/`epoch`/`bootstrap_done`/`last_changes_key`/`last_batch_seq`/`last_pull_at`/`max_issued_seq`）、`outbox`（`seq` PK 或按实现用 `seq INTEGER PRIMARY KEY`（本地 `seq` 从 1 起递增 < 2^53 安全），`epoch`、`op`、`local_id`、`related_local_id`、`client_session_id`、`status`、`pushed_once` DEFAULT 0、`payload`、`payload_hash`、`offline_pictures_json`、`req_time_sec`、`server_id`、`related_server_id`、`last_error`、`retry_count` DEFAULT 0、`pending_confirm` DEFAULT 0、`created_at`、`updated_at`；`client_session_id` 建普通非唯一索引（因情形 B 桶内重建只可能同 clientSessionId 对应原行，D23 重试会生成新 UUID 但极端重试前崩溃可能同 payload？D23 生成新 UUID，所以 `client_session_id` 可建普通索引更宽容））、`id_map`（`local_id` PK、`server_id`、`server_transaction_time`）、`deferred_replay`（`table_name`+`record_id` 联合 PK，`replay_ref`、`batch_key`、`batch_seq`）、`offline_picture_cache`（`picture_id` PK、`local_file_uri`、`created_at`）、`conflict_copy`（`id` 自增/UUID PK，`source`/`payload`/`created_at`/`note`）。
  - `openAndMigrate(driver)`：在事务/互斥锁内 `PRAGMA user_version` 顺序迁移至当前版本（v1 建全部 10 镜像表 + 上述本地表 + 必要索引），并 `INSERT OR IGNORE INTO sync_state (id, bootstrap_done, ...) VALUES (1, 0, ...)` 初始化单行（`device_id` 初值 `''`，待 bootstrap 写入）。提供 `MIGRATIONS` 数组结构供未来版本递增追加。
- 验收信号：
  - `npx vitest run src/offline/db/__tests__/schema.test.ts` 全过；`npx vue-tsc --noEmit` 通过。
  - 单测用 `node:sqlite` `DatabaseSync(':memory:')` 包一个最小 inline driver 执行 `openAndMigrate`：连跑两次幂等不报错、`PRAGMA user_version` 等于当前版本、`PRAGMA table_list` 含全部 16 张表；逐表断言 PK 列名与 `columns.ts` 一致；`transaction` 表索引列表中**没有任何 UNIQUE 索引覆盖 `(uid, transaction_time)`**（插入两条同 `transaction_time` 不同 `transaction_id` 的行成功）；`user` 表 `PRAGMA table_info` 不含 `password`/`salt`/`last_login_unix_time`；`outbox` 含 `pushed_once`/`pending_confirm`/`offline_pictures_json`/`req_time_sec` 列，`sync_state` 初始化恰 1 行且 `id=1`；10 张镜像表与 `pkg/models` 对应表列名集合的同步抽查（内嵌从 model 核对后的期望关键列数组断言存在）。

#### A03 · 行编解码（int64 字符串/BLOB UTF-8/CAST）、`dbReady` 注册与共享测试驱动 helper
- 规模：M
- 实现文件（2）：
  - `src/offline/db/codec.ts`（新增）
  - `src/offline/db/database.ts`（新增）
- 共享测试工具（全局仅此任务写）：`src/offline/__tests__/helpers/node-sqlite.ts`
- 测试文件：`src/offline/db/__tests__/database.test.ts`
- 前置依赖：A02
- 可并行：A01、A04、A13、A15、A24、B01–B03、C01–C16、P02–P06、U02、U04、Z01
- 内容要点：
  - `codec.ts`（纯函数，不持连接）：`encodeRowDataToParams(table, rowData)`（`id` kind 校验是 `/^-?\d+$/` 十进制字符串（负数临时 ID 合法）原样作为字符串参数传给 SQLite INTEGER affinity；`bool` 转 `1`/`0`；`int` 转 `Number` 并断言 `Number.isSafeInteger`；`blobText` 用 `TextEncoder` 转 `Uint8Array`；`text` 原样字符串或 null）；`decodeRawRowToRowData(table, rawRow)`（`id` 列无论驱动返回 number 还是 string 都归一为 `String(rawVal)`——若 number 非安全整数抛出告警错误提示漏了 `CAST`；`bool` 转 boolean；`blobText` 把 `Uint8Array`/Buffer 用 `TextDecoder('utf-8', {fatal:false})` 解码为 string；其余原样）；`selectAllRowsSql(table)`、`selectRowByIdSql(table, id?)`（主键 where 参数绑定）、`upsertRowSql(table)`（`INSERT INTO ... ON CONFLICT(pk) DO UPDATE SET ...` 完整列覆盖，或 `INSERT OR REPLACE` 但注意外键/触发器差异，优先 `ON CONFLICT(pk) DO UPDATE`）、`deleteRowByPkSql(table)`、`rowDataFromAckRow` 辅助。
  - `database.ts`：模块级 `let currentDriver: SqliteDriver | null = null` 与 `let readyPromise: Promise<SqliteDriver>`；导出 `getDbReady()`（若已 set 立即 resolve driver，否则返回当前 pending promise 直到 `setLocalDatabaseDriver` 被调）、`setLocalDatabaseDriver(d)`（调 `openAndMigrate(d)` 成功后设置 `currentDriver` 并 resolve `readyPromise`）、`resetLocalDatabaseForTests(d?)`（仅供测试切换驱动/重置 promise）。**绝不在模块顶层自动初始化原生 SQLite**（原生初始化在 `runtime.ts` 显式触发）。
  - `__tests__/helpers/node-sqlite.ts`：基于 `node:sqlite` `DatabaseSync` 实现完整 `SqliteDriver`（导出 `createNodeSqliteDriver(path?: string)` 默认内存库、`createTestDriverWithSchema()` 执行 `openAndMigrate` 直接返回就绪驱动供后续所有测试一行调用）。要求：`query` 把结果行对象中的 `bigint` 转 string 或 number（若 abs > MAX_SAFE_INTEGER 转十进制 string），BLOB 转 `Uint8Array`；`run` 透传 `params`（注意 `node:sqlite` 的 `StatementSync.run(...params)` 展开参数）；`withTransaction` 用 `A02` 的 `Mutex` 串行化、`BEGIN IMMEDIATE` → 执行回调（仅允许同步 SQL 编排的异步 `tx.run/query`，不嵌套 `withTransaction`）→ `COMMIT`（异常 `ROLLBACK` 后原样抛错）。
- 验收信号：
  - `npx vitest run src/offline/db/__tests__/database.test.ts` 全过；`npx vue-tsc --noEmit` 通过。
  - 单测：`transaction_id` 写入 `'9007199254740993'`（>2^53）和 `'-9007199254740993'` 经 `upsertRowSql`+`selectAllRowsSql` 读出**字符串逐字符相等**；`notes.content` 写入含中文/emoji/换行/NUL 字符串读回完全相等；`bool` 列存 `true/false` 读回 boolean；`upsert` 两次同 PK 只 1 行且字段更新；并发发起 20 个 `withTransaction`（每个事务内 `await tx.query` 后再写）后计数结果严格等于 20（验证互斥串行无交错）；`resetLocalDatabaseForTests` 后 `getDbReady()` 新 promise 在 `setLocalDatabaseDriver` 前保持 pending 不提前 resolve 空库。

#### A04 · 平台端口、内存实现与 Capacitor 桥（含本地类型声明）
- 规模：M
- 实现文件（3）：
  - `src/offline/platform/ports.ts`（新增）
  - `src/offline/platform/memory.ts`（新增）
  - `src/offline/platform/capacitor.ts`（新增；另含类型声明文件 `src/offline/platform/capacitor-types.d.ts`）
- 测试文件：`src/offline/platform/__tests__/ports.test.ts`
- 前置依赖：A02
- 可并行：A01、A03、A05、A06、A08–A12、A14、A16、A18–A22、A24、A25、B01–B04、C01–C16、P02–P06、U02、U04
- 内容要点：
  - `ports.ts` 定义平台能力接口：`KeyValueStore`（`getItem(key): Promise<string|null>`、`setItem(key, value)`、`removeItem(key)`）、`SecureStore`（`getSecret(key)`、`setSecret(key, value)`、`removeSecret(key)`，用于桶 AK/SK 与 Mac 会话 token）、`FileStore`（`writeBinary(relPath, data: Uint8Array)`、`readBinary(relPath): Promise<Uint8Array>`、`deleteFile(relPath)`、`exists(relPath): Promise<boolean>`、`toWebviewUri(relPath): string` 返回可直接用于 `<img>`/CSS 的 WebView 可访问 URI）、`NetworkMonitor`（`isOnlineHint(): Promise<boolean>`、`onChange(cb): () => void`）、`HttpTransport`（`(url: string, init?: RequestInit) => Promise<Response>`，默认全局 `fetch`）、`Platform` 聚合接口——**字段名固定为 camelCase：`keyValueStore: KeyValueStore`、`secureStore: SecureStore`、`fileStore: FileStore`、`networkMonitor: NetworkMonitor`、`httpTransport: HttpTransport`、`createSqliteDriver(dbName: string): Promise<SqliteDriver>`**（下游所有任务按这组字段名访问）。
  - `memory.ts`：`createMemoryPlatform(opts?)` 用纯内存 Map / 内存虚拟文件系统实现上述全部端口（`toWebviewUri` 返回 `memory://files/<relPath>` 或 data URI 供测试断言；`FileStore` 字节拷贝防外部篡改），可注入可控 `HttpTransport` 与可控网络在线布尔值，供全部单测使用。
  - `capacitor.ts`：`createCapacitorPlatform()` 实现 `Platform`：`SqliteDriver` 用 `@capacitor-community/sqlite`（`CapacitorSQLite.createConnection` → `open` → `withTransaction` 调原生 `beginTransaction()`/`commitTransaction()`/`rollbackTransaction()`，外层套 `Mutex`；`query` 取 `result.values`；`run` 调 `run` 方法并传 `params`；ID 参数已是 string 不会被插件截成 double）配置数据库名为 `'ebk_offline'`；`SecureStore` 用 `@capacitor-community/secure-storage`；`KeyValueStore` 用 `@capacitor/preferences`；`FileStore` 用 `@capacitor/filesystem`（`Directory.Data` 下的 `offline_pictures/...` 私有目录子路径，`writeFile`/`readFile` 传 base64 字符串，注意 `readFile` 返回 string 时 base64 转 `Uint8Array` 用 `atob` 分块转换避免栈溢出）+ `Capacitor.convertFileSrc` 转 URI；`NetworkMonitor` 用 `@capacitor/network`；`createCapacitorSqliteDriver` 导出供 `runtime.ts` 注册。
  - `capacitor-types.d.ts`：`declare module '@capacitor/core'`、`'@capacitor-community/sqlite'`、`'@capacitor/preferences'`、`'@capacitor/network'`、`'@capacitor/app'`、`'@capacitor/filesystem'`、`'@capacitor-community/secure-storage'` 的最小接口声明（只声明 `capacitor.ts` 用到的方法签名，`any` 收敛处加局部注释），保证根目录 `npx vue-tsc --noEmit` 在没有根 `node_modules/@capacitor` 时编译通过。
- 验收信号：
  - `npx vitest run src/offline/platform/__tests__/ports.test.ts` 全过；`npx vue-tsc --noEmit` 通过（验证 `.d.ts` 声明生效）。
  - 单测：内存平台 `KeyValueStore`/`SecureStore`/`FileStore` 读写删语义、`exists`、二进制含 `0x00`/`0xff` 字节往返一致；网络监听器注册/注销回调正确；静态源码检查断言 `src/offline/db/*.ts`、`src/offline/repo/*.ts`、`src/offline/outbox/*.ts` 中**没有任何 `from '@capacitor` 或 `import('@capacitor` 字符串**（防止原生桥扩散到业务模块）。

#### A05 · 本地 Σ 精确公式/服务端对照漂移与本地 `transaction_time` 生成
- 规模：M
- 实现文件（2）：
  - `src/offline/repo/balance.ts`（新增）
  - `src/offline/repo/localTime.ts`（新增）
- 测试文件：`src/offline/repo/__tests__/balance.test.ts`
- 前置依赖：A03
- 可并行：A01、A04、A07、A09、A10、A12、A13、A15–A21、A24、B01–B04、C01–C16、P02–P06、U02、U04、Z01
- 内容要点：
  - `balance.ts`：实现 §7.4 精确公式（严格按 DB `type` 与 `account_id` 列，**从不按 `related_account_id` 重复记账**）：
    - `localBalanceSql` / `computeLocalBalance(driver, accountId: string): Promise<string>`：`SELECT amount, related_account_amount, type FROM transaction WHERE account_id = ? AND deleted = 0`（参数 `accountId` 为字符串）；逐行按 BigInt 累加：DB `type=1`（`MODIFY_BALANCE`）→ `+related_account_amount`（**绝不用 `amount`**）；`type=2`（收入）或 `type=5`（转账第二腿）→ `+amount`；`type=3`（支出）或 `type=4`（转账主腿）→ `-amount`；其他未知 type 告警忽略；结果 `bigint.toString()`。
    - `computeAllLocalBalances(driver): Promise<Map<string, string>>`（一次查 `WHERE deleted=0 AND account_id IN (SELECT account_id FROM account WHERE deleted=0)` 在 JS 按 `account_id` 分组累加，避免 N+1 查询）与 `computeAllLocalBalancesMap(driver): Promise<Record<string, string>>`。
    - `computeBalanceDrift(driver): Promise<{accountId: string, localSum: string, serverBalance: string, diff: string}[]>`：只读对比 SQLite `account.balance` 列与本地 Σ（**只读不写 `account.balance`**），仅返回 `diff != '0'` 项供 `SyncStatusPanel` 漂移提示。
  - `localTime.ts`：`computeLocalTransactionTime(tx: SqliteTx, timeSec: number, isTransferSecondLegOffset?: number): Promise<number>`（输入 Unix **秒**，校验整数 `0 < timeSec < 1e11` 防误传毫秒）：查询本秒窗口 `[BigInt(timeSec)*1000n, BigInt(timeSec+1)*1000n)` 内 `COALESCE(MAX(transaction_time), 0)`；候选值 = `max(s*1000, maxExisting + 1)`，**单腿序号部分限制在 `0..998`**（若 `maxExisting >= s*1000 + 998` 则回退用 `s*1000` 或顺延——因本地 PK 是 `transaction_id` 无时间唯一约束，同秒允许复用并在排序时以 `transaction_id` 次级排序，保证不跨出该秒导致 `payload.time` 与 `time` 不一致！规则定为：`nextLocalTransactionTime` 返回值恒在 `[s*1000, s*1000+999]` 区间内，优先递增不撞现有最大值）；提供 `nextMainAndSecondLegTime(tx, timeSec)` 返回 `{mainTime: s*1000+k, secondLegTime: mainTime+1}`（当 `k=998` 时第二腿 `+1` 落 `+999` 同秒合法；上限钳制在 `s*1000+999`）。
- 验收信号：
  - `npx vitest run src/offline/repo/__tests__/balance.test.ts` 全过；`npx vue-tsc --noEmit` 通过。
  - 单测覆盖：账户 A（USD）与账户 B（EUR）跨币种转账 DB 两行（主腿 type=4 `account_id=A amount=1000 related_account_amount=900 related_id=Y2`，第二腿 type=5 `account_id=B amount=900 related_account_amount=1000 related_id=X1`）→ A 的 Σ 变化只 `-1000`、B 只 `+900`，无双重计入；非期初 `MODIFY_BALANCE` 行（`type=1, amount=50000, related_account_amount=1234`）只贡献 **`1234`**；软删 `deleted=1` 行排除；本地未 ack 临时行计入；服务端快照 `account.balance` 写为 `999999` 后计算 Σ 仍按流水计算且 SQLite `account.balance` 列值**保持 `999999` 不变**，`computeBalanceDrift` 返回正确 `diff`；本地时间同秒连续生成递增且主腿/第二腿差为 1，`timeSec` 传毫秒（如 `1700000000000`）抛错拒绝。

#### A06 · 负数临时 ID、本地行构造纯函数与本地新增（支持事务内复用）
- 规模：M
- 实现文件（3）：
  - `src/offline/outbox/ids.ts`（新增）
  - `src/offline/outbox/rows.ts`（新增）
  - `src/offline/outbox/create.ts`（新增）
- 测试文件：`src/offline/outbox/__tests__/create.test.ts`
- 前置依赖：A05
- 可并行：A01、A04、A07、A09–A21、A24、A25、B01–B04、C01–C16、P02–P06、U02、U04、Z01
- 内容要点：
  - `ids.ts`：`nextNegativeId(tx: SqliteTx, table: string, pkCol: string): Promise<string>`：先对 `table` 名与 `pkCol` 做白名单校验（只允许 10 张镜像表的已知 PK 列名，防 SQL 注入拼接任意表名），执行 `SELECT CAST(COALESCE(MIN(${pkCol}), 0) - 1 AS TEXT) AS next_id FROM ${table} WHERE ${pkCol} < 0` 返回字符串；**每次基于当前已插入行取 `MIN-1`**（删除中间行后下次取当前最小负数减 1 绝不撞 PK），全程不经过 JS `Number`。`generateUuid()` 用全局 `crypto.randomUUID()`（带安全回退）。
  - `rows.ts`：纯函数构造本地镜像行 `RowData`（全部列名与 `columns.ts` 对齐）：
    - `buildLocalMainRow(input: {localId: string, relatedLocalId: string|null, payload: TransactionCreateRequest, localTime: number, nowSec: number}): RowData`：`transaction_id=localId`、`type` 为 DB type（API `type` 2/3/4 → DB 2/3/4，见 `TransactionType` 枚举核对）、`account_id=sourceAccountId`、`amount=sourceAmount`、`related_account_id`（非转账 `'0'`，转账 `destinationAccountId`）、`related_account_amount`（非转账取 `sourceAmount` 或 0——本地临时行非 MODIFY_BALANCE 不参与 Σ 差额公式，统一取 `sourceAmount` 保持直观）、`related_id`（非转账 `'0'`，转账第二腿 `relatedLocalId`）、`category_id`、`time`?（列名按 model `transaction_time`）、`transaction_time=localTime`、`utc_offset` 或 `timezone_utc_offset`（**以 `pkg/models/transaction.go` 实际列名为准**，值取 `payload.utcOffset`）、`hide_amount`（boolean）、`comment`、`created_unix_time`/`updated_unix_time`（秒）、`deleted=false`、`uid` 从本地 `user` 表当前用户 `uid` 取（`outbox`/`create.ts` 在事务内查询一次 `SELECT CAST(uid AS TEXT) AS uid FROM user LIMIT 1`，取不到用 `'0'` 并记录 warn）。
    - `buildLocalTransferSecondRow(...)`：DB `type=5`、`account_id=destinationAccountId`、`amount=destinationAmount`、`related_account_id=sourceAccountId`、`related_account_amount=sourceAmount`、`related_id=主腿localId`、`category_id`（核对上游第二腿 `category_id` 存 `'0'` 还是主腿分类——查 `pkg/services/transactions.go` 创建第二腿代码写准，通常第二腿 `category_id` 与主腿相同或为 `'0'`，本地展示不查第二腿因此以源码一致为准）、`transaction_time` 为第二腿本地时间。
    - 临时 `transaction_tag_index` 行（`tag_index_id` 用 `nextNegativeId` 独立分配负数、`tag_id` 字符串、`transaction_id` 主腿临时 ID、`transaction_time` 主腿本地时间、`uid`、`deleted=false`）与 `transaction_notes` 行（`transaction_id` 主腿临时 ID、`content` string、其余列按 model）。
  - `create.ts`：导出 `createLocalTransaction(driver, input)` 与 `createLocalTransactionInTx(tx, input)`；`input`：`{payload: TransactionCreateRequest; offlinePictures?: OfflinePictureLocalItem[]; nowSec?: number; overrideLocalTimeSec?: number}`。规则：
    - 参数校验（在进入事务前先做静态校验，事务内再复核 FK）：`type ∈ {2,3,4}`（**拒绝 `MODIFY_BALANCE=1` 与未知 type**）、`sourceAccountId` 非空且存在未删本地账户、转账时 `destinationAccountId` 非空未删且 `!== sourceAccountId`、`categoryId` 非空非 `'0'` 且存在未删分类、`sourceAmount` 为十进制正整数字符串（`TransactionCreateRequest` 里 amount 是 string！核对 `models/transaction.ts:542` `sourceAmount: string`，**按字符串十进制 BigInt 校验 >0 后原样保留/转字符串写 amount 列**——`amount` kind 是 `int` 绑定字符串由 SQLite INTEGER affinity 精确存储，读出 `int` 转 Number 若超安全整数需注意：个人账目 amount 远小于 2^53，`BigInt` 校验 `<= 9007199254740991n`）、`time` 为 Unix 秒整数 `< 1e11`（**防误传毫秒**）、`utcOffset` 整数在合理范围（如 ±840 分钟）、`tagIds` 中每个 tag 在本地存在未删。
    - 单事务内：分配主腿负数 `X1`（若转账再分配 `X2`，计算两腿 `transaction_time` 均落在 `payload.time` 这一秒毫秒区间内）→ 写本地 `transaction` 主/次腿行、`tag_index`、`notes` → 读 `sync_state.max_issued_seq` 当前值 `M` → 新 `seq = M + 1`，更新 `sync_state.max_issued_seq = M + 1` → 构造 `payloadJson`（展开 `input.payload`，**强制 `pictureIds: []`**，`clientSessionId` 若空则生成 `crypto.randomUUID()` 并同时写外层）→ `payloadHash = sha256HexSync(canonicalJson(payloadObj))` → 插入 `outbox` 行：`seq`、`epoch`（当前 `sync_state.epoch`）、`op`（`type===4` → `'add_transfer'`，其余 `'add_transaction'`，与 §9.2 对齐）、`local_id=X1`、`related_local_id=X2|null`、`client_session_id`、`status='pending'`、`pushed_once=0`、`pending_confirm=0`、`req_time_sec=payload.time`、`offline_pictures_json`（`JSON.stringify(offlinePictures ?? [])` 存本地完整项含 `localPath`/`uploaded`）、`retry_count=0`、`last_error=null`。
    - 返回 `{localId, relatedLocalId, seq}`。**函数内部不发任何网络请求、不调用 S3。**
- 验收信号：
  - `npx vitest run src/offline/outbox/__tests__/create.test.ts` 全过；`npx vue-tsc --noEmit` 通过。
  - 单测：连续建 3 笔普通收支后手工删中间 1 笔再建 1 笔，新临时 ID 不与任何现存 PK 冲突且小于 0；再建 1 笔转账 → 主腿 `X1` 与第二腿 `X2` 都是负数、`related_id` 互指、第二腿 `account_id` 是目标账户、`type=5`；`tag_index` 的 `tag_index_id` 也是独立负数序列、关联主腿 `X1`；`outbox` 恰 1 行对应新增、`seq` 严格递增、`pushed_once=0`、`status='pending'`、`JSON.parse(payload).pictureIds` 深度等于 `[]`、`payload.time` 为秒且与本地 `transaction_time` 同秒（`floor(local/1000) === payload.time`）；`payloadHash` 与独立计算 sha256 一致；传 `type=1`（MODIFY_BALANCE）、已删账户、不存在的 `categoryId`、毫秒时间 `1700000000000`、负数金额时全部 reject 且回滚后 `transaction`/`outbox` 行数与 `max_issued_seq` 完全不变；`createLocalTransactionInTx` 可在外层 `withTransaction` 内与另一写操作同事务提交/回滚。

#### A07 · 本地图片暂存落盘、七牛暂存上传队列辅助与三层图片 URL 组装
- 规模：M
- 实现文件（3）：
  - `src/offline/pictures/localStore.ts`（新增）
  - `src/offline/pictures/uploadQueue.ts`（新增）
  - `src/offline/pictures/urlResolver.ts`（新增）
- 测试文件：`src/offline/pictures/__tests__/pictures.test.ts`
- 前置依赖：A03, A04
- 可并行：A01、A05、A06、A08–A16、A18–A22、A24、A25、B01–B04、C01–C16、P02–P06、U02、U04、Z01
- 内容要点：
  - `localStore.ts`：允许扩展名白名单 `jpg/jpeg/png/webp`（实现时对照后端 `pkg` 允许的图片扩展名集合核对调整，如后端支持 `gif`/`heic` 按源码白名单写，注释注明来源文件）；大小上限默认 10MB（参数 `maxBytes` 可传，对应后端 `max_transaction_picture_size` 默认配置）。`saveLocalPictureDraft(platform, {data: Uint8Array, ext: string, clientSessionId: string, deviceId: string}): Promise<OfflinePictureLocalItem>`：生成稳定 `sha256`（`await sha256Hex(data)`），暂存相对 key `staging_pictures/<deviceId>/<uuid>.<ext>`（`uuid` 用 `crypto.randomUUID()`，但本地图片展示 ID `picLocalId` 用 `'draftpic:' + sha256.slice(0,24)` 保持稳定——同一 `OfflinePictureLocalItem` 派生 `picLocalId` helper 也从此文件导出），私有文件相对路径 `localPath = 'offline_pictures/' + <uuid>.<ext>` 写入 `platform.fileStore.writeBinary`；返回 `{key, ext, sha256, clientSessionId, localPath, uploaded: false}`。另提供 `updateDraftOutboxPictures(driver, seq, items)`（事务内校验该行 `status='pending' AND pushed_once=0` 才更新 `offline_pictures_json` 并刷新 `updated_at`，否则拒绝）与 `isLocalPathReferencedByOutbox(driver, localPath): Promise<boolean>`（扫描 `outbox` 未 `acked` 行的 `offline_pictures_json` 判断引用，供删文件前安全检查）与 `deleteLocalFileIfUnreferenced`。
  - `uploadQueue.ts`：`ensureOutboxPicturesUploaded(driver, platform, s3, outboxSeq): Promise<{ready: boolean, uploadedNow: number}>`：读 `outbox` 行的 `offline_pictures_json`；为空立即 `{ready:true, uploadedNow:0}`；对每项 `uploaded===0` 的项按数组顺序：从 `fileStore.readBinary(item.localPath)` 读字节（本地文件丢失抛带明确标记的错误，外层按当前 seq 暂停本行本轮重推但**不标 failed**——写日志告警）→ `await s3.putObject(item.key, bytes, {contentType: mimeByExt(item.ext)})` → **每传完一张立刻在本地小事务把 `offline_pictures_json` 中对应 index 项的 `uploaded` 改为 `true`**（其他项原样保留）→ 继续下一张；遇任何异常立即中止本函数并向上抛错（已置 `uploaded=1` 的项保留不回滚）；全部 `uploaded===true` 返回 `{ready:true, ...}`。**本函数绝不 PUT `outbox/<dev>/<seq>.json` 信封本身，也绝不改 `outbox.status`**（信封推送给 `A17` 统一做）。另提供 `toRemoteOfflinePictureRefs(localItems): OfflinePictureRef[]` 只映射 `{key, sha256, ext, clientSessionId}` 4 字段。
  - `urlResolver.ts`：`createPictureResolver(deps: {driver: SqliteDriver 或 getDriver, platform: FileStore 部分, isMacPictureFetchAvailable: () => Promise<boolean>, fetchServerPictureUrls: (mainServerId: string) => Promise<Record<string, string> | null>, ttlMs?: number})` 返回 `resolvePicturesForMain(mainTxLocalId: string): Promise<TransactionPictureInfoBasicResponse[] | undefined>`，严格按 D27 三层优先级：
    1. 先查该 `mainTxLocalId` 对应的 `outbox` 行（`local_id = mainTxLocalId` 且 `status != 'acked'`）：若存在且 `offline_pictures_json` 解析非空 → 返回这些本地草稿图数组：`{pictureId: 'draftpic:'+item.sha256.slice(0,24), originalUrl: platform.fileStore.toWebviewUri(item.localPath)}`（**只看本地文件，不看服务端 `picture_info`，也不发任何网络请求**）。
    2. 查询本地 `transaction_picture_info` 表（`transaction_id = mainTxLocalId` 且 `deleted = 0`，按 model 软删列存在则带）拿到 `picture_id` 列表：为空 → 返回 `undefined`（无图交易）。非空则逐 `picture_id` 查 `offline_picture_cache` 缓存：命中的直接用缓存映射的私有文件 URI（`FileStore.toWebviewUri(相对路径)` 或直接存的 URI，统一存相对路径读取时转 URI）。
    3. 未命中 `offline_picture_cache` 的剩余 `picture_id`（服务端已入账图片）：调用 `isMacPictureFetchAvailable()`（内部判 `macReachable` 且已有本地 Mac 会话 token），false → 这些未命中项**直接省略**，若全部未命中返回 `undefined`；true → 调注入的 `fetchServerPictureUrls(mainTxLocalId)` 拿到后端返回的 `{[pictureId]: originalUrl}`（**只用服务端拼好的 `originalUrl`，绝不手工拼接 `?token=`**），结果合并进结果数组（可按 `picture_id` 内存短缓存 60s）。返回空数组时归一为 `undefined`（触发上游 `transaction.ts:360` 跳过覆盖空值）。
- 验收信号：
  - `npx vitest run src/offline/pictures/__tests__/pictures.test.ts` 全过；`npx vue-tsc --noEmit` 通过。
  - 单测（mock S3 spy + 内存 `FileStore`）：① 2 张暂存图中第 1 张 PUT 成功、第 2 张抛错 → 第 1 项 `uploaded` 已持久化为 `true`、第 2 项仍 `false`；重跑 → 第 1 张 PUT **不再调用**（spy 第 1 个 key 调用次数仍为 1），只重传第 2 张；② 本地文件被删时抛错且不写 `uploaded=1`；③ `uploadQueue` 运行全程 `outbox/<...>.json` 的 S3 PUT 调用为 **0 次**；④ `toRemoteOfflinePictureRefs` 输出元素 key 集合恰好是 `['clientSessionId','ext','key','sha256']` 4 个；⑤ 三层 URL：本地草稿行带 `offline_pictures_json` 时即使服务端 `picture_info` 有 3 行也只返回本地 URI 且网络 fetcher spy **0 次调用**；服务端已入账图片全部命中 `offline_picture_cache` 时不调在线 fetcher；部分未命中且 `isMacPictureFetchAvailable` 为 false 时只返回命中缓存项（全未命中返回 `undefined`）；Mac 可用时 `originalUrl` **字符串严格等于** fetcher 返回值原样，代码中无 `token=` 字符串拼接；`updateDraftOutboxPictures` 对 `pushed_once=1` 行拒绝修改。

#### A08 · D26 草稿本地改/删（事务内复核 `pending` 且 `pushed_once=0`）
- 规模：M
- 实现文件（1）：
  - `src/offline/outbox/draftEdit.ts`（新增）
- 测试文件：`src/offline/outbox/__tests__/draftEdit.test.ts`
- 前置依赖：A06
- 可并行：A01、A04、A07、A09–A25、B01–B04、C01–C16、P02–P06、U02、U04、U05、Z01
- 内容要点：
  - 导出 `modifyLocalDraft(driver, req: TransactionModifyRequest, offlinePictures?: OfflinePictureLocalItem[]): Promise<void>` 与 `deleteLocalDraft(driver, localId: string): Promise<{removedPictures: OfflinePictureLocalItem[]}>`（`req.id` 为本地负数临时主腿 ID 字符串）。另导出 `assertDraftEditableInTx(tx, localId)` 共用校验：ID 匹配 `/^-\d+$/`，查 `outbox WHERE local_id=? AND status='pending' AND pushed_once=0` **且 `epoch` 等于当前 `sync_state.epoch`**，查不到或条件不符抛带 `code: 'DRAFT_NOT_EDITABLE'` 的错误（绝不退化为直连后端）。
  - `modifyLocalDraft` 单事务步骤（方案 §7.3 规则逐条）：
    - 校验账户/分类/金额/`time`（秒 `<1e11`）参数同 `A06`；读取旧 `outbox` 行得旧 `payload`、旧 `local_id`/`related_local_id` 与 `offline_pictures_json`。
    - 处理账户/转账类型切换：新 `req.type ∈ {2,3,4}`。若新是转账（`type=4`）且旧无 `related_local_id`（非转→转）→ 用 `A06 ids.ts` 分配新负数 `X2` 并插入第二腿行；若新非转账且旧有 `related_local_id`（转→非转）→ 物理删除旧第二腿行（`transaction` 中 `transaction_id=旧X2`）并把 `related_local_id` 置 null；若仍为转账 → 更新第二腿 `account_id=destinationAccountId`、`amount=destinationAmount` 等对应字段（第二腿 `X2` ID 不变）。
    - 更新主腿行：`type`（DB type）、`account_id`（若改源账户则更新，注意转账改源/目的账户后两腿 `account_id` 同步改）、`amount`（`sourceAmount`）、`related_account_amount`、`category_id`、`comment`、`hide_amount`、`utc_offset`/`timezone_utc_offset`、`updated_unix_time`；**若 `req.time` 改变或本秒冲突处理需要**：重算本地 `transaction_time` 使其 `floor(transaction_time/1000) === req.time`（用 `A05 localTime.ts`，同秒序号重新取可用槽）。
    - 重写标签：删除 `transaction_tag_index` 中 `transaction_id = X1` 的全部旧临时行 → 按新 `tagIds` 用 `nextNegativeId` 分配全新负数 `tag_index_id` 插入新行。
    - 处理 `notes`：`req.notes` 非空 → `INSERT ... ON CONFLICT(transaction_id) DO UPDATE`（或先查后插/更新）写 `transaction_notes`；`req.notes` 为空/undefined → 删除该 `transaction_id` 的 `notes` 行（注意 `TransactionModifyRequest.notes?: string`，`undefined` 在 `EditPage` 是否表示清空？上游 `toModifyRequest` 总是传 `notes: this.notes || ''` 或 undefined 视 `withNotes`——查 `transaction.ts:270` 确认语义：若 `req.notes === undefined` 保留原 notes，`=== ''` 清空删除，按此区分写注释）。
    - 图片：若显式传了第 3 参数 `offlinePictures` 则用它更新 `offline_pictures_json`（本地完整项），否则保留旧 `offline_pictures_json`（上层 `A26` 会按 `req.pictureIds` 组装后显式传入）。
    - 更新**同一行** `outbox`：`payload`（`{...req 去掉 id 转成 create payload 形状, pictureIds: [], clientSessionId: 旧 client_session_id}`，保留原 `time` 若改期则为新 `time`、`utcOffset`）、`payload_hash`（重算 `sha256HexSync`）、`req_time_sec = payload.time`、`op`（按新 type 更新）、`related_local_id`、`offline_pictures_json`、`updated_at`；**`seq`、`local_id`、`client_session_id`、`pushed_once=0` 保持不变**。
  - `deleteLocalDraft` 单事务：先 `assertDraftEditableInTx`；读出 `offline_pictures_json` 准备返回；物理 `DELETE FROM transaction` WHERE `transaction_id` IN (`X1`, 旧 `related_local_id` 非空时)（注意 SQLite `IN` 参数不含 null）；`DELETE FROM transaction_tag_index` WHERE `transaction_id = X1`；`DELETE FROM transaction_notes` WHERE `transaction_id = X1`；`DELETE FROM transaction_picture_info` WHERE `transaction_id` IN 上述临时 ID（本地临时行一般无服务端 picture_info，防御清理）；`DELETE FROM id_map` WHERE `local_id` IN (临时 ID 们)；`DELETE FROM outbox` WHERE `local_id = X1` 与 `seq`（**直接删除 `outbox` 行本身，不标 `abandoned`、不写 `confirm`**，方案 §7.3 明确）；提交后返回被删图片列表（由上层异步清理未被其他 outbox 引用的本地文件）。
- 验收信号：
  - `npx vitest run src/offline/outbox/__tests__/draftEdit.test.ts` 全过；`npx vue-tsc --noEmit` 通过。
  - 单测：建一笔草稿 → `modifyLocalDraft` 改金额/时间/标签/备注后 `outbox` 仍只有 **1 行**、`seq`/`client_session_id` 完全未变、`payload` 已变且 `pictureIds=[]`、`payload_hash` 已变、`pushed_once=0`；非转→转新增第二腿负数行且互指，转→非转删除第二腿行且 `related_local_id` 变 null、Σ 只按新类型算；`req.notes === ''` 清掉 notes 行、`undefined` 保留旧 notes；对 `pushed_once=1` 但 `status='pending'`（模拟 PUT 失败后重试态）的行调用改/删均抛 `DRAFT_NOT_EDITABLE` 且 `payload` 逐字节未变；对 `status='pushed'`/`'failed'`/`'acked'` 或正数服务端 ID 改/删均拒绝；`deleteLocalDraft` 成功后 `transaction`/`tag_index`/`notes`/`outbox` 中该草稿痕迹全部不存在（`id_map` 无残留），返回被删图片列表，本地 Σ 立即减少对应金额。

#### A09 · D23 `failed` 重试（新 `seq` 沿用 `local_id`）与放弃
- 规模：M
- 实现文件（1）：
  - `src/offline/outbox/retryAbandon.ts`（新增）
- 测试文件：`src/offline/outbox/__tests__/retryAbandon.test.ts`
- 前置依赖：A03
- 可并行：A01、A04–A08、A10–A27、B01–B04、C01–C16、P02–P06、U01–U04、Z01–Z04
- 内容要点：
  - `retryFailedOutboxItem(driver, seq: number, overrides?: {time?: number, utcOffset?: number, categoryId?: string, destinationAccountId?: string, comment?: string, notes?: string}): Promise<{newSeq: number}>`：仅允许 `outbox.status === 'failed'` 且 `epoch === sync_state.epoch` 的行进入（其余状态抛错）。单事务内：
    - 把旧行 `status = 'abandoned'`、`pending_confirm = 1`、`updated_at = now`（旧行进入 `confirm.ignoredSeqs` 让 daemon 清理残留与未关联暂存图）。
    - `newSeq = max_issued_seq + 1` 并更新 `sync_state.max_issued_seq`。
    - 新 `client_session_id = crypto.randomUUID()`；**沿用旧 `local_id`、`related_local_id`**；`payload` = 旧 `JSON.parse(payload)` 合入 `overrides` 的非 undefined 字段（若改了 `time` 校验为秒 `<1e11` 并同步重算本地 `X1` 与第二腿 `transaction_time` 保持 `floor(local/1000)===newTime` 及更新 `req_time_sec`；强制 `payload.pictureIds = []`、`payload.clientSessionId = 新UUID`），`payload_hash` 重算。
    - 处理图片：解析旧 `offline_pictures_json`：各项默认 `uploaded` 重置为 `false`（重传七牛同 `key` 覆盖幂等），但若某项对应 `localPath` 在调用方已检查不存在且原 `uploaded===true` 则由上层通过参数 `keepUploadedForMissingLocalFile?: boolean` 选择保留 `uploaded=true`（本函数只接受已处理好的 `offlinePicturesForRetry` 参数或简单按方案默认全重置为 `false`——采用简单方案：本函数接收可选参数 `resetPicturesUploaded?: (items) => items` 或直接默认重置为 `false` 并在注释写明依赖本地暂存文件仍在；同时校验 `outbox` 新行 `pushed_once=0`）。注意方案 §7.3 第 7 点明确“新行 `pushed_once` 置 0、`status='pending'`、`retry_count` 沿用/递增、`last_error` 清空、图片各项 `uploaded` 重置为 0”——严格照此实现，`retry_count = 旧 retry_count + 1`。
    - `INSERT` 新 `outbox` 行（新 `seq`、同 `local_id`、新 `client_session_id`）→ 若本地存在 `X1` 临时交易行则更新其 `updated_unix_time`（金额/分类若 `overrides.categoryId` 改了也同步更新主腿 `category_id` 与 `tag` 不动），保持本地预览/Σ 与重试参数一致。提交后 Σ 缓存自然反映（Σ 本就不依赖 outbox）。
  - `abandonFailedOutboxItem(driver, seq: number): Promise<void>`：仅允许 `status === 'failed'` 进入（其余抛错）。单事务内：查该行 `local_id`、`related_local_id` → 物理删除 `transaction` 中这两个临时 ID 行、对应 `transaction_tag_index`（`transaction_id = local_id`）、`transaction_notes`（`transaction_id = local_id`）、`transaction_picture_info`（上述临时 ID）与 `id_map`（对应 `local_id`）→ 旧 `outbox` 行更新为 `status='abandoned'`、`pending_confirm=1`、`updated_at=now`（**保留 `outbox` 行用于发 `ignoredSeqs`**，确认成功前不删行）。放弃后本地 Σ 因临时交易行已删**立即回落**。
- 验收信号：
  - `npx vitest run src/offline/outbox/__tests__/retryAbandon.test.ts` 全过；`npx vue-tsc --noEmit` 通过。
  - 单测：造一笔 `failed`（带 `local_id='-3'`、`seq=5`、图片 1 张 `uploaded=1`）→ `retryFailedOutboxItem(..., {time: 新秒})` 后：旧 `seq=5` 行 `status='abandoned'` 且 `pending_confirm=1`；新行 `seq` 等于 `max_issued_seq` 且大于 5、`local_id` 仍为 `'-3'`、`client_session_id` 与旧不同、`status='pending'`、`pushed_once=0`、`retry_count` 加 1、`last_error` 为 null、`offline_pictures_json` 中该项 `uploaded` 已重置为 `0`、`payload.pictureIds` 为 `[]` 且 `payload.clientSessionId` 等于外层新 UUID、`req_time_sec` 与新 `payload.time` 一致；本地 `X1` 行还在（未被重建新 ID）。对 `pending`/`pushed`/`abandoned`/`acked` 状态调 retry/abandon 均抛错。`abandonFailedOutboxItem` 后：临时 `transaction`/子表/`id_map` 清空、`outbox` 行保留为 `abandoned`+`pending_confirm=1`、本地 `computeLocalBalance` 立刻减去该笔金额、再调 `retry` 该 abandoned 行被拒绝。

#### A10 · `repo/` `TransactionInfoResponse` 组装与分页/月度/详情查询
- 规模：M
- 实现文件（2）：
  - `src/offline/repo/transactionVo.ts`（新增）
  - `src/offline/repo/transactionQuery.ts`（新增）
- 测试文件：`src/offline/repo/__tests__/transactionQuery.test.ts`
- 前置依赖：A03
- 可并行：A01、A04–A09、A11–A24、B01–B04、C01–C16、P02–P06、U02、U04、U05、Z01
- 内容要点：
  - `transactionVo.ts`：`toTransactionInfoVOs(rows, ctx): TransactionInfoResponse[]` 严格按方案 §7.1.1 字段表组装（字段名已对照 `src/models/transaction.ts` 的 `TransactionInfoResponse`（`pictures` 字段在 `:694`）核实：`id`（字符串）、`timeSequenceId`（`String(transaction_time)`）、`type`（API type：DB 1→1、DB 2→2、DB 3→3、DB 4→4；
  - **若误传 DB type=5 第二腿行，绝不直接返回给列表，详情查询应先翻转查主腿**）、`categoryId`（字符串，`category_id`）、`time`（`Math.floor(transaction_time / 1000)` Unix 秒）、`utcOffset`（行 `timezone_utc_offset` 列或对应 model 列，无则 0）、`sourceAccountId`（字符串 `account_id`）、`sourceAmount`（**字符串** `String(amount)`——核对 `TransactionInfoResponse.sourceAmount` 类型：在 `models/transaction.ts` 为 string，写代码前确认字段类型并严格匹配 TS 类型）、`destinationAccountId`（非转账 `'0'`，转账 `String(related_account_id)`）、`destinationAmount`（非转账 `0`，转账取 `related_account_amount` 数值/字符串按 TS 类型）、`hideAmount`（boolean）、`tagIds`（字符串数组，查 `transaction_tag_index` `deleted=0` 的 `tag_id`）、`comment`（string，`null`→`''`）、`notes`（`transaction_notes.content`，无则 `''`）、`editable`（仅当 `id` 为负数且存在 `outbox` 行满足 `local_id=id AND status='pending' AND pushed_once=0` 为 `true`，其余一律 `false`））。**省略 `category`/`sourceAccount`/`destinationAccount`/`tags` 等嵌入对象键**。
  - `pictures`：当传入 `resolvePictures` 回调时 `const pics = await resolvePictures(row.id)`，`pics !== undefined && pics.length > 0` 才设置 `vo.pictures = pics`，否则**不设置 `pictures` 键**（`Object.prototype.hasOwnProperty.call(vo,'pictures') === false`）。
  - `transactionQuery.ts`：
    - 入参为前端 camelCase 对象（`services.ts` 传入的就是 camelCase `req`——`services.ts:1150` 内部才转 snake_case，我们的 adapter 在 `services` 外层拦截拿到的是原始 camelCase `req`，**这点极关键，勿用 snake_case 读 `req`**！）。支持 `count`（默认 20）、`maxTime`、`minTime`（兼容 string/number，用 BigInt 规范化转 number）、`type`（API type：0/undefined 不过滤；4 过滤 DB `type=4`；1 过滤 DB `type=1`）、`categoryIds`、`accountIds`（逗号分隔字符串或数组兼容——以 `TransactionListByMaxTimeRequest` 类型定义为准，函数内统一归一为 string[]；账户过滤展开子账户：查本地 `account` 中 `parent_account_id IN (...)` 的子账户 ID 一并纳入）、`tagFilter`（字符串非空时支持简单标签过滤；上游格式为 `"type:ids;..."`，实现基础解析器解析 `1:<ids>` 包含匹配，解析失败不抛错记 debug 忽略）、`keyword`（对 `comment` 与 `notes.content` 子串 `LIKE` 匹配并转义 `%`/`_`）、`amountFilter`（非空简单区间支持，复杂跳过不抛错）、`mustHavePictures`（为 true 时过滤 `transaction_picture_info` 或 `outbox.offline_pictures_json` 非空行——第一版按 `EXISTS transaction_picture_info` 加本地草稿 `outbox` 条件）。
    - 固定基础过滤：`deleted = 0 AND type IN (1, 2, 3, 4)`（**统一排除 DB type=5 第二腿**，列表只展示主腿/普通行，单账户查询也不重复显示）；游标条件：`maxTime` → `transaction_time <= maxTime`，`minTime` → `transaction_time >= minTime`（与上游闭区间一致，前端用 `timeSequenceId` 游标分页去重）。
    - `queryTransactionsPage(driver, req)`：`ORDER BY transaction_time DESC, transaction_id DESC`（注意 `transaction_id` 有负数临时行，`DESC` 字符串/数值排序均可，建议 `ORDER BY transaction_time DESC, transaction_id DESC` SQLite INTEGER 数值比较），SQL `LIMIT ? OFFSET ?`（支持 `page` 从 1 开始）或 `LIMIT count+1` 游标模式：按方案 §7.1.1 实现游标分页 `LIMIT count+1` 并支持 `page` 参数（若 `page > 1` 且无 `maxTime` 用 OFFSET，默认 `page=1`）：取前 `count` 个组装 VO，返回 `{ items, nextTimeSequenceId: items.length === count 且多查出1行 ? String(items[items.length-1].timeSequenceId) : undefined, totalCount?: 仅 req 请求时返回 }`（以 `TransactionListByMaxTimeResponse` 类型字段为准：`items` 与 `nextTimeSequenceId` 均为 camelCase；`nextTimeSequenceId` 为字符串）。
    - `queryTransactionsByMonth(driver, req)`：入参 `year`、`month`（1–12），按每笔行时区归属月份过滤：`((transaction_time / 1000) + timezone_utc_offset * 60)` 的 UTC 年/月等于 `(year, month)`（SQLite 表达式 `CAST(strftime('%Y', (transaction_time/1000 + timezone_utc_offset*60), 'unixepoch') AS INTEGER) = ?` 与 `strftime('%m', ...)`，或用整型区间预计算该月 UTC 起点偏移逐项判断——预计算每月 1 日 00:00 与下月 1 日 00:00 在各偏移下的 `transaction_time` 范围更简单：由于各行 `timezone_utc_offset` 不同，用 SQLite `strftime` 表达式最准）；`deleted=0 AND type IN (1,2,3,4)`；返回 `{ items, totalCount: items.length }`，**不返回 `nextTimeSequenceId`**。
    - `getTransactionVODetail(driver, id)`：先查 `transaction_id = id AND deleted=0`；若行 `type=5`（第二腿），改按其 `related_id` 查主腿；主腿不存在返回 `null`（由 adapter 转 reject）。
- 验收信号：
  - `npx vitest run src/offline/repo/__tests__/transactionQuery.test.ts` 全过；`npx vue-tsc --noEmit` 通过。
  - 单测：① 同一笔转账在主/次腿都在库时，`queryTransactionsPage` 和月度查询只返回 **1 条**（主腿，`type=4` 不变成 5）；传第二腿 ID 给 `getTransactionVODetail` 返回主腿 VO（`id` 为主腿 ID）；② VO `time` 严格等于 `floor(timeSequenceId/1000)`，`timeSequenceId` 为 string；`pictures` 为 undefined 时 `hasOwnProperty('pictures') === false`；③ `editable` 在 `pending & pushed_once=0` 为 true，其余全部 false（含服务端正数行）；④ 造 25 条按 `transaction_time` 递减的流水用 `count=10` 连续游标翻页：3 页返回条数 `10/10/5`、合并 25 个 `id` **无重复无遗漏**（验证闭区间游标衔接正确）；⑤ 跨时区月度边界：一条 `utcOffset` 为 `+480` 的流水其 UTC 时间在上月最后 1 小时 → 在月度查询中归入本地时区当月，而 `utcOffset=0` 的同时间流水归入上月（验证按行 `utcOffset` 不按设备时区）；⑥ `accountIds` 传父账户 ID 能查出其子账户流水；⑦ 用前端 `Transaction.of`（从 `@/models/transaction` import）对返回 VO 执行 `Transaction.of(vo)` 不抛错且字段映射正确。

#### A11 · `repo/` 账户（VO `balance`=本地 Σ + `subAccounts`）与基础资料/profile/图标 VO
- 规模：M
- 实现文件（3）：
  - `src/offline/repo/accountVo.ts`（新增）
  - `src/offline/repo/catalogVo.ts`（新增）
  - `src/offline/repo/profileVo.ts`（新增）
- 测试文件：`src/offline/repo/__tests__/catalogVo.test.ts`
- 前置依赖：A03, A05
- 可并行：A01、A04、A06–A10、A12–A24、A26、B01–B04、C01–C16、P02–P06、U02、U04、U05、Z01
- 内容要点：
  - `accountVo.ts`：`listAccountVOs(driver, opts?: {visibleOnly?: boolean})`：读本地 `account` 表 `deleted=0`（若 `visibleOnly` 则排除 `hidden=1`），按 `parent_account_id` 组装顶层数组与每项 `subAccounts` 子数组（对照 `AccountInfoResponse` 字段：`id`、`parentId`、`name`、`category`、`type`、`icon`、`iconType`、`color`、`currency`、`balance`、`comment`、`displayOrder`、`hidden`（boolean）、`isAsset`（boolean）、`isLiability`（boolean）、`lastReconciledTime`、`creditCardStatementDate`、`creditCardLimit` 等——逐字段对照 `src/models/account.ts` `AccountInfoResponse` 接口写齐必填字段；`extend` 如模型需要则带）。**每个账户（顶层与子账户）的 `balance` 字段填 `String(localBalance(account_id))`（来自 `A05 computeAllLocalBalances` 的 Map）**，`SQLite account.balance` 列本身不改！同时导出 `getAccountVOById(driver, id)`。排序按 `display_order` 升序、`id` 稳定次序（与上游 `accounts/list.json` 默认排序一致）。
  - `catalogVo.ts`：`listCategoryVOMap(driver)`（查 `transaction_category` `deleted=0`，组装 `TransactionCategoryInfoResponse` 字段（camelCase：`id` 字符串、`type` 数字、`name`、`icon`、`iconType`、`color`、`parentId` 字符串、`displayOrder`、`hidden` boolean、`comment` 等按 `src/models/transaction_category.ts` 核对），**按行的 `type` 分组为 `Record<number, TransactionCategoryInfoResponse[]>`**——`store` 用 `data.result[CategoryType.Income]` 与 `data.result[CategoryType.Expense]` 取值，分组 key 必须严格等于 `CategoryType` 枚举数值）；`listTagVOs(driver)`（`TransactionTagInfoResponse` camelCase 映射，`groupId` 对应列名按 model 核对）；`listTagGroupVOs(driver)`（`TransactionTagGroupInfoResponse` camelCase 映射，`tags` 内嵌或不含以 `services.ts:599` `getAllTransactionTagGroups` 返回类型和 store 消费方式核对）。
  - `profileVo.ts`：`getProfileVO(driver)`（从 `user` 白名单行组装 `UserProfileResponse`：字段名 camelCase 对照 `src/models/user.ts` `UserBasicInfo` 与 `UserProfileResponse` 全部必填字段映射——`uid` 为字符串、`username`、`email`、`defaultCurrency`（`default_currency` 列）等按 model 对应，布尔列转 boolean；额外补 `lastLoginAt: 0`、`noPassword: true`；绝不出现 `password`/`salt` 键）；`getCustomIconsVO()` 返回 `{ items: [], expiresAt: Math.floor(Date.now()/1000) + 86400 }`（`expiresAt` 字段名对照 `src/stores/userCustomIcon.ts:71` 消费代码核实后写准）。
- 验收信号：
  - `npx vitest run src/offline/repo/__tests__/catalogVo.test.ts` 全过；`npx vue-tsc --noEmit` 通过。
  - 单测：① 造父账户 P（`balance` 列服务端值 `1000`，流水本地 Σ `300`）与子账户 C（父 ID=P，服务端 `balance` 列 `200`，本地 Σ `-50`）→ `listAccountVOs` 返回顶层 1 项 `id=P` 其 `subAccounts` 含 C，**VO 中 P.balance 为本地 Σ `'300'`、C.balance 为 `'-50'`**，而 `SELECT balance FROM account` 读出的 SQLite 列值**仍是 `'1000'`/`'200'`**；传 `visibleOnly:true` 排除 `hidden=1` 账户；② 分类按 `type` 分组键与 `CategoryType.Expense/Income` 数值一致；③ `getProfileVO` 含 `uid`（string）与偏好字段、无 `password`/`salt`/`last_login_unix_time` 键；④ 用前端 `Account.ofMulti`（`@/models/account`）与 `UserBasicInfo`/`UserProfileResponse` 消费方式做 smoke 测试不抛错且 `Account.balance` 等于本地 Σ。

#### A12 · `repo/` 模板 VO/查询与当月计划交易本地降级
- 规模：S
- 实现文件（1）：
  - `src/offline/repo/templateVo.ts`（新增）
- 测试文件：`src/offline/repo/__tests__/templateVo.test.ts`
- 前置依赖：A03
- 可并行：A01、A04–A11、A13–A24、A26、B01–B04、C01–C16、P02–P06、U02、U04、U05、Z01
- 内容要点：
  - `listTemplateVOs(driver, params?: {templateType?: number | string, scheduledStatus?: number | string})` 与 `getTemplateVOById(driver, id: string)`：查本地 `transaction_template` 表 `deleted=0` 与可选 `template_type` 过滤（状态列名按 `pkg/models/transaction_template.go` `xorm` tag 实际列名过滤，若 model 无单独 scheduled_status 列则按 model 对应字段核对，注释写明来源）；`ORDER BY display_order ASC`；`result` 为 **VO 数组**（单条详情找不到返回 `null`）。
  - 严格按方案 §7.1.1 模板映射（字段名对照 `src/models/transaction_template.ts` `TransactionTemplateInfoResponse`）：`id` 字符串、`type` **直接用模板行的 API `type`**（模板存的是 API type 1–4，不经过交易 DB 5 转换！）、`categoryId` 字符串、`time`（模板时间语义按 model `time` 列与上游 `TransactionTemplate` 组装核对）、`utcOffset`：**计划模板（有 `scheduled*` 字段/template_type 属计划）取行 `scheduled_timezone_utc_offset` 列，普通模板取本机当前分钟偏移（`-new Date().getTimezoneOffset()`）**、`sourceAccountId`/`sourceAmount`/`destinationAccountId`/`destinationAmount`/`hideAmount`/`comment`、`tagIds` 从行 `tag_ids` 逗号分隔字符串拆分（空串/`'0'` → `[]`）；普通模板**省略 `scheduled*` 与 `geoLocation` 键**；计划模板按接口类型填必要 `scheduled*` 字段默认值。另导出 `getScheduledInMonthLocalResult()` 返回 `{ items: [] }` 或 `[]`——核对 `services.getScheduledTransactionsInMonth` 返回类型 `ApiResponsePromise<TransactionScheduled...>`（前面读 `transactionTemplate.ts:189` 看到 `result` 直接是数组 `allScheduledTransactions.push(...result)`！以 `services.ts:891` 声明的返回泛型为准：**若 result 是数组类型则本地路由直接 resolve `[]`**，写进注释钉死）。
- 验收信号：
  - `npx vitest run src/offline/repo/__tests__/templateVo.test.ts` 全过；`npx vue-tsc --noEmit` 通过。
  - 单测：普通模板 `tag_ids='t1,t2'`（真实 tag id 如 `'101','102'`）→ VO `tagIds` 为 `['101','102']` 且不含 `scheduled*` 自有键；计划模板 `utcOffset` 取 `scheduled_timezone_utc_offset`；`type` 透传模板 type（如 2/3/4 不被翻转）；`getTemplateVOById` 不存在返回 null；计划交易当月本地降级结果与 `services.getScheduledTransactionsInMonth` 的 TS 返回 `result` 类型一致且为 `[]`。

#### A13 · Mac 在线会话凭据/刷新降级、`macReachable` 与历史图在线获取
- 规模：M
- 实现文件（2）：
  - `src/offline/sync/macSession.ts`（新增）
  - `src/offline/repo/onlinePictures.ts`（新增）
- 测试文件：`src/offline/repo/__tests__/onlinePictures.test.ts`
- 前置依赖：A04
- 可并行：A01、A03、A05–A12、A14–A27、B01–B04、C01–C16、P02–P06、U02–U05、Z01
- 内容要点：
  - `macSession.ts`：管理**查看历史图片专用的 Mac 后端普通会话 token**（与七牛 AK/SK 分开存储，使用 `platform.secureStore` 键名 `mac_view_session` 存 JSON `{token, baseUrl, savedAt}`，key 前缀避免与 `userstate` 本地 token 混淆）。导出 `setMacViewSession(platform, session)`、`getMacViewSession(platform)`、`clearMacViewSession(platform)`、`fetchMacWithSession(platform, transport, path, init?)`：请求 `${session.baseUrl}/api/v1/${path}` 带 `Authorization: Bearer <token>` 与 `X-Timezone-Offset` 头；若响应 HTTP 401/403 或 JSON `errorCode` 属鉴权失效（202003 等）→ 只尝试一次 `POST tokens/refresh.json`（请求体格式先核对 `src/lib/services.ts` 或 `src/stores/token.ts` 的刷新接口参数，按源码实际字段发送）→ 刷新成功更新 `secureStore` 重试原请求一次；刷新失败或仍 401 → 返回 `null` 表示会话不可用（**返回 null 前绝不调用 `location.reload()`、绝不清除本地 `userstate`**）。所有 `transport` 调用通过注入参数传入（默认 `fetch`），错误吞掉不外抛未处理 rejection。
  - `onlinePictures.ts`：`createMacPictureAvailability(platform, transport, opts?)`：维护内存缓存 `{checkedAt, reachable}`（TTL 默认 30s）——探测 Mac `baseUrl` 根路径或轻量只读端点（超时 3s `AbortController` 控制，网络错误/超时 → `reachable=false`）；返回 `{isMacPictureFetchAvailable(): Promise<boolean>, markMacUnreachable(): void}`。`createServerPictureUrlFetcher(platform, transport, opts?)` 返回 `fetchServerPictureUrls(mainServerId: string): Promise<Record<string, string> | null>`：先查 `getMacViewSession`（无 session 直接返回 `null`，0 网络请求）→ 调 `fetchMacWithSession` 请求 `transactions/list.json`（带 `max_time`/`count` 或直接单条详情接口 `transaction/get.json?id=<mainServerId>&with_pictures=true`——**优先用单条详情只读接口减少流量**，参数名以 `services.ts` `getTransaction` 实际 query 参数名为准核对！）→ 解析返回 VO 的 `pictures` 数组映射为 `{[pictureId]: originalUrl}` 并写入带 TTL（默认 60s）的内存 Map 缓存；任何失败/会话不可用/超时返回 `null`。
- 验收信号：
  - `npx vitest run src/offline/repo/__tests__/onlinePictures.test.ts` 全过；`npx vue-tsc --noEmit` 通过。
  - 单测（注入 mock `transport` 并 `vi.spyOn` 全局 `location.reload` 或挂 spy 对象）：① 无 Mac session token 时 `fetchServerPictureUrls` 直接返回 null 且 `transport` **0 次调用**；② Mac 探测 3s 超时/抛网络错误后 `isMacPictureFetchAvailable()` 为 false 且 30s 内不重复探测；③ Mac 返回 401 → `transport` 收到恰好 **1 次** `tokens/refresh.json` → 刷新成功（mock 返回新 token）→ 原图片接口带新 token 重试成功且返回后端的 `originalUrl` 字符串原样未修改；④ 刷新接口返回 401 → 返回 `null`、`secureStore` 清除失效 token、**全程 `location.reload` 调用次数为 0**、`userstate` 本地会话未动。

#### A14 · `repo/` 首页概览本地聚合（金额汇总/未对账数/每日金额）
- 规模：M
- 实现文件（2）：
  - `src/offline/repo/overviewAmounts.ts`（新增）
  - `src/offline/repo/overviewUnreconciled.ts`（新增）
- 测试文件：`src/offline/repo/__tests__/overviewAgg.test.ts`
- 前置依赖：A03, A05
- 可并行：A01、A04、A06–A13、A15–A24、A26、B01–B04、C01–C16、P02–P06、U02、U04、U05、Z01
- 内容要点：
  - `overviewAmounts.ts`：
    - `aggregateTransactionAmounts(driver, params, excludeAccountIds: string[], excludeCategoryIds: string[], tagFilter: string)`：对齐 `services.getTransactionAmounts` 的 **4 个位置参数**（`params` 是 `TransactionAmountsRequestParams`：`{[key]: {startTime, endTime}}` 多个时间段键 + 可选 `useTransactionTimezone` 布尔字段——实现时读 `src/models/transaction.ts` `TransactionAmountsRequest` 与 `ALL_TRANSACTION_AMOUNTS_REQUEST_TYPE` 确认键名与 `useTransactionTimezone` 位置，按 `overview.ts:384` 消费方式对齐）。返回类型严格匹配 `TransactionAmountsResponse`（已核实 `models/transaction.ts`：`Record<requestType, {startTime: number, endTime: number, amounts: Array<{currency: string, incomeAmount: string, expenseAmount: string}>}>`——**`incomeAmount`/`expenseAmount` 为十进制字符串，`currency` 取流水账户的 `account.currency` 分组**，跨币种流水按各自账户币种汇总，汇率折算由上游 `overview.ts` 自己做）。过滤：SQL 先筛 `deleted=0 AND type IN (2,3,4)`？**口径必须对照上游 `pkg/services/transactions.go` 的 `GetTransactionAmounts` SQL 条件**（查源码确认是否排除转账/`MODIFY_BALANCE`——一般 `amounts` 汇总只算收入与支出不含转账与余额调整，实现前 `grep -n "GetTransactionAmounts" -A40 pkg/services/transactions.go` 把 type 过滤、时间字段（`transaction_time` 是本地时间秒序列值还是 UTC 秒）与 exclude/tag 过滤条件抄准并在注释写明行号；时间区间比较按 `useTransactionTimezone` 决定用行 `timezone_utc_offset` 还是本机时区）。收入累加 `amount` 入 `incomeAmount`、支出累加 `amount` 入 `expenseAmount`（十进制字符串用 BigInt 累加再转 string），`startTime`/`endTime` 原样回填请求给定秒值；某 requestType 无数据时也要给出 `{startTime, endTime, amounts: []}`（或按上游行为返回对应 key 空结构，保证 `overview.ts` 读 `Object.keys` 不崩）。
    - `aggregateTransactionDailyAmounts(driver, req)`：入参 camelCase（`startTime`/`endTime`/`excludeAccountIds`/`excludeCategoryIds`/`tagFilter`/`useTransactionTimezone` 等，以 `services.ts:670` `TransactionDailyAmountsRequest` 实际字段为准），返回数组**每项 `{date: 'YYYY-MM-DD' 字符串, amounts: [{currency, incomeAmount, expenseAmount}]}`**（已核实 `date` 是 string！）。按天分组（时间归属按 `useTransactionTimezone` 行偏移或本机偏移），`date` 格式 `YYYY-MM-DD`，按日期升序或按上游排序（核对上游 `getTransactionDailyAmounts` 排序后写注释，金额同样 BigInt 字符串累加）。
  - `overviewUnreconciled.ts`：`aggregateUnreconciledCounts(driver, req)`：返回 `{ items: Array<{accountId: string, count: number}> }`（已核实 `overview.ts:451` 消费 `data.result.items` 与 `accountId`/`count` 字段）。对请求涉及账户（或所有未删资产/负债账户）：若 `user` 未开启对账或不可算 → 返回 `items: []` 或各账户 `count: 0`（方案 §6.5 允许“无对账数据或不可算时返回 0 并隐藏/显示 0”；返回 `{items: []}` 时上游 `overview.ts:455` 会置 `unreconciledTransactionCounts = {}` 安全不报错，推荐返回 `{items: []}` 或全 0 数组并在注释说明选择）；若开启 `last_reconciled_time` 且账户 `last_reconciled_time > 0` 则按 `transaction_time > last_reconciled_time`（与上游口径核对）统计未删主腿笔数返回 `{accountId, count}`。**绝不抛 `UserLastReconciledTimeNotEnabled` 错误**。
- 验收信号：
  - `npx vitest run src/offline/repo/__tests__/overviewAgg.test.ts` 全过；`npx vue-tsc --noEmit` 通过。
  - 单测：在内存库造两个不同币种账户（CNY、USD）各若干收入/支出/转账/软删行并调 `aggregateTransactionAmounts`：返回对象的 key 与请求 `params` 键一一对应、`amounts` 按 `currency` 分组、`incomeAmount`/`expenseAmount` 为十进制字符串且金额与手工计算一致（转账不计收支、软删不计入、排除 `excludeAccountIds`/`excludeCategoryIds` 生效）；`getTransactionDailyAmounts` 返回项的 `date` 严格匹配 `/^\d{4}-\d{2}-\d{2}$/` 且同一日同币种合并累加；`getUnreconciledCounts` 返回 `{items: [...]}` 每项 `{accountId: string, count: number}` 不抛错。另在 `Z02`/`Z04` 里做与测试容器 REST 接口同参数的数值对拍。

#### A15 · 前端 S3 SigV4 与 S3 客户端（全分页、`start-after`、`If-None-Match`）
- 规模：M
- 实现文件（3）：
  - `src/offline/sync/sigv4.ts`（新增）
  - `src/offline/sync/s3Types.ts`（新增）
  - `src/offline/sync/s3Client.ts`（新增）
- 测试文件：`src/offline/sync/__tests__/s3Client.test.ts`
- 前置依赖：A01, A04
- 可并行：A03、A05–A14、A16、A18–A22、A24–A27、B01–B04、C01–C16、P02–P06、U02–U04
- 内容要点：
  - `sigv4.ts`：使用 WebCrypto `crypto.subtle`（HMAC-SHA256：`importKey` → `sign` 派生 4 级 signingKey → 签名）计算 AWS Signature V4；`canonicalRequest` 纯函数可注入固定时间（`now` 参数可传 Date）方便单测对拍官方测试向量。URI path 逐段 RFC 3986 编码（保留 `/`），query 参数按编码后 key 排序；header 签名包含 `host`、`x-amz-content-sha256`、`x-amz-date`（以及 `content-type` 若实际设置）。body 为 `Uint8Array` 或 string，转 `Uint8Array` 后算 sha256 hex。**运行前提**：WebView 安全上下文 `https://localhost`（由 `B02` `capacitor.config.ts` 保证），非安全上下文无 `crypto.subtle` 时抛清晰错误。
  - `s3Types.ts`：按 §2.3 导出 `S3Client` 接口、`S3ClientConfig`（`endpoint`（如 `https://s3.cn-south-1.qiniucs.com`）、`region`、`bucket`（S3 空间名）、`accessKey`、`secretKey`、`rootPrefix`（默认 `ebk-sync/v1`）、`usePathStyle`（默认 true）、`transport`（注入 `HttpTransport`/`fetch`））与相对 key helper（可复用 `protocol/codec.ts` 的 key 函数，此处导出别名或客户端内部使用）。**所有接口方法的 `key`/`prefix`/`startAfter` 与返回的 `item.key` 一律是剥掉 `rootPrefix` 后的相对 key。**
  - `s3Client.ts`：`createS3Client(config): S3Client` 实现 `S3Client`：
    - URL 构造：path-style `${endpoint去尾斜杠}/${encodeURIComponent(bucket)}/${relKey逐段编码}`（virtual-host 模式 `${bucket}.${host}` 也可配）；相对 key 中的每个字符/中文/空格编码正确，`prefix` 作为 query 编码。
    - `listObjects(prefix, {startAfter})`：循环发 `GET ?list-type=2&prefix=<...>[&start-after=首页]&continuation-token=...` → **非 2xx 抛带 `status` 与 XML 摘要的错误** → 解析 XML：提取每个 `<Contents><Key>...</Key>`（自写不依赖 DOM 的轻量 XML 提取函数：匹配 `<Contents>...</Contents>` 块内 `<Key>([\s\S]*?)</Key>` 并做 XML entity 解码 `&amp;`、`&lt;`、`&gt;`、`&quot;`、`&apos;`、十进制/十六进制 `&#...;` 数字实体——Node 测试环境与 WebView 行为完全一致，不依赖 `DOMParser`）→ 检查 `<IsTruncated>true</IsTruncated>` 为真时必须取 `<NextContinuationToken>` 继续下一页（若服务端用 `NextMarker` 也兼容），直到 `IsTruncated` 为 false；防死循环保护：continuationToken 与上一轮相同则抛错。返回相对 key 数组（剥掉 `<rootPrefix>/`）。**绝不发 `HEAD /bucket` 或 `POST ?createBucket`**。
    - `getObject`：支持 `opts.ifNoneMatch`（带 `If-None-Match` 请求头）；404 返回 `null`；304 返回 `{body: new Uint8Array(), etag, notModified: true}`；200 返回 `body: new Uint8Array(await res.arrayBuffer())` 与 `etag`；其他非 2xx 抛错。
    - `putObject`：`body` 转 `Uint8Array`（string 用 `TextEncoder`），带 `Content-Type`（若传，默认 `application/octet-stream` 或 JSON 时 `application/json`——注意签名头与实际发送头一致），返回 `{status, etag}`；非 2xx 抛带 status 错误（供 `pushConfirm`/`pushOutbox` 区分成败）。
    - `deleteObject`：200/204/404 返回 void，其他非 2xx 抛错。
- 验收信号：
  - `npx vitest run src/offline/sync/__tests__/s3Client.test.ts` 全过；`npx vue-tsc --noEmit` 通过。
  - 单测（用 mock `transport` 记录每次请求 URL/method/headers/body）：① 模拟 3 页 `ListBucketResult` XML（每页 2 个对象，`IsTruncated=true` 至最后一页 false，其中 key 含 `&amp;`、中文与空格）→ 返回 **6 个相对 key**（不含 `rootPrefix` 前缀、entity 解码正确）、`transport` 恰好 3 次调用且后两次 query 含正确 URL 编码后的 `continuation-token`；② 传 `startAfter='changes/000000000100-...'` 只在首页 query 出现；③ `getObject` 404 返回 null、304（mock 返回 status 304）返回 `notModified:true` 且请求带了 `If-None-Match`；④ `deleteObject` 404 不抛错；⑤ `putObject`/`getObject` 请求头含 `Authorization: AWS4-HMAC-SHA256 ...`、`x-amz-content-sha256` 为 body 真实 sha256，用 Node `crypto` 独立重算 HMAC 链签名与 `Authorization` 中 `Signature=` **完全一致**；⑥ 全部调用中 `transport` 收到的 method 只有 `GET`/`PUT`/`DELETE`，无 `HEAD` 与建桶 `POST`。

#### A16 · `isPendingRef` 与 deferred/批次合并纯规划
- 规模：M
- 实现文件（2）：
  - `src/offline/sync/replayRef.ts`（新增）
  - `src/offline/sync/mergeChanges.ts`（新增）
- 测试文件：`src/offline/sync/__tests__/mergeChanges.test.ts`
- 前置依赖：A01, A03
- 可并行：A04–A15、A17、A18、A20–A22、A24–A27、B01–B04、C01–C16、P02–P06、U02–U04、Z01
- 内容要点：
  - `replayRef.ts`：严格实现方案 §8.3 伪代码语义：
    - `createIsPendingRefFromMap(outboxBySeq: Map<number, {status: string}>, deviceId: string): (ref: string) => boolean`（同步版，合并事务内一致判定）与异步包装 `isPendingRef(driver, ref, deviceId)`（查询 `outbox WHERE seq=?` 返回行状态；批量场景先用 `prefetchOutboxStatuses(driver, seqs)` 一次 `IN` 查询构造 Map 再用同步版，避免 N+1）。
    - 判定规则（返回 boolean）：`ref` 非字符串或 `parseReplayRef(ref)` 为 null → 记 `console.warn` 返回 `false`；`parsed.dev !== deviceId` → 返回 `false`（他机 ref 永不判 pending）；`row = map.get(parsed.seq)`，`!row` → 返回 `false`（查无此行）；`parsed.hold === true`（`hold:` 前缀）→ 返回 `row.status === 'pending' || row.status === 'pushed'`；普通前缀 → 返回 `row.status !== 'acked'`（注意：本地 `abandoned` 状态不是 `'acked'` 按伪代码字面会返回 true？**仔细核对**：方案 §8.3 伪代码写“普通前缀：返回 (row.status !== 'acked')”，而本地 `abandoned` 只可能来自 D23 failed 重试/放弃或 epoch 隔离——D23 旧 `seq` 被标 `abandoned` 后，若某旧批次 `replayRef` 指向该旧 `seq`，按伪代码 `abandoned !== 'acked'` 会永远 pending 不补应用！这是一个边界细节：方案伪代码写 `!== 'acked'` 的本意是“本地任务未终结（pending/pushed/failed 等待处理或重试）”，`abandoned` 已是明确放弃终态不会再产生对应新 `replayRef` 完成（新 seq 有新的 replayRef）→ **对 `abandoned` 应返回 `false`**（视同已终结不再阻塞），并在任务注释明确说明这一防卡死细化（单测断言：`abandoned` 返回 false，`pending`/`pushed`/`failed` 返回 true，`acked` 返回 false）。同理 `hold:` 前缀按方案字面判 `status === 'pending' || status === 'pushed'`（`failed` 不判 pending hold，让行落库）。
  - `mergeChanges.ts`：纯函数 `planChangesMerge(input: {candidates: Array<{key: string, batchSeq: number, envelope: ChangeEnvelope}>, existingDeferred: Map<string, {replay_ref: string, batch_key: string, batch_seq: number}>, isPending: (ref: string) => boolean}): MergePlan`：
    - 输出 `MergePlan`：`{skipUpserts: Map<string, {table, recordId, replayRef, batchKey, batchSeq}>, deferredUpdates: Map<string, {table, recordId, batchKey, batchSeq}>, winners: Map<string, {table, recordId, op, row?: ChangeRow, batchSeq}>, requiredDeferredBatchKeys: Set<string>, deferredToApplyKeys: string[]}`（键统一用 `rowIdentityKey(table, recordId)`；`existingDeferred` 键也是该 identity key）。
    - 逻辑：先筛候选批次（调用方已按 `batchSeq` 数值升序且过滤 epoch，但函数内仍兜底按 `batchSeq` 数值稳定升序排序防传乱序）。`winners` 初始为合并候选：对 `candidates` 中每一行：计算条件① `row.origin` 为 `'replay'` 或 `'hold'` 且 `row.replayRef` 非空且 `isPending(row.replayRef)` → **跳过入 winners**，写入 `skipUpserts`（供后续写 deferred）；条件② `existingDeferred.has(identityKey)` 且 `isPending(existingDeferred.get(identityKey).replay_ref)` → **跳过入 winners**，写入 `deferredUpdates`（只更新 `batch_key`/`batch_seq`，**原 `replay_ref` 保留不变**，供写库阶段保留旧 `replay_ref`）；两条均不命中 → 作为普通合并候选按 `(table, recordId)` 竞争：仅当 `candidate.batchSeq` **数值**大于当前已存 `batchSeq`（相等保留先见者或后见者均可因同 seq 批次唯一，写明取后遍历者并保证同 batchSeq 稳定）才替换 `winners`。
    - 再遍历 `existingDeferred` 全部条目：凡 `!isPending(d.replay_ref)` 的条目加入补应用候选列表 `deferredToApplyKeys`（无论它本轮是否出现在新批次中——**补应用依据是旧 `batch_key` 指针，不是当前新批次**！），同时把其 `batch_key` 加入 `requiredDeferredBatchKeys`。
    - 冲突归并：对同时出现在 `deferredToApplyKeys` 和 `winners` 中的同一 `identityKey`：补应用行所在的原始 `batch_seq` 存在 `existingDeferred.get(k).batch_seq`（注意要用**原 deferred 的 batch_seq**与新批次 `batchSeq` 比较大小！若新批次 `batchSeq` 更大则新批次 `winners` 覆盖补应用项——这正是 §8.3 第 5 点“按 batch_seq 数值最大者胜”！因此 `planChangesMerge` 需要在输出中同时给出 `winnerSource: 'batch' | 'deferred'` 以及比较后的最终 `finalWinners: Map<identityKey, {source: 'batch'|'deferred', batchSeq, row?, deferredBatchKey?}>`，**不要把“未跳行身份直接落库的 `winners` 要清理 deferred”与“补应用 deferred”搞混**：凡最终落库的非跳行（无论来自新批次还是 deferred 补应用）都要从 `deferred_replay` 删去对应键）。在输出里明确导出两个干净集合：`toWriteRows: Array<{table, recordId, batchSeq, source: 'batch'|'deferred', batchKey, rowFromBatch?: ChangeRow}>`（已按最大 `batchSeq` 去重）与 `keysToRemoveFromDeferred: string[]`（`toWriteRows` 中所有已落库/已删除键 + 方案要求的兜底清理集）与 `toSaveDeferred: Array<{table, recordId, replayRef, batchKey, batchSeq, preserveReplayRefFromExisting: boolean}>`（跳过项：条件①写 `replayRef` 本身；条件②保留原 `replay_ref` 只更新 `batch_key`/`batch_seq`；注意若某行**本轮以未跳行身份直接落库**，则它**不进入** `toSaveDeferred` 且要从旧 `deferred_replay` 删除——用 `if (!直接落库) 才 upsert deferred` 精确实现 §8.3 第 6 步兜底规则）。`requiredDeferredBatchKeys` 只收集 `toWriteRows` 中 `source==='deferred'` 涉及的历史 `batch_key`（同时校验函数返回前不需网络）。
    - `indexChangeEnvelopeRows(envelope)` 纯函数放 `mergeChanges.ts` 导出：`Map<identityKey, ChangeRow>`（同信封内同 identity 行取最后一条）供外层校验“信封里确实含该行”。
- 验收信号：
  - `npx vitest run src/offline/sync/__tests__/mergeChanges.test.ts` 全过；`npx vue-tsc --noEmit` 通过。
  - 单测矩阵：① `isPendingRef` 全组合表驱动：前缀 `''`/`'hold:'` × 设备 `dev1`/`otherDev` × 状态 `pending`/`pushed`/`failed`/`acked`/`abandoned`/不存在 + 非法 ref `'a:b:c'` 等 → 逐一断言（普通前缀 `pending`/`pushed`/`failed` 为 true，`acked`/`abandoned`/不存在为 false；`hold:` 仅 `pending`/`pushed` 为 true；他机恒 false；非法恒 false）；② 条件①命中跳过进 `toSaveDeferred`；③ 条件②命中跳过且 `preserveReplayRefFromExisting=true`（新行 `replayRef` 是别的或没 `origin` 时只要 deferred 的 `replay_ref` 仍 pending 就保留旧 `replay_ref` 只更新 `batch_key`/`batch_seq`）；④ 某行后来以未跳行直接落库 → 同时出现在 `keysToRemoveFromDeferred` 且**不在** `toSaveDeferred`（防后续误补应用）；⑤ deferred 补应用与更新批次冲突时**按 `batch_seq` 数值**最大者胜（构造 `batchSeq=10` 旧 deferred 与 `batchSeq=2` 新候选 → 旧 deferred 胜；反向 `batchSeq=2` deferred 与 `batchSeq=10` 新候选 → 新候选胜），不依赖 key 字典序；⑥ 本轮新批次所有行全被跳过时输出 `toWriteRows` 为空但 `toSaveDeferred` 非空（外层游标仍推进）。

#### A17 · PUSH outbox（`pushed_once` 先置 1 锁定 + 先传齐暂存图再推信封）
- 规模：M
- 实现文件（1）：
  - `src/offline/sync/pushOutbox.ts`（新增）
- 测试文件：`src/offline/sync/__tests__/pushOutbox.test.ts`
- 前置依赖：A03, A07, A15
- 可并行：A05、A06、A08–A14、A16、A18–A22、A24–A27、B01–B04、C01–C16、P02–P06、U02–U04、Z01
- 内容要点：
  - `pushOutbox(driver, s3: S3Client, opts: {deviceId: string, epoch: number, onBatchPushed?: () => void}): Promise<{pushed: number[], failedPut: number[], deferredByPictures: number[]}>`：
    - 第 1 个本地写事务：读当前 `sync_state` 校验 `sync_state.epoch === opts.epoch`（不等抛 `EpochMismatchError`，外层 engine 处理 re-bootstrap）；`UPDATE outbox SET pushed_once = 1, updated_at = ? WHERE status = 'pending' AND pushed_once = 0`（**先把本轮待推全部 `status='pending'` 行的 `pushed_once` 锁为 1 并提交落盘**，此后即使立刻断网/崩溃，重启后这些行也不能再走 D26 本地改删）。读出待推行列表（`status = 'pending'` 全部，含本轮刚锁的与之前轮遗留 `pending` 行），按 **数值 `seq` 升序**排序。
    - 逐行按序处理（payload 已锁定不可变）：
      - 若该行 `offline_pictures_json` 非空 → 先调 `A07 ensureOutboxPicturesUploaded` 传齐七牛暂存图：若返回未 ready 或抛错（本地文件缺失/网络失败）→ 本行保持 `status='pending'`，加入 `deferredByPictures` 跳过**不 PUT 信封**（继续下一行还是中止？按顺序语义：同 seq 乱序会影响 daemon 严格按 seq 回放顺序吗？daemon 只按桶里存在的 outbox 排序回放，跳过后面的也能回放；但为严格保持客户端 outbox 顺序与减少乱序惊讶，图片暂存上传失败时**跳过本行并继续尝试后续无图行**或**中止后续**均可——选择“本行跳过，继续处理后续行”，注释说明 daemon 端本就按桶内可见集合排序回放），`outbox.status` 保持 `'pending'`（`pushed_once` 已是 1）。
      - 图片就绪后：读最新该行 `outbox` 行组装 `OutboxEnvelope`（`v:1, epoch`（当前 sync_state.epoch）, `deviceId`, `seq`（number）, `localId`, `relatedLocalId`（null 或字符串）, `clientSessionId`, `createdAt`（信封创建时间 Unix 秒，首次组装写入？信封字段 `createdAt` 每次重组可能变导致重推字节变化！**要求重推字节稳定**：`createdAt` 用 `outbox.created_at` 持久化创建秒值，若该行 `created_at` 在表定义里就是创建时间则直接用它，保证每次重推生成的 `payload` 与 `createdAt` 完全相同！）, `payloadHash`（`outbox.payload_hash` 原字符串）, `payload`（`JSON.parse(outbox.payload)`）, `offlinePictures`（若 `offline_pictures_json` 非空则用 `toRemoteOfflinePictureRefs` 映射出 4 字段数组，否则省略该键））→ 稳定序列化（可用 `canonicalJson` 或普通 `JSON.stringify`——同 payload 对象键序稳定即可，`JSON.stringify` 对同构造顺序字节稳定，建议统一 `canonicalJson`）→ `await s3.putObject(relOutboxKey(deviceId, row.seq), bytes, {contentType: 'application/json'})`。
      - PUT 成功（HTTP 2xx）后：开本地小事务 `UPDATE outbox SET status='pushed', updated_at=? WHERE seq=? AND status='pending'`（`pushed_once` 保持 1），加入 `pushed` 数组；PUT 抛错/网络失败：保持 `status='pending'`（`pushed_once` 仍为 1）加入 `failedPut`，**继续下一行还是中止？** 网络已断时后续 PUT 大概率也失败，遇到 PUT 网络错误**记录后中止本批后续 PUT**（避免离线状态连发 20 个注定超时请求拖慢同步循环）直接返回统计结果，下轮再重推（重推同 key 同 payload 幂等覆盖）。遇 4xx（除网络异常）也按保持 `pending` 记录处理（桶权限问题需用户在配置页排查）。
- 验收信号：
  - `npx vitest run src/offline/sync/__tests__/pushOutbox.test.ts` 全过；`npx vue-tsc --noEmit` 通过。
  - 单测（内存库 + 记录请求的 fake `S3Client`）：① 3 笔无图 pending outbox → 推完后全变 `pushed`、桶内 key 严格为 12 位零填充且内容 `seq` 为 number、`payloadHash` 与 DB 一致、`offlinePictures` 键不存在、`payload.pictureIds` 为 `[]`；② 图片上传失败时 **0 次 PUT outbox 信封**（spy 检查 S3 PUT 的 key 全部以 `staging_pictures/` 开头，无 `outbox/` key），行仍 `pending` 且 `pushed_once=1`；③ 模拟第一次 PUT outbox 全部网络失败 → 行保持 `pending` 但 **`pushed_once` 已为 1**（此时调 `A08` 改删函数被拒绝！）；第二次调用 `pushOutbox`（mock 恢复成功）→ 第二次 PUT 的 key 与 body 字节与第一次失败时**完全相同**且成功后变 `pushed`；④ 传入 `epoch` 与 `sync_state` 不一致时抛 `EpochMismatchError` 且 0 次 PUT；⑤ 已有 `pushed` 行（无新失败）不会被重复 PUT（只处理 `status='pending'`）。

#### A18 · PULL acks（数值序、入口幂等、分支 A 删插 re-key / 分支 B 补缺、图片缓存）
- 规模：M
- 实现文件（2）：
  - `src/offline/sync/applyAck.ts`（新增）
  - `src/offline/sync/pullAcks.ts`（新增）
- 测试文件：`src/offline/sync/__tests__/pullAcks.test.ts`
- 前置依赖：A01, A03
- 可并行：A04–A17、A19–A22、A24–A27、B01–B04、C01–C16、P02–P06、U02–U04、Z01
- 内容要点：
  - 两文件内部用最小结构化接口 `AckS3 { listObjects(prefix: string, opts?: {startAfter?: string}): Promise<{key: string}[]>; getObject(key: string): Promise<{body: Uint8Array} | null> }`（`S3Client` 天然结构满足，因此本任务**不 import `s3Client.ts`**，只 import `protocol/types.ts` 类型与 `db/*`）。
  - `applyAck.ts`：导出 `applySingleAck(driver, ack: AckEnvelope, opts?: {fileStore?: FileStore}): Promise<'rekeyed'|'skipped'|'failedMarked'|'ignored'>`：
    - 入口校验（只读快查）：`ack` 非对象/缺 `seq` → `'ignored'`；查 `sync_state` 与 `outbox WHERE seq = ack.seq`：本地无此 `outbox` 行、`ack.deviceId !== sync_state.device_id` 或 `ack.epoch !== sync_state.epoch` → 返回 `'ignored'`（不写库不发 confirm，留 daemon 侧超时/人工规则或异常告警日志；不静默写 `confirm`）。
    - 幂等快查：`outbox.status` 已是 `'acked'` 或 `'abandoned'` → 已终结不再变：若 `status === 'acked'` 则直接返回 `'skipped'`（**注意**：首次 ack 已在本地把 `pending_confirm` 置 1 但 confirm 还没发成功，重收同一 ack 时保持 `pending_confirm=1` 即可，**无需再次 re-key**；若 `pending_confirm=0`（confirm 已发成功）也**不重置回 1**，直接返回 `'skipped'`）；若 `outbox.status === 'failed'` 且收到**成功** ack → 允许从 `failed` re-key 升级（D23 或迟到 ack 在纪元内未被放弃时），但 `abandoned` 永不覆盖。
    - 失败 ack 分支（`ack.status !== 'success'` 或 `!ack.serverId`）：单事务内再次校验 `outbox.status NOT IN ('acked','abandoned')` → 更新 `status='failed'`、`last_error = JSON.stringify({code: ack.error?.code ?? 'server_rejected', errorCode: ack.error?.errorCode ?? 0, message: ack.error?.message ?? ''})`、`pending_confirm=1`（进入 `confirm.ackedSeqs` 供 daemon 清 ack）、`updated_at`；**绝不修改本地 `X1` 临时交易行与子表** → 返回 `'failedMarked'`。
    - 成功 re-key 单事务（按方案 §7.3 顺序，ID 全部当字符串处理）：
      - 事务内二次检查 `outbox` 当前状态：若已是 `'acked'` → 直接返回（事务回滚或空操作提交）`'skipped'`。
      - 校验 `String(outbox.local_id) === String(ack.localId)`（不等则抛错回滚本条）。
      - 收集 4 个相关交易 ID：`X1 = ack.localId`（本地临时主腿）、`X2 = ack.relatedLocalId`（本地临时第二腿，可空）、`Y1 = ack.serverId`（服务端正数主腿）、`Y2 = ack.relatedServerId`（服务端第二腿，可空）。
      - 判断**分支 A**（本地 `transaction` 表中存在 `X1` 行）：**严格删插顺序**防止覆盖服务端行与误删补应用行：
        1. 先删本地临时子表行：`DELETE FROM transaction_tag_index WHERE transaction_id IN (X1[, X2])`、`DELETE FROM transaction_notes WHERE transaction_id IN (X1[, X2])`、`DELETE FROM transaction_picture_info WHERE transaction_id IN (X1[, X2])`。
        2. 再删本地临时主/次腿行：`DELETE FROM transaction WHERE transaction_id IN (X1[, X2])`（**只删临时 ID 集合，绝不直接按 `Y1` 无差别删后覆盖**——按方案分支 A“先删 X1/X2 及本地 tag_index/notes/picture_info 旧行，再插入完整服务端行”，插入用 UPSERT 覆盖可能已存在的 `Y1`（例如乱序时 `Y1` 已通过更早的 changes 落库）→ 用 `db/codec.ts` 的 UPSERT 把 `ack.serverTransaction` 写入（保证服务端完整行覆盖）、`ack.relatedServerTransaction`（非 null 时）写入；子表对 `serverTagIndexes`（全量写入）/`serverNotes`（非 null 写入，null 则不插）/`serverPictureInfos`（非空逐个 upsert）——若本地 `Y1` 提前从 changes 落库带有比 ack 更新的标签/notes 怎么办？ack 对应的是本 seq 建账瞬间状态，之后若有更新会由 changes（origin 无标或 replay）同步；为避免 ack 把已更新的子表旧值盖回去，分支 A 插入时：若 `Y1` 在本次插入 `transaction` 之前**已存在于本地**（说明 changes 已先到了，本地 `Y1` 及其子表可能更新），对 `Y1` 采用 **“补缺/仅在不覆盖更新 `transaction_time` 更晚行”策略**：检查本地原 `Y1.transaction_time` 与 `ack.serverTransaction.transaction_time`：相同则保留本地 `Y1` 行及已有子表、只补缺不存在的行（等价分支 B 逻辑！更稳），不同（本地是旧值）才用 ack 行 UPSERT。把这个“同版本补缺、防旧 ack 覆盖更新”细化写进注释和单测！）。
      - 判断**分支 B**（本地不存在 `X1`）：若本地存在 `Y1` → 保留 `Y1`/`Y2`/`notes`/`tag_index`/`picture_info` 已有行不动，只对本地不存在的行做补缺 INSERT（`INSERT OR IGNORE`）；若本地不存在 `Y1` → 插入 `serverTransaction`/`relatedServerTransaction`/`serverTagIndexes`/`serverNotes`/`serverPictureInfos`。
      - 公共收尾（同一事务内）：写入/更新 `id_map`（`local_id = X1`（同时若 `X2` 存在也写一条 `local_id=X2 → server_id=Y2`？方案 §7.2 `id_map` 是 `local_id→server_id` 映射，D24 按 `outbox.local_id` 关联，写主腿 `local_id=X1` 即可，若有 `related_local_id` 也可一并写 `local_id=X2, server_id=Y2` 方便按腿映射——写主腿+可选第二腿两条，PK `local_id` 唯一）；`server_transaction_time` 取本地最终落库 `Y1` 行的 `transaction_time`（从库里查出确保准确））；更新 `outbox SET status='acked', server_id=Y1, related_server_id=Y2, pending_confirm=1, last_error=null, updated_at=?`；图片缓存：若 `outbox.offline_pictures_json` 非空且 `ack.serverPictureInfos` 非空 → 解析本地暂存项数组与 `serverPictureInfos` 按**声明顺序按下标配对**（`localItems[i]` 对应 `serverPictureInfos[i]`，取每项 `picture_id` 字符串）→ 写入 `offline_picture_cache`（`picture_id` PK，`local_file_uri` 存该项 `localPath` 相对路径或可直接用 URI——与 `A07 urlResolver` 约定统一存 `localPath` 相对路径，读取时 `toWebviewUri`；`INSERT ... ON CONFLICT(picture_id) DO UPDATE`）→ **绝不删除 `deferred_replay` 中任何行**（补应用由后续 changes 流程统一处理，与方案 §7.3 第 3 步一致）。
      - 提交后触发 `deps?.onBalanceChanged?.()`（可选回调，默认空）。
  - `pullAcks.ts`：`pullAcks(driver, s3: AckS3, opts: {deviceId: string, onBalanceChanged?: () => void}): Promise<{rekeyed: number, skipped: number, failedMarked: number, ignored: number}>`：`listObjects('acks/' + opts.deviceId + '/')`（客户端已全分页）→ 过滤以 `.json` 结尾且用 `protocol` 的解析函数严格解析出 12 位 `seq` 的 key → **按数值 `seq` 升序排序** → 逐个 `getObject(relKey)`（返回 `null` 已删则跳过）→ `JSON.parse(new TextDecoder().decode(body))` → 调用 `applySingleAck` → **每条 ack 包独立 `try/catch`**：单条解析失败或 re-key 异常只 `console.warn` 记日志继续下一条 seq，**绝不因一条坏 ack 卡住后续所有 seq**；汇总计数返回。
- 验收信号：
  - `npx vitest run src/offline/sync/__tests__/pullAcks.test.ts` 全过；`npx vue-tsc --noEmit` 通过。
  - 单测：① **分支 A 完整 re-key**：本地 `X1/X2`（时间含本地偏移、标签 1 个、`notes` 本地值）+ ack 带 `serverTransaction`（`CreatedUnixTime`/`UpdatedUnixTime`/`CreatedIp`/`ScheduledCreated` 等服务端字段齐全、`transaction_time` 是顺延后的值）+ `relatedServerTransaction` + 2 个 `serverTagIndexes` + `serverNotes` + 2 个 `serverPictureInfos` + `offline_pictures_json` 2 张本地图 → 应用后：`X1/X2` 临时行与本地临时子表全删；`Y1/Y2` 及所有子表字段与 ack `RowData` **逐字段深相等**（`time`/`transaction_time` 为服务端值、`id` 字符串）；`id_map` 指向 `Y1`；`outbox.status='acked'`、`pending_confirm=1`；`offline_picture_cache` 恰好 2 行且 `picture_id` 与 `localPath` 配对正确；预置的 `deferred_replay` 行**原样保留未删**；② **分支 B**：本地无 `X1` 且本地已有 `Y1`（标签已更新为 2 个新标签）→ 应用 ack 后本地 `Y1` 行与这 2 个标签**不被覆盖回旧值**，仅补缺缺失行；③ **幂等与重收**：同一 ack 连续调两次 `applySingleAck` → 第一次 `'rekeyed'`、第二次 `'skipped'`，第二次后 `outbox` 仍 `acked` 且 `transaction` 无重复行；模拟“re-key 提交后 `pending_confirm=1` 但 `pullAcks` 下一笔坏 JSON ack” → 坏 ack 被 catch 跳过，更大 `seq` 的正常 ack **继续成功应用**；
  - ④ 失败 ack：本地 `status='pushed'` → 变 `failed`、`pending_confirm=1`、`last_error` 含 `error.code`、`X1` 本地临时行仍在；已是 `'abandoned'` 的行再收失败 ack → 保持 `'abandoned'` 不变成 failed；⑤ `ack.deviceId` 非本机、`epoch` 不符、`localId` 与 `outbox` 不符（后者回滚无部分写入）→ `'ignored'` 或抛错且库内 0 变化；⑥ `seq=10` 与 `seq=2` 的 ack 在 mock S3 返回列表中乱序放置（key 字典序与数值序故意不同）→ `applySingleAck` 调用顺序日志验证先 2 后 10。

#### A19 · PULL changes + deferred 补应用执行器（事务外取齐信封、单短事务落库）
- 规模：M
- 实现文件（1）：
  - `src/offline/sync/applyChanges.ts`（新增）
- 测试文件：`src/offline/sync/__tests__/applyChanges.test.ts`
- 前置依赖：A03, A16
- 可并行：A04–A15、A17、A18、A20–A22、A24–A27、B01–B04、C01–C16、P02–P06、U02–U04、Z01
- 内容要点：
  - `pullAndApplyChanges(driver, s3: ChangesS3, opts?: {onCommitted?: () => void}): Promise<{applied: boolean, batchSeq: number, upserted: number, skipped: number, deferredApplied: number, reason?: string}>`（定义本地最小接口 `ChangesS3`：`listObjects(prefix, {startAfter})` 与 `getObject(key)`，结构化类型不 import `s3Client.ts`）。严格按方案 §8.3 第 1–6 步：
    1. 读 `sync_state` 的 `last_changes_key`、`last_batch_seq`、`epoch`、`bootstrap_done`；`bootstrap_done !== 1` 直接返回 `{applied:false, reason:'not_bootstrapped'}`。`listObjects('changes/', last_changes_key ? {startAfter: last_changes_key} : undefined)`（已全分页）→ 解析相对 key：用严格 12 位 `batchSeq` 解析函数，筛 `batchSeq > last_batch_seq`（数值比较），按 `batchSeq` **数值升序**排序。
    2. **事务外**逐个/小并发（限并发 4）`getObject(key)` 拉候选批次信封：任一候选批次网络 GET 抛错（非 404）→ **本轮整体安全中止返回 `{applied:false, reason:'fetch_failed'}`（不开写事务、不动游标与 deferred）**，下轮重试（重试幂等安全）。解析 JSON 校验 `v===1` 且 `Array.isArray(rows)`；**只保留信封 `epoch === sync_state.epoch` 的有效批次**（旧 epoch 批次直接忽略其行且不采用其 key 作游标）；若过滤后无有效新批次且无需要补应用的 deferred 且 `last_batch_seq` 无推进必要（无有效新批次）→ 直接返回 `applied:true, upserted:0`（不空开事务或空事务只推进游标？无有效新批次就不写游标直接返回）。
    3. 从所有有效新批次 `rows` 提取 `replayRef` 中属于本机的 `seq` 集合 → 一次 SQL `SELECT seq, status FROM outbox WHERE seq IN (...)` 预取构造 `Map<seq, {status}>` → 得到 `isPending`（用 `A16 createIsPendingRefFromMap`，传入当前 `sync_state.device_id`）。查询本地 `deferred_replay` 全量行构造 `Map<identityKey, {replay_ref, batch_key, batch_seq}>` → 调 `A16 planChangesMerge` 得规划结果（含 `toWriteRows`、`toSaveDeferred`、`keysToRemoveFromDeferred`）。
    4. **事务外数据备齐**：`toWriteRows` 中来自新批次（`source==='batch'`）的行数据已在内存；对 `source==='deferred'` 的行，按其历史 `batchKey` 去重收集需补 GET 的历史批次 key 集合 → 在**事务外**逐个 `getObject(histKey)` 拉取（若内存里已有同 key 新信封则复用）→ 用 `A16 indexChangeEnvelopeRows` 建立 `identityKey -> ChangeRow` 索引 → 对每个待补应用项在索引里找 `(table, recordId)` 对应行：若某历史 `batchKey` GET 失败（含 404 返回 null）或信封里**找不到该行** → **本轮整体中止返回 `{applied:false, reason:'incomplete_batch'}`**：不开 SQLite 写事务，`transaction` 等镜像表、`deferred_replay`、`sync_state` 游标**全部保持原样不动**（注意第 3 步规划出的 `toSaveDeferred` 更新也还没落库，正合要求！）。补应用找到的行若 `op === 'delete'` 标记删除，若 `op === 'upsert'` 用其 `data`。
    5. **单短 SQLite 写事务**（不夹任何 `await s3` / `await fetch`）：遍历最终 `toWriteRows`：`op === 'upsert'` → `rowDataFrom...`（`db/codec.ts` 编码参数）执行 `upsertRowSql` 完整行覆盖（注意 `op==='upsert'` 而 `data.deleted===true` 软删行也照常完整 upsert 进镜像表，保留 `deleted=1` 供查询过滤）；`op === 'delete'` → 按 PK 执行 `deleteRowByPkSql` **物理删除**本地行。随后：按 `keysToRemoveFromDeferred`（或简化 SQL 策略：对本轮所有最终落库的 `identityKey` 集合执行 `DELETE FROM deferred_replay WHERE ...` 逐条删，外加方案要求的兜底清理“本轮以未跳行身份直接落库的键”已在集合内）删除已落库键；对 `toSaveDeferred` 中每条执行 `INSERT INTO deferred_replay (table_name, record_id, replay_ref, batch_key, batch_seq) VALUES (...) ON CONFLICT(table_name, record_id) DO UPDATE SET ...`（注意 `deferred_replay` 表 PK 列名以 `A02 migrate.ts` 实际建表列名为准——统一用 `table_name`/`record_id` 并在两文件注释对齐）。最后推进游标（若有有效新批次）：`maxBatchSeq = max(有效新批次的 batchSeq)`、`cursorKey = batchSeq === maxBatchSeq 的那个批次的完整相对 key`（注意：用**含最大 batchSeq 的批次的 key**，若多个批次同 batchSeq 不可能，取唯一者；不要直接用 key 字典序 max 代替数值 max 对应的 key，虽然 12 位零填充下字典序一致，仍显式按数值 max 取对象）→ `UPDATE sync_state SET last_batch_seq=?, last_changes_key=?, last_pull_at=?` → 提交事务。
    6. 事务提交成功后调 `opts?.onCommitted?.()`（供失效余额缓存/通知 UI 刷新）并返回统计。全部落库前已验证 `A02` 的 `withTransaction` 串行互斥。
- 验收信号：
  - `npx vitest run src/offline/sync/__tests__/applyChanges.test.ts` 全过；`npx vue-tsc --noEmit` 通过。
  - 单测（内存桶 mock `ChangesS3` 带可编程 GET 失败 key 列表 + `node:sqlite` 真库）：① **正常 upsert 与墓碑软删**：批次含 `op:'upsert'` 账户 A 与 `op:'upsert'` `data.deleted=true` 的已删交易行、`op:'delete'` 分类 B → 本地账户 A 更新、软删交易 `deleted=1` 在库且查询过滤、分类 B 物理删除、游标推进到该批次 `batchSeq` 与完整 key；② **deferred 补应用集成**：预置 `deferred_replay` 指向历史批次 `changes/000000000005-....json`（`replay_ref` 对应 `outbox` 行当前 `status='acked'` → `!isPending`），同时本轮来新批次 `batchSeq=8` → 事务外额外 GET 历史批次 key 并补应用该行、删除 `deferred_replay` 对应行；③ **A→B→A 跨批次防版本回退**：本地已有行版本 `v2`（`batch_seq=10`），补应用的历史 deferred 批次是 `batchSeq=5` 且其信封行值为 `v1`，而新批次 `batchSeq=10` 的行是 `v2` → 合并按 `batchSeq` 数值比较结果保留 `v2` 不回退成 `v1`；④ **不完整历史批次整轮回滚**：预置 `deferred` 指向历史批次 key `H_old`，mock S3 对 `H_old` 返回 `null`（已被清理）或返回的信封内**不含该行** → `pullAndApplyChanges` 返回 `applied:false, reason:'incomplete_batch'`，断言 `transaction` 表内容哈希、`deferred_replay` 全部列值（包括 `batch_key`）、`sync_state.last_batch_seq` 与调用前**100% 不变**；
  - ⑤ **epoch 过滤**：桶里 `start-after` 之后放 1 个旧 epoch 批次（`batchSeq` 更大）与 1 个新 epoch 批次 → 旧 epoch 行不落库、`last_batch_seq` 只推进到新 epoch 批次 `batchSeq`、`last_changes_key` 是新 epoch 批次的 key；⑥ **游标越过全跳过批次**：本轮唯一新批次 3 行全部命中 `isPending` 跳过 → 数据表 0 新行、`deferred_replay` 3 行、`last_batch_seq` 仍推进到该批次 `batchSeq`（下轮不会重复拉它，补应用靠 deferred 指针）；⑦ 拉新批次 `getObject` 抛网络错 → 本轮 0 写入游标不动；⑧ 全程调用 spy 断言：所有 `s3.getObject` 调用的时间戳都早于写事务开始时间戳（即事务内 0 次网络 GET）。

#### A20 · PUSH confirm（无空确认、PUT 成功后按状态匹配清 `pending_confirm`）
- 规模：S
- 实现文件（1）：
  - `src/offline/sync/pushConfirm.ts`（新增）
- 测试文件：`src/offline/sync/__tests__/pushConfirm.test.ts`
- 前置依赖：A03
- 可并行：A01、A04–A19、A21、A22、A24–A27、B01–B04、C01–C16、P02–P06、U02–U04、Z01
- 内容要点：
  - `pushConfirm(driver, s3: {putObject(key, body, opts?): Promise<{status: number, etag?: string}>}, opts: {deviceId: string, nowMs?: () => number}): Promise<{sent: boolean, ackedSeqs: number[], ignoredSeqs: number[]}>`（用结构化 `putObject` 接口即可）。步骤：
    - 查 `sync_state` 得当前 `epoch`（若 `bootstrap_done !== 1` 直接返回 `sent:false`）；查 `outbox WHERE pending_confirm = 1 AND epoch = ?`（当前纪元）。
    - 若查询结果为空 → **立即返回 `{sent:false, ackedSeqs:[], ignoredSeqs:[]}`，绝不调用 `s3.putObject`**（D25 无空 confirm 保证）。
    - 分组：`ackedSeqs` = `status` 为 `'acked'` 或 `'failed'` 的数值 `seq`（升序排序）；`ignoredSeqs` = `status` 为 `'abandoned'` 的数值 `seq`（升序）。若分组后两个数组都为空（例如查出来的行状态处于中间态）→ 同样不发 PUT 返回 `sent:false`。
    - 记录本次上报时各 `seq` 对应的 `status` 快照（`reportedStatus: Map<number, string>`）与 `createdAt = Math.floor((opts.nowMs?.() ?? Date.now()) / 1000)`；组装 `ConfirmEnvelope`（`ackedSeqs` 非空才带键，`ignoredSeqs` 非空才带键）→ 相对 key `confirm/<deviceId>/<13位ms>-<4位随机数字或字符>.json`（用 `crypto.getRandomValues` 生成 4 位随机避免同毫秒两次冲突）→ `await s3.putObject(key, body, {contentType: 'application/json'})`。
    - **只有 `putObject` resolve 成功（HTTP 2xx）后才**执行本地单事务清理：对本次上报快照中的每个 `seq`，执行 `UPDATE outbox SET pending_confirm = 0, updated_at = ? WHERE seq = ? AND pending_confirm = 1 AND status = ?`（最后一个 `status = ?` 用 `reportedStatus` 里的原状态——若 PUT 在途期间该 `seq` 状态又变了（例如新 ack 又把它改成别的值或重新 `failed`），`WHERE status=?` 不匹配则保留 `pending_confirm=1` 下轮再确认）。若 PUT 抛错（网络失败/非 2xx）→ **不清 `pending_confirm`**（保持 1 下轮补发），错误直接向上抛给 engine 捕获记 `lastError`（或函数内部 catch 返回 `sent:false`——选择向上抛由 engine 统一记错误，单测验证 reject 后 `pending_confirm` 全仍为 1）。
- 验收信号：
  - `npx vitest run src/offline/sync/__tests__/pushConfirm.test.ts` 全过；`npx vue-tsc --noEmit` 通过。
  - 单测：① 无 `pending_confirm=1` 行 → `sent:false`，mock `putObject` spy **0 次调用**；② 1 行 `acked`、1 行 `failed`、1 行 `abandoned`、1 行 `pushed`（`pending_confirm=0`）→ PUT body 的 `ackedSeqs` 恰含前两行 `seq`、`ignoredSeqs` 只含第三行 `seq`，不含 `pushed` 行；③ mock `putObject` reject → 函数 reject，全部相关行 `pending_confirm` 仍 `1`；④ mock `putObject` 内部回调里（模拟网络在途）把某 `seq` 的 DB `status` 从 `'failed'` 改为 `'pending'` → PUT resolve 后该 `seq` 的 `pending_confirm` 仍 `1`（因 `status` 变了），其余未变行 `pending_confirm` 清为 `0`；⑤ 检查两次 PUT 的 key 都符合 `confirm/<dev>/<13位>-<4位>.json` 格式且以 `.json` 结尾。

#### A21 · bootstrap 拉取/gzip 导入建库、通用 `seq` 高水位恢复与情形 B 任务重建
- 规模：M
- 实现文件（2）：
  - `src/offline/sync/bootstrap.ts`（新增）
  - `src/offline/sync/seqRecovery.ts`（新增）
- 测试文件：`src/offline/sync/__tests__/bootstrap.test.ts`
- 前置依赖：A02, A03
- 可并行：A01、A04–A20、A24–A27、B01–B04、C01–C16、P02–P06、U02–U04、Z01
- 内容要点：
  - `bootstrap.ts`：
    - `fetchManifest(s3: {getObject(...)}): Promise<Manifest>`：GET 相对 key `manifest.json` → 404/null 抛错“桶内尚无 manifest，请先在 Mac 启动一次 sync-daemon”；JSON 解析校验 `v===1` 且 `schemaVersion === 1`（不支持抛明确升级提示）与 `typeof bootstrapKey === 'string'`。
    - `fetchAndDecodeBootstrap(s3, manifestOrKey): Promise<BootstrapEnvelope>`：GET bootstrap 相对 key（默认取 `manifest.bootstrapKey`）→ 校验 `v===1`、`Array.isArray`/object `tables`、`typeof epoch === 'number'` → 解压 gzip：用原生 **`DecompressionStream('gzip')`**（`const ds = new DecompressionStream('gzip'); const stream = new Blob([bytes]).stream().pipeThrough(ds); const ab = await new Response(stream).arrayBuffer();`——**注意 `Blob`/`Response` 在 Node 22 与 Android WebView 都内置可用**，测试时验证 Node 22 下正常；为兼容任何缺 `Blob` 环境也可直接用 `ds` 的 `readable`/`writable` `writer.write` 写法，选 `DecompressionStream` writer 标准流写法最稳不依赖 `Blob`）→ UTF-8 `JSON.parse` 返回 `BootstrapEnvelope`。若对象不是 gzip（以魔数 `0x1f 0x8b` 判断前两字节）：兼容直接明文 JSON 解析（防御容错），但正常 daemon 上传必为 gzip。
    - `importBootstrapEnvelope(driver, envelope: BootstrapEnvelope, opts: {deviceId: string, replaceExisting?: boolean}): Promise<void>`（另提供顶层便捷函数 `fetchAndImportBootstrap(driver, s3, opts)`）：校验 `envelope.epoch` 为整数、`batchSeq` 为整数；**单个本地写事务**内（调用方需保证无其他离线写在跑）：
      - 若 `opts.replaceExisting` 为 true（`epoch` 重建时用）→ 先清空 10 张镜像表（逐表 `DELETE FROM <table>`，表名白名单循环）→ 对 `envelope.tables` 中每张属于 10 镜像表的 `RowData[]` 用 `db/codec.ts` 编码批量 UPSERT（分批每次 200 行拼 `INSERT ... ON CONFLICT` 或直接循环逐行 `run` 在同一事务内（7000 行单事务 `node:sqlite` ~几十 ms，Capacitor 单事务 7000 次 `run` 约 1–3s 可接受；优化：每表用事务内循环执行单条 upsert 即可，`B04` 真机探针测 7000 行耗时验证 < 5s））→ 非 10 镜像表的未知键忽略记 warn（向前兼容）。
      - 写 `sync_state` 单行：`device_id = opts.deviceId`（校验合法不含 `:`）、`epoch = envelope.epoch`（**严格取信封 epoch**）、`last_changes_key = envelope.lastChangesKey`、`last_batch_seq = envelope.batchSeq`（**严格取信封游标，绝不改成 LIST 最新 changes 的 seq/key**）、`bootstrap_done = 1`、`last_pull_at` 当前秒；保留已有 `max_issued_seq` 或置基础值（外部紧接着调 `recoverMaxIssuedSeq` 更新它）。
      - 若 `!opts.replaceExisting` 且本地已有 `bootstrap_done === 1` → 不重复导入（防误覆盖已有数据；首启 `bootstrap_done=0` 才允许非 replace 导入）。
  - `seqRecovery.ts`：
    - `recoverMaxIssuedSeq(driver, s3, opts: {deviceId: string, extraLocalSeqs?: number[]}): Promise<number>`（通用高水位规则）：`getObject(device_state/<dev>.json)`（404/null 视为 `maxReplayedSeq = 0`）→ 读其 `maxReplayedSeq`（整数非负校验，无效按 0）→ `listObjects('outbox/' + opts.deviceId + '/')`（已全分页）解析桶内所有 outbox key 的最大数值 `seq`（无则 0）→ 读当前本地 `sync_state.max_issued_seq`（非负）与 `extraLocalSeqs`（隔离/保留任务涉及的最大 seq，默认空）→ 取 `H = max(本地当前 max_issued_seq, device_state.maxReplayedSeq, 桶内 outbox 最大 seq, ...extraLocalSeqs, 0)` → `newMax = H + 100` → `UPDATE sync_state SET max_issued_seq = ?` → 返回 `newMax`（此后本地新分配 seq 为 `max_issued_seq+1` 即 `H+101`，恒大于 H）。
    - `rebuildOutboxFromBucket(driver, s3, opts: {deviceId: string, epoch: number}): Promise<number>`（情形 B 全新安装恢复桶内未确认 outbox）：`listObjects('outbox/' + opts.deviceId + '/')` 解析合法 12 位 `seq` → 逐个 GET 解析 `OutboxEnvelope`（外层 `deviceId` 与本机一致才处理）→ 本地单事务：对每个信封检查本地 `outbox` 是否已有该 `seq` → **已存在则跳过不覆盖**；不存在则插入恢复行：`seq`（原值）、`epoch`（当前本地 `epoch`）、`op`（按 `payload.type` 推断 `'add_transfer'|'add_transaction'`）、`local_id`（原 `localId`）、`related_local_id`、`client_session_id`（原 `clientSessionId`）、`status='pushed'`、`pushed_once=1`、`payload`（原 `JSON.stringify(envelope.payload)`，确保 `pictureIds=[]`）、`payload_hash`（原 `payloadHash`）、`req_time_sec`（`payload.time` 秒）、`offline_pictures_json`（由信封 `offlinePictures` 4 字段映射为本地结构数组，`localPath: ''`、`uploaded: 1`——桶里暂存图可能已删，只用于展示无本地文件时不尝试本地 URI）、`pending_confirm=0`、`retry_count=0`、`created_at`（`envelope.createdAt`）、`updated_at`（now）→ **绝不往本地 `transaction` 表插入对应 `X1` 临时行**（不伪造临时交易，不计入本地 Σ！）；同时把这些恢复的 `seq` 汇总调一次 `UPDATE sync_state SET max_issued_seq = MAX(max_issued_seq, ?)`（或纳入 `recoverMaxIssuedSeq` 的 `extraLocalSeqs`）保证新任务 `seq` 大于它们。返回恢复条数。
- 验收信号：
  - `npx vitest run src/offline/sync/__tests__/bootstrap.test.ts` 全过；`npx vue-tsc --noEmit` 通过。
  - 单测：① 用 Node `CompressionStream('gzip')` 造一份真实 gzip bootstrap（内含 `batchSeq=50`、`lastChangesKey='changes/000000000050-1700000000000.json'`、`epoch=2`、`tables` 含 10 张表数据含 >2^53 ID 的账户行与含中文 BLOB `notes.content`），同时 mock 桶里另有更高 `batchSeq=99` 的 changes → `fetchAndImportBootstrap` 后断言：`sync_state.epoch===2`、`last_batch_seq === 50`（**不是 99**）、`last_changes_key` 严格等于信封 `lastChangesKey`、`bootstrap_done===1`、本地 ID `9007199254740993` 读出字符串精确、`notes.content` 字节一致、`user` 表无敏感列；② 重复对 `bootstrap_done=1` 的库调非 replace 导入 → 不覆盖；③ `replaceExisting:true` → 旧表残留行被清空替换为新 bootstrap 行；④ `recoverMaxIssuedSeq`：`device_state` 404、桶内 outbox 有 seq 130、本地 `max_issued_seq=110` → 返回 `230` 并落库；`device_state.maxReplayedSeq=300` → 返回 `400`；再调 `A06 createLocalTransaction` 新分配 seq 严格 `> 400`；⑤ `rebuildOutboxFromBucket`：桶里有 2 个 outbox 对象（其中 1 个 seq 本地已存在同 seq 行）→ 只插入缺失那 1 行（已有行原值不动）、新插入行 `status='pushed'`、`pushed_once=1`、本地 `transaction` 表对应 `local_id` 行数保持 **0**（Σ 不增加）；⑥ 解压后 `epoch` 或 `tables` 结构非法时 reject 且事务回滚不留半导入数据。

#### A22 · 灾难恢复三情形、关联已有记录与 `epoch` re-bootstrap（隔离/人工两按钮）
- 规模：M
- 实现文件（2）：
  - `src/offline/sync/recovery.ts`（新增）
  - `src/offline/sync/recoverInstall.ts`（新增）
- 测试文件：`src/offline/sync/__tests__/recovery.test.ts`
- 前置依赖：A06, A21
- 可并行：A01、A04、A07–A20、A24–A27、B01–B04、C01–C16、P02–P06、U02–U04、Z01
- 内容要点：
  - `recovery.ts`（严格按方案 §8.4.2 第 892–919 行原文实现）：
    - 导出模块级 `setEpochTransitionInProgress(flag: boolean)` 与 `isEpochTransitionInProgress(): boolean`（供 `engine` 门控 outbox PUSH，epoch 变更期间暂停自动推送旧纪元任务）。
    - `performEpochRebootstrap(driver, s3, opts: {deviceId: string}): Promise<{quarantinedCount: number}>`：
      1. **先网络拉取**当前 `manifest.json` 确认 `manifest.epoch !== sync_state.epoch`，再 GET 并解压解码新 `bootstrap` 信封到内存并校验结构完整（**此阶段不写任何本地表**；网络失败直接抛错，本地数据零改动、内存冻结标志保持 false）。
      2. 新 bootstrap 就绪后 `setEpochTransitionInProgress(true)`（try/finally 包裹）。本地单事务：把 `outbox` 中 `status IN ('pending', 'pushed')` 的行（严格按方案第 914 行）更新为 `status='abandoned'`、`pending_confirm=0`、`last_error='epoch_reset_quarantine'`（**不删 `payload`/`local_id`**；`failed` 状态行保留原 `status='failed'` 但同事务将其 `pending_confirm=0`，旧纪元 `failed` 行因 `epoch` 不等于新 `sync_state.epoch` 不会被 `A09` 重试也不会被 `A20` 发 confirm）。
      3. 调 `A21 importBootstrapEnvelope(driver, envelope, {deviceId: opts.deviceId, replaceExisting: true})`：**清空 10 张镜像表并用新 bootstrap 重建**（旧未 re-key 的临时 `X1/X2` 行随 `transaction` 表清空被移除，因此后续“重新记为新账”不会与残留临时行双算 Σ），更新 `sync_state`（`epoch` 取新信封、`last_changes_key`/`last_batch_seq` 取新信封游标、`bootstrap_done=1`），并在恢复块内清空 `deferred_replay` 与 `id_map` 全表、把所有非新纪元的 `outbox` 行 `pending_confirm` 确保为 0。
      4. 调 `A21 recoverMaxIssuedSeq`（传 `extraLocalSeqs` 为本次隔离行 seq 列表），保证 `max_issued_seq = max(本地保留, device_state 恢复值, 桶内 outbox 最大 seq, 隔离行 seq) + 100`，大于所有被隔离旧任务 seq。
      5. 完成后 `setEpochTransitionInProgress(false)`。若在第 2 步提交后第 3 步前进程被杀：重启后 `manifest.epoch` 仍不等于本地 `epoch`，engine 重进本函数幂等重做（已 `abandoned` 行不被改回，最终正常重建），完全可重入。返回本次隔离条数。
    - `resolveQuarantinedTask(driver, outboxSeq: number, action: 'already_on_web' | 'recreate_as_new', opts?: {keepOriginalTime?: boolean}): Promise<{newSeq?: number}>`（对应方案第 917–918 行两个按钮）：
      - 仅处理 `last_error = 'epoch_reset_quarantine'` 的行，否则抛错。
      - `'already_on_web'`：单事务把该行 `last_error` 改为 `'epoch_reset_resolved'`（保留 `status='abandoned'` 与 `payload`，UI 过滤该标记隐藏），不新建任务，返回 `{}`。
      - `'recreate_as_new'`：解析旧行 `payload` → 构造新 `payload`（**新 `clientSessionId` = `crypto.randomUUID()`**，`time` 取 `opts.keepOriginalTime ? 原payload.time : Math.floor(Date.now()/1000)`，`pictureIds: []`）与图片本地项（从旧 `offline_pictures_json` 映射，`uploaded` 重置为 false，若 `localPath` 为空则跳过图片）→ 外层一个 `withTransaction` 内调 `A06 createLocalTransactionInTx`（走正常全新离线新增：分配当前最小负数减 1 的**新临时 ID**、`overrideLocalTimeSec` 传 `payload.time` 保证本地 `transaction_time` 落在该秒、新 `seq = max_issued_seq+1`、`status='pending'`、`pushed_once=0`）并把旧隔离行 `last_error` 改为 `'epoch_reset_resolved'` → 返回 `{newSeq}`。
  - `recoverInstall.ts`（方案 §8.4.2 情形 A/B 补充与手工核对辅助）：
    - `recoverAfterFullDbRestore(driver, s3, opts: {deviceId: string}): Promise<{epochMismatch: boolean, maxIssuedSeq: number}>`（情形 A 整库文件级恢复后的对齐函数：整库 SQLite 文件恢复回来后调用——读本地 `sync_state.epoch` 与桶 `manifest.epoch` 比较：不等则返回 `{epochMismatch:true}` 交外层走 `performEpochRebootstrap`；相等则调 `A21 recoverMaxIssuedSeq` 抬升高水位返回 `{epochMismatch:false, maxIssuedSeq}`，**不清 `deferred`、不动本地临时行与 `outbox`**，随后正常 `pullAcks`/`pullChanges` 收敛）。
    - `listOrphanPushedCandidates(driver, s3, opts?: {olderThanSec?: number}): Promise<Array<{seq: number, localId: string, payload: Record<string, unknown>}>>`（情形 A“整库备份早于 ack、恢复时 ack 已被清理”兜底）：查本地 `status='pushed'` 且 `updated_at` 早于 `now - (olderThanSec ?? 600)` 的行 → 逐个 GET 检查桶内 `outbox/<dev>/<seq>.json` 与 `acks/<dev>/<seq>.json` 是否均为 `null` → 返回两者均不存在的疑似行列表（只读检查，绝不自动按字段猜绑或自动删行）。
    - `bindExistingServerTransaction(driver, outboxSeq: number, chosenServerId: string): Promise<void>`（用户在本地已同步账目列表点选 `chosenServerId` 执行“关联已有服务端记录”）：单事务：查该 `outbox` 行（非 `abandoned`）得临时 `X1`/`X2`；校验本地 `transaction` 存在 `chosenServerId` 正数行（不存在抛错提示先拉 changes）；删除本地临时 `X1`（及 `X2`）`transaction` 行与其对应临时 `transaction_tag_index`/`transaction_notes` 行（**保留已存在的 `Y1`/`Y2` 正数行不动**）；写 `id_map`（`local_id` 临时主腿 → `chosenServerId`）；更新 `outbox.status='acked'`、`server_id=chosenServerId`、`pending_confirm=0`、`last_error=null` → 提交后 Σ 自动去掉重复临时行不双算。另提供 `discardOrphanPushedOutbox(driver, outboxSeq)`（用户核对网页版未入账后手工清理：删本地对应临时行与 `id_map`，`outbox` 置 `'abandoned'`、`pending_confirm=0`、`last_error='manual_discarded'`）。
    - 另导出查询函数 `listCloudRestoredOutboxTasks(driver)`（供状态页展示“从云端恢复的待同步任务”：查本地 `outbox` 中 `status IN ('pending','pushed','failed')` 且本地 `transaction` 表中**不存在** `transaction_id = local_id` 临时行的记录，返回 `seq/status/payload/last_error` 摘要供 UI 显示，不计入 Σ）。
- 验收信号：
  - `npx vitest run src/offline/sync/__tests__/recovery.test.ts` 全过；`npx vue-tsc --noEmit` 通过。
  - 单测：① 本地 `epoch=1` 造 `pending`（含临时 `X1` 行在库）、`pushed`、`failed`、`acked` 各 1 行与 deferred/id_map 各 1 行，mock 桶 `manifest.epoch=2` 与新 bootstrap（`epoch=2, batchSeq=88`）→ `performEpochRebootstrap` 后：`pending`/`pushed` 两行变 `abandoned` + `last_error='epoch_reset_quarantine'` + `pending_confirm=0` 且 `payload` 原样保留；旧临时 `X1` 已随镜像表重建清空（本地 Σ 只等于新快照）；`sync_state.epoch===2`、`last_batch_seq===88`；`deferred`/`id_map` 全空；调 `pushConfirm` → `putObject` **0 次调用**；新 `max_issued_seq` 大于所有旧 seq；② bootstrap 下载抛错 → 本地库与游标完全未变、冻结标志为 false；模拟在第 2 步事务后中断再重跑 → 幂等成功；③ 对隔离行调 `resolveQuarantinedTask('already_on_web')` → `last_error='epoch_reset_resolved'`、无新 outbox 行；对另一隔离行调 `'recreate_as_new'`（分别 `keepOriginalTime:true` 与 `false`）→ 新行 `seq` 新、`client_session_id` 新、`local_id` 是新负数（与旧 `local_id` 不同）、`status='pending'`、新临时行已写入 `transaction`、旧隔离行变 `'epoch_reset_resolved'`，且全库 Σ 只含新 bootstrap + 这笔新任务；
  - ④ `bindExistingServerTransaction`：本地已有服务端 `Y1` 与临时 `X1` 两笔重复行时执行绑定 → 临时 `X1` 删除、`Y1` 保留、`id_map` 与 `outbox` `acked` 正确、本地 Σ 只算一次；⑤ `listCloudRestoredOutboxTasks` 只返回无本地临时行的 outbox 项，`listOrphanPushedCandidates` 在桶内 outbox 与 ack 任一存在时均不返回该项。

#### A23 · 同步引擎单轮编排（manifest epoch 门控与顺序）与状态订阅/循环退避
- 规模：M
- 实现文件（2）：
  - `src/offline/sync/engine.ts`（新增）
  - `src/offline/sync/syncStore.ts`（新增）
- 测试文件：`src/offline/sync/__tests__/engine.test.ts`
- 前置依赖：A15, A17, A18, A19, A20, A21, A22
- 可并行：A08–A14、A24–A27、B01–B04、C01–C16、P02–P06、U02–U04、Z01
- 内容要点：
  - `engine.ts`：`createOfflineSyncEngine(deps: {getDriver: () => Promise<SqliteDriver>, s3: S3Client, getDeviceConfig: () => {deviceId: string}, onStep?: (step: string) => void, onMacProbe?: () => Promise<void>, minIntervalMs?: number, baseIntervalMs?: number})` 返回 `{runOnce, start, stop, triggerSoon}`（状态读取/订阅走 `syncStore.ts`）。`onStep` 为可选观测钩子，单测用它记录步骤顺序日志。
  - `runOnce()` 并发控制：内部维护 `runningPromise` 与 `pendingRerun` 布尔——若正在跑，置 `pendingRerun = true` 并返回当前 `runningPromise`（多个并发触发合并成最多再补跑一轮，**绝不两个 `runOnce` 同时操作 SQLite 与 S3**）。
  - 单轮严格顺序：
    1. 刷新状态 `syncing=true`；`driver = await deps.getDriver()`；读 `sync_state`：若 `bootstrap_done !== 1` → 刷新状态后返回（**未 bootstrap 绝不推 outbox/ack/confirm、不拉 changes**，首启引导完成后由 runtime 触发同步）。
    2. `GET manifest.json`（支持内存 ETag 缓存：带 `If-None-Match` 收到 304 用缓存 manifest；进程重启后缓存为空不带条件头；校验 `v===1` 与 `schemaVersion===1`，不支持则停同步报错提示升级 APK/daemon）→ 读本地 `sync_state.epoch`：若 `manifest.epoch !== sync_state.epoch` 或 `isEpochTransitionInProgress()` 为 true → 调 `A22 performEpochRebootstrap` 执行情形 C re-bootstrap（**本轮执行完 re-bootstrap 后不再推 outbox**，随后可选继续只读 PULL 或直接结束本轮——本任务定为 re-bootstrap 后跳过本轮 PUSH outbox，继续按新游标只读拉 acks/changes 或安全结束本轮，实现选“跳过 PUSH outbox 但允许直接走 PULL acks → PULL changes”或“直接结束本轮”均可，选定“直接结束本轮，下轮从新游标正常四步跑”最简且无歧义，写注释对齐方案第 751 行“后本轮不再推”）。
    3. 正常纪元一致时：`onStep` 依次回调并执行：`pushOutbox`（`A17`，传最新 `sync_state.epoch`）→ `pullAcks`（`A18`）→ `pushConfirm`（`A20`，放在 `pullAcks` 后立即做，尽早让 daemon 清理已消费 ack）→ `pullAndApplyChanges`（`A19`，**必须在 acks 应用与 re-key 完成之后**）。顺序链固定为：`manifest → pushOutbox → pullAcks → pushConfirm → pullChanges`。
    4. 每个大步骤独立 `try/catch`：单步抛错记入错误列表并写入 `syncStore.lastError`，继续后续只读步骤（如 PUSH outbox 网络失败不阻塞 PULL acks/changes 尝试；`pullAndApplyChanges` 返回 `applied:false` 的 `incomplete_batch` 记 debug 不算异常崩溃）。任何情况下 `syncing` 在 finally 中复位 `false`。
    5. 本轮结束后从 SQLite 查询最新计数刷新 `syncStore` 快照；若 `pendingRerun` 为 true 清标志并立即再补跑一轮（最多补 1 次防自激无限循环）。
  - `start(baseIntervalMs?)` / `stop()` / `triggerSoon()`：定时器驱动（默认基准间隔 60s，最小间隔钳制 ≥15s 避免狂刷七牛 LIST 配额；连续出错指数退避从基准翻倍至上限 5 分钟，任意一轮全部步骤成功即恢复基准间隔）；`triggerSoon()` 立即异步触发 `runOnce()`（带 1s 防抖，供记账后/网络恢复时调用）。
  - `syncStore.ts`：纯 TS 可订阅状态容器（observer Set）：状态含 `syncing`、`lastSyncAt`、`lastError`、`epoch`、`macReachable`（boolean）与 `counts`（`draftEditable`（`status='pending' AND pushed_once=0 AND epoch=当前epoch`）、`pendingOutbox`（`status='pending'`）、`pushedUnacked`（`status='pushed'`）、`failed`（`status='failed' AND epoch=当前epoch`）、`quarantine`（`last_error='epoch_reset_quarantine'`）、`cloudRestoredPending`、`pendingConfirm`、`deferredCount`）；导出 `getStatusSnapshot()`、`updateStatusSnapshot(partial)`、`refreshStatusCountsFromDb(driver)`、`subscribeStatus(listener): () => void`（通知时捕获单个 listener 异常不中断他人）。
- 验收信号：
  - `npx vitest run src/offline/sync/__tests__/engine.test.ts` 全过；`npx vue-tsc --noEmit` 通过。
  - 单测（内存库 + mock S3 + `onStep` 顺序日志）：① 正常单轮 `onStep` 日志严格等于 `['manifest', 'pushOutbox', 'pullAcks', 'pushConfirm', 'pullChanges']`；② 桶 `manifest.epoch=2`、本地 `epoch=1` → 日志出现 re-bootstrap 且**本轮 0 次 `pushOutbox`**，完成后 `sync_state.epoch===2`、下一轮日志恢复正常五步；③ `bootstrap_done=0` → 0 次 outbox PUT / 0 次 changes 应用；④ 并发同时调用 `runOnce()` 5 次（步骤内人为延时 10ms）→ 步骤日志无交错、最大并发执行体为 1；⑤ `pushOutbox` 抛错时后续 `pullAcks`/`pullChanges` 仍执行且 `lastError` 非空、`syncing` 最终为 false；⑥ `subscribeStatus` 收到更新、退订后不再收到；`vi.useFakeTimers()` 下验证最小间隔与出错退避行为符合设定。

#### A24 · `adapter/` Axios 响应/reject 构造与 default-deny 方法分类表
- 规模：S
- 实现文件（2）：
  - `src/offline/adapter/response.ts`（新增）
  - `src/offline/adapter/routeTable.ts`（新增）
- 测试文件：`src/offline/adapter/__tests__/routeTable.test.ts`
- 前置依赖：P01
- 可并行：A01–A23、A25、A26、B01–B04、C01–C16、P02–P06、U02、U04、U05、Z01
- 内容要点：
  - `response.ts`：`okResponse<T>(result: T): AxiosResponse<ApiResponse<T>>`（`ApiResponse` 类型位置查 `src/lib/services.ts` 定义后 type-only import，或直接定义结构兼容的本地类型 `{success: boolean, result?: T, errorCode?: number, errorMessage?: string}` 返回给 `any` 泛型收敛处）返回 `{data: {success: true, result}, status: 200, statusText: 'OK', headers: {}, config: {} as any}`；`rejectLocal(message: string, options?: {errorCode?: number, silent?: boolean, code?: string})`：`silent` 为 true 时返回 `Promise.reject({message, processed: true, code: options?.code})`（调用方原有 `silent`/catch 静默处理不 toast）；否则返回 `Promise.reject({message, processed: false, code: options?.code, response: {data: {success: false, errorCode: options?.errorCode ?? 0, errorMessage: message}}})`（严格对齐方案 §6.4 括号内 reject 形状）。`runLocalCall<T>(fn: () => Promise<T>): Promise<AxiosResponse<...>>`：try 内 `okResponse(await fn())`；catch 内若错误对象已是含数字/布尔 `processed` 字段的本地 reject 对象原样 `return Promise.reject(err)`，否则转为 `rejectLocal(err?.message || String(err), {code: err?.code})`（**绝不向外抛裸字符串/undefined/未包装异常导致上层 toast undefined**）。
  - `routeTable.ts`：
    - `LOCAL_ROUTE_METHODS`（常量数组）：读：`getAllAccounts`、`getAccount`、`getAllTransactionCategories`、`getAllTransactionTags`、`getAllTransactionTagGroups`、`getAllTransactionTemplates`、`getTransactionTemplate`、`getTransactions`、`getAllTransactionsByMonth`、`getTransaction`、`getTransactionAmounts`、`getUnreconciledTransactionCounts`、`getTransactionDailyAmounts`、`getProfile`、`getAllUserCustomIcons`、`getScheduledTransactionsInMonth`；写：`addTransaction`、`modifyTransaction`、`deleteTransaction`、`uploadTransactionPicture`、`removeUnusedTransactionPicture`。
    - `LOCAL_PASSTHROUGH_METHODS = ['setLocale']`（只设 axios header 的纯本地工具函数）。
    - `classifyServiceMethod(name: string): 'local' | 'passthrough' | 'blocked' | 'silentReadFallback'`：命中 `LOCAL_ROUTE_METHODS` → `'local'`；`LOCAL_PASSTHROUGH_METHODS` → `'passthrough'`；明确只读非镜像接口（已知如 `getLatestExchangeRates`，以及未命中本地表的 `get*`/`query*` 只读前缀方法）→ `'silentReadFallback'`（本地静默 reject `{processed:true}`，不发网络）；其余（一切写方法、`generateQrCodeUrl`、未知新方法）→ `'blocked'`（本地硬拒绝）。**任何非 `passthrough` 方法都不会调用 `baseServices` 原方法**，因此绝不透传 axios 到后端。
- 验收信号：
  - `npx vitest run src/offline/adapter/__tests__/routeTable.test.ts` 全过；`npx vue-tsc --noEmit` 通过。
  - 单测：用 `vi.hoisted` mock `window`/`localStorage`（参照 `src/stores/__tests__/overview.test.ts`）后 `import services from '@/lib/services'`，遍历 `Object.keys(services)` 断言分类器返回值合法且除 `setLocale` 外没有任何方法落入 `'passthrough'`；断言方案 §6.4 全部读方法（含 `getScheduledTransactionsInMonth`）均在 `'local'`；`modifyAccount`/`createAccount`/`deleteAccount`/`updateProfile`/`addTransactionBatch`/`modifyTransactionBatch`/`deleteTransactionBatch`/`updateTransactionCategory`/`addTransactionTag`/`createTransactionTemplate` 等全部写方法为 `'blocked'`；`getLatestExchangeRates` 为 `'silentReadFallback'`。`rejectLocal` 非 silent 形状含 `response.data.success===false` 与 `errorMessage`，silent 形状 `processed===true`；`runLocalCall` 包装普通 `throw new Error('x')` 不抛裸 Error。

#### A25 · `adapter/` 本地读路由
- 规模：M
- 实现文件（1）：
  - `src/offline/adapter/readRoutes.ts`（新增）
- 测试文件：`src/offline/adapter/__tests__/readRoutes.test.ts`
- 前置依赖：A10, A11, A12, A14
- 可并行：A01、A04、A06–A09、A13、A15–A24、A26、B01–B04、C01–C16、P02–P06、U02、U04、U05、Z01
- 内容要点：
  - 导出 `createReadRoutes(deps: {getDriver: () => Promise<SqliteDriver>, resolvePictures: (mainLocalOrServerId: string) => Promise<TransactionPictureInfoBasicResponse[] | undefined>}): Record<string, (...args: any[]) => Promise<unknown>>`：所有方法返回 **业务 `result` 值本身**（由 `A27` 统一包 `okResponse`）。每个方法首行 `const driver = await deps.getDriver()`（生产传 `getDbReady` 确保未就绪时等待而非读空库）。
  - 路由映射（入参为上游 `services` 收到的 camelCase 原始参数）。**返回 `result` 形状必须逐一核对 `src/lib/services.ts` 该方法声明的 `ApiResponse<T>` 中 `T` 的实际类型**（不要一律包 `{items}` 也不要一律返回裸数组）：
    - `getAllAccounts(params?: {visibleOnly?: boolean})` → `A11 listAccountVOs`（已确认 `services.ts:543` 泛型 `T` 是 `AccountInfoResponse[]` 数组）；`getAccount(params: {id: string})` → `getAccountVOById`（找不到抛 Error）。
    - `getAllTransactionCategories()` → `A11 listCategoryVOMap`（`services.ts:822` 泛型为 `Record<number, ...>` 分组 map）；`getAllTransactionTags` / `getAllTransactionTagGroups` → `A11` 对应函数（先读 `services.ts:575/599` 泛型确认是数组还是 `{items}` 并按其返回）。
    - `getAllTransactionTemplates(params)` / `getTransactionTemplate({id})` → `A12` 对应函数（对齐 `services.ts` 泛型；`getTransactionTemplate` 找不到 reject）。
    - `getTransactions(req)` → `A10 queryTransactionsPage`；`getAllTransactionsByMonth(req)` → `A10 queryTransactionsByMonth`（`{items, totalCount}` 无 `nextTimeSequenceId`）；`getTransaction({id, withPictures})` → `A10 getTransactionVODetail`（`withPictures === false` 时省略 `pictures`；找不到 reject）。
    - `getTransactionAmounts(params, excludeAccountIds, excludeCategoryIds, tagFilter)` → 按 **4 个位置参数**接收转调 `A14 aggregateTransactionAmounts`（undefined 参数归一为 `[]`/`''`）；`getUnreconciledTransactionCounts(req)` → `A14 aggregateUnreconciledCounts`；`getTransactionDailyAmounts(req)` → `A14 aggregateTransactionDailyAmounts`。
    - `getProfile()` → `A11 getProfileVO(driver)`；`getAllUserCustomIcons()` → `A11 getCustomIconsVO()`；`getScheduledTransactionsInMonth()` → 返回 `[]`（对齐 `services.ts` 泛型 `result` 为数组）。
- 验收信号：
  - `npx vitest run src/offline/adapter/__tests__/readRoutes.test.ts` 全过；`npx vue-tsc --noEmit` 通过。
  - 单测：① **编译期类型对齐检查**：在测试文件写一组类型断言（例如定义 `type Expect<A, B extends A> = B` 或用显式变量标注把各路由 Promise 返回值赋给 `services.ts` 对应方法 `Awaited<ReturnType<typeof services.getXxx>>['data']['result']` 兼容类型——若遇 `any` 签名则逐项写精确 interface 对照断言并在注释注明行号），确保 `vue-tsc` 机器校验返回结构与上游一致；② 运行期断言：`getTransactionAmounts` 传 4 个位置参数正确解包；`getAllAccounts` result 为数组且余额是本地 Σ；`getAllTransactionCategories` result 为分组 map；`getTransactions` 返回 `{items, nextTimeSequenceId}`；`getAllUserCustomIcons` 返回含空 `items` 对象；`getScheduledTransactionsInMonth` resolve 为 `[]`；`getDbReady` 延迟 50ms resolve 时并发调用 10 个读方法都等库就绪后返回正确数据，无“no such table”错误。

#### A26 · `adapter/` 本地写路由与图片草稿池
- 规模：M
- 实现文件（3）：
  - `src/offline/adapter/draftPicturePool.ts`（新增）
  - `src/offline/adapter/writeRoutes.ts`（新增）
  - `src/offline/adapter/pictureWriteRoutes.ts`（新增）
- 测试文件：`src/offline/adapter/__tests__/writeRoutes.test.ts`
- 前置依赖：A04, A06, A07, A08, A10
- 可并行：A01、A09、A11–A25、B01–B04、C01–C16、P02–P06、U02、U04、U05、Z01
- 内容要点：
  - `draftPicturePool.ts`：管理上游“先上传图片再保存交易”流程中的本地暂存映射（§1.4 第 5 点）。持久化到 `platform.keyValueStore`（key `'ebk_offline_draft_pic_pool_v1'`）存 `Record<string, OfflinePictureLocalItem>`（键为本地 token `draftpic:<sha256前24>`，与 `A07` `picLocalId` 规则一致）。导出 `createDraftPicturePool(platform, {getDriver})`：
    - `addDraftPicture(input: {pictureFile: Blob | File | Uint8Array, clientSessionId?: string}): Promise<{pictureId: string, originalUrl: string}>`：读字节（`Uint8Array` 直接用，否则 `new Uint8Array(await pictureFile.arrayBuffer())`），`ext` 从 `pictureFile.name`（若有）取小写扩展名（无 name 默认 `jpg`）→ 调 `A07 saveLocalPictureDraft` 落私有目录 → `token = 'draftpic:' + item.sha256.slice(0,24)` → 写池 map 持久化 → 返回 `{pictureId: token, originalUrl: platform.fileStore.toWebviewUri(item.localPath)}`。**全程不调后端上传接口**。
    - `resolveTokensToItems(driver, tokens: string[]): Promise<OfflinePictureLocalItem[]>`：按 `tokens` 顺序解析每个 token：先查池 map；查不到时在**所有非 acked 的 `outbox` 行 `offline_pictures_json`** 中查找 `'draftpic:' + item.sha256.slice(0,24) === token` 的项兜底（支持草稿重开后 VO `pictures` 里的 `pictureId` 回传）；任何 token 无法解析**抛明确错误拒绝保存**（防静默丢图）；按输入顺序去重返回 `OfflinePictureLocalItem[]`。
    - `removeTokenKeepFile(token)`（从池删映射并持久化，**保留本地文件**——`addTransaction` 成功后调用，图片仍由 `offline_pictures_json` 引用预览）；`removeUnusedDraftPicture(driver, token)`（校验不被任何 `outbox.offline_pictures_json` 引用才删本地文件并从池删映射；仍被引用只从池删映射不删文件；返回 `true`）；`cleanupUnusedPoolItems(driver)`（可选清理超 24h 未被 outbox 引用的池项与孤儿本地文件）。
  - `writeRoutes.ts`（返回纯 `result` 由 `route.ts` 包装；工厂 `createWriteRoutes(deps: {getDriver, pool: ReturnType<typeof createDraftPicturePool>, platform: Platform, resolvePictures})`）：
    - `addTransaction(req: TransactionCreateRequest)`：`items = await pool.resolveTokensToItems(driver, req.pictureIds ?? [])` → 构造 `payload = {...req, clientSessionId: req.clientSessionId || crypto.randomUUID(), pictureIds: []}` → 调 `A06 createLocalTransaction(driver, {payload, offlinePictures: items})` 得 `{localId}` → 对每个 token 调 `pool.removeTokenKeepFile(token)`（只删池映射不删文件）→ 调 `A10 getTransactionVODetail(driver, localId)`（带上图片 resolver 生成第一层本地 URI）返回完整本地临时行 `TransactionInfoResponse`（负数 `id`、`editable: true`）。`createLocalTransaction` 抛错时**保留池映射与文件**原样向上抛。
    - `modifyTransaction(req: TransactionModifyRequest)`：解析 `items = await pool.resolveTokensToItems(driver, req.pictureIds ?? [])` → 调 `A08 modifyLocalDraft(driver, req, items)`（事务内复核 `pending && pushed_once=0`，不通过抛 `DRAFT_NOT_EDITABLE` 错误由 `route.ts` 包装成带明确 message 的本地 reject，绝不直连后端）→ 返回更新后的 `getTransactionVODetail(driver, req.id)`；提交后异步对旧图片中不再被引用的项清理本地文件（try/catch 不影响主结果）。
    - `deleteTransaction(req: {id: string})`：调 `A08 deleteLocalDraft(driver, req.id)`（内部复核 `pending && pushed_once=0`）→ 清理不再被引用的本地图片文件 → 返回 **`true`**（boolean，对齐 `ApiResponsePromise<boolean>`）。
  - `pictureWriteRoutes.ts`：`uploadTransactionPicture(req: {pictureFile, clientSessionId?: string})` → 委托 `pool.addDraftPicture` 返回 `{pictureId, originalUrl}`；`removeUnusedTransactionPicture(req: {id: string})` → `req.id` 以 `'draftpic:'` 开头调 `pool.removeUnusedDraftPicture` 返回 `true`；非本地 token → 本地 reject 提示“服务端已上传图片的删除请到网页版操作”，**绝不调后端接口**。
- 验收信号：
  - `npx vitest run src/offline/adapter/__tests__/writeRoutes.test.ts` 全过；`npx vue-tsc --noEmit` 通过。
  - 单测（内存平台 + `node:sqlite` 库 + 全局 `fetch` spy）：① 完整上游选图链路：`uploadTransactionPicture` 传 PNG `Blob` → 返回 `pictureId` 匹配 `/^draftpic:/`、`originalUrl` 为本地 URI，`fetch` spy **0 次调用** → `addTransaction` 传 `pictureIds: [token1, token2]` → 返回 VO `id` 为负数、`editable=true`、`pictures` 含 2 个本地 URI；查库 `outbox`：`payload.pictureIds` 严格为 `[]`、`offline_pictures_json` 含 2 项顺序与 `pictureIds` 一致（4 个远端字段+`localPath`/`uploaded` 齐全），池映射已删但本地文件仍在；② `modifyTransaction` 传入上一 VO 的 `pictureIds` 保存 → `offline_pictures_json` 原样保留不丢图；去掉其中 1 个 token → 剩 1 项且被移除项本地文件已清；③ `deleteTransaction({id: localId})` 返回 `=== true` 且本地临时行/outbox 行全清；④ `pushed_once=1` 后 `modify`/`delete` 均 reject 且库未变；⑤ 传未知/服务端图片 ID（如 `'12345'`）给 `addTransaction` → reject 且库 0 新增；`removeUnusedTransactionPicture({id: '12345'})` reject 且 0 网络请求，`{id: 本地 draftpic token}` 返回 `true` 并清文件。

#### A27 · `adapter/` `wrapOfflineServices` 统一路由代理
- 规模：M
- 实现文件（1）：
  - `src/offline/adapter/route.ts`（新增）
- 测试文件：`src/offline/adapter/__tests__/route.test.ts`
- 前置依赖：A24, A25, A26
- 可并行：A01、A09、A13、A15–A23、B01–B04、C01–C16、P02–P06、U02、U04、U05、Z01
- 内容要点：
  - `wrapOfflineServices<T extends Record<string, any>>(baseServices: T, overrides?: OfflineRouteOverrides): T`：
    - 若 `!isOfflineMode()` → **原样 `return baseServices`**（引用不变，网页版行为 0 改动）。
    - 离线模式下用 `Proxy` 包装（WeakMap 缓存同一 `baseServices` 的代理实例）：`get(target, prop, receiver)` 中 `typeof prop !== 'string'` 原样 Reflect.get；**`prop === 'then'` 返回 `undefined`**（防 Promise 把代理对象当 thenable 解包）；按 `classifyServiceMethod(prop)` 分派：
      - `'passthrough'` → 原方法绑定 `target` 返回。
      - `'silentReadFallback'` → 返回 `() => rejectLocal('本地模式该只读接口不镜像', {silent: true})`。
      - `'local'` → 返回 `(...args) => runLocalCall(async () => { const h = localHandlers[prop]; if (!h) throw new Error('未实现的本地路由: ' + prop); return await h(...args); })`（位置参数原样展开，`getTransactionAmounts` 4 个参数自然透传）。
      - `'blocked'` → 返回 `() => rejectLocal(<明确中文提示>, {code: 'OFFLINE_WRITE_UNSUPPORTED'})`：按方法类型给文案（批量交易写“本地模式不支持批量修改/删除，请到网页版操作”；账户/分类/标签/标签组/模板/资料写“本地模式不支持修改账户/基础资料/模板，请到网页版操作”；其余“本地离线模式不支持此操作”）。**绝不调用 `target[prop]`**。
  - 默认 handler 组装与依赖隔离：`OfflineRouteOverrides` 含可选 `getDriver`、`readHandlers`、`writeHandlers`（单测注入 fake handlers 用）。生产不传 overrides 时：默认 `getDriver` 调 `db/database.ts` 的 `getDbReady()`；默认本地 handler 在**首次调用时惰性组装**——`readRoutes` 需要的 `resolvePictures` 与 `writeRoutes` 需要的 `platform`/`pool` 通过函数内部 `await import('../runtime')` 获取（如 `const rt = await import('../runtime'); const deps = await rt.getOfflineAdapterDeps();`），**严禁顶层静态 import `../runtime` 或 `@/lib/services` 或 `platform/capacitor`**（保证普通网页构建死代码消除时不会把 Capacitor 原生桥拉进包，也避免循环依赖）。为让单测不依赖 `runtime.ts` 已存在也能编译/运行，默认惰性工厂单独定义在一个不会被单测触发的分支——注意 TS 静态编译仍需 `../runtime` 模块存在才能过 `vue-tsc`：因此 `U01`（`runtime.ts`）完成后 `A27` 联调编译才完整；
  - 若 `A27` 想在 `U01` 前并行开发并通过 `vue-tsc`，约定在 `route.ts` 用 `import('../runtime')` 指向的模块路径固定为 `'../runtime'`（`src/offline/runtime.ts`），而 `A27` 的 `Deps` 只写 `A24, A25, A26`，**`A27` 与 `U01` 不可并行**（`U01` 必须依赖 `A27`? 反过来：`runtime.ts` 不 import `route.ts`，`route.ts` 惰性 import `runtime.ts` → `U01` 不依赖 `A27` 的编译产物，`A27` 依赖 `U01` 的 `runtime.ts` 提供 `getOfflineAdapterDeps()` 导出签名！为避免循环依赖与编译阻塞，把“默认图片 resolver 与 platform 获取器”通过一个轻量**运行时依赖注册表**模块解耦：`A24` 的 `response.ts` 或 `runtime.ts`？最简单：`route.ts` 通过 `overrides` 在 `U03 services.ts` 调用处不传 deps，而默认 deps 由 `A04 platform/ports.ts` 定义接口 + `db/database.ts` 的 `getDbReady` 已够 `readRoutes` 大部分用；
  - 图片 resolver 默认可以直接由 `A07 createPictureResolver` + `A13 createServerPictureUrlFetcher` 组合在 `route.ts` 内静态构造（这两个文件都在 `src/offline/` 纯 TS 内，只依赖 `Platform` 接口不 import Capacitor！），platform 实例从 `db/database.ts` 同级注册获取：`A03 database.ts` 只注册了 driver —— 让 `A03` 不管 platform，改由 **`route.ts` 内部维护 `setOfflineAdapterPlatform(platform)` 注册函数**（默认导出 `setOfflinePlatformForRoutes(platform)` 与内部变量，`U01 runtime.ts` 初始化 Capacitor 后调用它注册 platform），这样 `route.ts` 完全静态自包含（只 import `A24`/`A25`/`A26`/`A07`/`A13`/`A03`/`A01`，**完全不 import `runtime.ts`**，与 `U01` 彻底解耦无编译依赖！）。采用这个方案：`route.ts` 导出 `setOfflineRoutePlatform(platform: Platform)`，`U01 runtime.ts` 初始化时调用一次；未调用前本地读无图路由照常工作，涉及图片/选图的写路由在未设置 platform 时抛清晰“离线平台尚未初始化”错误（测试时单测调 `setOfflineRoutePlatform(memoryPlatform)` 即可测真实 handler！）。`U01` 依赖 `A27` 的 `setOfflineRoutePlatform` 签名即可（单向 `U01 → A27`，无环！）。
- 验收信号：
  - `npx vitest run src/offline/adapter/__tests__/route.test.ts` 全过；`npx vue-tsc --noEmit` 通过。
  - 单测：`baseServices` mock 每个方法均为 `vi.fn()`：① `globalThis.__EBK_OFFLINE__ = false` 时 `wrapOfflineServices(baseServices) === baseServices`；② `= true` 时用真实 `readHandlers`/`writeHandlers` 注入内存驱动与 `memoryPlatform`（调 `setOfflineRoutePlatform`）验证：`getAllUserCustomIcons()` 返回 `{data:{success:true}}` 且 `baseServices` 对应 spy 0 次调用；`getTransactionAmounts` 4 位置参数透传正确；③ `modifyAccount`/`updateProfile`/`deleteTransactionBatch`/未知新方法 `futureNewApi` 全部 reject 且所有 `baseServices` spy 总计 **0 次调用**；④ `readHandlers` 内抛带 `202003` errorCode 的对象 → 代理返回本地 reject，`location.reload` spy 0 次；⑤ `Promise.resolve(proxy)` 不会卡死（`then` 为 undefined）；⑥ `route.ts` 源码文本不含 `runtime` 静态 import 与 `services` import；⑦ 图片链路：`uploadTransactionPicture` 通过代理上传内存 Blob 后 `addTransaction` 返回负数 `id` 且全程 `baseServices` spy 0 调用。

### Track C：Mac 常驻/定时同步端 `sync-daemon/`（方案 §17 任务 10–11 与任务 6/8 的 daemon 侧）

> Go 目录纪律：
> - `go.mod` / `go.sum` 已在 `P01` 就绪（含 `mattn/go-sqlite3`、`gopkg.in/yaml.v3`、`skip2/go-qrcode`）。后续任务**一律不得新增第三方 Go 依赖或改根 `go.mod`**（SigV4 自实现零 SDK；若构建报缺依赖先停下检查 `go.mod`，不要往根目录写 Go 文件）。所有代码位于 `sync-daemon/` 内，在 `cd sync-daemon` 下执行 `go build ./... && go test ./...`。
> - **跨任务仓储扩展纪律**：`state` 包各文件只由各自任务写；后续业务包（`replay`/`changes`/`daemon`）需要特殊 SQL 查询时，在自己文件里通过 `store.WithTx` / `store.DB()` 写 SQL 或调用已有导出方法，**绝不回头修改 `C01`/`C02`/`C04` 已完成的 `state/*.go` 文件**。`Store` 在 `C01` 提供 `DB() *sql.DB` 与 `WithTx(ctx context.Context, fn func(*sql.Tx) error) error`（互斥串行 + 事务回滚保护）。
> - `internal/s3`（`P02`）的相对 key 构造函数（`OutboxKey`/`AckKey`/`ChangesKey`/`ManifestKey`/`DeviceStateKey`/`BootstrapKey`/`StagingPictureKey` 等）全部返回**相对 key**（不含 `rootPrefix`），传给 `s3.Client` 时直接传相对 key（`Client` 内部拼根前缀）；`Keys` 辅助对象或包级函数在 P02 统一导出（下面任务里以 `s3.Keys` 实例方法或包级函数择一实现并保持全项目一致，验收测试验证相对 key 无重复前缀）。
> - 打标映射键统一用 `snapshot.RowKey(table, recordID)`（`table + "\x00" + recordID`），`RowTag` 结构 `{Origin string ("replay"|"hold"), ReplayRef string}` 定义在 `C05` 的 `internal/protocol/types.go` 中（Go 避免 `changes` 反向依赖 `replay`）。

#### C01 · `state.db` 连接、WAL 参数、6 表 DDL 迁移与事务执行器
- 规模：M
- 实现文件（2）：
  - `sync-daemon/internal/state/db.go`（新增）
  - `sync-daemon/internal/state/schema.go`（新增）
- 测试文件：`sync-daemon/internal/state/db_test.go`
- 前置依赖：P01
- 可并行：A01–A27、B01–B05、C03、C05、C06、P02–P06、U01–U07、Z01
- 内容要点：
  - `schema.go`：6 张 daemon 自有表精确 DDL（字段严格按方案 §9.1）：
    1. `replay_ledger`：`device_id TEXT NOT NULL`、`seq INTEGER NOT NULL`、`local_id TEXT`、`related_local_id TEXT`、`status TEXT NOT NULL`（`'success'|'failed'`）、`code TEXT`、`error_code INTEGER`、`error_message TEXT`、`payload_hash TEXT`、`server_id TEXT`、`related_server_id TEXT`、`row_ids_json TEXT NOT NULL DEFAULT '{}'`、`ack_body TEXT NOT NULL`、`uploaded_picture_ids TEXT NOT NULL DEFAULT '[]'`、`replayed_at INTEGER NOT NULL`、`confirmed INTEGER NOT NULL DEFAULT 0`，`PRIMARY KEY (device_id, seq)`；建普通索引 `(status, confirmed)` 与 `(server_id)`（非唯一普通索引，方便指令 A 查重）。
    2. `in_flight`：`device_id TEXT NOT NULL`、`seq INTEGER NOT NULL`、`local_id TEXT`、`related_local_id TEXT`、`stage TEXT NOT NULL`（`'picture_upload'|'transaction'`）、`state TEXT NOT NULL`（`'posting'|'unknown'`）、`staging_key TEXT`、`client_session_id TEXT`、`req_time_sec INTEGER`、`known_server_id TEXT`、`submitted_at INTEGER NOT NULL`、`payload_json TEXT NOT NULL`、`payload_hash TEXT`、`candidate_json TEXT`、`last_error TEXT`、`created_at INTEGER NOT NULL`、`updated_at INTEGER NOT NULL`，`PRIMARY KEY (device_id, seq)`。
    3. `snapshot_row_hash`：`table_name TEXT NOT NULL`、`record_id TEXT NOT NULL`、`row_hash TEXT NOT NULL`，`PRIMARY KEY (table_name, record_id)`。
    4. `pending_batch`：`id INTEGER PRIMARY KEY CHECK (id = 1)`、`batch_seq INTEGER NOT NULL`、`object_key TEXT NOT NULL`、`envelope_bytes BLOB NOT NULL`、`hash_delta_json TEXT NOT NULL`、`created_at INTEGER NOT NULL`（单行发件箱表）。
    5. `daemon_meta`：`key TEXT PRIMARY KEY`、`value TEXT NOT NULL`。
    6. `uploaded_picture_map`：`staging_key TEXT PRIMARY KEY`、`server_picture_id TEXT NOT NULL`、`sha256 TEXT NOT NULL`、`client_session_id TEXT`、`uploaded_at INTEGER NOT NULL`；普通索引 `(server_picture_id)`。
  - `db.go`：`type Store struct{ db *sql.DB; mu sync.Mutex }`；`Open(dbPath string) (*Store, error)`：`sql.Open("sqlite3", "file:"+dbPath+"?_journal_mode=WAL&_busy_timeout=5000&_foreign_keys=on&_synchronous=NORMAL")`（**只对 daemon 自有 `state.db` 开 WAL**，绝不用于生产库）、`db.SetMaxOpenConns(1)`（消除进程内写竞争）、`PingContext` 检查、执行迁移器（按 `PRAGMA user_version` 在事务内依次执行 `SchemaMigrations` DDL 并更新 `user_version`）；`Close() error`；`DB() *sql.DB`（只读查询用）；`WithTx(ctx, fn func(*sql.Tx) error) error`：先获取 `s.mu` 互斥锁 → `BeginTx(ctx, nil)`（可执行 `BEGIN IMMEDIATE` 防写锁升级死锁）→ 执行 `fn`（panic 时 rollback 后 re-panic）→ 出错 rollback 返回错误，成功 commit。注意 `WithTx` 内不可再调另一个 `WithTx`（防死锁；提供内部说明）。
- 验收信号：
  - `cd sync-daemon && go test ./internal/state -run TestDB -v` 全过；`go test -race ./internal/state -run TestDB` 通过。
  - 单测：用 `t.TempDir()` 临时路径 `Open` → 连续 `Close` 再 `Open` 幂等；`PRAGMA journal_mode` 返回 `wal`、`PRAGMA foreign_keys` 为 1；6 张表都存在且 `PRAGMA table_info` 核对每张表关键列齐全（`replay_ledger` 有 `uploaded_picture_ids`/`confirmed`/`row_ids_json`/`ack_body`，`in_flight` 有 `stage`/`state`/`known_server_id`/`payload_json`）；`pending_batch` 插入 `id=2` 被 CHECK 约束拒绝；20 个并发 `WithTx` 写入不丢数据；`fn` 返回错误时事务回滚无部分写入；`pending_batch` 未提交数据在另一个 `Store` 连接看不可见。

#### C02 · `replay_ledger` 与 `in_flight` 仓储、原子认领与两表互斥
- 规模：M
- 实现文件（2）：
  - `sync-daemon/internal/state/ledger.go`（新增）
  - `sync-daemon/internal/state/inflight.go`（新增）
- 测试文件：`sync-daemon/internal/state/ledger_test.go`
- 前置依赖：C01
- 可并行：A01–A27、B01–B05、C03–C06、C10–C13、C15、P02–P06、U01–U07、Z01
- 内容要点：
  - `ledger.go`：`type LedgerEntry struct`（字段与 `replay_ledger` 各列一一对应，`Confirmed bool`，时间 `int64`）；方法：`GetLedger(ctx, deviceID string, seq int64) (*LedgerEntry, error)`（不存在返回 `(nil, nil)`）、`GetLedgerBatch(ctx, deviceID string, seqs []int64) (map[int64]*LedgerEntry, error)`（批量预过滤用）、`HasLedgerByServerID(ctx, serverID string) (bool, error)`（人工指令 A 查重防一账多绑）、`InsertLedgerIgnoreTx(ctx, tx *sql.Tx, e LedgerEntry) (inserted bool, err error)`（`INSERT INTO replay_ledger ... ON CONFLICT(device_id, seq) DO NOTHING`——**绝不覆盖已有账本结论**，供互斥迁移同事务使用）、`ListUnconfirmedLedgers(ctx) ([]LedgerEntry, error)`（`confirmed=0` 全部，按 `(device_id, seq)` 排序）、`ListUnconfirmedLedgerSeqsByDevice(ctx, deviceID string) ([]int64, error)`、`MarkLedgerConfirmed(ctx, deviceID string, seqs []int64, statusFilter?) error`（提供基础按设备批量置 `confirmed=1` 方法供常规使用，特殊组合由业务方 `WithTx` 自行写 SQL）、`MaxLedgerSeq(ctx, deviceID string) (int64, error)`（该设备账本 `MAX(seq)`，无行返回 0——含 success 与 failed，保证 seq 永不复用）。
  - `inflight.go`：`type InFlight struct`（对应 `in_flight` 全部列）；方法：
    - `ClaimInFlight(ctx, f InFlight) (claimed bool, err error)`：原子 `INSERT INTO in_flight (...) VALUES (...) ON CONFLICT(device_id, seq) DO NOTHING`，以影响行数 `RowsAffected()==1` 返回 `true`（**两表互斥的第一步由调用方先用 `GetLedger` 查账本，但为保证原子不竞态：`ClaimInFlight` 内部用 `WithTx` 同时检查 `replay_ledger` 无该 `(device_id, seq)` 才插入 `in_flight`**——同一事务内“查账本不存在 + 插入 in_flight”，彻底防两表同时存在！写进要点重点强调）。
    - `GetInFlight(ctx, deviceID string, seq int64) (*InFlight, error)`、`InFlightExists(ctx, deviceID string, seq int64) (bool, error)`、`ListInFlight(ctx, filter{Stage, State string}) ([]InFlight, error)`（空过滤返回全部）。
    - `UpdateKnownServerID(ctx, deviceID string, seq int64, serverID string) error`（拿到 HTTP 200 立即落盘）。
    - `MarkInFlightUnknown(ctx, deviceID string, seq int64, errMsg string, candidateJSON *string) error`（更新 `state='unknown'`、`last_error`、`updated_at`，传 candidateJSON 时更新候选）。
    - `UpdateInFlightCandidates(ctx, deviceID string, seq int64, candidateJSON string) error`（只更新 `candidate_json` 与 `updated_at` 供每轮只读查证刷新，保留旧候选当查询失败时不调本方法）。
    - `DeleteInFlightTx(tx *sql.Tx, deviceID string, seq int64) error` 与 `DeleteInFlight(ctx, deviceID string, seq int64) error`。
    - **确定结果互斥迁移**：`CommitDeterminedLedger(ctx, e LedgerEntry) (inserted bool, err error)` 单 `WithTx` 内：先 `InsertLedgerIgnoreTx` 写 `replay_ledger` → 无论是否新插入都 `DELETE FROM in_flight WHERE device_id=? AND seq=?` → 提交。保证账本与 `in_flight` **绝不同存**；账本已存在时保留原 `ack_body`/结论不被覆盖。
    - **每轮防御自检**：`ReconcileLedgerMutex(ctx) (deletedInFlight int64, err error)`：`DELETE FROM in_flight WHERE EXISTS (SELECT 1 FROM replay_ledger WHERE replay_ledger.device_id = in_flight.device_id AND replay_ledger.seq = in_flight.seq)`（**账本优先**，保留账本删 `in_flight`）并返回清理条数。
- 验收信号：
  - `cd sync-daemon && go test -race ./internal/state -run TestLedger -v` 全过（必须带 `-race`）。
  - 单测：① 10 个 goroutine 同时对同一 `(dev, seq)` 调 `ClaimInFlight` → **恰好 1 个返回 `true`**，其余 9 个 `false`，`in_flight` 仅 1 行；② 先写账本再 `ClaimInFlight` → 返回 `false` 且 `in_flight` 仍 0 行（两表不会双存）；③ 预置 `in_flight` 后 `CommitDeterminedLedger` → 同一查询时刻账本有 1 行且 `in_flight` 0 行；对同 key 改不同 `ack_body` 再调 `CommitDeterminedLedger` → 原账本 `ack_body` **未被覆盖**；④ 人为用原生 SQL 强行插入一条已存在账本的 `in_flight` 行模拟异常双残留 → `ReconcileLedgerMutex` 后账本保留、`in_flight` 残留被删且返回删除数 1；⑤ `MarkInFlightUnknown` 更新 state 与错误信息，`UpdateKnownServerID` 只改 `known_server_id`；⑥ `MaxLedgerSeq` 对 success seq=3 和 failed seq=9 返回 9。

#### C03 · `internal/config` 配置加载、权限与边界校验、Keychain/文件凭据与日志脱敏
- 规模：M
- 实现文件（2）：
  - `sync-daemon/internal/config/config.go`（新增）
  - `sync-daemon/internal/config/credentials.go`（新增）
- 测试文件：`sync-daemon/internal/config/config_test.go`
- 前置依赖：P01
- 可并行：A01–A27、B01–B05、C01、C02、C04–C13、C15、P02–P06、U01–U07、Z01
- 内容要点：
  - `config.go`：`Config` YAML 字段（`gopkg.in/yaml.v3` tag）：`rootPrefix`（默认 `ebk-sync/v1`）、`endpoint`（S3 endpoint 如 `https://s3.cn-south-1.qiniucs.com`）、`region`（如 `cn-south-1`）、`bucket`（桶 S3 空间名）、`usePathStyle`（默认 true）、`accessKeySource`（`{type: "keychain"|"env"|"envfile", service?: string, account?: string, name?: string, path?: string}`，同样 `secretKeySource`、`apiTokenSource`——支持三处来源：macOS Keychain（`security` CLI）、环境变量名、chmod 600 env 文件键名，**配置文件本身可不写明文密钥**；也兼容直接写 `accessKey`/`secretKey`/`apiToken` 字段但发现明文时打 warn 提醒改用凭据引用）、`ezapiBaseURL`（默认 `http://127.0.0.1:8081`）、`prodDBPath`（生产库只读路径）、`stateDir`（`state.db`、`state.db.lock`、`inbox/` 所在目录，必填或默认 `~/.local/share/ebk-sync`，支持 `~` 展开）、`statusListen`（默认 `127.0.0.1:18765`，空字符串表示不自动开 HTTP 状态页）、`cronIntervalSec`（整数秒，**< 300 直接报错拒绝加载**，方案 §8.5 硬约束）、`httpTimeoutSec`（默认 60）、`mobileMacBaseURL`（可选，仅用于写入配置二维码供手机在线拉历史图 `originalUrl` 用——例如 Tailscale HTTPS 地址，**仅本地配置使用，绝不写进任何 git 文件或日志**）。`Load(path string) (*Config, ResolvedSecrets, error)`：读 YAML → `Validate()` → 解析凭据 → 检查若凭据来自 `envfile` 则 `os.Stat` 权限检查非 `0600` 打 stderr 告警（不硬退，打印提醒 chmod 600）。
  - 校验规则：`endpoint` 必须以 `https://` 开头（允许 `http://127.0.0.1:` 或 `http://localhost:` 仅用于本地 fake-s3 测试）、非空 `region`/`bucket`、`ezapiBaseURL` 必须是 `http://127.0.0.1:` 或 `http://localhost:`（防配置写错把回放打到远端陌生主机）、`statusListen` 若非空 host 部分必须解析为回环 IP（拒绝 `0.0.0.0` / 内网网卡 IP）、`cronIntervalSec >= 300`、`prodDBPath` 非空。提供 `ExpandHome(path string) string`。
  - `credentials.go`：`readEnvFile(path, key)` 解析 `KEY=VALUE`（忽略空行与 `#` 注释，支持可选 `export ` 前缀、去首尾单双引号、值内不展开 shell 变量防注入）；`readKeychain(service, account string) (string, error)` 执行 `/usr/bin/security find-generic-password -s <service> [-a <account>] -w`（`exec.CommandContext` 超时 5s，**stdout 去尾部换行**；失败不打印 stderr 中可能回显的内容只返回通用错误）；命令执行器抽成可注入函数变量便于单测 mock 不真调系统 security；`Redact(text string, secrets ...string) string` 把所有非空 secret 子串替换为 `"***"`（供 `main.go` 日志与错误输出统一包裹脱敏）。测试与单测中用 `t.Setenv("EBK_CONFIG_TEST_KEY", "test-ak-123")` 验证 env 来源。
- 验收信号：
  - `cd sync-daemon && go test ./internal/config -v` 全过。
  - 单测（全部用 `t.TempDir()` 临时文件与 `example-bucket` 假值）：正常从 `envfile`（写 `KEY=value` 含 `#` 注释与引号值）与 `env` 环境变量解析成功；`cronIntervalSec: 60` → `Load` 报错；`statusListen: "0.0.0.0:18765"` → 报错；`ezapiBaseURL: "http://192.168.1.5:8081"`（非回环）→ 报错；`endpoint: "http://evil.example.com"` → 报错而 `http://127.0.0.1:9000` 通过；mock 命令执行器验证 `readKeychain` 调用参数是 `find-generic-password -s ... -w` 且不打印密钥；`Redact` 把包含 accessKey/secretKey/apiToken 的多行错误消息全部替换为 `***`；env 文件权限为 `0644` 时 `Load` 仍能成功但输出包含权限提醒的告警（用 hook 捕获 stderr 断言）。

#### C04 · 指纹、`pending_batch` 发件箱、`daemon_meta` 与 `uploaded_picture_map` 仓储
- 规模：M
- 实现文件（3）：
  - `sync-daemon/internal/state/batch.go`（新增）
  - `sync-daemon/internal/state/meta.go`（新增）
  - `sync-daemon/internal/state/pictureMap.go`（新增）
- 测试文件：`sync-daemon/internal/state/batch_test.go`
- 前置依赖：C01
- 可并行：A01–A27、B01–B05、C02、C03、C05、C06、C13、C15、P02–P06、U01–U07、Z01
- 内容要点：
  - `batch.go`：
    - `type HashDelta struct { Table string; RecordID string; Hash string }`（`Hash == ""` 表示删除该指纹，否则 upsert 该 hash）。
    - `LoadAllRowHashes(ctx) (map[string]string, error)`：返回以 `table + "\x00" + record_id` 为键的 hash map（或提供键函数与 `P04` `snapshot.RowKey` 格式保持一致——直接复用同样 `table + "\x00" + record_id` 拼接，注释写明格式）。
    - `type PendingBatch struct { BatchSeq int64; ObjectKey string; EnvelopeBytes []byte; HashDeltas []HashDelta; CreatedAt int64 }`（`HashDeltas` 由 `hash_delta_json` 序列化/反序列化）。
    - `GetPendingBatch(ctx) (*PendingBatch, error)`：单行表 `id=1` 无记录返回 `(nil, nil)`。
    - `CreatePendingBatchTx(ctx, pb PendingBatch) error`：**单事务（`WithTx`）** 执行：① 检查 `SELECT batch_seq FROM pending_batch WHERE id=1` 若已存在则返回错误 `ErrPendingBatchExists`（**绝不覆盖未清批次**）；② `INSERT INTO pending_batch (id, batch_seq, object_key, envelope_bytes, hash_delta_json, created_at) VALUES (1,...)`；③ 更新 `daemon_meta` 的 `last_issued_batch_seq = pb.batch_seq`（直接 SQL `INSERT ... ON CONFLICT(key) DO UPDATE` 不依赖 `meta.go` 函数以保持文件独立）。
    - `CommitPendingBatchPublishedTx(ctx, expectedBatchSeq int64) (applied bool, err error)`：**单事务**内：读 `pending_batch`：不存在返回 `(false, nil)`；若 `batch_seq != expectedBatchSeq` 返回错误拒绝误提交；否则读取 `hash_delta_json` 解析 deltas 应用至 `snapshot_row_hash`（`Hash==""` 执行 `DELETE`，否则 `INSERT ... ON CONFLICT(table_name, record_id) DO UPDATE SET row_hash=excluded.row_hash`）→ 更新 `daemon_meta` 的 `last_published_batch_seq` 为 `batch_seq` 与 `last_changes_key` 为 `object_key` → `DELETE FROM pending_batch WHERE id=1` → 提交。连续调两次第二次 `applied=false` 且 hash 不变（幂等）。
  - `meta.go`：`GetMeta(ctx, key string) (string, bool, error)`、`SetMeta(ctx, key, value string) error`、`GetMetaInt(ctx, key) (int64, error)`（无记录/空返 0）、`SetMetaInt(ctx, key, val int64) error`、`GetBatchCursors(ctx) (issued, published int64, lastChangesKey string, err error)`（一次查三个 key：`last_issued_batch_seq`/`last_published_batch_seq`/`last_changes_key`）、`IsStateDBRestoredFromBackup(ctx) (bool, error)`（读 `state_db_restored_from_backup` 是否为 `"true"`）、`SetStateDBRestoredFromBackup(ctx, v bool) error`。
  - `pictureMap.go`：`type UploadedPicture struct { StagingKey, ServerPictureID, SHA256, ClientSessionID string; UploadedAt int64 }`；`GetUploadedPictureByStagingKey(ctx, stagingKey string) (*UploadedPicture, error)`（无返 nil,nil）；`PutUploadedPicture(ctx, u UploadedPicture) (already bool, err error)`（`WithTx` 内先查同 `staging_key`：已存在且 `server_picture_id` 相同 → 返回 `(true, nil)` 幂等；已存在但 `server_picture_id` 不同 → 返回冲突错误拒绝静默覆盖；不存在插入）；`GetStagingKeyByServerPictureID(ctx, pictureID string) (string, bool, error)`（按索引反查暂存 key，用于 `ignoredSeqs` 或入账后清理七牛 `staging_pictures` 对象）；`ListUploadedPictures(ctx) ([]UploadedPicture, error)`。
- 验收信号：
  - `cd sync-daemon && go test -race ./internal/state -run 'TestBatch|TestMeta|TestPictureMap' -v` 全过。
  - 单测：① `CreatePendingBatchTx` 写入批次 `batch_seq=5` 后立即可查到 `pending_batch` 且 `GetBatchCursors` 返回 `issued=5` 而 `published` 仍为旧值、`snapshot_row_hash` 尚未变；紧接着第二次 `CreatePendingBatchTx` 报错且原批次字节未变；② `CommitPendingBatchPublishedTx` 对 `batchSeq` 不符报错；对相符批次提交后 `snapshot_row_hash` 正确 upsert 与删除（`Hash==""` 行被删）、`last_published_batch_seq` 与 `last_changes_key` 更新、`pending_batch` 变空，重调第二次 `applied=false` 无副作用；③ `PutUploadedPicture` 第一次插入、同值第二次幂等 `(true, nil)`、不同 `server_picture_id` 第二次返回冲突错误且原映射不变；`GetStagingKeyByServerPictureID` 反查正确。

#### C05 · 跨包共享 JSON 信封与常量结构体（`internal/protocol`）
- 规模：S
- 实现文件（1）：
  - `sync-daemon/internal/protocol/types.go`（新增）
- 测试文件：`sync-daemon/internal/protocol/types_test.go`
- 前置依赖：P01
- 可并行：A01–A27、B01–B05、C01–C04、C06、P02–P06、U01–U07、Z01
- 内容要点：
  - 定义 Go struct，**所有 JSON tag 严格按 §2.2 外层 camelCase、`data` 内 snake_case**，使用 `json.RawMessage` 或 `any`/`map[string]any` 保持 `data`/`payload`/`RowData` 灵活，整数 `seq`/`batchSeq`/`createdAt` 用 `int64`：
    - 常量：`ProtocolV = 1`、`SchemaVersion = 1`、`DefaultRootPrefix = "ebk-sync/v1"`；错误码字符串常量：`CodeBeforeBalanceModification = "before_balance_modification"`、`CodeServerRejected = "server_rejected"`、`CodePictureUploadRejected = "picture_upload_rejected"`、`CodeConfirmedNotCreated = "confirmed_not_created"`、`CodeAuthError = "auth_error"`；状态/阶段常量（outbox/ledger `success`/`failed`/`posting`/`unknown`/`picture_upload`/`transaction` 等）。
    - 所有含信封版本号的顶层结构体（`OutboxEnvelope`、`AckEnvelope`、`ConfirmEnvelope`、`ChangeEnvelope`、`BootstrapEnvelope`、`Manifest`、`DeviceStateFile`、`DaemonStateFile`）**都统一首字段带 `V int` + json tag `json:"v"`**。结构体：`OfflinePictureRef`（`key, sha256, ext, clientSessionId` 4 字段）、`OutboxEnvelope`（含 `OfflinePictures []OfflinePictureRef` 用 `omitempty`、`Payload map[string]any`）、`AckError`（`code, errorCode, message`）、`AckEnvelope`（含所有 server 字段指针或带 `omitempty`/`json:"...,omitempty"`，**注意 `serverId` 在失败 ack 要按契约为 null 或省略且前端兼容**，`ServerTransaction map[string]any` 等扁平 `RowData` 结构）、`ConfirmEnvelope`（`AckedSeqs []int64`/`IgnoredSeqs []int64` 带 `omitempty`）、`ChangeRow`（`Table, RecordID, Op string`、`Data map[string]any` 带 `omitempty`、`Origin, ReplayRef string` 带 `omitempty`）、`ChangeEnvelope`、`BootstrapEnvelope`（`Tables map[string][]map[string]any`）、`Manifest`、`DeviceStateFile`、`DaemonStateFile`、`RowTag{Origin string `json:"origin"`; ReplayRef string `json:"replayRef"`}`、`InboxCommand`（若放 `status/commands.go` 则此处不重复，**统一放 `protocol/types.go` 让 `daemon` 与 `status` 都引用同一 struct 避免两份字段漂移**——好！`InboxCommand` 放这里，`C14` 与 `C15` 共用，消除 JSON tag 漂移风险）。
- 验收信号：
  - `cd sync-daemon && go test ./internal/protocol -v` 全过。
  - 单测：`json.Marshal` 后用字符串检查断言 `OutboxEnvelope` 输出的 JSON 包含 `"clientSessionId"`、`"relatedLocalId"`、`"payloadHash"`、`"offlinePictures"`，且**不含** `"ClientSessionId"` 或 `"client_session_id"` 外层键；`RowTag` 输出 `"replayRef"`；`ChangeRow` 在 `Op=="delete"` 且 `Data=nil` 时 marshal 结果不含 `"data"` 键；`ConfirmEnvelope` 两空切片时 marshal 结果**不含** `ackedSeqs`/`ignoredSeqs` 键；`OutboxEnvelope`/`ChangeEnvelope`/`Manifest` 等设置 `V:1` 后 marshal 结果均含 `"v":1`；`InboxCommand` marshal/unmarshal 往返字段无损；`Unmarshal` 拒绝 `seq` 为字符串的非法类型输入（验证类型强约束）。

#### C06 · 快照 10 表读取、§12 列探测与 D14 完整行读回
- 规模：M
- 实现文件（2）：
  - `sync-daemon/internal/snapshot/reader.go`（新增）
  - `sync-daemon/internal/snapshot/readback.go`（新增）
- 测试文件：`sync-daemon/internal/snapshot/reader_test.go`
- 前置依赖：P04
- 可并行：A01–A27、B01–B05、C01–C05、C07、C10–C13、C15、P02、P03、P05、P06、U01–U07、Z01
- 内容要点：
  - `reader.go`：
    - `type RowData map[string]any`（类型放本包并在 `tables.go` 不重复定义；若 `P04` `encode.go` 已定义 `RowData` 则直接复用同包类型不重复声明——同 `package snapshot` 内直接用 `P04` 的类型名，保持编译一致）；`type Snapshot map[string]map[string]RowData`（`table -> recordID -> RowData`）。
    - `ReadSnapshotTables(ctx context.Context, db *sql.DB) (Snapshot, error)`：遍历 `tables.go` 10 表 `TableSpec`，显式拼 `SELECT <白名单列或全列> FROM <table>`（`user` **只 SELECT `SelectCols` 白名单列**，绝不 `SELECT *` 读 password 到内存），逐行扫描按 `ColumnSpec.Kind` 编码成 `RowData`（ID 列格式化为十进制字符串；bool 转 bool；int 列 `amount`/`transaction_time`/`created_unix_time`/`updated_unix_time` 用 `int64`（保证 `transaction_time` 和 `amount` 精度），小整数枚举 `type`/`display_order` 也可统一 `int64` JSON marshal 都是数字）；`recordID` = 该行 `PKCol` 对应编码后的十进制字符串（**PK 列 kind 必须是 `id`**）；`user` 表 `recordID` 为 `uid` 字符串；存入 `snap[table][recordID] = rowData`。提供 `ToTablesMap() map[string][]map[string]any`（供 bootstrap `tables` 字段，行顺序按 `recordID` 排序保证确定性）。
    - `ProbeSchema(ctx context.Context, db *sql.DB) (missingCritical []string, unknownNewCols []string, err error)`：对每张表查 `PRAGMA table_info(<表名>)`（表名来自白名单常量安全拼接）得实际列集合 → 对照 `TableSpec.CriticalCols`（关键列如 PK、`uid`、`deleted`、`transaction_time`/`account_id`/`amount` 按各表语义定义）有缺失加入 `missingCritical`（格式 `<table>.<col>`）→ 对照全列集合有未知新列加入 `unknownNewCols`（仅告警不中断）。
  - `readback.go`（D14 统一读回，核心）：
    - 预建索引避免 O(N²)：`type SnapshotIndex struct { mainRowsByID, tagIndexByTxID, notesByTxID, picInfoByTxID ... }` 或先建 `txByID map[string]RowData`、`tagIdxByTx map[string][]RowData`、`notesByTx map[string]RowData`、`picInfoByTx map[string][]RowData`、`allTx []RowData`（7000 行预建一次索引 < 5ms，后续每笔读回 O(1) 查询）。提供 `NewReadbackIndex(snap Snapshot) *ReadbackIndex` 供批量构建 ack 复用同一索引（7000 笔统一读回只建一次索引！）。
    - `BuildAckFields(mainServerID string, idx *ReadbackIndex) (fields struct{ ServerID string; RelatedServerID *string; ServerTransactionTime int64; RelatedServerTransactionTime *int64; ServerTagIndexIDs []string; ServerTransaction RowData; RelatedServerTransaction RowData; ServerTagIndexes []RowData; ServerNotes RowData; ServerPictureInfos []RowData }, rowIDs map[string][]string, err error)`（具体返回 struct 命名用 `AckReadback` 导出类型）：
      - 在 `idx.txByID[mainServerID]` 找主腿（找不到返回错误，上层据此**不写账本不删 `in_flight`** 留待下轮重试）。
      - 按主腿 `related_id`（若为 `"0"` 或空且 DB type 非转账则第二腿 nil，否则查 `idx.txByID[relatedID]` 取第二腿行，有则拿其 `transaction_id` 作 `RelatedServerID`）→ 第二腿 `transaction_time` 作 `RelatedServerTransactionTime`（非转账为 null）。
      - 收集主腿 `tag_index` 列表（`idx.tagIndexByTx[mainID]`，顺带若第二腿有自己的 tag_index 按上游实际归属合并但上游标签通常挂主腿——以上游 `transactions.go` `GetTransactionTagIndexesByTransactionIds` 为准取主腿）→ `serverTagIndexes` 为完整 `RowData` 数组（空时返回空 slice `[]RowData{}` 序列化为 `[]` 而非 `null`），`serverTagIndexIDs` 为各 `tag_index_id` 字符串数组；`serverNotes` = `idx.notesByTx[mainID]`（无则 nil → JSON null）；`serverPictureInfos` = `idx.picInfoByTx[mainID]` 完整 `RowData` 数组（空返回 `[]` 非 null）。
      - **`rowIDs` 四表集合（D19 打标必需，务必写全）**：键为表名常量 `transaction`、`transaction_tag_index`、`transaction_notes`、`transaction_picture_info`：`rowIDs["transaction"]` 包含 **`[mainServerID]` 加上第二腿 `relatedServerID`（若有）**；`rowIDs["transaction_tag_index"]` = 全部 `tag_index_id` 字符串列表；`rowIDs["transaction_notes"]` = 若有 `serverNotes` 则为 `[mainServerID]`（`transaction_notes` PK 是 `transaction_id`！）；`rowIDs["transaction_picture_info"]` = 各 `picture_id` 字符串列表。
  - 在 `reader.go` 提供 `BuildSuccessAckEnvelope(epoch int64, dev string, seq int64, localID string, relatedLocalID *string, rb *AckReadback, nowSec int64) protocol.AckEnvelope`？为避免 `snapshot` 包 import `protocol` 造成层次混乱（`protocol` 不依赖 `snapshot` 其实无环，可以 import！但保持 `snapshot` 纯数据无依赖更干净）→ **返回 `AckReadback` 纯数据 struct，由调用方（`replay`/`changes`）组装 `protocol.AckEnvelope`**，两包无耦合。
- 验收信号：
  - `cd sync-daemon && go test ./internal/snapshot -run 'TestReader|TestProbeSchema|TestReadback' -v` 全过。
  - 单测：① 用 `tables.go` 在临时 SQLite 文件建全 10 表并插入数据（含 `user` 行故意写 `password='secret'`、`salt='s'`、`last_login_unix_time=123`）→ `ReadSnapshotTables` 返回的 `user` 行序列化为 JSON 后**不含 `"password"`、`"salt"`、`"last_login_unix_time"` 字符串**，`transaction` 主键是字符串 map key；② `ProbeSchema`：缺一个 `CriticalCols` 列的表返回非空 `missingCritical`；多加一列 `future_col` 返回非空 `unknownNewCols` 但 `missingCritical` 为空；③ 造主腿 `Y1` + 第二腿 `Y2` + 2 个 `tag_index` + 1 行 `notes` + 2 行 `picture_info` → `BuildAckFields` 返回主/次腿 `serverTransaction`/`relatedServerTransaction` 完整、`serverNotes` 非空、3 个数组非 null 且长度正确，`rowIDs["transaction"]` **同时含 `Y1` 与 `Y2`**、`rowIDs["transaction_notes"]` 为 `[Y1]`（`transaction_id`）、`rowIDs["transaction_picture_info"]` 含两个 `picture_id`；非转账无第二腿时 `RelatedServerID`/`RelatedServerTransaction`/`RelatedServerTransactionTime` 为 null 且 `rowIDs["transaction"]` 长度 1；④ 用 5000 笔假交易基准测试 `BenchmarkBuildAckBatch`：批量构建 1000 笔 ack 耗时 `< 200ms`（`go test -bench` 跑通并记录数值）。

#### C07 · 回放前置图片搬运阶段与 `finalPayload` 组装
- 规模：M
- 实现文件（2）：
  - `sync-daemon/internal/replay/pictures.go`（新增）
  - `sync-daemon/internal/replay/payload.go`（新增）
- 测试文件：`sync-daemon/internal/replay/pictures_test.go`
- 前置依赖：C02, C04, C05, P02, P05
- 可并行：A01–A27、B01–B05、C03、C06、C10–C13、C15、P03、P04、P06、U01–U07、Z01
- 内容要点：
  - `payload.go`：`PreparedItem` 结构 `{OutboxKey string; DeviceID string; Seq int64; Envelope protocol.OutboxEnvelope; FinalPayload []byte; FinalPayloadHash string; UploadedPictureIDs []string; LocalID string; RelatedLocalID *string; UTCOffsetMin int; ReqTimeSec int64; InFlightClaimed bool}`。`BuildFinalPayload(rawPayload map[string]any, pictureIDs []string) ([]byte, string, error)`：深拷贝/浅拷贝 map（不修改原 `Envelope.Payload` map！新建 map 复制键值）→ 强制设置 `"pictureIds"` 为 `[]string`（无图时也为 `[]` 非 nil，`json.Marshal` 输出 `[]`）→ 确保 `clientSessionId` 非空（若缺由调用方先填外层信封值）→ 计算 `json.Marshal` 字节与 `sha256Hex(bytes)` 返回。`ExtractPayloadTimeSec(payload map[string]any) (int64, error)`：取 `payload["time"]`（兼容 JSON float64 / json.Number / string 整数）校验整数且 `0 < timeSec < 1e11`（防毫秒误传）。`ExtractUTCOffset(payload)` 取 `utcOffset` 整数分钟（缺省返回本机偏移或 0 并告警，绝不 panic）。
  - `pictures.go`：定义最小依赖接口便于单测 mock：
    - `type PictureDeps struct { Store *state.Store; S3 s3.API; API ezapi.API; Now func() int64 }`（`ezapi.API` 为 P05 接口）。导出 `PreparePicturesForOutbox(ctx context.Context, deps PictureDeps, obKey string, env protocol.OutboxEnvelope) (prep PreparedItem, resultState string, err error)`（`resultState` 返回 `"ready"` / `"failed"`（已写 failed 账本并处理 ack/清理，交易不应再 POST）/ `"deferred_transient"`（七牛下载等暂态错误，本轮跳过本 seq 下轮再来，未认领交易）/ `"unknown_stopped"`（图片上传结果 unknown，已写 `in_flight(stage='picture_upload', state='unknown')`，调用方应停止本轮新回放））：
      - 若 `len(env.OfflinePictures) == 0`：`BuildFinalPayload(env.Payload, []string{})` 返回 `"ready"`。
      - 若 `len(env.OfflinePictures) > 0`：在开始前确保已 `ClaimInFlight` 还是由本函数内先预检再逐张？**按方案 §7.3 流程顺序**：图片搬运阶段在认领 `in_flight(stage='picture_upload', state='posting')` 保护下进行（外层 `C08` 对无图交易走交易认领，对有图交易先认领图片阶段再认领交易阶段——为简化且满足两表互斥：`PreparePicturesForOutbox` 内部先原子 `ClaimInFlight`（`stage='picture_upload'`, `state='posting'`, `payload_json=原始外层信封JSON`）！认领失败（已在账本或已在 `in_flight`）→ 返回 `"deferred_transient"` 跳过不重复处理（若是之前 `picture_upload` unknown 遗留恢复则直接不从这里走，由 `C09` 恢复路径处理））。逐张处理 `env.OfflinePictures` 按声明顺序 index `i`：
        1. 查 `state.GetUploadedPictureByStagingKey(item.Key)`：命中 → 直接记录 `pictureID = up.ServerPictureID`，无需读 S3 字节也无需重传，继续下一张。
        2. 未命中 → `deps.S3.GetObject(ctx, item.Key)`：404 或网络错 → 图片根本未传后端，属于确定性输入缺失（sha256 不在）或暂态错误：404 按确定性失败 `picture_upload_rejected`（本地文件缺失），网络超时/5xx 按暂态：删 `in_flight`（未 POST 任何图片）返回 `"deferred_transient"` 本轮跳过下轮重试；下载到字节后算 `sha256` 与 `item.SHA256` 比对：不符 → **确定性失败**：单事务 `CommitDeterminedLedger` 写 `replay_ledger(status='failed', code='picture_upload_rejected', error_message='staging sha256 mismatch', uploaded_picture_ids=已传成功的pictureID列表, ack_body=序列化的失败AckEnvelope JSON)`（删 `in_flight`）→ PUT `acks/<dev>/<seq>.json` → DELETE 桶内该 outbox 对象 → 返回 `"failed"`（**已传成功的图保留在 map 和七牛暂存不清理**，供用户修正或重试复用，绝不发 `remove_unused` 删它——因为重试还要复用！注意：`confirm` 的 `ignoredSeqs` 只有在用户后续放弃时才发，那时 `A12`/`C12` 会清理未关联图，闭环一致）。
        3. sha256 匹配 → 调 `deps.API.UploadPicture(ctx, item.Ext, data, item.ClientSessionID)`：
           - `OutcomeSuccess`：拿到 `MainServerID`（图片 `pictureId`）→ **立即 `state.PutUploadedPicture` 写 `uploaded_picture_map` 落盘提交后才处理下一张**（追加进 `pictureIDs` 切片）。注意若第 `i` 张上传返回成功后进程在写 map 前崩溃：重启时该 `in_flight` 仍是 `stage='picture_upload', state='posting'` 且 `uploaded_picture_map` 无此 `staging_key` → `C09` 恢复流程按只读快照查 `transaction_id=0` 近期候选交人工（符合方案设计，不自动盲重传）。
           - `OutcomeFailed`（4xx）：**确定性图片上传失败 `picture_upload_rejected`**——整笔交易**绝不发起交易 POST**：单事务 `CommitDeterminedLedger` 写 `replay_ledger(status='failed', code='picture_upload_rejected', error_code=res.ErrorCode, error_message=res.ErrorMessage, uploaded_picture_ids=已传成功的pictureIDs, ack_body=失败ack JSON)`（同事务删 `in_flight`）→ PUT 失败 ack → DELETE 桶内该 outbox → 返回 `"failed"`（已传成功图保留 map 与暂存供重试复用，不在此处删暂存！）。
           - `OutcomeUnknown`（超时/5xx/断连/4xx 非 JSON）：更新 `in_flight` 为 `stage='picture_upload', state='unknown'`，`payload_json` 存上下文 JSON（含原 `outbox` 信封 `payload`、`offlinePictures`、当前已完成的 `pictureIDs` 与当前卡住的 `stagingKey` / `clientSessionId`），`staging_key` 列存当前图片的 `stagingKey`，`client_session_id` 存该图片的 `clientSessionId`，`req_time_sec` 存外层 `payload.time`（Unix 秒，**交易业务时间**供后续快照窗用，尽管图片查证窗用 `submitted_at`），`submitted_at` 存当前墙钟秒，`last_error` 存脱敏错误摘要 → **不 POST 交易、不继续后续图片** → 返回 `"unknown_stopped"`（外层本轮停止新回放！）。
      - 全部图片 `pictureIDs` 就绪后：用 `BuildFinalPayload(env.Payload, pictureIDs)` 得到 `finalPayload` 与 `finalPayloadHash` → 更新当前 `in_flight` 行为 `stage='transaction', state='posting'`（更新 `payload_json` 为 `finalPayload` 字符串、`payload_hash` 为 `finalPayloadHash`、`client_session_id` 为外层 `env.ClientSessionId`、`req_time_sec` 为 `payload.time`、`local_id`/`related_local_id`、`submitted_at` 刷新为当前墙钟——**注意保持 `stage` 切到 `transaction` 与写 `finalPayload` 原子**，`in_flight` 行 ID 不变表示仍在同一认领槽位，无释放重抢窗口！用一条 `UPDATE in_flight SET stage='transaction', state='posting', ... WHERE device_id=? AND seq=?` 完成）→ 返回 `"ready"` 和填好的 `PreparedItem`（`FinalPayload`/`FinalPayloadHash`/`UploadedPictureIDs`/`LocalID`/`RelatedLocalID`/`ReqTimeSec`/`UTCOffsetMin`）。这样 **C08 拿到 `"ready"` 时 `in_flight(stage='transaction', state='posting')` 已经存在**，C08 不再重复 `ClaimInFlight`（C08 提供兼容参数 `skipClaim bool` 或 `PreparedItem` 带 `AlreadyClaimed bool` 字段让 C08 跳过重复认领——在 `PreparedItem` 加 `InFlightClaimed bool` 字段由 C07 置 `true`，C08 看到 `true` 不再 `Claim` 直接 POST！契约写清 C08 与 C09 一致理解）。
- 验收信号：
  - `cd sync-daemon && go test -race ./internal/replay -run 'TestPreparePictures|TestBuildFinalPayload' -v` 全过。
  - 单测（内存 fake `s3.API` 记录所有调用、mock `ezapi.API` 记录 UploadPicture/AddTransaction 调用、临时 `state.db`）：① `offlinePictures` 为空时返回 `"ready"` 且 `FinalPayloadHash` 与直接 `json.Marshal(payload)` sha256 一致；② 有图且两张都未命中 map：第 1 张上传 200 成功后（mock 第 2 张上传时 hook 查询 DB 验证第 1 张的 `staging_key → picture_id` **已持久化在 `uploaded_picture_map`**）第 2 张成功 → 全部完成后 `in_flight` 恰好 1 行 `stage='transaction', state='posting'`，`FinalPayload` 的 `pictureIds` 按声明顺序为两个 `pictureId` 字符串，`FinalPayloadHash` ≠ 外层 `Envelope.PayloadHash`；③ 预置第 1 张已在 `uploaded_picture_map` → 重跑时第 1 张 `GetObject`（S3）与 `UploadPicture` 调用次数均为 **0**；④ 第 2 张 sha256 不符 → 返回 `"failed"`，账本为 `failed` 且 `code='picture_upload_rejected'`，`in_flight` 已删，PUT 了失败 ack 并 DELETE 了 outbox，`AddTransaction` **0 次调用**，第 1 张的 `uploaded_picture_map` 映射**保留未删**；⑤ 第 1 张 `UploadPicture` 返回 400 JSON errorCode（`ezapi.OutcomeFailed`）→ 同样写 `failed` 账本（`code='picture_upload_rejected'`）、发失败 ack、删 outbox、`AddTransaction` 0 次调用、**本张不留 map 记录**；
  - ⑥ 第 1 张 `UploadPicture` 超时返回 `OutcomeUnknown` → 返回 `"unknown_stopped"`，`in_flight` 为 `stage='picture_upload', state='unknown'` 且 `payload_json` 含原始交易 payload 和 `stagingKey`、`submitted_at` 已写，**桶内 outbox 对象未被删除**（保留证据或按后续 C09 处理）且 `AddTransaction` 0 次调用。

#### C08 · 候选队列构建、`MODIFY_BALANCE` 预检、串行交易 POST 与 D14 统一读回发 ack
- 规模：M
- 实现文件（2）：
  - `sync-daemon/internal/replay/queue.go`（新增）
  - `sync-daemon/internal/replay/executor.go`（新增）
- 测试文件：`sync-daemon/internal/replay/executor_test.go`
- 前置依赖：C02, C04, C05, C06, C07, P03
- 可并行：A01–A27、B01–B05、C03、C10–C13、C15、P06、U01–U07、Z01
- 内容要点：
  - `executor.go` 基础类型（**供本包 C07/C09 与外层 daemon 共用，签名钉死**）：
    - `type LoadSnapshotFunc func(ctx context.Context) (snapshot.Snapshot, error)`（生产由 `C14` 注入“`snapshot.OnlineBackupSQLite` 到 `os.MkdirTemp` 临时目录 → `sql.Open` → `snapshot.ReadSnapshotTables` → 关闭 DB 并清理临时目录”函数；单测注入内存构造器或计数函数）。
    - `type ReplayDeps struct { Store *state.Store; S3 s3.API; API ezapi.API; LoadSnapshot LoadSnapshotFunc; Epoch int64; DeviceID string; Now func() int64; Logger *log.Logger }`（`DeviceID` 为 daemon 侧兼容字段可留空，回放遍历所有设备 outbox）。
    - `type SuccessRecord struct { OutboxKey, DeviceID string; Seq int64; LocalID string; RelatedLocalID *string; ServerID string; PayloadHash string; UploadedPictureIDs []string; StagingKeys []string }`。
    - `type BatchResult struct { SuccessCount, FailedCount int; UnknownStopped bool; FirstUnknownRef string; RecoveredKnownCount int }`。
    - 导出函数（C09 直接调用复用，签名固定）：
      1. `ExecutePreparedBatch(ctx context.Context, deps ReplayDeps, items []PreparedItem) (BatchResult, error)`：执行一组已 `FinalPayload` 准备好的项（`PreparedItem` 见 C07，含 `InFlightClaimed bool`）。
      2. `FlushSuccessRecords(ctx context.Context, deps ReplayDeps, records []SuccessRecord) error`：**只做 D14 统一读回 + 写账本/清 `in_flight` + PUT acks + 写 `device_state` + 删桶 outbox/暂存图**（不再发任何交易 POST）。若 `len(records)==0` 直接返回 nil 不拍快照。调用 `deps.LoadSnapshot` **恰好一次**得到快照 → `idx` 读回索引 → 对每条 `SuccessRecord` 调 `C06` 读回 `serverId` 完整行：`BuildAckFields` 失败（快照里找不到该 `serverId`）→ **跳过该条且不写其账本、不删其 `in_flight`**（保留 `known_server_id` 下轮重试）并记 warn；其余成功项先组装 `ackBody`（按 §2.2 成功 `AckEnvelope`，`epoch` 用 `deps.Epoch`（若当前桶 manifest epoch 已由外层同步进 `deps.Epoch`）、`deviceId`、`seq`、`localId`/`relatedLocalId` 取原 outbox 信封值、`serverId`/`serverTransactionTime` 等取自 `AckReadback`、`replayedAt` 当前秒、`status:"success"`）→ **单个 `store.WithTx` 批量事务** 对每条调 `state.InsertLedgerIgnoreTx`（`status='success'`，`row_ids_json` 存 `AckReadback` 的 `rowIDs` JSON，`uploaded_picture_ids` 存 `UploadedPictureIDs` JSON，`confirmed=0`）并 `state.DeleteInFlightTx` 删对应 `in_flight` → 事务提交成功后：逐条 `PUT` `acks/<dev>/<12位seq>.json`（PUT 失败只记 warn 不删 outbox，留给 `D15`/`C13` 补发！）→ 写 `device_state/<dev>.json`（`protocol.DeviceStateFile`：`maxReplayedSeq` 取 `store.MaxLedgerSeq(ctx, dev)`，`epoch` 当前，`updatedAt` 当前秒）→ **确认 `device_state` PUT 成功后**才 `DELETE` 桶内对应 `outbox` 对象（严格满足 D18“先写 `device_state` 再删 outbox”）→ 最后 DELETE 本批已入账图片的七牛 `staging_pictures/...` 对象（从 `StagingKeys` 或 `uploaded_picture_map` 反查）。注意 `InsertLedgerIgnoreTx` 若返回 `inserted=false`（账本已存在该 seq）→ 不重复 PUT ack 覆盖原 ack？若账本已存在且原 ack 未 PUT 成功由 D15 补发原 `ack_body`，因此循环里只对本次新插入成功的记录 PUT 新 `ackBody`（并始终确保 outbox 残留清理与 `device_state` 更新）。
  - `executor.go` 的 `ExecutePreparedBatch` 流程：本函数内部串行 for 循环处理 `items`（并维护 `inProgress map[string]bool` 断言同 `(dev,seq)` 不并发重入）：若 `!item.InFlightClaimed` → 先 `store.ClaimInFlight`（`stage='transaction', state='posting'`，`payload_json=string(item.FinalPayload)`，`payload_hash=item.FinalPayloadHash`，`local_id`/`related_local_id` 从 item 填，`client_session_id` 外层，`req_time_sec=item.ReqTimeSec`，`submitted_at=now`），claim 返回 false → 跳过本项；claim 成功或 `InFlightClaimed=true` → 确保 `in_flight` 处于 `stage='transaction', state='posting'`（`InFlightClaimed=true` 时更新一次 state 为 posting 防前序残留）。然后调 `deps.API.AddTransaction(ctx, item.FinalPayload, item.UTCOffsetMin)`：
    - `OutcomeSuccess`：**立即 `store.UpdateKnownServerID(ctx, dev, seq, res.MainServerID)` 落盘**（写失败直接返回 error 中止，绝不继续发下一笔 POST）→ 把该项追加到内存 `successList`（同时把 `uploaded_picture_map` 中对应 `item.UploadedPictureIDs` 的 `StagingKeys` 收集好）→ 继续下一项。
    - `OutcomeFailed`（4xx JSON errorCode）：构造失败 `AckEnvelope`（`status:'failed'`，`code` 映射：`ErrorMessage` 或错误码等于 `ErrCannotAddTransactionBeforeBalanceModificationTransaction`（对应码 `before_balance_modification` 按 `pkg/errs` 错误码数值映射：`NormalSubcategoryTransaction*1000 + 28`——**实现时读 `pkg/errs/errs.go` 确认 `NewNormalError` 拼接公式算出精确数值常量并写测试锚定，禁止猜数字**）→ `CodeBeforeBalanceModification`；`AuthError` → `CodeAuthError`；其余 → `CodeServerRejected`），`error:{code, errorCode: res.ErrorCode, message: res.ErrorMessage}`，`localId`/`relatedLocalId` 取自 `in_flight` 行 → `store.CommitDeterminedLedger` 单事务写 `replay_ledger(status='failed', code=..., error_code=..., error_message=..., payload_hash=sha256(finalPayload), uploaded_picture_ids=..., row_ids_json='{}', ack_body=失败ack JSON)` 并删 `in_flight` → PUT 该失败 ack 到桶 `acks/<dev>/<12位seq>.json` → DELETE 桶内该 outbox key（PUT ack 失败则不删 outbox 防丢证据？失败交易参数已持久化在账本 `ack_body` 与 `failed` 账本里，PUT ack 失败可删 outbox 后由 D15 从账本补发 ack——安全！统一规则：**只要 `CommitDeterminedLedger` 已把完整 `ack_body` 提交进 `replay_ledger`，就可以 DELETE 桶内 outbox（失败/成功皆可由账本补发 ack），保证 outbox 桶不积压**！但成功项仍遵循先写 `device_state` 再删 outbox 的 D18 顺序；失败项无新 server 入账，直接删 outbox 也安全）→ `FailedCount++` **继续处理下一 seq 不中止**。
    - `OutcomeUnknown`（5xx/超时/非 JSON/连接断开）→ `store.MarkInFlightUnknown(ctx, dev, seq, res摘要, nil)` → `UnknownStopped = true`、记录 `FirstUnknownRef = fmt.Sprintf("%s:%d", dev, seq)` → **`break` 立即停止本轮后续所有新交易 POST**。循环结束后若 `successList` 非空 → 调 `FlushSuccessRecords` 对已确定的 success 项统一 D14 读回、写账本、发 ack 与清理（即使本轮遇到 `unknown` 中止，已成功项照常落账发 ack！）。
  - `queue.go`：
    - `BuildCandidateQueue(ctx, deps ReplayDeps, picDeps *PictureDeps)` / 主入口 `RunReplayStage(ctx context.Context, deps ReplayDeps) (BatchResult, error)`：完整跑方案 §7.3 回放阶段：① `deps.S3.ListObjects(ctx, "outbox/", "")` 全分页列出所有设备 outbox key → 严格 `s3.ParseOutboxKey` 解析（非法 key 跳过记 warn）→ 批量过滤：`GetLedger` 命中账本的残留 outbox **不入队但顺手 DELETE 桶内该 outbox**（减少堆积）；`InFlightExists` 命中的跳过（`unknown` 且 `in_flight` 已有完整 `payload_json` 的可顺手 DELETE 桶内 outbox 防反复 LIST——注意 `picture_upload` 阶段失败恢复还需要桶内对象? `in_flight.payload_json` 对 `picture_upload` 存了完整外层信封或上下文，**保守起见仅在 `stage='transaction'` 的 `unknown` 且 `payload_json` 非空时删桶内 outbox，其余只跳过不删**，写明规则）；都未命中 → GET outbox 对象解析 `OutboxEnvelope`（JSON 解析失败/key 解析 seq 与信封 `seq` 不符/`deviceId` 不符/信封 `epoch != deps.Epoch` → 跳过记 warn 不跨纪元回放）→ 加入候选列表，按 `(deviceID 字符串升序, seq 数值升序)` 稳定排序。
    - **灾备恢复保护（`state_db_restored_from_backup`）**：`state.IsStateDBRestoredFromBackup(ctx)` 为 true 时，对所有未命中账本/`in_flight` 的候选**不直接 POST**：逐个 `store.ClaimInFlight` 插入 `in_flight(stage='transaction', state='unknown', known_server_id=NULL, payload_json=信封 payload JSON 或组装 finalPayload JSON, payload_hash, req_time_sec=payload.time, submitted_at=now)` → 不发起任何 POST（本轮后续由 `C09` 对它们做只读快照查证）。
    - 正常模式：先获取一次快照 `snap`（若候选非空；`LoadSnapshot` 出错则本轮跳过回放返回错误）对每个候选做 `MODIFY_BALANCE` 预检：`payload.time`（`ExtractPayloadTimeSec`）+ `sourceAccountId`/`destinationAccountId` 调用 `P05` 的预检函数（传快照中 `transaction` 行转换的轻量列表）：命中（存在未删 `type=1` 且账户匹配且 `transaction_time >= payload.time*1000`）→ **不发起 POST**、直接写 `replay_ledger(status='failed', code='before_balance_modification')`（`ack_body` 失败 ack `error.code='before_balance_modification'`，`error.message` 附带建议秒值提示或结构化信息）+ DELETE outbox + 发失败 ack（复用本文件导出的小 helper `FailWithoutPost(ctx, deps, ...)`）→ 不进入候选队列。未命中候选再逐个调 `C07 PreparePicturesForOutbox`：返回 `"ready"` 收集进 `readyBatch`（**可以积攒本批全部 ready 再统一 `ExecutePreparedBatch` 串行 POST + 批次结束统一一次快照 D14 读回发 ack**——方案要求“本批全部成功回放结束后统一做一次快照读回再写账本”，所以按子批攒批（例如每攒 50 个 ready 或遇 `unknown_stopped`/候选耗尽时 flush 一次调用 `ExecutePreparedBatch`）实现：每子批 `ExecutePreparedBatch` 内部串行发 POST、成功项最后统一一次快照读回写账本发 ack；若 `ExecutePreparedBatch` 返回 `UnknownStopped` 或 `PreparePictures` 返回 `"unknown_stopped"` → **立即 break 外层候选循环停止本轮回放**；`"failed"`/`"deferred_transient"` 继续下一个候选）。
- 验收信号：
  - `cd sync-daemon && go test -race ./internal/replay -run 'TestExecutor|TestRunReplay|TestQueue' -v` 全过。
  - 单测（用 fake `s3.API` 记录严格按时间顺序的 `PUT/GET/DELETE` 事件列表、mock `ezapi.API` 记录每次 `AddTransaction` 的 `(seq标记或comment, payload)`、临时 `state.db` + 内存模拟 `LoadSnapshot` 动态把“后端已建账行”放入快照 map、计数 `LoadSnapshot` 调用次数）：① 10 笔 outbox（seq 乱序放入桶列表如 `seq=10,2,1...`）→ `AddTransaction` 收到的业务标记顺序严格 `1,2,...,10`；桶内 outbox 文件名都是 12 位 key；② 批量 3 笔成功 → `LoadSnapshot` 在 D14 收尾阶段调用次数符合子批次数（单批 <50 笔时 **D14 读回快照只加载 1 次**——把预检快照与读回分开计数或用预检只用读回同一份/预检独立一次计数分别断言：记录 `LoadSnapshot` 在首次 `AddTransaction` 之后的调用次数**恰好等于 1**！），3 笔账本 `status='success'`、`in_flight` 全空、桶 `acks/` 3 个 12 位 key 且 `ack_body` 内 `serverTransaction.transaction_time` 等于快照里的值（非 `payload.time`）；事件日志中**每个 `DELETE outbox/...` 的时间下标都晚于其对应 `PUT device_state/...` 的时间下标**（D18 顺序铁律）；③ 4xx 失败：第 1 笔 mock 400 JSON `errorCode` → 账本 `failed` 且 `code='server_rejected'`（或对应码）、发失败 ack 后第 2、3 笔继续 POST 成功；④ `unknown` 中止：第 2 笔 mock 500 JSON `ErrOperationFailed` → 第 2 笔 `in_flight.state='unknown'`，第 3 笔 `AddTransaction` **0 次调用**，第 1 笔 success 仍正常写 success 账本并 PUT 了 ack；
  - ⑤ `known_server_id` 崩溃恢复 helper：先把某条放入 `successList` 前模拟 `FlushSuccessRecords` 里 `LoadSnapshot` 返回不含该 `serverId` → 账本未写、`in_flight` 保留 `known_server_id`；下次 `LoadSnapshot` 含该 `serverId` 时再调 `FlushSuccessRecords` → 账本补写成功且 `AddTransaction` 调用次数 **0 增加**；⑥ `MODIFY_BALANCE` 预检：快照中目标账户有 `MODIFY_BALANCE` 行 `transaction_time=1700000001000`，payload `time=1700000001`（相等 `>=` 边界）→ 预检拦截写 `failed` `code='before_balance_modification'`，`AddTransaction` 0 次调用；payload `time=1700000002`（大于）→ 正常放行 POST；⑦ 外层信封 `epoch` 与 `deps.Epoch` 不符、`seq` 与 key 不符 → 跳过 0 POST；⑧ `IsStateDBRestoredFromBackup` 置 true → 桶内 3 个未命中 outbox 全部变成 `in_flight unknown` 且 `AddTransaction` 总调用 **0 次**；⑨ 人为在同进程并发调两次 `ExecutePreparedBatch` 同一 `(dev,seq)` → 第二次被 claim 拒绝，POST 只发 1 次。

#### C09 · `in_flight` 恢复、`unknown` 只读查证候选、人工指令 A/B1/B2 与图片两指令、D19 打标映射
- 规模：M（拆 3 个文件：恢复查证 / 人工指令 / 打标映射）
- 实现文件（3）：
  - `sync-daemon/internal/replay/recover.go`（新增）
  - `sync-daemon/internal/replay/commands.go`（新增）
  - `sync-daemon/internal/replay/tags.go`（新增）
- 测试文件：`sync-daemon/internal/replay/recover_test.go`
- 前置依赖：C06, C08
- 可并行：A01–A27、B01–B05、C03、C10–C13、C15、P06、U01–U07、Z01
- 内容要点：
  - `recover.go`：
    - 导出 `RecoverInFlight(ctx context.Context, deps ReplayDeps) error`（要求调用方已持 `flock`）：步骤：
      1. `store.ReconcileLedgerMutex(ctx)` 账本优先清理残留 `in_flight`（顺带若被清行在 `staging_pictures` 有对应图? 保留 map 即可，无需复杂删）。
      2. 查全部 `in_flight` 行分类处理：
         - `stage='picture_upload'`：`staging_key` 非空且 `GetUploadedPictureByStagingKey` 已命中（说明图其实已传成功且 map 已落）→ 直接 `DeleteInFlight`（下轮恢复正常认领重推 outbox 剩余图）；未命中 map 的（含启动时遗留的 `state='posting'` 图片阶段行先统一改成 `unknown`）→ 收集进 `picUnknownList`（**图片阶段 `posting` 崩溃重启视同 `unknown` 处理，绝不自动重传！**）。
         - `stage='transaction'`：若 `known_server_id` 非空（`posting` 或 `unknown` 只要有 `known_server_id`）→ 转成 `SuccessRecord` 列表调用 `C08 FlushSuccessRecords` **自动 D14 快照读回补写 `success` 账本并发 ack，全程 0 次交易 POST**；若 `known_server_id` 为空且 `state='posting'` → 更新为 `state='unknown'`（记 `last_error` 提示“进程重启未决转 unknown”），加入后续 `txUnknownList`；原本已是 `unknown` 的加入 `txUnknownList`。
      3. **只读快照查证**（仅当 `len(picUnknownList) + len(txUnknownList) > 0` 才调一次 `deps.LoadSnapshot(ctx)` 拉一份快照——注意这里与 `FlushSuccessRecords` 的读回快照可各自一次，查候选总共最多一次新快照；若 `LoadSnapshot` 返回 error → **保留各 `in_flight` 上一轮已有的 `candidate_json` 不清空**，直接返回 error 或记 warn 返回）：
         - 对 `txUnknownList` 每行用 `MatchUnknownTxCandidates(snap, f, nowSec)` 计算候选（下述纯函数）：写 `candidate_json`（JSON 数组，元素结构 `{serverId, relatedServerId, type, accountId, destinationAccountId, amount, relatedAccountAmount, categoryId, timeSec, transactionTime, createdUnixTime, comment, notes, tagIds}`）与 `updated_at`；**只读快照，绝不自动写 `replay_ledger` 也不自动重 POST**。
         - 对 `picUnknownList` 每行查快照 `transaction_picture_info`：`deleted == false`（若该表有 `deleted` 列，以 model 为准，无 `deleted` 列则不过滤）且 `transaction_id` 为 `'0'` 或 `0`（未关联任何交易的图片，**列值按字符串比较兼容 `"0"`**）且 `uid` 匹配本人且 `created_unix_time` 落在 `[submitted_at - 60, nowSec]` 内 → 收集候选 `{pictureId, ext, createdUnixTime}`（另按同 `client_session_id` 图片上传接口不返回给 snapshot，因此主靠时间窗+本人未关联过滤）写入该 `in_flight.candidate_json`（标记结构 `{"stage":"picture_upload","pictures":[...]}` 或纯数组统一带类型字段——**统一 `candidate_json` 对图片阶段存 `{"kind":"picture","candidates":[...]}`，对交易阶段存 `{"kind":"transaction","candidates":[...]}`**，外层状态页 `C15` 按 `kind` 区分渲染，类型清晰！）。**图片 `unknown` 绝不给任何交易行打 `hold` 标。**
    - 导出候选匹配纯函数 `MatchUnknownTxCandidates(snap snapshot.Snapshot, f state.InFlight, nowSec int64, ledgerServerIDs map[string]bool) []Candidate`：
      - 从 `f.PayloadJSON`（`finalPayload` JSON）解析 `sourceAccountId`、`destinationAccountId`、`sourceAmount`、`destinationAmount`、`categoryId`、`comment`、`type`（API type）、`tagIds`；时间窗：**基准严格用 `f.ReqTimeSec`（Unix 秒）** → `winStartMs = (req_time_sec - 5) * 1000`，`winEndMs = (req_time_sec + 5) * 1000 + 999`（覆盖同秒顺延槽位与 ±5 秒偏移）；墙钟窗口 `created_unix_time ∈ [f.SubmittedAt - 60, nowSec + 5]`（`submitted_at` 是发出 POST 的墙钟秒，兼容服务端时钟误差；**离线 3 天前的账今天回放时 `req_time_sec` 是 3 天前、`submitted_at` 是现在**，两者各司其职）。
      - 遍历 `snap["transaction"]` 行筛选：`uid` 等于本人 uid（`f` 内无 uid 时从 `snap["user"]` 第一行的 `uid` 取，只有单用户库安全）且 `deleted == false` 且 `account_id == sourceAccountId` 且 DB `type` 对应（API 2→DB 2、API 3→DB 3、API 4→DB 4 **主腿只匹配 DB type=4，不把第二腿 type=5 当主腿候选**）且 `amount` 数值等于 `sourceAmount` 且 `category_id == categoryId` 且 `transaction_time` 落在 `[winStartMs, winEndMs]` 且 `created_unix_time` 落在墙钟窗内且 `transaction_id` **不在 `ledgerServerIDs`**（调用方从 `replay_ledger` 全部非空 `server_id` 建 set 传入，剔除已绑账本主腿）→ 转账额外核对 `related_account_id`（若有列）与第二腿 `amount == destinationAmount`（主腿 `related_id` 找第二腿 `amount` 比对，第二腿存在且金额一致加分/强校验——用强校验：转账时第二腿 `amount` 必须等于 `destinationAmount`）；`comment` 若 payload 非空则要求一致（payload `comment` 为空时要求行 `comment` 也为空——严格匹配，若导致候选漏掉可在结论中调，先严格匹配注释说明）。组装 `Candidate`（含从快照读的 `notes` 与 `tagIds` 便于状态页展示）。
  - `commands.go`：导出 `ExecuteManualCommand(ctx context.Context, deps ReplayDeps, cmd protocol.InboxCommand) error`（**调用方 `C14` 保证在持 `flock` 主循环内串行调用**；本函数内部不做后台 goroutine，同步执行完再返回）：
    - `bind_tx`（指令 A，要求 `cmd.ServerID` 非空正整数）：查 `in_flight` 得 `dev, seq, local_id, related_local_id`（无 `in_flight` 但账本已有该 seq 则报错“已结案无需绑定”）→ `store.HasLedgerByServerID(cmd.ServerID)` 为 true → 报错拒绝一账多绑 → 加载**新快照** `deps.LoadSnapshot` 并 `BuildAckFields(cmd.ServerID)`（快照找不到该 ID 报错不绑）→ 组装成功 `AckEnvelope`（`localId`/`relatedLocalId` 取 `in_flight`）→ `store.CommitDeterminedLedger` 写 `success` 账本（`row_ids_json` 用读回四表集合）删 `in_flight` → PUT `acks/<dev>/<12位seq>.json` 到桶 → 若桶内仍有该 `outbox` 对象 DELETE 之 → 已关联成功的暂存图若存在于 `staging_pictures` 且其 `server_picture_id` 属于该交易 `picture_info` 则 DELETE 对应桶内暂存 key（安全清理，未关联的保留由后续 `ignoredSeqs`/人工处理）。**全程 0 次 POST。**
    - `replay_once`（指令 B1，D22）：查 `in_flight` 必须 `stage='transaction' && state='unknown' && known_server_id IS NULL`（`known_server_id` 非空拒绝手动重放，提示系统会自动闭环）→ **先立即调 `deps.LoadSnapshot` 拍一份全新快照**重新跑 `MatchUnknownTxCandidates`：若候选数 `> 0` → 用新结果更新 `candidate_json` 并返回特定错误 `ErrNewCandidatesFound`（提示“发现疑似已入账候选，请改用绑定已入账指令”），**0 次 POST 中止** → 无候选时：把 `in_flight` 更新为 `state='posting'`、`submitted_at=now`（保持原 `payload_json` 即 `finalPayload`、原 `client_session_id`、原 `payload_hash`），从 `PayloadJSON` 解析 `UTCOffset` 构造单个 `PreparedItem{InFlightClaimed: true, ...}` 调 `C08 ExecutePreparedBatch(ctx, deps, []PreparedItem{item})` **恰好发一次 POST**（若再次 `unknown`，C08 内部已把它标回 `in_flight.state='unknown'` 且不会重试——本函数检查 `res.UnknownStopped` 返回明确错误“重放后仍未确认，仍保持 unknown”，**绝不 for 循环重发**）。
    - `return_failed`（指令 B2）：查 `in_flight` 要求 `stage='transaction'`（`state` 不限，未终态）→ 组装失败 `AckEnvelope`（`error.code = 'confirmed_not_created'`，`message` 写明“人工确认服务端未创建，按失败返回”）→ `store.CommitDeterminedLedger` 写 `replay_ledger(status='failed', code='confirmed_not_created')` 并删 `in_flight` → PUT 失败 ack 到桶 → DELETE 桶内 `outbox` 残留。此后该行不再满足 `hold` 打标条件（下轮 changes 自动释放候选行的 `hold` 标）。
    - `bind_pic`（图片阶段人工指令 1）：要求 `cmd.PictureID` 非空、`cmd.StagingKey` 非空（未传 stagingKey 时用 `in_flight.staging_key`）→ `store.PutUploadedPicture` 写入 `uploaded_picture_map`（`staging_key → cmd.PictureID`，`sha256` 取上下文或空）→ `store.DeleteInFlight` 删除该 `picture_upload` `in_flight` 行 → 完成（下轮正常候选重扫桶内 outbox 时，已 `uploaded` 的图命中 map 直接复用，只补传剩余图；桶内 outbox 若已被删则从 `in_flight.payload_json` 上下文恢复? **注意**：在 C07 中图片 `unknown` 时我们保留了桶内 outbox 对象未删，所以桶内 outbox 仍在，下轮 LIST 能重新扫到它 → 因此 C07 的 `in_flight` 里存的上下文足够且桶内 outbox 也在，闭环成立！在 `recover.go` 对 `picture_upload` unknown **绝不删桶内 outbox** 也写进注释确认）。
    - `retry_pic_upload`（图片阶段人工指令 2 “确认未上传”）：查 `in_flight` 必须 `stage='picture_upload'` → `store.DeleteInFlight` 删除该 `in_flight` 行 → 下轮正常从桶内 outbox 重新认领上传该张及剩余图（已命中 `uploaded_picture_map` 的图不会重传）。
    - `abandon_pic_and_fail`（图片阶段放弃整笔转失败）：写 `replay_ledger(status='failed', code='confirmed_not_created')` 并发失败 ack 给手机（同 `return_failed` 收尾）删 `in_flight`（已传成功的图保留 map，由后续用户 `confirm.ignoredSeqs` 触发 `remove_unused` 清理）。
  - `tags.go`：导出 `BuildReplayAndHoldTags(ctx context.Context, store *state.Store, snap snapshot.Snapshot) (map[string]protocol.RowTag, error)`（**被 `C10` 和 `C14` 通过参数/直接调用使用——`C10` 不 import 本包，只接收算好的 `map[string]protocol.RowTag`，因此本包与 `changes` 无包级循环依赖**）：
    - 先在内存为 `snap` 建轻量索引：`tagsByTx`（`transaction_tag_index` 按 `transaction_id` 分组 `tag_index_id`）、`notesByTx`、`picsByTx` 与 `txByID`。写内部 helper `expandTxKeys(mainID string) []string` 返回该主腿涉及的所有 `(table, recordID)` 组合（`transaction` 主腿+第二腿、`transaction_tag_index` 各 `tag_index_id`、`transaction_notes` 的 `transaction_id`、`transaction_picture_info` 各 `picture_id`）。
    - ① **确知回放 `replay` 标（优先）**：查 `replay_ledger` 中 `status='success' AND confirmed=0` 的行（通过 `store.DB().QueryContext` 直接 SQL 在本文件查询，不改 `C02` 文件！）→ 解析每行 `row_ids_json`（`map[string][]string`）→ 若 `row_ids_json` 非空直接用其中的键映射打 `{Origin:"replay", ReplayRef: dev + ":" + seq}`；同时检查 `in_flight` 中 `known_server_id` 非空的行 → 用 `expandTxKeys(known_server_id)` 打 `{Origin:"replay", ReplayRef: dev + ":" + seq}`。
    - ② **只读查证中 `hold` 标**：查 `in_flight` 中 `stage='transaction' AND state='unknown' AND known_server_id IS NULL` 的行 → 解析 `candidate_json`（`kind=="transaction"`）的每个候选 `serverId` → 用 `expandTxKeys(candidate.serverId)` 展开所有关联行键 → **仅当该键不在已打 `replay` 的 map 中**才写入 `{Origin:"hold", ReplayRef: "hold:" + dev + ":" + seq}`（`replay` 优先于 `hold`）。`picture_upload` 阶段、`account` 等其他表永不进入本 map。
- 验收信号：
  - `cd sync-daemon && go test -race ./internal/replay -run 'TestRecover|TestCommand|TestTags|TestMatchUnknown' -v` 全过。
  - 单测（fake S3 + mock `ezapi.API` spy + 可控内存快照 + `t.TempDir()` 真 `state.db`）：① **`known_server_id` 自动闭环**：预置 `in_flight`（`stage='transaction', state='posting'`，`known_server_id='88001'`）且快照含该完整交易与标签/notes → 跑 `RecoverInFlight` → 账本自动写入 `success`、`in_flight` 清空、桶里 PUT 了对应 ack、**`AddTransaction` 0 次调用**；② **崩溃时 `known_server_id` 为空但服务端实际已落账（延迟完成/响应丢失场景）**：快照里存在一笔窗口内匹配的已建账主腿（含第二腿/标签/notes）而 `in_flight` 无 `known_server_id` → 跑 `RecoverInFlight` + `BuildReplayAndHoldTags` → **0 次自动重 POST**、账本**未写入** success、`candidate_json` 含该候选 `serverId`、打标 map 给主腿、`related_id` 第二腿、每个 `tag_index_id`、notes `transaction_id`、关联 `picture_id` **全部打上 `origin:'hold'` 且 `replayRef='hold:<dev>:<seq>'`**；同表再混入一行已被确知账本 `row_ids` 覆盖的键 → 该键保持 `origin:'replay'`（①优先于②）；③ 时间基准测试：构造 `req_time_sec` 为 3 天前（业务离线时间）且 `submitted_at` 为当前墙钟，服务端交易 `transaction_time` 落在 `req_time_sec*1000 + 1200`（顺延窗口内）、`created_unix_time = submitted_at` → 候选**能命中**；若把窗口基准误写成 `submitted_at` 本测试必失败（防回归）；
  - 另造一笔 `transaction_time` 距 `req_time_sec` 超 6 秒的相似交易 → 不纳入候选；④ 候选剔除：把某候选主腿 `server_id` 预先写入 `replay_ledger` → `MatchUnknownTxCandidates` 结果不再含它；多个候选时不唯一也不自动绑；⑤ 指令 A（`bind_tx`）：绑定后账本 `success`、`in_flight` 删、ack 入桶、`hold` 标 map 重新计算后为空；对已被账本占用的另一 `serverId` 执行 `bind_tx` 报错拒绝；⑥ 指令 B1（`replay_once`）：第一次场景快照复查发现新候选 → 返回错误且 `AddTransaction` **0 次调用**；第二次场景快照 0 候选、mock `AddTransaction` 返回 500 unknown → 总 `AddTransaction` 调用次数**恰好 +1**、`in_flight` 仍为 `unknown`、再次立即调第二次验证必须每次人工触发才发（函数内部不自旋）；第三次 mock 返回成功 200 且快照随后含新行 → 写 `success` 账本发 ack；⑦ 指令 B2（`return_failed`）：写 `failed` `code='confirmed_not_created'` 发失败 ack、删 `in_flight`、打标 map 不含该 seq 的 `hold` 标；⑧ 图片 `unknown` 恢复与指令：快照含 `transaction_id='0'` 且 `created_unix_time` 在 `submitted_at-60` 内的近期图片 → 写入 `picture` 类型候选且**交易 `hold` 标 map 为空**；调 `bind_pic`（带 pictureId）后 `uploaded_picture_map` 有映射且 `in_flight` 删除；调 `retry_pic_upload` 后 `in_flight` 删除；预置 `ledger` + `in_flight` 人为双残留 → `RecoverInFlight` 后账本保留、`in_flight` 清除且 0 POST。

#### C10 · `changes` 逐表 PK diff/打标与 `pending_batch` 事务性发件箱发布
- 规模：M
- 实现文件（2）：
  - `sync-daemon/internal/changes/diff.go`（新增）
  - `sync-daemon/internal/changes/publisher.go`（新增）
- 测试文件：`sync-daemon/internal/changes/publisher_test.go`
- 前置依赖：C04, C05, P02, P04
- 可并行：A01–A27、B01–B05、C02、C03、C06–C09、C12、C13、C15、P03、P05、P06、U01–U07、Z01
- 内容要点：
  - `diff.go`：导出 `BuildChangeRows(snap snapshot.Snapshot, prevHashes map[string]string, tags map[string]protocol.RowTag) ([]protocol.ChangeRow, map[string]state.HashDelta)`：直接调用 `P04` 的 `snapshot.Diff(prevHashes, snap)` 得到 upsert/delete 列表 → 映射为 `[]protocol.ChangeRow`：`op='upsert'` 带 `Data`（完整 `RowData`），`op='delete'` 不带 `Data`；每条按 `RowKey(row.Table, row.RecordID)` 查 `tags`：命中则写 `Origin = tag.Origin`、`ReplayRef = tag.ReplayRef`（**`origin:"replay"`/`"hold"` 只对传入 tags 中存在的行打标，`account` 等未传入 tags 的表自然无标**）；同时返回对应的 `[]state.HashDelta`（upsert → `Hash` 为行 hash，delete → `Hash: ""`），供发件箱提交后应用到 `snapshot_row_hash`。函数本身纯计算（不碰 DB/S3），`diff.go` 不 import `state` 若不想耦合——返回本地 `type LocalHashDelta struct{Table, RecordID, Hash string}` 由 `publisher.go` 转成 `state.HashDelta`（或直接 import `state` 类型，`changes` import `state` 单向合法！直接复用 `state.HashDelta` 少一层转换）。
  - `publisher.go`：定义 `PublisherDeps { Store *state.Store; S3 s3.API; Epoch int64; Now func() time.Time }` 与固定导出签名（供 `C11`、`C14` 调用）：
    - `FlushPendingBatch(ctx context.Context, deps PublisherDeps) (flushed bool, err error)`：读 `store.GetPendingBatch(ctx)`：为 nil 返回 `(false, nil)`；非空 → 用存好的 `pb.ObjectKey` 与 **`pb.EnvelopeBytes` 原字节**（**不重新序列化 JSON**，保证字节 sha256 与首次尝试完全相同）调 `deps.S3.PutObject(ctx, pb.ObjectKey, pb.EnvelopeBytes, "application/json")` → PUT 成功 → 调 `store.CommitPendingBatchPublishedTx(ctx, pb.BatchSeq)`（单事务应用 `hash_delta` 到 `snapshot_row_hash`、更新 `last_published_batch_seq` 与 `last_changes_key`、删 `pending_batch`）→ 返回 `(true, nil)`。PUT 失败返回 `(false, err)` **不更新任何指纹也不删 `pending_batch`**。
    - `PublishChanges(ctx context.Context, deps PublisherDeps, snap snapshot.Snapshot, tags map[string]protocol.RowTag) (published bool, batchSeq int64, err error)`（**`snap` 必须由调用方拍好快照作为参数传入，本函数签名不接收 `LoadSnapshot` 函数——编译期强制同源快照，杜绝 D16 bootstrap 同源被破坏**！）：
      1. 先查 `store.GetPendingBatch`：若非空 → 返回 `(false, 0, ErrPendingBatchNotFlushed)`（调用方应先调 `FlushPendingBatch` 清空再发新批次，防覆盖）。
      2. `prevHashes = store.LoadAllRowHashes(ctx)` → 调 `BuildChangeRows(snap, prevHashes, tags)` 得 `rows` 与 `deltas`：若 `len(rows) == 0` → 返回 `(false, 0, nil)`（**无 diff 不发空批次**）。
      3. 读游标 `store.GetBatchCursors(ctx)` 得 `lastIssued` → `newBatchSeq = lastIssued + 1`；`tsMs = deps.Now().UnixMilli()`；`relKey = s3.ChangesKey(newBatchSeq, tsMs)`（key 前 12 位数字解析自检必须等于 `newBatchSeq`）；组装 `protocol.ChangeEnvelope{V: 1, Epoch: deps.Epoch, BatchSeq: newBatchSeq, Rows: rows}`（`V` 字段已在 `C05` `protocol` 类型中定义，直接赋值 `V: 1` 即可）→ `json.Marshal` 得 `envelopeBytes`。
      4. **先落本地发件箱事务**：`store.CreatePendingBatchTx(ctx, state.PendingBatch{BatchSeq: newBatchSeq, ObjectKey: relKey, EnvelopeBytes: envelopeBytes, HashDeltas: deltas, CreatedAt: deps.Now().Unix()})`（内部同时推进 `last_issued_batch_seq` 但不改 `snapshot_row_hash`）。提交成功后再继续；失败直接返回 error 不写桶。
      5. **再 PUT changes 到桶**：`deps.S3.PutObject(ctx, relKey, envelopeBytes, "application/json")`（可同时更新桶内 `daemon_state.json`：`lastIssuedBatchSeq = newBatchSeq` 超前写、`lastChangesKey` 写当前游标或本次 key——按方案 §8.3 允许 `lastIssuedBatchSeq` 超前写，`lastChangesKey` 写 `published` 游标稳妥；`daemon_state.json` PUT 失败只记 warn 不影响主流程）→ **PUT changes 成功**后才调 `store.CommitPendingBatchPublishedTx(ctx, newBatchSeq)` 提交 `snapshot_row_hash` 指纹与 `last_published_batch_seq`/`last_changes_key` 并删 `pending_batch`。返回 `(true, newBatchSeq, nil)`。
- 验收信号：
  - `cd sync-daemon && go test -race ./internal/changes -run 'TestPublishChanges|TestBuildChangeRows' -v` 全过。
  - 单测（fake S3 内存 map + 每次 PUT 记录 `(relKey, sha256(bytes), 时间序号)`，并支持注入“**PUT 已成功写入 fake S3 map，但在给调用方返回响应前返回 error**”的故障钩子模拟 PUT 落桶但响应丢失/客户端随后崩溃）：① diff 为空（快照 hash 与 `snapshot_row_hash` 完全一致）→ `published=false`，桶内 `changes/` PUT 次数 **0**，`pending_batch` 为空；② 正常发布：在 fake S3 `PutObject` 执行体内（被调用当下）查询 `state.db` 断言 `pending_batch` 表**已经有该行**（证明先落库再 PUT）→ 返回成功后 `pending_batch` 为空、`snapshot_row_hash` 与 `snap` 一致；③ **A→B→A 经典崩溃窗口**：初始指纹 `S_0` 行 r=A，快照改成 r=B 调 `PublishChanges`（注入“落桶成功但返回 error”）→ 返回 err、`pending_batch` 仍在且 `batch_seq=k`、`snapshot_row_hash` **仍是旧值（r=A 的 hash）**；此时把源快照改回 r=A（模拟源端 B→A 回退）；调 `FlushPendingBatch` → 桶内重 PUT 的 key 与字节 sha256 与第一次落桶的 k **完全相同**，提交后 `snapshot_row_hash` 更新为 r=B 的指纹；紧接着再调 `PublishChanges`（传入 r=A 快照与新的 `tags`）→ 发出 `batch_seq = k+1` 且 `rows` 含 r 行（其 `data` 为 A 值）→ 模拟手机依次应用 k 和 k+1 后 r 最终值为 **A**，无丢失回退；④ `pending_batch` 未清时直接调 `PublishChanges` → 返回 `ErrPendingBatchNotFlushed`、桶内无新 PUT、`last_issued_batch_seq` 不变；
  - ⑤ `tags` 传某行 `origin:'replay'` 后冻结在 `envelope_bytes`：随后模拟账本变成 `confirmed=true`（tags 改为空）重发同一 `pending_batch` → PUT 的字节与原字节 **100% 相同**；⑥ 构造 `batchSeq` 为 9 与 10 时 key 前缀分别为 `000000000009`/`000000000010`，key 自检不通过时拒绝发送。

#### C11 · 同源快照 bootstrap 导出与 `manifest.bootstrapKey` 更新
- 规模：M
- 实现文件（1）：
  - `sync-daemon/internal/changes/bootstrap.go`（新增）
- 测试文件：`sync-daemon/internal/changes/bootstrap_test.go`
- 前置依赖：C10, C05, P03, P04
- 可并行：A01–A27、B01–B05、C02、C03、C06–C09、C12、C13、C15、P05、P06、U01–U07、Z01
- 内容要点：
  - 导出 `ExportBootstrap(ctx context.Context, deps PublisherDeps, uid string, loadSnap LoadSnapshotFuncLike) (bootstrapKey string, err error)`（参数类型自定义本地接口 `type SnapshotProvider func(ctx context.Context) (snapshot.Snapshot, error)` 直接定义在 `bootstrap.go` 或复用本包类型别名，不 import `replay` 包避免反向依赖！）：全程要求调用方已持 `flock`。严格按 §8.4.1 同源规则：
    1. 循环调用 `FlushPendingBatch(ctx, deps)`（最多重试 3 次或遇错误即返回 error 中止）：直到 `store.GetPendingBatch` 为 nil（发件箱必须清空才能对齐指纹游标；若重发 PUT 持续失败返回错误，不生成 bootstrap）。
    2. **只拍一次生产库快照** `sBoot = loadSnap(ctx)`（这个函数返回的 `snapshot.Snapshot` 对象在内存里只此一份，后续 diff 与 bootstrap `tables` **共用同一个 `sBoot` 变量**——编译与运行逻辑双重保证同源！）。若 `sBoot` 为 nil 报错。
    3. 对这份 `sBoot` 调 `PublishChanges(ctx, deps, sBoot, tags)`（`tags` 参数作为 `ExportBootstrap` 的入参由调用方 `C14` 算好传入——签名 `ExportBootstrap(ctx, deps, uid, tags map[string]protocol.RowTag, loadSnap SnapshotProvider)`， tags 在拍快照后调用方同源算？让 `tags` 由 `tagsFn func(snap snapshot.Snapshot) map[string]protocol.RowTag` 回调传入，在 `sBoot` 拍好后用**同一份 `sBoot`** 算 `tags` 再打标发布 diff，更彻底同源！采用签名：`ExportBootstrap(ctx, deps PublisherDeps, uid string, tagsFn func(snap snapshot.Snapshot) map[string]protocol.RowTag, loadSnap SnapshotProvider)`）：
       - `PublishChanges` 若发了新批次则已推进 `last_published_batch_seq` 和 `last_changes_key` 与 `snapshot_row_hash`；若 `sBoot` 与现有指纹无 diff 未发新批次则游标保持当前值（指纹仍等于 `sBoot`）。两者完成后重读 `store.GetBatchCursors` 拿当前 `(issued, publishedSeq, lastChangesKey)` 校验 `publishedSeq` 对应游标有效（注意边界：全新库首次导出且 10 表全空 → `PublishChanges` 无 diff 不发批次，`publishedSeq=0`、`lastChangesKey=""` 也是合法游标，bootstrap 照样可导）。
    4. 用内存中**同一份 `sBoot`** 调 `ToTablesMap`（`snapshot.Snapshot` 方法）序列化 `BootstrapEnvelope`：`{v:1, epoch: deps.Epoch, batchSeq: publishedSeq, lastChangesKey: lastChangesKey, createdAt: deps.Now().Unix(), tables: ...}` → `json.Marshal` → gzip 压缩到内存 `bytes.Buffer`（`compress/gzip` 标准库，写后 `Close` flush）→ 生成 `relBootstrapKey = s3.BootstrapKey(deps.Now().UnixMilli())`（`snapshot/bootstrap-<13位ms>.json.gz`）→ `deps.S3.PutObject(ctx, relBootstrapKey, gzBytes, "application/gzip")`：
       - **若 bootstrap PUT 失败**：返回 error，**绝不去改 `manifest.json` 的 `bootstrapKey`**（旧 bootstrap 仍可用），也**不回滚 `snapshot_row_hash` 或 `last_published`**（指纹在 diff 发布时已正确推进，下轮重导只会因指纹已对齐少发一次 diff 并导出包含最新全量的 bootstrap，完全正确！单测验证此性质）。
    5. bootstrap PUT 成功后：本文件内直接用 `deps.S3.GetObject(ctx, s3.ManifestKey())` 读 `manifest.json` 解析为 `protocol.Manifest`（**不调用 `C12` `manifest.go` 的函数**，用标准库 `encoding/json` 直接读写以保持任务间无函数依赖）→ 仅更新 `m.BootstrapKey = relBootstrapKey` 与 `m.UpdatedAt = deps.Now().Unix()`（**保持 `m.Epoch`、`m.UID`、`m.SchemaVersion` 原样不动**；若 manifest 原本不存在则构造 `{v:1, uid:uid, epoch: deps.Epoch, schemaVersion:1, ...}`）→ `json.Marshal` → `deps.S3.PutObject(ctx, s3.ManifestKey(), mBytes, "application/json")` PUT 回桶。
    6. 清理旧的 bootstrap 对象？方案没要求立即删旧 bootstrap（手机可能正按旧 `bootstrapKey` 下载中，删旧会导致下载 404 重试失败）→ **不删旧 bootstrap 对象**（保留最近历史，P1 量极少；如需清理交由人工后续低频运维），在注释说明此原因。
- 验收信号：
  - `cd sync-daemon && go test -race ./internal/changes -run TestExportBootstrap -v` 全过。
  - 单测（fake S3 + 计数 `loadSnap` 闭包）：① 预置 fake `s3` 内 `manifest.json` `epoch=3`、`uid="u1"`、旧 `bootstrapKey="snapshot/bootstrap-old.json.gz"`；调 `ExportBootstrap` → 统计 `loadSnap` 被调用次数**恰好等于 1**（证明拍一次快照同源生成 diff 与 bootstrap！）；gunzip 桶内新 bootstrap → 解析 JSON 断言 `epoch==3`、`batchSeq` 等于当前 `last_published_batch_seq`、`lastChangesKey` 等于当前 `last_changes_key`、且 `tables` 序列化结果与传给 `PublishChanges` 的那份快照 `ToTablesMap` **深度相等**；桶 `manifest.json` 的 `bootstrapKey` 已指向新对象且 **`epoch` 仍为 3 未被重置**；② `sBoot` 含多行变化时先发出对应 diff `changes` 批次再生成 bootstrap，bootstrap 的 `batchSeq` == 该 diff 批次 `batchSeq`；③ 桶内已有一个遗留 `pending_batch`（模拟上次中断）→ 调 `ExportBootstrap` 先把它 `FlushPendingBatch` 重发清掉（检查调用顺序：第一次 `changes/` PUT 是重发遗留 key，之后才导 bootstrap）；若遗留 `pending_batch` PUT 持续失败 → `ExportBootstrap` 返回 error 且不导出 bootstrap、不改 `manifest.bootstrapKey`；④ 注入新 bootstrap PUT 返回 500 → 返回 error，桶内 `manifest.json` 的 `bootstrapKey` **仍是旧值**未被破坏，而 `last_published_batch_seq`/`snapshot_row_hash` 保持已推进的正确状态（下轮重导幂等成功）。

#### C12 · `manifest` 初始化/epoch 保持与 `confirm/` 消费即删闭环
- 规模：M
- 实现文件（2）：
  - `sync-daemon/internal/changes/manifest.go`（新增）
  - `sync-daemon/internal/changes/confirm.go`（新增）
- 测试文件：`sync-daemon/internal/changes/confirm_test.go`
- 前置依赖：C01, C04, C05, P02, P05
- 可并行：A01–A27、B01–B05、C02、C03、C06–C11、C13、C15、P03、P04、P06、U01–U07、Z01
- 内容要点：
  - `manifest.go`：
    - `EnsureManifest(ctx context.Context, client s3.API, uid string) (protocol.Manifest, error)`：`client.GetObject(ctx, s3.ManifestKey())`：若 `errors.Is(err, s3.ErrNotFound)` → 构造 `protocol.Manifest{V:1, UID:uid, Epoch:1, SchemaVersion:1, BootstrapKey:"", UpdatedAt:time.Now().Unix()}` → JSON marshal `PutObject(..., "application/json")` 上传并返回；若其他 err 返回 err。已存在 → 解析 JSON 校验 `V == 1` 且 `SchemaVersion == 1`（不支持返回明确错误停同步）→ **原样返回，绝不重置 `epoch`**。
    - `SaveManifest(ctx context.Context, client s3.API, m protocol.Manifest) error`：更新 `m.UpdatedAt`（若调用方需要）或直接序列化上传（导出供 `main.go`/`daemon` 使用，本文件内聚）。
  - `confirm.go`：`type ConfirmDeps struct { Store *state.Store; S3 s3.API; API ezapi.API; Epoch int64; Now func() int64 }`；导出 `ProcessConfirms(ctx context.Context, deps ConfirmDeps) (processed int, err error)`（要求调用方已持 `flock`）：
    - `deps.S3.ListObjects(ctx, s3.ConfirmPrefix(), "")`（接口内部全分页；若有 `startAfter` 参数版本按 P02 `ListObjects(ctx, prefix, startAfter)` 三参签名传空串 `""`）→ 收集所有 `.json` key 排序保证处理顺序稳定。注意 `confirm/` 下 key 形如 `confirm/<deviceId>/<ts>-<rand>.json`：剥掉 `confirm/` 前缀后按 `/` split 必须恰好 2 段（`dev`、`file`），`ValidateDeviceID(dev)` 合法、否则**跳过记 warn 不处理也不删除**（防误删奇怪对象）。
    - 逐个 GET confirm 对象：`errors.Is(err, s3.ErrNotFound)` → 跳过（已消费）；其他网络错误 → 返回 error 本轮中止后续。反序列化 `protocol.ConfirmEnvelope`：若解析失败或 `env.DeviceID != devFromKey` → 记 warn 跳过**不删除**该 confirm（防把 A 的 confirm 内容用于 B）；若 `env.Epoch != deps.Epoch` → 直接 `DeleteObject` 删除该过期 epoch confirm（**绝不改账本**）后继续下一个。
    - 合法 confirm 处理（严格顺序）：
      1. **先写 `state.db` 事务**（`store.WithTx`）：对 `env.AckedSeqs` 与 `env.IgnoredSeqs` 合并的 seq 集合（去重、过滤 `seq > 0`）分块（每块 ≤200 个防 SQLite 变量数上限）执行参数化 `UPDATE replay_ledger SET confirmed = 1 WHERE device_id = ? AND seq IN (?,...)`（`device_id` **强制用 URL 路径解析出的 `dev`**，SQL `WHERE` 限定该 `device_id`，因此即使 payload 篡改也**绝改不到其他设备的同 seq 行**；账本不存在的 seq `RowsAffected=0` 自然忽略不报错；**只置 `confirmed=1` 不修改 `status`**）。事务必须 `Commit` 成功后才能继续下面步骤。
      2. 删除桶内 acks：对 `ackedSeqs ∪ ignoredSeqs` 去重后的每个 `seq` 调 `DeleteObject(s3.AckKey(dev, seq))`（404 幂等）。
      3. 对 `ignoredSeqs` 中每个 `seq` 做额外清理（`ackedSeqs` 绝不走这些步骤！）：
         - `DeleteObject(s3.OutboxKey(dev, seq))`（清理桶内残留未回放 outbox）。
         - 查询 `state.db` 该 `(dev, seq)` 账本的 `uploaded_picture_ids`（用 `store.DB().QueryRowContext` 在本文件写 SQL）→ 反序列化 JSON 字符串数组 `picIDs`：若长度 > 0 → 调 `deps.API.RemoveUnusedPicture(ctx, picIDs)`（服务端只软删 `transaction_id=0` 的未关联图片，已入账图片服务端自会拒绝删除）；遍历 `picIDs` 调 `store.GetStagingKeyByServerPictureID` 找到对应 `staging_key` → `deps.S3.DeleteObject` 删除七牛 `staging_pictures/...` 暂存对象。
      4. **最后才 `DeleteObject` 该 `confirm/` 对象本身**（消费即删，`processed++`）。
      - 上述 2–4 任意 DELETE 或 RemoveUnused 步骤返回非 NotFound 错误时：**立即中止本条 confirm 的后续步骤并保留该 `confirm/` 对象不删**（记录 error 后返回或继续下一条由外层选择——本实现返回 `(processedSoFar, err)` 下轮重试；因为第 1 步账本已 `confirmed=1` 且各 DELETE 均幂等，下轮重读同一 confirm 重跑全部幂等无副作用）。
- 验收信号：
  - `cd sync-daemon && go test -race ./internal/changes -run 'TestManifest|TestConfirm' -v` 全过。
  - 单测（fake `s3.API` 内存 map + 可编程在某次 Delete 注入错误 + mock `ezapi.API` 记录 `RemoveUnusedPicture` 参数 + 真 `state.db`）：① 桶内无 `manifest.json` → `EnsureManifest` 写 `epoch=1`；预置 `manifest.json` `epoch=5` → 再调 `EnsureManifest` 后桶内 manifest `epoch` 仍为 **5**；② 账本案 A：`devA seq=1`（`status='success'`、`uploaded_picture_ids='["p1"]'`）与 `devB seq=1`（`status='success'`）两条记录，桶内放 `confirm/devA/...json`（`deviceId='devA'`、`ackedSeqs:[1, 999]`、`ignoredSeqs:[]`）→ 跑后：只有 `devA seq=1` 的 `confirmed` 变 `true` 且 `status` 仍为 `'success'`，`devB seq=1` 的 `confirmed` **仍为 false**，不存在的 `seq=999` 忽略不报错；`acks/devA/000000000001.json` 被删、该 confirm 被删、`RemoveUnusedPicture` **未被调用**（`ackedSeqs` 不清图片）；③ `ignoredSeqs` 场景：`devA seq=2` 带 `uploaded_picture_ids` → 跑后 `confirmed=true`（status 仍原值）、桶 `acks/devA/...2` 删除、桶 `outbox/devA/...2` 删除、`RemoveUnusedPicture` 收到对应 pictureIds、对应 `staging_pictures` 对象被 DELETE、confirm 被删；④ 伪造 `confirm/devB/xxx.json` 但信封里 `deviceId="devA"`（目录与信封不符）→ **不处理**（devA 账本 `confirmed` 不变）且该 confirm **未被删除**；
  - ⑤ 过期 epoch confirm（`epoch` 小于当前）→ 直接 DELETE 且账本 `confirmed` 不变；⑥ 崩溃窗口恢复：用故障注入让 `DeleteObject` 在“删除 `acks/` 时”第一次返回网络错误 → `ProcessConfirms` 返回 error 且 **`confirm/` 对象仍在桶里**（账本 `confirmed` 已提交为 1）；去掉故障再跑 `ProcessConfirms` → 幂等完成删光 acks 与 confirm、账本仍只有 1 行、`RemoveUnusedPicture` 对 `ignoredSeqs` 幂等无害；>1050 个 seq 的 confirm 分块 UPDATE 不触发 SQLite 参数上限错误。

#### C13 · D15 账本驱动 ack 补发、`daemon_state` 镜像与 `state.db` 每日私有桶备份
- 规模：M
- 实现文件（2）：
  - `sync-daemon/internal/changes/ackRepair.go`（新增）
  - `sync-daemon/internal/changes/backupState.go`（新增）
- 测试文件：`sync-daemon/internal/changes/ackRepair_test.go`
- 前置依赖：C01, C05, P02, P03
- 可并行：A01–A27、B01–B05、C02–C04、C06–C12、C15、P04–P06、U01–U07、Z01
- 内容要点：
  - `ackRepair.go`：
    - `RepairMissingAcks(ctx context.Context, store *state.Store, client s3.API) (repaired int, err error)`：`client.ListObjects(ctx, "acks/", "")`（全分页）→ 建 `existing map[string]struct{}`（存相对 key）→ 用 `store.DB().QueryContext` 查 `SELECT device_id, seq, ack_body FROM replay_ledger WHERE confirmed = 0`（含 `status='success'` 与 `'failed'`）→ 对每行 `key := s3.AckKey(deviceID, seq)` 若不在 `existing` → 把 `ack_body` **原字符串字节 `[]byte(ackBody)`**（不重新 `json.Marshal` 结构体，保证字节与最初生成完全一致）`PutObject` 到该 key（Content-Type `application/json`）→ `repaired++`；PUT 失败记录并返回 error（已补发的成功，下轮 LIST 会跳过不再补）。
    - `MirrorDaemonState(ctx context.Context, store *state.Store, client s3.API, epoch int64) error`：读 `store.GetBatchCursors` 得 `issued, _, lastChangesKey` → 序列化 `protocol.DaemonStateFile{V:1, Epoch:epoch, LastIssuedBatchSeq:issued, LastChangesKey:lastChangesKey, UpdatedAt:time.Now().Unix()}`（确认 `DaemonStateFile` 字段名与 `C05` 一致）→ PUT 固定相对 key `s3.DaemonStateKey()`（`daemon_state.json`）。供 `C14` 每轮末尾调用保持高水位新鲜。
  - `backupState.go`：
    - `BackupStateDBIfDue(ctx context.Context, store *state.Store, stateDBPath string, client s3.API, now time.Time) (bool, error)`：读 `daemon_meta`（本文件内直接 SQL 查 `SELECT value FROM daemon_meta WHERE key=?` 或调 `C04 GetMeta`——`C04` 是前置已完成可自由调用其导出函数，调 `store.GetMeta`/`SetMeta` 即可，不再写重复 SQL）：
      - 解析 `last_backup_at`（Unix 秒）：若 `> 0` 且 `now.Unix() - lastBackupAt < 86400` → 直接返回 `(false, nil)`（未满 24h 不备份）。
      - 计算当前变更指纹 `sig`：`SELECT COUNT(*), COALESCE(MAX(replayed_at),0), COALESCE(SUM(seq),0) FROM replay_ledger` 的值拼字符串 + 当前 `last_issued_batch_seq` → 若 `sig` 等于 `last_backup_signature` 且 `lastBackupAt > 0` → 无变更不备份返回 `(false, nil)`（即使已满 24h）。
      - 需要备份：在 `os.MkdirTemp("", "ebk-statebak-")` 临时目录内调 `P03 snapshot.OnlineBackupSQLite(stateDBPath, tmpDB)` 在线备份 daemon 自己的 `state.db`（WAL 库 Online Backup API 可正确读一致性快照）→ `snapshot.CheckIntegrity(tmpDB)` 必须通过 → gzip 压缩内存字节 → `relKey := fmt.Sprintf("daemon-backup/state-%s.db.gz", now.Format("2006-01-02"))` → `client.PutObject`（同日同 key 覆盖幂等）→ 成功后 `LIST` 相对前缀 `"daemon-backup/"` 全分页 → 过滤以 `"daemon-backup/state-"` 开头且 `.db.gz` 结尾的 key 按字符串升序排序（`YYYY-MM-DD` 字典序即日期序）→ 若总数 `> 7` 删除最旧的前 `len(keys) - 7` 个 key → 更新 `daemon_meta` 的 `last_backup_at` 与 `last_backup_signature`（`store.SetMeta`）→ `defer cleanup()` 清临时目录 → 返回 `(true, nil)`。任何一步失败不更新 `last_backup_at`，下轮重试。
- 验收信号：
  - `cd sync-daemon && go test -race ./internal/changes -run 'TestRepairMissingAcks|TestMirrorDaemonState|TestBackupStateDB' -v` 全过。
  - 单测：① 账本预置 3 行：`confirmed=0` 的 success（`ack_body` 为带特定键序的 JSON 字符串）1 行、`confirmed=0` 的 failed 1 行、`confirmed=1` 1 行；桶内只放第 1 行的 ack → 跑 `RepairMissingAcks` 后：返回 `repaired == 1`（只补 failed 那行），补发的 PUT 字节与该行账本 `ack_body` **逐字节相等**，`confirmed=1` 的那行没有重新 PUT；第二次再跑 `repaired == 0` 桶内 0 次新 PUT；② 预置桶内 `acks/` 有 1200 个历史 key 且 fake `ListObjects` 强制每次只返回 100 个（分页）→ 验证跨分页判断 `existing` 正确不误补已存在的 ack；③ `MirrorDaemonState` 后 GET `daemon_state.json` 内容字段与 `GetBatchCursors` 一致；④ `state.db` 备份：首次调用（`last_backup_at=0`）生成桶内 `daemon-backup/state-<今天>.db.gz`，下载 gunzip 后用 sqlite 打开 `PRAGMA integrity_check` 返回 `ok`；紧接着 5 分钟后再调 → 返回 `false` 不再上传；把 `last_backup_at` 改成 25 小时前但账本/seq 无任何变化再调 → 返回 `false`；插入一条新账本记录后再调 → 上传新备份成功；预置 `daemon-backup/` 下另有 8 个不同日期的旧备份文件（共 9 个 key）→ 跑完备份后 LIST 统计 `daemon-backup/` 剩余**恰好 7 个**且最新日期保留、最旧 3 个被 DELETE。

#### C14 · `internal/daemon`：非阻塞 `flock`、单轮主流程步骤 0–5 编排与 inbox 持锁指令消费
- 规模：M
- 实现文件（3）：
  - `sync-daemon/internal/daemon/lock.go`（新增）
  - `sync-daemon/internal/daemon/cycle.go`（新增）
  - `sync-daemon/internal/daemon/inbox.go`（新增）
- 测试文件：`sync-daemon/internal/daemon/cycle_test.go`
- 前置依赖：C03, C05, C06, C08, C09, C10, C11, C12, C13
- 可并行：A01–A27、B01–B05、C15、P06、U01–U07、Z01
- 内容要点：
  - `lock.go`：非阻塞单实例文件锁（macOS 原生 `syscall.Flock` 零第三方库）：`type Lock struct{ f *os.File }`；`AcquireLock(stateDir string) (*Lock, error)`：`os.MkdirAll(stateDir, 0700)` → 打开 `filepath.Join(stateDir, "state.db.lock")`（`os.O_CREATE|os.O_RDWR, 0600`）→ `syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)`：失败立即关闭 fd 并返回包装哨兵错误 `ErrLockBusy`（用 `errors.Is` 可判定）→ 成功返回 `*Lock`。`Release() error` 调 `LOCK_UN` 并关闭文件（**只释放锁不删 `state.db.lock` 文件**——删锁文件会导致 inode 竞态经典 bug，注释写明）。提供 `IsLockBusy(err) bool`。
  - `cycle.go`：定义 `RunnerDeps`（含 `Cfg *config.Config`、`Store *state.Store`、`S3 s3.API`、`API ezapi.API`、`LoadSnapshot replay.LoadSnapshotFunc`、`Now func() time.Time`、`ForceExportBootstrap bool`、`OnStep func(step string)`）与辅助构造函数：
    - `NewDefaultLoadSnapshot(prodDBPath string) replay.LoadSnapshotFunc`：返回闭包：每次在 `os.MkdirTemp("", "ebk-dbsnap-")` 建临时目录 → `defer cleanup()` → `snapshot.OnlineBackupSQLite(prodDBPath, filepath.Join(dir, "snap.db"))`（**只读生产库 Online Backup**，绝不碰 `-journal`）→ `sql.Open("sqlite3", tmpPath+"?mode=ro")` → `snapshot.ReadSnapshotTables(ctx, db)` → 关闭并清理。这样把 P03/C06 组合在一个地方，`replay`/`changes` 包都不需要自己关心文件路径。
    - `RunOnce(ctx context.Context, deps RunnerDeps) (ran bool, report map[string]any, err error)`：先 `AcquireLock(deps.Cfg.StateDir)`：若 `IsLockBusy(err)` → **立即返回 `(false, nil, nil)`**（`main.go` 收到 `ran=false` 直接 exit 0 不报错不堆积）；拿到锁 `defer lock.Release()` → 调内部 `runLockedCycle` 返回。
    - `runLockedCycle` 严格按方案 §8.3 顺序执行（每步开始调 `deps.OnStep`（若非 nil）记录步骤名便于测试断言顺序）：
      0. `manifest`：`changes.EnsureManifest` 读/建 `manifest.json`（若 `manifest.SchemaVersion != 1` 返回错误停同步）→ `epoch := manifest.Epoch`。随后步骤 0 内部未决恢复：`store.ReconcileLedgerMutex` → `replay.RecoverInFlight`（含 `known_server_id` 非空自动快照读回补账本、`posting` 转 `unknown`、两类 unknown 快照只读查证写 `candidate_json`——覆盖方案步骤 0 与步骤 1；`OnStep("recover")` 与 `OnStep("probe_unknown")` 可分两次记录或合并记 `recover`，在报告里写明）→ `changes.FlushPendingBatch`：**若重发 `pending_batch` 失败 → 标记 `changesBlocked = true` 记 warn，不中断主流程继续往下走**（否则后续已知成功 ack 发不出，违反方案约束）。
      - `probe_schema`（§12 前置门控）：在回放前用 `LoadSnapshot` 拍一份快照或另开快照连接调 `snapshot.ProbeSchema`（若 `LoadSnapshot` 只返回 `Snapshot` map 无法跑 `PRAGMA table_info`，则本步骤用 `snapshot.OnlineBackupSQLite` 单独打开一次快照 DB 跑 `ProbeSchema` 后清理——写清在 `cycle.go` 内用专用 `ProbeProductionSchema(ctx, prodDBPath)` 函数（定义在 `cycle.go`）实现：Backup 快照到临时文件 → `ProbeSchema` → 清理；若 `missingCritical` 非空 → **返回错误本轮立即停同步**（0 POST、0 changes 发布），若 `unknownNewCols` 非空只记 warn 日志继续）。
      - `inbox`：调本文件包的 `processInboxCommands`（在持锁状态下执行人工指令，先于回放新 outbox，人工绑定/确认未建账的结果先行落账）。
      - `confirm`（步骤 2）：`changes.ProcessConfirms`（**先于回放 `outbox`**，保证手机已确认或放弃的 seq 先处理）。
      - `replay`（步骤 3）：`replay.RunReplayStage`（内部候选队列、图片搬运、`MODIFY_BALANCE` 预检、串行 POST、D14 统一读回写账本发 ack、遇 `unknown` 只暂停后续新交易 POST 不阻塞后续步骤）；返回的 `UnknownStopped` 记入 report **不 return error 阻断步骤 4/5**（使已成功项 ack 与 `hold` 标 changes 照常发布）。注意 `replay.RunReplayStage` 内如果还没做 `MODIFY_BALANCE` 预检快照则它内部处理；`deps` 转换 `replay.ReplayDeps{Store, S3, API, LoadSnapshot, Epoch: epoch, Now, Logger}`。
      - `changes`（步骤 4）：若 `!changesBlocked` 且当前无遗留 `pending_batch` → 拍 `S_now` 快照 → `tags := replay.BuildReplayAndHoldTags(ctx, store, S_now)` → `changes.PublishChanges(ctx, pubDeps, S_now, tags)`；随后 `changes.MirrorDaemonState` 写 `daemon_state.json` 高水位（无 diff 时也刷新高水位时间戳）。若 `manifest.BootstrapKey == ""` 或 `deps.ForceExportBootstrap` → 在步骤 4 成功后调用 `changes.ExportBootstrap`（`tagsFn` 传入闭包 `func(snap) { return replay.BuildReplayAndHoldTags(ctx, store, snap) }` 与 `loadSnap` 保证同源）导 bootstrap 并更新 manifest。
      - `repair_acks`（步骤 5）：`changes.RepairMissingAcks`（D15 账本驱动补发漏掉的 ack）。
      - `backup`（常规保护）：`changes.BackupStateDBIfDue`（每日最多一次 `state.db` 备份；失败只记 warn 不让整轮失败）。
      - 任一步骤的普通错误（除 `probe_schema` 关键列缺失、`manifest` 协议不兼容外）都记入 `report["errors"]` 并尽量继续后续只读/收尾步骤，函数最后若发生致命错误返回 err 供日志记录（锁在 defer 中释放）。
  - `inbox.go`：消费 `<stateDir>/inbox/` 下的 `.json` 命令文件（**只读该目录顶层文件**，忽略 `.` 开头的隐藏临时文件和子目录）：按文件名升序排序（文件名 `<unixMs>-<id>.json` 天然按时间序）→ 逐个 `os.ReadFile` + `json.Unmarshal` 成 `protocol.InboxCommand` → 校验 `cmd.DeviceID`/`Seq` 基本非空 → 调用 `replay.ExecuteManualCommand(ctx, replayDeps, cmd)`（**此处正处于持 `flock` 的主循环内，天然串行执行所有人工写指令**）→ 成功则 `os.MkdirAll(inbox/done, 0700)` 并 `os.Rename` 移入 `inbox/done/`；失败则将错误文本经 `config.Redact`（用 Cfg 中的密钥）写入内存后**把该 `.json` 文件 rename 移入 `inbox/failed/` 目录**并在同目录写一个同名 `.err.txt`（含脱敏原因与时间戳），使坏命令不会在下轮主循环被无限重试，同时保留在 `inbox/failed/` 供人工查看。
- 验收信号：
  - `cd sync-daemon && go test -race ./internal/daemon -v` 全过；`go test ./...`（在 `sync-daemon` 根）全绿。
  - 单测（全部用 `t.TempDir()` 隔离 `stateDir` 与生产副本 DB 路径、fake S3 内存 map、本地 `httptest` mock 后端 API）：① `AcquireLock` 后第二协程/对象再 `AcquireLock` 同一 `stateDir` 立即返回 `ErrLockBusy`（不阻塞等待超过 50ms）；`RunOnce` 在锁被占时返回 `ran=false, err=nil` 且后端收到的 POST 为 **0 次**；释放锁后再跑正常拿到锁；② **顺序断言**：桶内同时预置 1 个合法 `confirm/` 对象与 1 个待回放 `outbox/` 对象 → `RunOnce` 后通过 `OnStep` 日志与 fake API/S3 事件时间线证明 `ProcessConfirms` 处理完 confirm 早于对 outbox 的第 1 次交易 POST；`changes` 批次发布在回放之后；③ **故障隔离**：人为在 `state.db` 写入一个 `pending_batch` 并 mock S3 对该 key PUT 持续 500 → `RunOnce` 跑完：`changes` 没有发新批次（桶内 `changes/` 只有该遗留 key）、但回放成功的 ack **照常 PUT 进桶**（回放没有被 changes 阻塞拖死）；④ `unknown` 时不阻塞收尾：第 1 笔 POST 成功、第 2 笔 mock 500（unknown）→ 第 2 笔不再发、第 3 笔不发，第 1 笔 ack 入桶，`changes` 发布的批次里能找到该未决项的 `hold` 标行；⑤ 人工指令串行：往 `inbox/` 放 1 个合法 `bind_tx` JSON 与 1 个参数非法/失败指令 JSON → 跑完 `RunOnce`：合法指令已执行（账本 `success`、`in_flight` 清空）且文件移入 `inbox/done/`，失败指令移入 `inbox/failed/` 并生成 `.err.txt`（且文件不含密钥子串），下一轮 `RunOnce` **不再重复执行**失败指令（执行计数不增加）；
  - ⑥ `probe_schema`：临时生产副本库模拟删掉 `transaction` 表一个 `CriticalCols` 列（重建表替换）→ `RunOnce` 返回错误停同步，桶内无新 outbox POST 与无新 changes 批次；给某表加一列未知新列 → 正常跑完返回成功。

#### C15 · `internal/status`：命令写 inbox、`--status` 只读报告、回环核查网页与配置二维码 PNG
- 规模：M
- 实现文件（3）：
  - `sync-daemon/internal/status/commands.go`（新增）
  - `sync-daemon/internal/status/report.go`（新增）
  - `sync-daemon/internal/status/server.go`（新增）
- 测试文件：`sync-daemon/internal/status/server_test.go`
- 前置依赖：C01, C05
- 可并行：A01–A27、B01–B05、C02–C04、C06–C14、P02–P06、U01–U07、Z01
- 内容要点：
  - `commands.go`：`EnqueueCommand(inboxDir string, cmd protocol.InboxCommand) (filename string, err error)`：校验 `cmd.Type ∈ {"bind_tx","replay_once","return_failed","bind_pic","retry_pic_upload","abandon_pic_and_fail"}`、`cmd.DeviceID` 非空且不含 `:`、`cmd.Seq > 0`；按类型校验必填字段：`bind_tx` 需 `cmd.ServerID != ""`，`bind_pic` 需 `cmd.PictureID != ""`；`cmd.ID` 为空时用 `fmt.Sprintf("%d", time.Now().UnixNano())` 生成，`cmd.CreatedAt` 为 0 时填当前 Unix 秒 → `os.MkdirAll(inboxDir, 0700)` → 目标文件名 `fmt.Sprintf("%d-%s.json", time.Now().UnixMilli(), 安全化id)`（`id` 只允许 `[A-Za-z0-9_-]` 否则重新生成纯时间戳 id 防路径穿越）→ 先写同目录隐藏临时文件 `.cmd-<rand>.tmp`（`0600`）→ 写入 JSON 字节并关闭后 **`os.Rename` 原子改名**成最终 `.json` 文件名（保证 `C14` 主循环永远读不到半写入 JSON）→ 返回文件名。
  - `report.go`：`BuildStatusReport(ctx context.Context, db *sql.DB) (*StatusReport, error)`（**参数直接收 `*sql.DB`**，使持锁 store 的 `store.DB()` 和 `main.go` 用 `?mode=ro` 打开的只读连接都能调用）：只执行 `SELECT` 查询（绝不写库）：
    - 查 `in_flight` 全表按 `device_id, seq` 排序 → 解析 `payload_json` 摘要与 `candidate_json`（解析成通用 `map[string]any` 结构，页面按 `kind` 或 `stage` 区分交易候选/图片候选展示）；
    - 查 `replay_ledger` 最近 20 条（`ORDER BY replayed_at DESC, device_id, seq DESC`）摘要（不含完整大 JSON 只带必要摘要字段与 `confirmed`）；
    - 查 `pending_batch` 是否存在及 `batch_seq`；`SELECT` 失败返回 error。
    - `RenderStatusText(w io.Writer, r *StatusReport)` 输出适合终端阅读的纯文本摘要（供 `--status` 打印，**不打印任何完整凭据字段**）。
  - `server.go`：
    - `NewStatusHandler(store *state.Store, inboxDir string, extraFailedDir string, qrPayloadFunc func() ([]byte, error), afterEnqueue func()) http.Handler`（`extraFailedDir` 可传 `filepath.Join(inboxDir, "failed")` 显示最近失败命令提示；`afterEnqueue` 非 nil 时在成功入队后调用——生产注入一个异步启动 `sync-daemon --once` 的函数，子进程自己抢 `flock` 不绕过锁；测试传 nil 或 mock spy）。
    - 路由：
      - `GET /`：用 **`html/template`**（标准库自动上下文转义防 XSS！用户 `comment`/`notes` 必须转义）渲染内嵌 HTML 模板，分两个独立 `<section>`：① “交易创建未决核查（transaction unknown）”（只列 `stage='transaction'` 的行，展示 `device_id`、`seq`、`local_id`、业务时间 `req_time_sec` 格式化、提交墙钟时间 `submitted_at`、`state`、错误摘要、候选表格：候选主腿 `serverId`、时间、账户、金额、分类、`comment`、`notes`，每行一个 radio `name="bind-<dev>-<seq>"` 供选择要绑定的 `serverId`，以及“绑定所选已入账”(type=`bind_tx`)、“新快照复查后重放一次”(type=`replay_once`)、“确认未创建并标失败”(type=`return_failed`) 三种表单按钮）；② “图片上传阶段未决核查（picture_upload unknown）”（只列 `stage='picture_upload'` 的行，展示 `staging_key`、`client_session_id`、近期 `transaction_id=0` 图片候选 `pictureId`/创建时间，提供“绑定所选图片”(type=`bind_pic`)、“确认未上传并重试上传”(type=`retry_pic_upload`)、“放弃整笔标失败”(type=`abandon_pic_and_fail`) 按钮——**图片阶段不出现绑定交易 `serverId` 的表单**）。另展示 `pending_batch` 状态、最近账本与 `inbox/failed` 文件列表提示。页面顶部显著提示“本页只写命令到本地队列，由持锁主循环串行执行”。附链接 `/qr` 查看导入二维码。
      - `POST /command`：解析 form（`ParseForm` 限制 body 大小 `http.MaxBytesReader` 64KB）→ 构造 `protocol.InboxCommand{Type: form.Type, DeviceID: form.DeviceID, Seq: strconv.ParseInt(form.Seq,...), ServerID: form.ServerID, PictureID: form.PictureID, StagingKey: form.StagingKey, CreatedAt: now}` → **只调用 `EnqueueCommand`** 写 `inbox/` 文件（**绝不直接写 `state.db`、绝不直接调 `ezapi` 发 POST**）→ 若 `afterEnqueue != nil` 异步安全调用一次（recover panic）→ 响应 `303 See Other` 跳回 `/`（或 `Accept: application/json` 时返回 JSON `{"queued":true,"file":filename}`）。参数不合法返回 400 不写入文件。
      - `GET /qr`：极简 HTML 页显示 `<img src="/qr.png" alt="配置二维码">` 与警告文案“二维码含桶读写密钥，仅限本机本人查看，切勿截图外传或提交到仓库”。
      - `GET /qr.png`：调 `qrPayloadFunc()` 得配置 JSON 字节（**只在内存使用**）→ `qrcode.Encode(string(payloadBytes), qrcode.Medium, 360)` 生成 PNG 字节 → 写 `Content-Type: image/png` 响应输出（**绝不把 PNG 或 payload 写入仓库/临时公开文件或日志**）。
    - `StartStatusServer(ctx context.Context, listenAddr string, handler http.Handler) error`：先用 `net.SplitHostPort` 解析 host（支持 `127.0.0.1`、`localhost` 解析后的 IP），要求解析出的 IP `IsLoopback()` 为 true（拒绝 `0.0.0.0`、`::`、`192.168.x.x` 等非回环地址直接返回 error）→ `http.Server` ListenAndServe，`ctx.Done()` 时 `Shutdown` 优雅关闭。
- 验收信号：
  - `cd sync-daemon && go test -race ./internal/status -v` 全过。
  - 单测（`httptest.NewRecorder`/`httptest.NewServer` + `t.TempDir()` 的 inbox 目录 + 临时 `state.db`）：① 预置一条交易 `in_flight`（`stage='transaction'`，payload/candidate 中 `comment` 故意写 `<script>alert(1)</script>`）和一条图片 `in_flight`（`stage='picture_upload'`）→ `GET /` 返回 200 且 HTML 中**不含未转义的 `<script>alert(1)</script>`**（包含 `&lt;script&gt;`），两个 `<section>` 各自只出现对应阶段的 `seq` 标识，图片区块的表单里不含 `name="type"` 值为 `bind_tx` 的按钮；② 对 `POST /command` 提交 `bind_tx`（合法参数）→ 返回 303，`state.db` 账本与 `in_flight` **完全未变**（断言行数与字段和请求前一致），而 `inbox/` 目录新增了恰好 1 个 `.json` 文件且内容解析为 `InboxCommand` 字段全部正确（先写 `.tmp` 再 rename，目录中无遗留 `.tmp` 文件）；若 `afterEnqueue` 传了 spy 则调用 1 次；③ 非法 `type` 或 `seq=-1` 或路径穿越 `id` 的 `POST /command` → 返回 400 且 `inbox/` 无新文件；④ `GET /qr.png`（mock `qrPayloadFunc` 返回固定 JSON）→ 状态码 200、`Content-Type` 为 `image/png`、响应体以 PNG 魔数 `\x89PNG\r\n\x1a\n` 开头且 `png.Decode` 能成功解码非空白图像；⑤ `StartStatusServer` 对 `"0.0.0.0:18999"` 返回错误拒绝启动，对 `"127.0.0.1:0"` 正常监听并可通过回环访问（用随机空闲端口测试后 Shutdown）；⑥ `RenderStatusText` 输出不含测试密钥子串，`EnqueueCommand` 文件名严格匹配 `<13位数字>-<字母数字>.json`。

#### C16 · 正式二进制入口（`main.go`）与 `state.db` 灾备恢复/无备份 `epoch+1` 重建 CLI（`rebuild.go`）
- 规模：M
- 实现文件（2）：
  - `sync-daemon/cmd/sync-daemon/main.go`（新增）
  - `sync-daemon/cmd/sync-daemon/rebuild.go`（新增）
- 测试文件：`sync-daemon/cmd/sync-daemon/rebuild_test.go`
- 前置依赖：C03, C11, C14, C15, P04
- 可并行：A01–A27、B01–B05、P06、U01–U07、Z01
- 内容要点：
  - `main.go`：flags（全部用标准库 `flag`）：
    - `--config <path>`（默认 `~/.config/ebk-sync/config.yaml`）
    - `--once`（默认单轮：加载配置 → `config.Redact` 包装日志输出 → `state.Open` daemon `state.db` → 组装 `s3.Client`（P02，用 config 凭据）、`ezapi.Client`（P05）、`daemon.RunnerDeps`（`LoadSnapshot` 用 `daemon.NewDefaultLoadSnapshot(cfg.ProdDBPath)`）→ `daemon.RunOnce`：若 `ran==false`（`flock` 被占）**直接 `os.Exit(0)` 静默退出**；`report` 写日志后退出）
    - `--loop`：常驻循环，间隔取 `cfg.CronIntervalSec`（已被 config 强校验 `>= 300` 秒）；若 `cfg.StatusListen` 非空同时在该回环地址启动状态 HTTP 服务（`C15`，`afterEnqueue` 回调用 `go func(){ exec.Command(selfExe, "--once", "--config", cfgPath).Run() }()`——子进程自己抢 `flock`，有轮次在跑则立即退出不并发）
    - `--serve-status`：只启动回环核查状态页 + 后台按 `--loop` 规则定时跑轮（与 `--loop` 行为一致，方便一个命令常驻）
    - `--status`：只读模式——用 `sql.Open("sqlite3", "file:"+filepath.Join(cfg.StateDir,"state.db")+"?mode=ro&_busy_timeout=2000")`（不存在则提示尚未运行）调 `status.BuildStatusReport(ctx, db)` + `status.RenderStatusText` 输出后退出（**不抢写锁、不写 state.db**）
    - `--export-bootstrap`：拿 `flock` 后立即执行一次 `changes.ExportBootstrap`（需保证 manifest 已存在先 `EnsureManifest`）并更新 `manifest.bootstrapKey` 后退出，供用户首次给手机扫码前手动触发
    - 灾备恢复专用 flags（**全部要求同时显式传 `--i-understand-rebuild` 才执行，缺一拒绝并报用法说明**）：`--restore-state-from <state.db.gz 备份文件路径>`、`--clear-restored-flag`、`--rebuild-from-scratch`。
    - 入口日志与 panic recover 文本统一过 `config.Redact(errString, accessKey, secretKey, apiToken)` 脱敏，不打印凭据值。
  - `rebuild.go`：导出两个纯业务函数便于直接单测（内部都用 `daemon.AcquireLock` 检查独占 `flock`，抢不到返回 `ErrLockBusy` 拒绝执行，保证绝不在 daemon 运行时改库）：
    1. `RestoreStateFromBackup(ctx context.Context, stateDir string, backupGzPath string) error`（方案 §8.4.3 有备份恢复）：获取 `flock` → 若现有 `state.db` 存在则先 `os.Rename` 或复制保留为 `state.db.before-restore-<ts>`（连同 `-wal`/`-shm` 若存在一并安全改名归档，防旧 WAL 污染新库——归档 `-wal`/`-shm` 很重要！）→ 读 `backupGzPath` gunzip 写入临时文件后 `os.Rename` 原子替换为 `<stateDir>/state.db` → `state.Open` 打开它 → `store.SetStateDBRestoredFromBackup(ctx, true)`（**置 `state_db_restored_from_backup = true`**，使 `C08` 对桶内未命中账本 outbox 全部转 `unknown` 核查而非直接 POST）→ 释放锁返回。配套 `ClearRestoredFlag(ctx, stateDir) error`（人工核对完桶内残留后置回 `false`）。
    2. `RebuildStateFromScratch(ctx context.Context, deps RebuildDeps) (*RebuildSummary, error)`（方案 §8.4.3 无备份全毁人工重建；`RebuildDeps` 含 `Store?` 不用外部 store 自己开、`StateDir`、`S3 s3.API`、`LoadSnapshot replay.LoadSnapshotFunc`、`UID string`、`Now func() time.Time`；`replay.LoadSnapshotFunc` 类型可引用或定义本包同签名 func 类型——引用 `replay.LoadSnapshotFunc` 需要 import `replay` 包，C16 `Deps` 加上编译需要 `replay` 已在 `C14` 传递就绪，直接写 `import "sync-daemon/internal/replay"` 并在依赖栏补充 `C08`）：严格按 §8.4.3 第 1–6 步：
       - 获取 `flock`（defer 释放）。
       - **第 1 步 隔离并清空桶内未确认对象**：`LIST` 相对前缀 `"outbox/"`（全分页）→ 对每个 key GET 内容 → PUT 到 `quarantine/<YYYY-MM-DD>/<原相对key>` → PUT 成功后 DELETE 桶内原 `outbox` key；同样 `LIST` `"acks/"` 与 `"confirm/"` → GET 下载字节先写入本地 `<StateDir>/rebuild-backup-<ts>/`（保持子目录结构、`0600` 权限 `os.MkdirAll`/`os.WriteFile`）→ 再 DELETE 桶内 `acks/` 与 `confirm/` 对象。完成后**重新 LIST** 三个前缀断言均为空（若任一不为空返回 error 中止后续，绝不带残留启动）。
       - 读取旧 `manifest.json`（若存在拿 `m.Epoch` 与 `m.UID`，404 按 `oldEpoch=1`、`UID=deps.UID`）与桶内 `daemon_state.json`（`lastIssuedBatchSeq`，404 按 0）以及全分页 `LIST` `"changes/"` 解析所有合法 12 位 `batchSeq` 最大值 `maxChangesSeq` → 算 **`k0 = max(daemonLastIssuedSeq, maxChangesSeq) + 1000`**。
       - **第 2–3 步 新建 `state.db` 与高水位基线**：把旧 `<StateDir>/state.db`（若存在）连同 `-wal`、`-shm` 文件 `os.Rename` 改名为 `state.db.pre-rebuild-<ts>[后缀]`（防旧 WAL 残留）→ `state.Open` 全新 `state.db`（defer Close）→ 调用 `deps.LoadSnapshot(ctx)` 拍一份新生产库快照 `S_boot` → 在 `store.WithTx` 单事务内：写入全表基线 `snapshot_row_hash`（遍历 `S_boot` 所有表所有行计算 `snapshot.RowHash(row)`，主键 `(table_name, record_id)` 写表；`record_id` 用各行 PK 字符串）→ 写 `daemon_meta`：`last_issued_batch_seq = k0`、`last_published_batch_seq = k0`、`last_changes_key = ""`、`state_db_restored_from_backup = "false"`（**不往 `replay_ledger` 写任何假回放记录**）→ 提交。此基线保证手机导入新 bootstrap 后 daemon 不会因全表“指纹从无到有”重发一遍全库 `changes`。
       - **第 4–5 步 先更新 `manifest.epoch` 再导同源 bootstrap**：`newEpoch := oldEpoch + 1` → 先 PUT `manifest.json`（`{v:1, uid, epoch:newEpoch, schemaVersion:1, bootstrapKey:旧值, updatedAt}`）让 epoch 先升 → 用**同一份内存 `S_boot`** 序列化 `BootstrapEnvelope`（`v:1, epoch:newEpoch, batchSeq:k0, lastChangesKey:"", createdAt, tables`）→ gzip → PUT `snapshot/bootstrap-<tsMs>.json.gz` → 再 PUT 更新 `bootstrapKey` 后的 `manifest.json`。
       - 返回 `RebuildSummary{OldEpoch, NewEpoch: newEpoch, BaselineBatchSeq: k0, QuarantinedOutboxCount, ClearedAckConfirmCount}`（之后 daemon 正常跑 `--once` 时 `last_issued_batch_seq` 从 `k0` 递增新批次为 `k0+1` 严格大于 bootstrap 游标 `k0`；手机 `epoch` 检测到变化自动走情形 C）。
- 验收信号：
  - `cd sync-daemon && go build -o /tmp/ebk-sync-daemon-check ./cmd/sync-daemon && go test -race ./cmd/sync-daemon -v` 全过；`/tmp/ebk-sync-daemon-check --help` 正常打印 flags（测试后 Go 临时文件自行清理由 shell 用户处理，脚本内不留仓库二进制）。
  - 单测 `rebuild_test.go`（`t.TempDir()` 作 `StateDir`、fake `s3.API`、临时 SQLite 源库作 `LoadSnapshot` 数据源、预置 stateDir 下旧 `state.db` 和伪造 `-wal` 文件）：① `RebuildStateFromScratch`：预置桶内 `outbox/` 2 个对象、`acks/` 1 个、`confirm/` 1 个、`daemon_state.json` `lastIssuedBatchSeq=500`、`changes/` 最大 `batchSeq=620`、旧 `manifest.epoch=2` → 执行后断言：桶内 `outbox/`、`acks/`、`confirm/` 三个前缀 LIST **全部为空**；`quarantine/<日期>/outbox/...` 能找到被隔离的 2 个 outbox 内容副本；本地 `rebuild-backup-*/` 保存了被清的 ack/confirm 副本；新 `manifest.epoch == 3`；`state.db` 中 `last_issued_batch_seq == last_published_batch_seq == 1620`（`k0 = max(500,620)+1000`）且 `snapshot_row_hash` 已等于当前 `S_boot` 全量行数；新 bootstrap gunzip 后 `epoch==3`、`batchSeq==1620`、`lastChangesKey==""`；随后往源库新增 1 笔交易并跑一次正常 `changes.PublishChanges` → 新批次 `batchSeq == 1621`（严格大于 bootstrap 游标 1620）且只含那 1 笔增量 diff 而非全库重发；旧 `state.db` 与伪造 `-wal` 已被改名归档不存在冲突；② `RebuildStateFromScratch` 抢不到 `flock`（外部先持锁）→ 返回 `ErrLockBusy` 且桶内 outbox 未被改动；
  - ③ `RestoreStateFromBackup`：先备份当前 `state.db`（含特殊 ledger 行）到 `.gz` 文件，再往 `state.db` 写入不同数据 → 调 `RestoreStateFromBackup` 后库内容恢复为备份版、原 `-wal` 已归档无脏数据污染、`daemon_meta.state_db_restored_from_backup` 为 `"true"`，随后调 `C08` 逻辑入口验证未命中账本 outbox 不直接 POST；调 `ClearRestoredFlag` 后恢复为 `"false"`。

### Track B：Vite 离线构建变体与 Capacitor 壳 / APK（方案 §6.1、§6.2、§17 任务 9、§16.2.6）

> 本轨道所有 Capacitor npm 依赖只装在 `android-app/package.json`（**根 `package.json` / `package-lock.json` 零改动**）。涉及 `brew install` / `sdkmanager` 安装工具链的步骤执行前向用户确认。安卓真机需开启 USB 调试并用数据线连接本机（`adb devices` 能看到设备序列号且状态为 `device`）。

#### B01 · `vite.config.ts` 离线构建变体（`EBK_OFFLINE=1`）
- 规模：S
- 实现文件（1）：
  - `vite.config.ts`（修改，全程唯一写者）
- 测试文件：无（以真实构建命令与产物 grep 验收）
- 前置依赖：P01
- 可并行：A01–A27、B02、B04、C01–C16、P02–P06、U01–U07、Z01–Z04
- 内容要点：
  - 最小侵入修改现有 `vite.config.ts`（先读全文 `options` 与 `define`/`plugins`/`resolve` 现状再改，不删改原有注释与上游配置结构）：
    - 顶部定义 `const isOfflineBuild = process.env['EBK_OFFLINE'] === '1'`（注意根 `tsconfig.json` 有 `noPropertyAccessFromIndexSignature`？环境变量访问用 `process.env['EBK_OFFLINE']` 下标写法最安全，`vite.config.ts` 本身已用 `process.env`）。
    - `define` 中合并原 `defaultConfig` 或现有 `define` 对象，增加 `__EBK_OFFLINE__: JSON.stringify(isOfflineBuild)`（布尔字面量 `true`/`false` 直接内联给 Rollup 死代码消除）。
    - 插件列表里 `VitePWA({ ... })` 参数对象增加 `disable: isOfflineBuild`（VitePWA 官方 `disable` 选项：为 true 时不生成 `sw.js`、不注入 SW 注册代码；保留 `manifest.json` 生成无碍，也可在离线分支一并跳过 manifest 引用但无需改 html 模板）。确认原有 `VitePWA` 参数顺序与展开语法正确（把 `disable` 放配置对象末尾避免被后续键覆盖）。
    - `resolve`：若 `options` 里已有 `resolve` 字段则展开合并（先读 `vite.config.ts` 350–400 行确认是否有现有 `resolve.alias`），在 `isOfflineBuild` 为 true 时给 `resolve.alias` 追加数组或对象映射，将以下包名精确映射到 `path.resolve(__dirname, 'android-app/node_modules/<包名>')` 目录（数组形式 `{ find: /^@capacitor\/core$/, replacement: ... }` 用精确正则避免前缀误伤 `@capacitor/core/xxx` 子路径——**更稳写法：不用正则，用对象形式或数组精确字符串 find `'@capacitor/core'` 默认只匹配完整包名或带 `/` 子路径前缀由 Vite 处理，统一用数组 `{ find: pkgName, replacement: path.resolve(...) }` 并在验收构建实测 `@capacitor/core` 与插件 import 成功**）：`'@capacitor/core'`、`'@capacitor-community/sqlite'`、`'@capacitor/preferences'`、`'@capacitor/network'`、`'@capacitor/app'`、`'@capacitor/filesystem'`、`'@capacitor-community/secure-storage'`。
    - `build.outDir` 保持默认 `dist`（或现有 `buildDirectory` 值，读现有 `vite.config.ts` 确认实际 `outDir`——**前面核实 `buildDirectory` 变量若自定义了输出目录则 `B03` 必须读同一目录**：在本任务注释写明 `B03` 用的实际 `outDir` 绝对/相对路径），确保 `B03` 读取的是正确产物目录。
  - 本任务只改配置，不要求此时 `src/offline` 已被 `services.ts` 引用（`A27` 的 `route.ts` 等引用关系在 `U03`/`U07` 才挂上）。
- 验收信号：
  - 先确认 `android-app/node_modules` 若尚未安装（`B02` 未完成）也能跑：正常模式 `npx vite build` 成功，产物目录中生成 `sw.js` 与 `index.html`/`mobile.html`，且产物 `js/*.js` 内 grep 不到 `CapacitorSQLite` 原生桥字样（证明普通网页构建未被污染）。
  - `npx vue-tsc --noEmit` 通过；`git diff --exit-code package.json package-lock.json tsconfig.json` 无输出。
  - 用临时验证方法（不改仓库其他文件，测试命令里用 Node 读取配置或直接检查编译后 define 值）：`EBK_OFFLINE=1 npx vite build` 在 `android-app/node_modules` 尚未安装时只要 `src/` 还没 import Capacitor 就应成功；检查生成的 `mobile.html` 对应 JS chunk 内 `__EBK_OFFLINE__` 已被替换为字面量 `true` 而非残留未定义全局变量，且 `dist/` 下**未生成 `sw.js`**（证明 PWA `disable` 生效）。

#### B02 · `android-app` Capacitor 依赖清单、配置与原生工程生成（含 JDK 21 + Android SDK 环境）
- 规模：M
- 实现文件（3）：
  - `android-app/package.json`（新增）
  - `android-app/capacitor.config.ts`（新增）
  - `android-app/.gitignore`（新增）
  - 派生产物（随本任务生成，不计实现文件数）：`android-app/package-lock.json`（`npm --prefix android-app install` 生成）、`android-app/android/`（`npx cap add android` 生成的完整 Capacitor 安卓工程，纳入 git 跟踪但忽略其中的构建产物/`local.properties`）
- 测试文件：无（安装与 `cap sync` / gradle 配置检查验收）
- 前置依赖：P01
- 可并行：A01–A27、B01、B04、C01–C16、P02–P06、U01–U07、Z01–Z04
- 内容要点：
  - **工具链准备（向用户确认后执行安装）**：
    - `brew install openjdk@21`（或 `brew install --cask temurin@21`，记录安装后的真实 JDK 21 home 路径，可用 `/usr/libexec/java_home -v 21` 查询）；**不要改系统全局 `java` 指向**，后续脚本通过显式 `JAVA_HOME` 使用 JDK 21（绕开当前 Homebrew 默认 Java 24）。
    - Android SDK：执行 `brew install --cask android-commandlinetools` 与 `brew install android-platform-tools`（提供 `adb`），按 Homebrew cask 输出的 `sdkmanager` 实际路径设置 `ANDROID_HOME`（通常是 `/opt/homebrew/share/android-commandlinetools` 或 `~/Library/Android/sdk`——若 cask 装在 `/opt/homebrew/share/...` 导致 sdkmanager 警告路径非标准，优先按官方方式在 `$HOME/Library/Android/sdk` 放置 cmdline-tools/latest 或直接用 `sdkmanager --sdk_root=$HOME/Library/Android/sdk` 显式指定安装根，脚本统一以 `ANDROID_HOME` 环境变量或 `android/local.properties` 的 `sdk.dir` 指定，确保一致）。
    - 用 `sdkmanager --sdk_root=<SDK目录>` 安装 `"platform-tools"` `"platforms;android-35"` `"build-tools;35.0.0"`（Capacitor 7 对应 compileSdk 35），执行 `yes | sdkmanager --licenses` 接受许可（涉及交互用非交互管道明确处理）。验证 `adb version` 与 `$ANDROID_HOME/platform-tools/adb version` 可执行。
  - `android-app/package.json`：`{"name":"ezbookkeeping-android-offline","private":true,"version":"1.0.0"}`，依赖全部 **固定精确版本**（不写 `^` 浮动版本，避免两套 `node_modules` 行为漂移），统一使用 **Capacitor 7.x 同一精确版本号**（先 `npm view @capacitor/core@7 version` 取最新 7.x 精确号，把 `@capacitor/core`、`@capacitor/cli`（devDependencies）、`@capacitor/android` 三者设为同一版本）。插件先跑 `npm view <pkg> versions --json` 与 `npm view <pkg>@<ver> peerDependencies` **逐个确认 `@capacitor/core` peer 兼容 Capacitor 7 且无 `ERESOLVE` 冲突**后再写入 `dependencies`：`@capacitor-community/sqlite`、`@capacitor/preferences`、`@capacitor/network`、`@capacitor/app`、`@capacitor/filesystem`、`@capacitor-community/secure-storage`（若某社区插件最新版要求 Capacitor 8，则选其 peer 支持 7 的上一个主版本精确号，并在注释说明）。`scripts`：`"sync": "cap sync android"`、`"open:android": "cap open android"`。安装：`npm --prefix android-app install --save-exact` 后检查 `android-app/package.json` 全部无 `^`/`~` 浮动符并生成 `package-lock.json`。
  - `android-app/capacitor.config.ts`：`import type { CapacitorConfig } from '@capacitor/cli';` → `const config: CapacitorConfig = { appId: 'dev.yohan.ezbookkeeping', appName: 'ezBookkeeping', webDir: 'www', server: { androidScheme: 'https' }, android: { allowMixedContent: false } }; export default config;`。**绝不配置 `server.url`**（否则 APK 会去加载远程网页而非内置本地文件！）；`androidScheme: 'https'` 保证 WebView origin 是安全上下文 `https://localhost` 从而 `crypto.subtle`（S3 SigV4）与 `crypto.randomUUID` 可用。
  - `android-app/.gitignore`：`/node_modules`、`/www`、`/android/local.properties`、`/android/.gradle`、`/android/app/build`、`/android/build`、`*.keystore`、`*.jks`、`keystore.properties`。
  - 生成原生工程：`cd android-app && npx cap add android`（若提示缺 `@capacitor/cli` 已装则正常执行）→ 检查 `android/app/src/main/AndroidManifest.xml` 含 `<uses-permission android:name="android.permission.INTERNET" />`（Capacitor 模板默认带），并在 `<application>` 标签确认没有 `usesCleartextTraffic="true"` 全局放开明文流量（若模板默认有 `true`，**改为不写该属性或 `"false"`** 遵守 `allowMixedContent:false` 与 HTTPS 原则；本地历史图若需 HTTP Mac 地址应走 Tailscale HTTPS 而非开明文）。将 `android/` 下 Capacitor 自带 `.gitignore` 保留（进一步忽略构建文件）。
  - 验证原生工程同步：`npx cap sync android` 跑一次确认能把 `android-app` 声明的插件原生依赖写进 `android/capacitor.settings.gradle`（若 `www` 目录为空先随便放一个占位 `www/index.html` 供 cap 检查，后续 B03 会生成正式内容）。
- 验收信号：
  - `adb version` 输出正常；`/usr/libexec/java_home -v 21` 返回 JDK 21 路径，`JAVA_HOME=$(/usr/libexec/java_home -v 21)` 时 `java -version` 显示 21.x。
  - `cd android-app && npx cap doctor` 输出无缺失依赖/`@capacitor/core` 版本不一致报错；`cat android/capacitor.settings.gradle`（或对应插件 gradle 文件）包含 sqlite、preferences、network、app、filesystem、secure-storage 插件模块。
  - `grep -c "server:" android-app/capacitor.config.ts` 只有 `androidScheme` 无 `url:`（`grep "url" android-app/capacitor.config.ts` 无输出）。
  - `git status --short --ignored android-app` 中 `android-app/node_modules` 与 `android-app/www` 标记为 ignored（`!!`），keystore 文件不入跟踪列表；根 `git diff --exit-code package.json package-lock.json` 无输出。

#### B03 · 离线 Web 产物装配脚本与 release APK 构建/签名脚本
- 规模：M
- 实现文件（3）：
  - `android-app/scripts/build-assets.sh`（新增）
  - `android-app/scripts/make-apk.sh`（新增）
  - `android-app/android/app/build.gradle`（修改 `cap add android` 生成文件，本任务唯一写者）
- 测试文件：无（脚本执行与 APK 解包/签名校验验收）
- 前置依赖：B01, B02
- 可并行：A01–A27、B04、C01–C16、P02–P06、U01–U07、Z01–Z04
- 内容要点：
  - `android-app/scripts/build-assets.sh`（bash，`set -euo pipefail`）：
    - 解析 `REPO_ROOT`（脚本目录上溯两级）并 `cd "$REPO_ROOT"`；断言 `android-app/node_modules/@capacitor/core` 存在（不存在则先 `npm --prefix android-app ci` 安装）。
    - 清理重建 `android-app/www` 时用带防护的路径检查（先 `WWW_DIR="$REPO_ROOT/android-app/www"` 校验该路径字符串后缀严格为 `/android-app/www` 再清空内容，或用 Node `fs.rmSync` 对该精确目录删除后重建——脚本内不写无防护的 `rm -rf` 变量拼接）。
    - 执行离线构建：`EBK_OFFLINE=1 NODE_ENV=production npx vite build`（读取 `B01` 确定的实际 `outDir` 路径 `DIST_DIR`，默认 `dist`）。
    - **入口拷贝（关键防坑）**：把 `$DIST_DIR/mobile.html` 复制为 `android-app/www/index.html`（**不是 `dist/index.html`**——根 `index.html` 是 UA 分发页且没有移动端 Framework7 CSS 注入）；用 `grep` 校验 `android-app/www/index.html` **不含 `{{framework7-` 模板占位残留**（存在则说明 `mobile.html` 未经插件处理，立即报错退出）。
    - 拷贝 `$DIST_DIR/` 下静态资源（`js/`、`css/`、`img/`、`fonts/`、`assets/`（存在的目录）以及 favicon 等根静态资源）到 `android-app/www/`（**不拷贝 `index.html`/`desktop.html`/`mobile.html` 和 `sw.js`**；若发现 `sw.js` 存在于 `dist` 直接报错退出，证明 SW 没禁用干净）。
    - 写静态 `android-app/www/server_settings.js`（`index.html`/`mobile.html` 会 `<script src="./server_settings.js">` 加载它，而 `public/` 里原本没有这个文件、线上是后端动态生成的！）：内容形如 `window.EZBOOKKEEPING_SERVER_SETTINGS = {"t":1,"p":<图片开关>,"s":0,"c":0};`——`p` 取环境变量 `EBK_BUILD_PICTURES_ENABLED`（默认 `"1"` 开启离线拍照入口；0 关闭），`s:0`（计划交易功能开关在本地降级）、`c:0`（关闭自定义图标 UI，配合 `getAllUserCustomIcons` 空表双保险）、`t:1`（允许 token/API 功能标识，无密钥）。只写这几个单字母布尔/整数开关，**绝不写入真实后端域名或任何密钥**。可用 `node -e` 验证生成文件语法可执行并赋值 `window.EZBOOKKEEPING_SERVER_SETTINGS`。
    - 输出 `ls -lh android-app/www/index.html` 与 `server_settings.js` 内容摘要供确认。
  - `android-app/android/app/build.gradle` 签名配置（读现有 `android {}` 块后最小修改）：在 `android` 外读取仓库外私有签名属性文件 `keystorePropertiesFile = file(System.getenv("EBK_KEYSTORE_PROPERTIES") ?: "${System.getProperty('user.home')}/.config/ebk-sync/android-keystore.properties")`：若该文件存在（权限本地 600，内含 `storeFile`（keystore 绝对路径，keystore 文件本身放 `~/.config/ebk-sync/` 仓库外！）/`storePassword`/`keyAlias`/`keyPassword`）→ 添加 `signingConfigs { release { ... } }` 并让 `buildTypes.release` 设置 `signingConfig signingConfigs.release` 与 `minifyEnabled false`（Capacitor 默认 release 用 R8? 默认模板 `minifyEnabled false` 保持默认）；若文件不存在 → release 构建不报错但输出未签名/调试签名 APK 并在构建日志明确警告“未配置 release keystore，生成未签名 release APK”。生成一份模板说明打印在 `make-apk.sh` 提示中（不要把真实密码写进脚本或仓库）。
  - `android-app/scripts/make-apk.sh`（`set -euo pipefail`）：
    - 调用同目录 `bash build-assets.sh`。
    - 设置 `export JAVA_HOME="${EBK_JAVA_HOME:-$(/usr/libexec/java_home -v 21)}"` 与 `export ANDROID_HOME="${ANDROID_HOME:-<B02确定的SDK目录>}"`；把 `sdk.dir=<ANDROID_HOME>` 写入 `android-app/android/local.properties`（该文件已被 gitignore，不入 git）。
    - `cd android-app && npx cap sync android`（把 `www` 同步进 `android/app/src/main/assets/public/` 并把插件同步进原生工程）。
    - `cd android && ./gradlew --no-daemon assembleRelease`（首次会自动下载 Gradle wrapper 发行版，网络慢时按用户代理配置单次传参不改全局 git/gradle 永久配置）。
    - 构建成功后打印 APK 路径（`android/app/build/outputs/apk/release/app-release.apk` 或 `app-release-unsigned.apk`）与 `shasum -a 256` 摘要。
- 验收信号：
  - 执行 `bash android-app/scripts/build-assets.sh` 成功退出；`android-app/www/index.html` 存在且 `! grep -q '{{framework7-' android-app/www/index.html`；`test ! -e android-app/www/sw.js`；`node -e 'global.window={};require("./android-app/www/server_settings.js");if(typeof window.EZBOOKKEEPING_SERVER_SETTINGS!=="object")process.exit(1)'` 通过。
  - 执行 `bash android-app/scripts/make-apk.sh` 生成 APK 文件；若已放置 keystore 与 `android-keystore.properties`（用户本地仓库外放好并备份）→ 用 `$ANDROID_HOME/build-tools/35.0.0/apksigner verify --print-certs <APK路径>` 输出签名证书指纹成功；未配置 keystore 时也能产出 `app-release-unsigned.apk` 并明确提示（签名配置齐全后用 `adb install -r` 安装真机由 `B05` 验收）。
  - `unzip -l <APK路径> | grep -E 'assets/public/(index\.html|server_settings\.js)'` 两项均在 APK 内；`git status --short` 不含 `local.properties`、keystore 或 `android-keystore.properties`。

#### B04 · 真机 SQLite 探针（§16.2.6：int64/BLOB/7000 行测速）与 APK 安装脚本
- 规模：M
- 实现文件（2）：
  - `src/offline/db/deviceProbe.ts`（新增）
  - `android-app/scripts/install-apk.sh`（新增）
- 测试文件：`src/offline/db/__tests__/deviceProbe.test.ts`
- 前置依赖：A03
- 可并行：A01、A04–A27、B01–B03、C01–C16、P02–P06、U01–U04、Z01–Z04
- 内容要点：
  - `src/offline/db/deviceProbe.ts`：导出 `runDeviceDbProbe(driver?: SqliteDriver): Promise<DeviceProbeReport>`（默认参数不传时 `await getDbReady()` 用当前运行时驱动；测试显式传 `node:sqlite` 驱动。报告结构 `{ok: boolean, checks: Array<{name: string, passed: boolean, detail: string, durationMs?: number}>, summary: string}`）：
    - **测试隔离**：探针**不污染用户的真实 10 张镜像表**！在数据库内创建临时探针专用表（如 `CREATE TEMP TABLE IF NOT EXISTS ebk_probe_int64 ...` 或普通临时表名固定 `ebk_probe_tmp_*`，测完在 `finally` 中 `DROP TABLE` 清理，TEMP 表随连接关闭也自动消失），**绝不对业务 `transaction`/`account` 表写探针数据**。但如果要模拟“7000 行建库 + Σ”真实场景，可以在**独立的临时内存/临时文件库**上测（参数允许传入独立测试 driver；若默认用当前运行库则只用 TEMP 表跑 7000 行插入与聚合测速，不碰镜像表，同样能测出 SQLite 引擎写入与聚合速度，而 Capacitor 原生插件对 TEMP 表支持良好——用普通非 TEMP 的专用表名 `ebk_probe_local_check` 放在独立测试中并在 finally DROP 也可，注意生产当前库用普通表建删需保证 finally 一定 DROP；统一使用 `ebk_probe_local_check` 表并在 `finally` 无条件 `DROP TABLE IF EXISTS`）。
    - 探针项：① **63bit 大整数绑定与 CAST 读回**：分配探针表 `id INTEGER PRIMARY KEY, tx_id INTEGER, tag_id INTEGER, raw_blob BLOB`，绑定十进制字符串参数插入 `9007199254740993`（>2^53）、`9223372036854775806`（近 int64 上限）、`-1`、`-9007199254740993`（负临时 ID）等值 → `SELECT CAST(tx_id AS TEXT) AS tx_id, CAST(id AS TEXT) AS id FROM ...` 读出断言与写入字符串**逐字符全等**，再测试不 CAST 直接读时的返回类型（只记录 detail 不强制失败，用于记录插件默认行为）；② **BLOB UTF-8 字节往返**：构造含中文（“咖啡☕️”）、emoji（🎉）、换行、引号、`NUL(\u0000)` 的字符串 `s` → `new TextEncoder().encode(s)` 作为 `Uint8Array` 绑定插入 BLOB 列 → 读出后把结果（`Uint8Array` 或 Capacitor 返回的 base64 string 或 number 数组三种可能形态都要兼容解析：写一个小内部 `normalizeBlobToBytes(val): Uint8Array` 处理三种返回类型）转回字节 → `TextDecoder` 解码与字节长度比对一致（若插件把 `Uint8Array` 绑定当字符串 `"[object Uint8Array]"` 失败时**立即暴露**：记录该项 `passed:false` 并输出插件实际接收类型，反馈修正 `db/codec.ts` 对 Capacitor BLOB 的参数封装——这正是做 §16.2.6 spike 的核心目的！）。③ **7000 行写入 + 查询聚合测速**：在一个 `withTransaction` 内分批插入 7000 行模拟流水（含 `type=2/3/4` 混合与不同账户 ID）记录耗时 `insert7000Ms` → 跑按账户分组的 `SUM` 聚合查询记录 `aggMs` → 断言行数正确 `7000`、耗时写入报告（参考阈值单测只断言数据正确与 <10s 宽限，真机实测值记录用于评估 §7.4）。④ 探针结束 `finally` DROP 所有 `ebk_probe_*` 表并断言查不到残留表，`ok` 为全部断言通过。
  - `android-app/scripts/install-apk.sh`：`set -euo pipefail`；用 `${ANDROID_HOME:+$ANDROID_HOME/platform-tools/adb}` 回退 `command -v adb` 定位 `adb` → 参数 `[apk路径]`（未传则自动找 `android-app/android/app/build/outputs/apk/release/` 下最新 `.apk` 或 debug 路径）→ 校验文件存在 → `adb get-state` 断言有在线设备（无设备打印中文提示退出码 1）→ 执行 `adb install -r <apk>`（若因签名不同冲突返回 `INSTALL_FAILED_UPDATE_INCOMPATIBLE` 只打印提示“手机已装签名不同的旧测试包，请先手动卸载旧包（注意会清本地未同步草稿）后重试”，**脚本绝不自动执行 `adb uninstall`** 防误删用户本地离线未同步数据！）→ 安装成功后 `adb shell monkey -p dev.yohan.ezbookkeeping -c android.intent.category.LAUNCHER 1` 拉起 App。
- 验收信号：
  - `npx vitest run src/offline/db/__tests__/deviceProbe.test.ts` 全过；`npx vue-tsc --noEmit` 通过；`bash -n android-app/scripts/install-apk.sh` 语法检查通过。
  - 单测用 `createTestDriverWithSchema()`（`node:sqlite`）：`runDeviceDbProbe` 返回 `ok === true` 且各 check 项全 `passed`，63bit ID 检查、BLOB 中文/emoji/NUL 往返检查、7000 行写入与聚合计数检查均通过；探针前后 `PRAGMA table_list` 中用户业务表集合不变且 `ebk_probe_*` 表被清理干净。
  - 真机执行（连接安卓机后）：`bash android-app/scripts/install-apk.sh` 安装成功拉起应用，在同步状态面板（`U05` 提供“运行本地库自检”按钮调用 `runDeviceDbProbe`）点击后界面显示全部通过，把 7000 行插入耗时、聚合耗时、63bit 与 BLOB 结论记录下来（由 `Z05` 汇总进验收记录；若 BLOB 参数绑定在 `@capacitor-community/sqlite` 上需要 base64 字符串而非 `Uint8Array`，在本任务发现后记录兼容封装方式反馈给 `A03`/`A04` 在 `capacitor.ts` 桥接层统一转换，不在 SQL 层 hack）。

#### B05 · APK 静态核验与真机安装冒烟脚本
- 规模：S
- 实现文件（1）：
  - `android-app/scripts/verify-apk.sh`（新增）
- 测试文件：无（脚本运行输出与真机冒烟结果验收）
- 前置依赖：B03, B04, U07, U03, U04
- 可并行：C01–C16、P02–P06、Z01–Z04
- 内容要点：
  - `verify-apk.sh`（`set -euo pipefail`，接收可选 APK 路径参数，默认同 `install-apk.sh` 自动定位）：
    - 用 `unzip -l "$APK"` 静态断言：① 含 `assets/public/index.html` 与 `assets/public/server_settings.js`；② 含原生 SQLite 插件 `.so` 库（`unzip -l` grep `lib/.*libsqlcipher.*\.so` 或 `lib/.*sqlite.*\.so`，若 `@capacitor-community/sqlite` 使用 Android 系统 SQLite 无自带 `.so` 则检查 `classes*.dex` 或 assets 中插件配置，并在脚本中把检查写成“找到 sqlite 相关 native lib 或插件类签名之一”而非误报）；③ `unzip -l "$APK"` **不含 `sw.js`**（APK 内无 Service Worker 文件）；④ 用 `unzip -p "$APK" assets/public/index.html | grep -q '{{framework7-'` 若命中报错（入口未正确装配）；⑤ `unzip -p` 抽出的 `assets/public/` 下 JS 文件中含离线同步关键标识（如 `staging_pictures` 或 `replayRef` 字符串，证明本地离线模块确实被打进包而不是空白壳）。
    - 若 release APK 已签名（存在 `META-INF/*.RSA`/`*.EC` 或 `apksigner verify` 通过）打印签名验证通过；调用 `install-apk.sh` 安装到连接的真机。
    - 真机日志检查：执行 `adb logcat -c` 清缓冲 → `adb shell am force-stop dev.yohan.ezbookkeeping` → `adb shell monkey -p dev.yohan.ezbookkeeping -c android.intent.category.LAUNCHER 1` 冷启动 → `sleep 8` → `adb logcat -d -v brief` 过滤本应用相关 `AndroidRuntime` `FATAL EXCEPTION` / `chromium` `Uncaught` → 若捕获到 `FATAL EXCEPTION` 输出日志并以非零退出码失败（普通网络 warning 不判失败，打印出来供人工核对）。
- 验收信号：
  - `bash -n android-app/scripts/verify-apk.sh` 语法通过；`npx vite build` 正常网页产物验证本脚本不会被误调用（只针对 APK）。
  - 在 `U07` 完成、真机已连接后执行 `bash android-app/scripts/verify-apk.sh`：静态检查全部通过、安装成功、冷启动 8 秒 logcat 无 `FATAL EXCEPTION` 与未捕获 JS `Uncaught` 致命错误，脚本退出码为 0；未连接手机时只跑静态检查部分（支持 `--static-only` 参数跳过 adb 段）并以退出码 0 通过。

### Track U：离线运行时组装、允许老文件接线与手机同步 UI（方案 §6.4、§6.5、任务 7/11/12）

> 老文件写者固定：`U02` 写 `src/lib/userstate.ts`、`U03` 写 `src/lib/services.ts`、`U04` 写 `src/stores/overview.ts`、`U07` 写 `src/MobileApp.vue`（`vite.config.ts` 已由 `B01` 写完）。其余任务只调用不改这些文件。所有 UI 新组件放 `src/offline/ui/` 并通过 `<Teleport to="body">` 渲染，**不改 router、不改 `LoginPage.vue` 或任何卡片 `.vue` 文件**。

#### U01 · 离线运行时组合根 `runtime.ts`、统一出口 `index.ts` 与设备配置存取 `configStore.ts`
- 规模：M
- 实现文件（3）：
  - `src/offline/runtime.ts`（新增）
  - `src/offline/index.ts`（新增）
  - `src/offline/sync/configStore.ts`（新增）
- 测试文件：`src/offline/__tests__/runtime.test.ts`
- 前置依赖：A04, A13, A15, A20, A23, A27
- 可并行：A09、B01–B04、C01–C16、P02–P06、U02–U05、Z01
- 内容要点：
  - `configStore.ts`：定义 `OfflineDeviceConfig`：`{v:1, s3Endpoint, s3Region, bucket, rootPrefix?: string, deviceId: string, uid?: string, macBaseUrl?: string}` 作为非敏感配置 JSON 存 `platform.keyValueStore`（key `'ebk_offline_device_config_v1'`），而 `accessKey`、`secretKey` **只存 `platform.secureStore`**（键 `ebk_s3_access_key`、`ebk_s3_secret_key`，**绝不把 AK/SK 明文写进 localStorage 或普通配置文件**）。导出 `saveOfflineDeviceConfig(platform, cfg: OfflineDeviceConfig & {accessKey: string, secretKey: string}): Promise<void>`（先校验 `deviceId` 合法不含 `:`、`bucket`/`s3Endpoint`/`s3Region`/`accessKey`/`secretKey` 非空再分别持久化）、`loadOfflineDeviceConfig(platform): Promise<(OfflineDeviceConfig & {accessKey: string, secretKey: string}) | null>`（任一必填缺失返回 null）、`parseOfflineConfigJSON(text: string)`（纯函数解析二维码/粘贴 JSON，兼容 §2.2 外层字段或用户手写 JSON：要求字段 `s3Endpoint/s3Region/bucket/accessKey/secretKey/deviceId`（deviceId 未提供时自动生成 `'dev-' + 8位随机hex` 并写回），校验合法后返回规范对象，错误给中文提示）、`buildConfigQrPayloadJSON(...)`（可选调试对照用，生产二维码由 daemon `C15` 生成）。
  - `runtime.ts`：管理离线运行时懒单例（**严禁顶层 import `userstate.ts` 或 `services.ts`**，防止与 `U02`/`U03` 循环依赖）：
    - `initOfflineRuntime(): Promise<void>`（幂等：内部缓存同一个初始化 Promise；非离线模式直接 resolve 不做事）：① 平台获取——若 Capacitor 原生运行环境（`window.Capacitor?.isNativePlatform?.()` 为 true 或动态 import `@capacitor/core` 成功判定，**只在 `if (isOfflineMode())` 分支内动态 `await import('./platform/capacitor')`**）→ 调 `createCapacitorPlatform()`；否则（单测/浏览器本地调试）用 `createMemoryPlatform()` 或已注入的测试平台。② 用平台 `createSqliteDriver('ebk_offline')` 创建驱动 → `await setLocalDatabaseDriver(driver)`（内部跑迁移并 resolve `dbReady`）。③ 调 `A27` 的 `setOfflineRoutePlatform(platform)` 注册平台供 adapter 图片池/resolver 使用。④ `loadOfflineDeviceConfig` 读已保存配置：若存在 → 构造 `S3Client`（`A15`，注入 `platform.httpTransport`）并创建 `OfflineSyncEngine`（`A23`，依赖项接好）并启动 `engine.start()` 与网络恢复触发（`platform.networkMonitor.onChange` 在线时 `engine.triggerSoon()`）→ 设置运行时 ready 状态并通知 `syncStore`；若不存在配置 → 保持“待首启导入配置”状态（`dbReady` 已 resolve 空本地库，但不启动自动同步推送）。导出 `getOfflinePlatform()`（未初始化抛错）、`getOfflineSyncEngine()`（可空）、`getOfflineS3Client()`（可空）、`isOfflineBootstrapped(): Promise<boolean>`（读 `sync_state.bootstrap_done===1`）、`importDeviceConfigAndBootstrap(input: OfflineDeviceConfig & {accessKey: string, secretKey: string}): Promise<void>`（供 `OnboardingPanel` 导入按钮调用：先 `saveOfflineDeviceConfig` 持久化 → 构造临时 `S3Client` 拉 `manifest.json` → 检查 `bootstrapKey` 非空（空则抛错提示“请先在 Mac 运行一次 sync-daemon --export-bootstrap”）→ `A21 fetchAndImportBootstrap` 导入本地库 → `recoverMaxIssuedSeq` 抬升 seq 高水位 → 创建并启动 engine → 触发一次 `runOnce()` 拉增量 → resolve；若建库成功而后续同步网络失败只记 warn 不让导入整体失败，用户已可离线使用）与 `resetOfflineRuntimeForTests(platform?, driver?)`（测试专用重置内部 Promise/引用，若传入 `driver` 直接注册）。
    - 另导出 `getOfflinePictureResolver()` 供 `A25` 默认 `resolvePictures` 回调使用（用 `A07 createPictureResolver` 组合 `A13 createMacPictureAvailability` 与 `createServerPictureUrlFetcher`：第一层本地 `offline_pictures_json` 本地预览、第二层 `offline_picture_cache`、第三层 Mac 在线 fetcher；Mac `baseUrl` 从 `OfflineDeviceConfig.macBaseUrl` 或 `macSession` 中取）。**让 `A27` 默认 `readRoutes` 用到的图片 resolver 能拿到它**（`A27` 里通过 platform 直接构造 `createPictureResolver` 也可，只要两处用同一 `offline_picture_cache` 表即可，接口返回结果一致）。
  - `index.ts`：统一精简出口（只导出类型与少量入口函数：`isOfflineMode`、上述 runtime 导入/状态/平台注册函数、状态订阅 `subscribeStatus/getStatusSnapshot`），**不在顶层 re-export `platform/capacitor`**（避免静态拉入 Capacitor 依赖）。
- 验收信号：
  - `npx vitest run src/offline/__tests__/runtime.test.ts` 全过；`npx vue-tsc --noEmit` 通过。
  - 单测（`memoryPlatform` + `node:sqlite` 驱动，并 mock 一个内存 S3 桶 `S3Client` 或直接注入 mock 对象——`initOfflineRuntime` 支持测试时 `resetOfflineRuntimeForTests(memoryPlatform, nodeDriver)`）：① `configStore`：`saveOfflineDeviceConfig` 后 `platform.keyValueStore` 里存的字符串 **不含 `accessKey`/`secretKey` 明文子串**（只有非敏感字段），而 `secureStore` 里有密钥，`loadOfflineDeviceConfig` 能完整读回；`parseOfflineConfigJSON` 对缺 bucket/非法 JSON/含 `:` 的 deviceId 抛中文错误，对合法 JSON 正常返回；② 未导入配置时 `initOfflineRuntime()` 可重复并发调用 3 次共享同一 Promise 只初始化一次，`dbReady` resolve、`isOfflineBootstrapped()` 为 false、sync engine 未启动轮询；③ 通过 mock S3 预置合法 `manifest.json`（`bootstrapKey` 指向内存 gzip bootstrap）与 device_state 后调 `importDeviceConfigAndBootstrap` → `isOfflineBootstrapped()` 变 true、游标等于 bootstrap 游标、`max_issued_seq` 已按高水位抬升、配置已持久化；④ `runtime.ts` 顶层静态 import 列表不含 `userstate.ts`、`services.ts`、`platform/capacitor.ts`（源码文本静态检查断言）。

#### U02 · `src/lib/userstate.ts` 本地会话适配（老文件唯一写者）
- 规模：S
- 实现文件（1）：
  - `src/lib/userstate.ts`（修改，全程唯一写者）
- 测试文件：`src/offline/adapter/__tests__/userstateOffline.test.ts`
- 前置依赖：A01
- 可并行：A02–A27、B01–B04、C01–C16、P02–P06、U01、U03–U05、Z01–Z04
- 内容要点：
  - 先完整读 `src/lib/userstate.ts`（约 285 行）确认各导出函数实现位置，最小侵入添加 `isOfflineMode()` 分支（普通非离线构建 `isOfflineMode()` 恒 false，原逻辑逐行不动）：
    - 本地会话存 `localStorage` 键 `'ebk_offline_local_session'`（JSON：`{deviceId: string, userInfo?: Record<string, unknown>, createdAt: number}`），新增导出 `saveOfflineLocalSession(info: {deviceId: string, userInfo?: Record<string, unknown>}): void`、`hasOfflineLocalSession(): boolean`（内部安全 try/catch JSON.parse 容错，损坏视为 false）、`getOfflineLocalSession()`。
    - `isUserLogined()`：离线模式返回 `hasOfflineLocalSession()`；非离线原逻辑。
    - `isUserUnlocked()`：离线模式返回 `hasOfflineLocalSession()`（P1 本地模式不启用应用锁，无需密码解锁）；非离线原逻辑。
    - `getCurrentUserInfo()`：离线模式返回本地会话里的 `userInfo`（若无返回 `null`，类型与函数原返回类型兼容）。
    - `getCurrentToken()`：离线模式返回 **`null`**（**绝不返回假 token**，防止被当 Bearer 发给后端；本地 adapter 不走 axios，Mac 看图 token 由 `A13 macSession` 独立存取）；非离线原逻辑。
    - `clearCurrentTokenAndUserInfo()`：离线模式只移除 `'ebk_offline_local_session'` 本地键并清内存 token 缓存，**绝不触发 `window.location.reload()` 或跳登录循环**（正常本地路径也不会调它）；非离线原逻辑。其他如 `getCurrentTheme`/`getCurrentLanguage` 等保持原逻辑不动（它们只读写 `localStorage` 主题/语言键，本地模式完全可用）。
- 验收信号：
  - `npx vitest run src/offline/adapter/__tests__/userstateOffline.test.ts` 全过；`npx vue-tsc --noEmit` 通过。
  - 单测（`vi.hoisted` 内存 localStorage/window mock，`globalThis.__EBK_OFFLINE__` 切换）：① `__EBK_OFFLINE__=false` 时各函数行为与原版一致（写 `ebk_user_token` 后 `getCurrentToken()` 返回该值）；② `__EBK_OFFLINE__=true` 时初始 `localStorage` 无本地会话标记 → `isUserLogined()===false`、`isUserUnlocked()===false`；调 `saveOfflineLocalSession({deviceId:'dev-1', userInfo:{username:'me'}})` 后 → `isUserLogined()===true`、`isUserUnlocked()===true`、`getCurrentUserInfo()` 含 `username:'me'`、而 `getCurrentToken()` 为 **`null`**；③ `clearCurrentTokenAndUserInfo()` 在离线模式清掉本地会话标记且 `location.reload` spy **0 次调用**。

#### U03 · `src/lib/services.ts` 最小行数接入 `wrapOfflineServices`（老文件唯一写者）
- 规模：S
- 实现文件（1）：
  - `src/lib/services.ts`（修改，全程唯一写者）
- 测试文件：`src/offline/adapter/__tests__/servicesEntry.test.ts`
- 前置依赖：A03, A27
- 可并行：A01、A09、A13、A15–A23、B01–B04、C01–C16、P02–P06、U01、U02、U04–U07、Z01–Z04
- 内容要点：
  - 最小 diff 改造默认导出（**不逐个改 25+ 个方法体**）：
    - 文件顶部 import 区加 `import { wrapOfflineServices } from '@/offline/adapter/route';`。
    - 找到 `export default {`（`services.ts` 约 `:320` 处）：改为 `const baseServices = {`。
    - 文件最后一行（`services.ts` 末尾 `}` 之后）改为 `export default wrapOfflineServices(baseServices);`。
    - 检查 `services.ts` 内部是否有地方引用 `services.xxx` 自调用（先 `grep -n "services\." src/lib/services.ts` 确认内部自调用用的是局部变量还是别的名字——若内部方法通过对象字面量内部 `this` 或局部引用，改 `const baseServices` 不影响；若内部直接引用了名为 `services` 的变量名则保持一致变量名 `const services = {` 最后 `export default wrapOfflineServices(services)`，确保 TS 编译通过且运行时无误）。
    - 验收 diff 规模：除 import 外对 `services.ts` 原有代码行只做这 2 行结构改动（**`git diff --stat` 显示新增 ≤6 行、删除 ≤2 行**）。本地模式方法在 `A27` 内直接返回本地 Promise 不经 axios，所以 `services.ts` 原 `:251` 刷新 token 队列与 `:300` 鉴权 `location.reload` 拦截器对本地路由天然不触发（网页版原拦截器一字未动）。
- 验收信号：
  - `npx vitest run src/offline/adapter/__tests__/servicesEntry.test.ts src/stores/__tests__/overview.test.ts` 全过（含上游既有 overview 测试零回归）；`npx vue-tsc --noEmit` 通过（证明导出对象类型签名未变，`transactionStore`/`accountStore` 等所有调用方类型兼容）。
  - `git diff --numstat -- src/lib/services.ts` 新增行数 `≤ 6` 且删除行数 `≤ 2`；`git diff --exit-code src/stores/transaction.ts` 无输出。
  - 单测：① `__EBK_OFFLINE__=false` 时 `import services from '@/lib/services'` 与改造前行为一致（普通 `typeof services.getTransactions === 'function'`）；② 测试里设 `globalThis.__EBK_OFFLINE__ = true`（由于模块在 import 时一次性调用 `wrapOfflineServices`，测试需用 `vi.resetModules()` + `vi.stubGlobal('__EBK_OFFLINE__', true)` 配合 `vi.hoisted` localStorage mock 后动态 `await import('@/lib/services')` 拿到离线代理实例！写清这个测试技巧避免模块缓存导致测试假通过）：注入内存 `node:sqlite` 驱动到 `setLocalDatabaseDriver` 后，调 `services.getAllUserCustomIcons()` resolve `res.data.success===true` 且 `res.data.result.items` 为 `[]`；调 `services.getTransactionAmounts` 4 参数 resolve 对应结构；调 `services.modifyAccount`/`updateProfile` reject 且 `fetch`/axios adapter 网络 spy **0 次调用**；模拟本地路由内部 reject 鉴权样式 errorCode 202003 时不触发 `location.reload`。

#### U04 · `src/stores/overview.ts` 两个复杂统计卡片本地短路（老文件唯一写者）
- 规模：S
- 实现文件（1）：
  - `src/stores/overview.ts`（修改，全程唯一写者）
- 测试文件：`src/offline/adapter/__tests__/overviewLocal.test.ts`
- 前置依赖：A01
- 可并行：A02–A27、B01–B04、C01–C16、P02–P06、U01–U03、U05–U07、Z01–Z04
- 内容要点：
  - 只改 `overview.ts` 中两个方法的**方法体开头**（其他 15+ 个方法和状态 ref 一律不动）：
    1. `loadTransactionCategoryStatistics(dateType: OverviewDateRangeType, date?: number, ...)`（`:476` 所在方法）：在函数最开头加 `if (isOfflineMode()) { ... return Promise.resolve(固定空结果); }`：
       - 写 `transactionCategoryStatisticsData.value[dateType]` 为合法空结构 `{ startTime: <按 dateType 算的起始秒>, endTime: <结束秒>, items: [] }`（先读 `models/transaction.ts` `TransactionStatisticResponse` 结构确认 `items` 字段名——前面已核实 `startTime/endTime/items`；若内部还需 `totalAmount` 等字段按 `TransactionStatisticResponse` 类型补齐 0/空数组），并把对应 `stateInvalid`（`transactionCategoryStatisticsStateInvalid.value[dateType] = false`）和 `stateInvalid` 置 false、`loading` 置 false（如果函数原开头把 loading 置 true 要在短路分支里保持 false 或直接 return 在原 loading=true 语句之前）。
       - 返回 `Promise.resolve(该空结果)`（返回类型与原方法 `Promise<TransactionStatisticResponse>` 一致）。**不发任何 `services` 请求、不进入 loading 卡死、不抛错**，卡片渲染内置空态。
    2. `loadTransactionAssetTrends(...)`（`:541` 所在方法）：同样开头短路：`transactionAssetTrendsData.value`（先 grep 确认该状态 ref 准确变量名与元素类型）赋为 `[]`（或按上游空响应结构——读 `:550` 附近原成功赋值语句照抄其空值形态！），对应 `stateInvalid` 置 false，返回 `Promise.resolve(<同形空结构>)`。
    - 固定提示文案“分类统计与资产趋势请回网页版查看”由 `U05 SyncStatusPanel.vue` 说明区展示（不改卡片 `.vue` 文件）；同时在代码注释写明如需严格卡片内嵌文案需额外授权改 `OverviewWidget.vue`（P1 默认零扩展改动）。
    - `import { isOfflineMode } from '@/offline/env';` 加在顶部 import 区。
- 验收信号：
  - `npx vitest run src/offline/adapter/__tests__/overviewLocal.test.ts src/stores/__tests__/overview.test.ts` 全过（上游 `overview.test.ts` 现有测试**全部保持通过**）；`npx vue-tsc --noEmit` 通过。
  - `git diff --stat src/stores/overview.ts` 改动行数 ≤ 40 行且只涉及上述两个方法与顶部 1 行 import。
  - 单测：用 pinia `createPinia/setActivePinia` 建 `useOverviewStore()`，`vi.spyOn(services, 'getTransactionStatistics')` 与 `services.getTransactionStatisticsAssetTrends`：① `globalThis.__EBK_OFFLINE__ = true` 时调用两个方法 → 两个 Promise 都正常 resolve 不 reject、返回 `result` 结构合法（`items` 为数组或 `[]` 数据形态），两个 spy **0 次调用**，再次调用（缓存有效时）也不发请求；② `globalThis.__EBK_OFFLINE__ = false` 时（mock services 返回正常数据）两个方法走原逻辑正常调用 services（证明网页版无回归）。

#### U05 · 手机同步状态明细面板 3 组件
- 规模：M
- 实现文件（3）：
  - `src/offline/ui/SyncStatusPanel.vue`（新增）
  - `src/offline/ui/OutboxTasksSection.vue`（新增）
  - `src/offline/ui/QuarantineSection.vue`（新增）
- 测试文件：`src/offline/ui/__tests__/panels.test.ts`
- 前置依赖：A09, A22, A23, B04
- 可并行：A08、A10–A14、A24–A27、B01–B03、C01–C16、P02–P06、U01–U04、Z01–Z04
- 内容要点：
  - 组件样式自包含（`<style scoped>` 简洁深色/浅色自适应 `var(--f7-theme-color, #4a90d9)` 与中性色，固定浮层最大高度 `80vh`、圆角阴影、按钮点击区域 ≥36px 方便手指点按）。通过 props 接收只读数据与回调（便于单测用纯 props 渲染断言，不依赖全局单例！），顶层 `SyncStatusPanel.vue` 在 `<script setup>` 内组合默认 props 或允许外部传入 `runtimeApi` 对象（定义 props `panelState?: PanelViewState` 与事件 `emit('close')`、`emit('action', ...)`——**为让单测零 mock 复杂模块，推荐“纯展示 + emits”设计**：`SyncStatusPanel.vue` 接收 props：`snapshot`（状态快照对象）、`outboxItems`（任务列表数据数组）、`quarantineItems`（隔离任务数组）、`driftList`（Σ 漂移数组）、`probeReport`（自检结果可空）与可选 `busy`；
  - 所有按钮触发 `emit('action', {type: ..., seq, ...})` 事件，由外层容器（`OfflineRootOverlay` 或薄容器逻辑）统一调用 `A09`/`A22`/`A23` 真实函数并刷新数据！这样 3 个 `.vue` 组件就是纯展示组件，用 `@vue/server-renderer` 的 `renderToString` 直接断言任意场景 HTML 内容，简单可靠！若 `OfflineRootOverlay`（U06）需要集中处理这些 action 逻辑，在 `OfflineRootOverlay.vue`（或它内部 `<script setup>` 函数）写 action 分发 handler 传给 `SyncStatusPanel` —— 单测 action handler 用直接函数调用测试（把 action handler 纯逻辑放 `SyncStatusPanel.vue` 的 `defineExpose` 或独立 helper? 不跨文件——就在 U06 测试里通过挂载组件触发事件验证分发，或在 `SyncStatusPanel.vue` 内直接 import 业务函数并提供 props 注入默认实现：选择**在 `SyncStatusPanel.vue` 内做 action 分发但把业务调用包成可注入 props `actions?: PanelActions`**（默认实现在组件内定义调 `A09`/`A22` 等并触发刷新回调 `emit('refresh')`），单测传假 `actions` spy 验证点击按钮后 emit/DOM 事件参数正确即可）。采用 props + 默认 `actions` 实现（默认实现里调 `A09 retryFailedOutboxItem`/`abandonFailedOutboxItem`、`A22 resolveQuarantinedTask`/`bindExistingServerTransaction`/`discardOrphanPushedOutbox`、`A23` 手动 `runOnce`）。
  - `SyncStatusPanel.vue` 展示：标题“本地账本与同步”+ 关闭按钮；状态行（同步中/最近同步时间/最近错误红色文本/桶连接状态/`epoch`）；6 个计数卡片（可改草稿 `draftEditable`、上传中（`pending` 且 `pushed_once=1` 由数据补算或 snapshot 提供）/`pendingOutbox`、已推待确认 `pushedUnacked`、失败可处理 `failed`、纪元待核对 `quarantine`、待补发确认 `pendingConfirm`）；固定说明文案区（浅灰小字列出：“本地新账在入账确认前以负数临时 ID 显示；已推待确认的账在确认前不可修改”“分类统计、资产趋势等复杂统计请回网页版查看”“Mac 离线或未登录会话时，历史已入账图片暂不加载，本机新拍图片可随时查看”“从云端恢复的待同步任务（N 条）由云端同步入账后自动入账显”）；Σ 与服务端对照漂移列表（`driftList` 非空时列出账户 ID、本地 Σ、服务端 `account.balance` 与差额，提示“含本地未确认流水差额属正常”）；操作区：“立即同步一轮”按钮、“运行本地库自检”按钮（点击调 `B04 runDeviceDbProbe` 并把报告摘要展示出来）；下方嵌 `<OutboxTasksSection>` 与 `<QuarantineSection>`。
  - `OutboxTasksSection.vue`：props 接收任务数组（每项 `{seq, localId, status, pushedOnce, op, payloadSummary: {time, amount, comment, accountName?}, lastError?: {code?, message?}, retryCount, isCloudRestored}`）与动作回调：① `isCloudRestored` 项展示为独立分组“从云端恢复的待同步任务”（金额/时间/备注取自 `payload`，注明“不计入本地余额直至入账”）；② `status==='pending' && !pushedOnce` 显示绿色标签“本地草稿（可改删）”；`pending && pushedOnce` 显示“上传/确认中（参数已锁定）”；`status==='pushed'` 显示“同步核查中”（若超 30 分钟附提示“长时间未确认请到 Mac 核查页检查”并支持填入 `serverId` 执行“关联已有服务端记录”入口——仅当有本地临时行时）；③ `status==='failed'` 卡片显示错误原因：`lastError.code` 为 `'before_balance_modification'` 时展示专属文案“时间早于账户余额调整记录”并提供一个可编辑时间输入框（默认值按 props 传入或内部计算的**建议时间 = 最晚未删 `MODIFY_BALANCE` 时间秒 + 1**，由外层传入 `suggestedTimeSec` prop——由容器从本地 SQLite 查 `MAX(transaction_time)` where `type=1 AND account_id IN (源,目标)` 算出传入组件，组件不直接查 SQL）与“确认改为此时间并重试”按钮（用户点击按钮确认后才调 `retry` 带新 `time`）；`code==='picture_upload_rejected'` 显示“图片上传被拒（格式/大小限制）”；`code==='confirmed_not_created'` 显示“人工确认未入账，已退回失败”；其他显示通用错误 message + “重试（生成新同步序号）”与“放弃这笔”（放弃需二次确认交互：组件内维护 `confirmAbandonSeq` ref，第一次点变为“确认放弃？再点一次确认”，第二次点才发出 `abandon` action）。
  - `QuarantineSection.vue`：props 接收 `items`（每项 `{seq, payload: {time, amount, sourceAmount, comment, type}, localId}`）：顶部橙色提示“账本同步纪元已重置（daemon 重建），以下任务需人工核对（不会自动重推）”；每行显示格式化时间与金额/备注摘要与两个按钮：“核对网页版已有此账”（点击 emit/调 `resolveQuarantinedTask(seq, 'already_on_web')`）与“服务端没有，重新记为新账”（带一个勾选框“保留原时间”（默认 true，对应 `keepOriginalTime`）点击后调 `resolveQuarantinedTask(seq, 'recreate_as_new', {keepOriginalTime})`，处理后 emit `changed` 让父组件刷新列表）。
- 验收信号：
  - `npx vitest run src/offline/ui/__tests__/panels.test.ts` 全过；`npx vue-tsc --noEmit` 通过。
  - 单测使用 `@vue/server-renderer` 的 `renderToString`（`createSSRApp(Component, props)`，`vue` 自带子包零新增依赖）渲染不同 props 断言 HTML 文本与条件分支：① 传入含 `before_balance_modification` 的 failed 任务且 `suggestedTimeSec` 传入 → HTML 含“早于”相关文案与建议时间值；② `isCloudRestored` 项渲染在“从云端恢复的待同步任务”标题下；③ `quarantine` 列表为空时 `QuarantineSection` 不显示待核对条目，非空时显示持久提醒文案与“核对网页版已有此账”“重新记为新账”两个按钮；④ 放弃二次确认逻辑：用 `createApp` 挂载到内存 DOM 不可行（node 无 DOM）→ 改为把组件的 action 分发回调通过组件内 `defineExpose` 或直接测试其事件：用 `renderToString` 只能测静态输出，因此**把交互按钮的 handler 逻辑抽成组件内普通函数并用 `defineExpose({ handleAbandonClick, ... })`** 或更简洁：按钮直接 `emit('action', ...)` 由外层容器处理二次确认状态（二次确认状态放父组件 props `confirmAbandonSeq` 传入，组件纯按 props 渲染“确认放弃？”或“放弃”文字，`@click` emit）→ 单测用 `renderToString` 断言两种 props 下文字变化，并通过 `@vue/test-utils` 无依赖方式手动调用组件暴露方法或用轻量事件触发验证——最简方案：组件按钮统一 emit `action` 事件对象（`{type:'retry'|'abandon'|'bindExisting'|'quarantineResolve', ...}`），测试用 `renderToString` + 检查组件 `emits` 声明及把纯动作分发函数写在被测试文件同目录? 不新增文件。
  - 直接把 `handleAction` 放在组件 `setup` 并 `defineExpose({ handleAction })`，测试用 `createSSRApp` 渲染时通过组件实例代理或 `setup` 返回测试? 最稳且零依赖的测法：使用 Vue 内置 `createApp` + 一个 20 行的极简 fake DOM? 过度复杂。改用 `vitest` `environment: 'node'` 下 `@vue/server-renderer` 测 HTML 断言 + 把纯状态转换/文案计算/默认建议时间计算的纯函数写在 **`SyncStatusPanel.vue` 的 `<script lang="ts">`（非 setup 普通 script 块导出命名函数 `export function buildActionForButton(...)` / `export function computeSuggestedRetryTime(modifyTimesSec: number[], reqTimeSec: number)`）** → Vitest 直接 `import { computeSuggestedRetryTime } from '../SyncStatusPanel.vue'`（Vitest 经 Vite 编译 `.vue` 支持 named export！）单测纯函数逻辑 100% 可测、模板 HTML 用 `renderToString` 断言展示与按钮文案，完全不需要 DOM！在任务要点明确这个测试模式（普通 `<script lang="ts">` 块导出纯函数供单测）。

#### U06 · 首启配置导入面板与全局根浮层
- 规模：M
- 实现文件（2）：
  - `src/offline/ui/OnboardingPanel.vue`（新增）
  - `src/offline/ui/OfflineRootOverlay.vue`（新增）
- 测试文件：`src/offline/ui/__tests__/onboarding.test.ts`
- 前置依赖：U01, U02, U05
- 可并行：B01–B03、C01–C16、P02–P06、U03、U04、Z01–Z04
- 内容要点：
  - `OnboardingPanel.vue`（首启全屏不透明遮罩，覆盖在默认登录页之上，用户无需碰原登录页）：
    - 标题“本地账本 · 首次同步设置”，说明文案“请从 Mac 同步端本地核查页（`http://127.0.0.1:<本地端口>/qr`）扫码，或粘贴/导入配置 JSON 文件”。
    - 三种导入方式：① **粘贴 JSON** `<textarea>` + “导入并建库”按钮；② **文件导入** `<input type="file" accept=".json,application/json">` 读取文件文本填入并自动提交（或点导入按钮）；③ **扫码导入**：仅当浏览器环境支持摄像头且 `typeof BarcodeDetector !== 'undefined'`（Android WebView 若内置 BarcodeDetector 可直接用；不支持时不显示扫码按钮并提示用方式 ①/②，**不引入任何新 npm 扫码依赖**）→ 点击后 `navigator.mediaDevices.getUserMedia({video: {facingMode: 'environment'}})` 显示 `<video>` 实时预览并定时（每 500ms）调 `barcodeDetector.detect(video)` → 识别到非空 `rawValue` 立即停止 tracks 并作为配置 JSON 文本进入导入流程（关闭弹窗/失败/卸载时 `tracks.forEach(t => t.stop())` 释放摄像头）。
    - 导入执行状态：调用 `U01 runtime.importDeviceConfigAndBootstrap(cfg)`（内部完成 `configStore.save`（AK/SK 入 Keystore/SecureStore）+ 拉 bootstrap 建库 + 抬升 `max_issued_seq`），`importing` ref 防重复点击、显示分步进度文字与错误 message（失败不清空用户已粘贴文本、不白屏、不 reload）。建库成功后：调 `U02 saveOfflineLocalSession({deviceId: cfg.deviceId, userInfo: 从本地 getProfileVO 查到的基础用户信息})`（或从 bootstrap `user` 行组装最简 `userInfo` 写入会话）→ `location.reload()` **仅这一次主动 reload**（让所有 store 与路由守卫在“已登录本地会话 + 本地库已建”状态下全新加载进入 `HomePage`；下次冷启动 `hasOfflineLocalSession()` 为 true 不再进此面板）。单测中 reload 通过可注入回调或 spy `window.location` 验证只调一次且在建库与写会话成功**之后**才调用。
  - `OfflineRootOverlay.vue`（挂载于 `MobileApp.vue` 的唯一根浮层组件，内部 `<Teleport to="body">`）：
    - `<script setup>`：props 可注入测试依赖（默认用真实 `U01` runtime）；维护 `ready`（`isOfflineMode()` 且 runtime 初始化完成）、`bootstrapped`（`isOfflineBootstrapped()` 布尔 ref，runtime ready 后读一次并在每次 bootstrap 完成后刷新）、`panelOpen`（抽屉开关 ref，默认 false）、`snapshot`（订阅 `syncStore.subscribeStatus` 更新，组件卸载时取消订阅）、`panelProps` 数据加载函数（在打开抽屉/收到动作刷新时从本地 SQLite 查询 outbox 列表、quarantine 列表、Σ 漂移 `A05 computeBalanceDrift`、`MODIFY_BALANCE` 最晚时间供建议时间等，把查询结果作为 props 传给 `U05` 面板）与 `handlePanelRefresh` 回调（调用 `engine.runOnce()` 或重查 SQLite 刷新 UI）。
    - 模板：外层 `<Teleport to="body"><div v-if="offlineMode && ready" class="ebk-offline-root">`：若 `!bootstrapped` → 渲染 `<OnboardingPanel />`（fixed 全屏 `z-index: 10000` 高过 Framework7 登录页）；若 `bootstrapped` → 渲染一个右下角小悬浮徽标按钮（固定在底部 tabbar 上方 `bottom: 76px; right: 12px`，尺寸小巧，显示 `syncing` 转圈或待同步/失败计数角标，`failed` 或 `quarantine` >0 时用醒目橙/红色圆点提示用户点开核对，平时普通色不碍眼）+ 当 `panelOpen` 为 true 时渲染 `<SyncStatusPanel v-bind="panelProps" @close="panelOpen=false" @refresh="..." />` 抽屉。处理 `U05` 面板内部默认 actions 或在此统一接收 `@action` 分发业务函数（按 U05 最终选定的事件/props 契约对接，两任务文件都由本清单固定且 `U06` 依赖 `U05` 已建好可编译联调）。
- 验收信号：
  - `npx vitest run src/offline/ui/__tests__/onboarding.test.ts` 全过；`npx vue-tsc --noEmit` 通过。
  - 单测：用 `renderToString`（组件内普通 `<script>` 导出纯函数 `parseOnboardingInput(text)` / 状态机逻辑也导出纯函数测试）断言：① `!bootstrapped` 时 `OfflineRootOverlay` HTML 含首启导入标题与 textarea，且**不含**同步状态抽屉内容；`bootstrapped` 时含悬浮同步按钮（初始抽屉关闭时无抽屉内容）；② 把 `OnboardingPanel` 的提交流程核心抽成组件内 `<script lang="ts">` 导出的 async 纯编排函数（如 `runOnboardingImport(inputText, deps: {importConfig, writeSession, reload})`）供组件调用与单测直接调用：模拟 `importConfig` 拒绝 → 断言返回 `{ok:false, error}` 且 **`writeSession` 与 `reload` 均 0 次调用**；模拟成功 → 断言调用顺序严格 `importConfig → writeSession → reload` 各恰好 1 次且传给 `writeSession` 的 `deviceId` 正确；③ 摄像头清理纯函数或代码检查：组件卸载路径调用 `track.stop()`（mock `getUserMedia` 返回带 `stop` spy 的 tracks 对象测试辅助函数 `stopStreamTracks(stream)` 断言 stop 被调）。

#### U07 · `src/MobileApp.vue` 接线（禁用 SW、跳过刷新 token 改本地初始化、挂根浮层；老文件唯一写者）
- 规模：S
- 实现文件（1）：
  - `src/MobileApp.vue`（修改，全程唯一写者）
- 测试文件：`src/offline/__tests__/mobileAppOffline.test.ts`
- 前置依赖：U01, U02, U06
- 可并行：B01–B03、C01–C16、P02–P06、U03、U04、Z01–Z04
- 内容要点：
  - 最小侵入修改 `src/MobileApp.vue`（约 297 行，先读全文确认模板和 `onMounted` 结构）：
    1. `<script setup>` import 区增加：`import { isOfflineMode } from '@/offline/env';`、（组件静态 import `OfflineRootOverlay` 自 `@/offline/ui/OfflineRootOverlay.vue` —— **注意**：若静态 import `OfflineRootOverlay.vue`，普通网页构建的 Rollup 是否也会打包它？`OfflineRootOverlay` 顶层只 import `runtime.ts`（纯 TS 接口/内存实现）不 import `capacitor.ts`（Capacitor 只在 `runtime.ts` 动态分支），所以静态 import 它只会增加极少纯 TS 代码体积且不会引入原生插件；更干净的做法是在 `MobileApp.vue` 用 `defineAsyncComponent` 仅在 `isOfflineMode()` 时渲染 `<OfflineRootOverlay v-if="offlineMode" />` —— 用普通 `import OfflineRootOverlay` 也安全，选静态 import 简单且 `route.ts` 动态边界已保护 Capacitor 不混入网页包；验收里用 B01 网页产物 grep 验证无 Capacitor 桥代码）。
    2. 定义 `const offlineMode = isOfflineMode();` 常量。
    3. `f7params.serviceWorker`（`:68-71`）：把 `path` 改为 `path: offlineMode ? undefined : (isProduction() ? './sw.js' : undefined)`（离线模式 Framework7 不注册 Service Worker）。检查 `onBeforeMount`（`:222-225`）里是否有显式注销 SW 逻辑——原来若有 `serviceWorker.unregister` 只在非离线/统一执行都无害（保留原样）。
    4. `onMounted` 中 `:234` 的 `if (isUserLogined()) {` 分支：在 `const token = getCurrentToken();` 之前插入 `if (offlineMode) { try { await initOfflineRuntime(); } catch (e) { console.error('offline runtime init failed', e); } return; }`（**本地模式跳过 `refreshTokenAndRevokeOldToken`、跳过网络 `loadAllAccounts` 等预加载？** 注意看 `:248-261` 原代码：`if (isUserLogined())` 块里在 `getCurrentToken()` 后还有 `accountStore.loadAllAccounts()`、`transactionCategoryStore.loadAllTransactionCategories()`、`transactionTagStore.loadAllTransactionTags()`、`transactionTagGroupStore.loadAllTransactionTagGroups()`、`userCustomIconStore.loadAllCustomIcons()` 以及 `:261` 的 `exchangeRatesStore.autoUpdateExchangeRatesData()`。若我们直接 `return` 会跳过这些预加载——返回 `HomePage` 后各页面 `onMounted` 自己也会调 load，但为让首页秒开有数据，**更好做法**：在本地模式 `if (offlineMode)` 分支里：`await initOfflineRuntime();` 然后执行与本地读路由兼容的预加载（`accountStore.loadAllAccounts()`、`transactionCategoryStore.loadAllTransactionCategories()`、`transactionTagStore.loadAllTransactionTags()`、`transactionTagGroupStore.loadAllTransactionTagGroups()`——本地 adapter 全部本地 SQL 返回，很快且不报错；`userCustomIconStore.loadAllCustomIcons()` 本地返回空列表也安全），**跳过 `refreshTokenAndRevokeOldToken`、`updateStateAfterLogin` 联网部分与 `exchangeRatesStore.autoUpdateExchangeRatesData()`（或 exchangeRates 本地路由会静默 reject `{processed:true}` 安全调用），跳过 `isLanguageEnglish` 等语言预检中的后端同步**——最稳妥最小分支写法：
       ```ts
       if (isUserLogined() || offlineMode) {
           if (offlineMode) {
               try {
                   await initOfflineRuntime();
               } catch (e) {
                   console.error(e);
               }
               // 本地模式预加载走本地路由（均 await dbReady，本地 SQL 查询）
               await Promise.allSettled([
                   accountStore.loadAllAccounts(),
                   transactionCategoryStore.loadAllTransactionCategories(),
                   transactionTagStore.loadAllTransactionTags(),
                   transactionTagGroupStore.loadAllTransactionTagGroups(),
                   userCustomIconStore.loadAllCustomIcons(),
               ]);
               return; // 跳过 refreshTokenAndRevokeOldToken 与后续远端汇率自动更新
           }
           // 以下保留原代码逐行不动...
       ```
       注意 `Promise.allSettled` 保证任何一个预加载偶发失败也不会让 `onMounted` reject（防 `MobileApp.vue:275` 弹通用 error toast）。若用户在首启遮罩尚未导入配置（`hasOfflineLocalSession` false），上面预加载查询空表返回空数组全部 `fulfilled` 无 toast，首启遮罩正常覆盖显示。
    5. 模板 `<f7-app v-bind="f7params">` 内部 `<f7-view .../>` 之后加一行 `<OfflineRootOverlay v-if="offlineMode" />`（组件内部 `<Teleport to="body">`，不干扰 Framework7 路由视图 DOM 结构）。
- 验收信号：
  - `npx vue-tsc --noEmit` 通过；`npx vitest run src/offline/__tests__/mobileAppOffline.test.ts` 全过。
  - `git diff --stat src/MobileApp.vue` 改动行数 ≤ 30 行（diff 只含 import/常量、`serviceWorker.path` 三元判断、`onMounted` 本地分支与模板 1 行挂载，原刷新 token 与语言逻辑在非离线分支逐字未动）。
  - 单测（用 `@vue/server-renderer` `renderToString` 或编译期/挂载 smoke——`MobileApp.vue` 模板含 `<f7-app>`/`<f7-view>` 自定义组件，node SSR 下把 `f7-app`、`f7-view` 通过 `app.component('f7-app', ...)` 注册成简单透传 `<div><slot/></div>` stub 组件即可 `renderToString` 成功！）：① `__EBK_OFFLINE__=true` 时渲染结果包含离线根浮层挂载标识且组件 `setup` 不抛错；源码/编译检查确认 `f7params.serviceWorker.path` 在 `isOfflineMode()` 下为 `undefined`（也可从组件实例或导出纯函数提取配置计算测试）；② `__EBK_OFFLINE__=false` 时渲染正常且不挂载离线浮层。另跑 `EBK_OFFLINE=1 npx vite build` 与正常 `npx vite build` 双构建：正常构建产物 JS grep 不到 `CapacitorSQLite` 字符串，离线构建产物包含离线同步代码。

### Track Z：跨端 E2E 对拍、故障注入与全量验收收口（方案 §14 测试策略、§5 P1 验收、§16 测试环境原则）

> 端到端测试架构（全部真组件，不做 mock 对 mock）：
> - **桶**：`Z01` 的 `fake-s3`（Go 内存 S3 HTTP 服务，监听 `127.0.0.1` 随机端口，`--page-size` 强制小分页）供手机 TS `S3Client` 与 daemon Go `s3.Client` 用真实 SigV4 HTTP 请求共同读写；需要真七牛时切测试桶隔离前缀（`Z04`）。
> - **后端与数据库**：默认模式用 `localBackendSim`（TS HTTP 服务 + `node:sqlite` 真实 SQLite 磁盘文件，复刻官方建账两腿/顺延/时区头校验/图片落库/去重缓存）；Docker 模式（`EBK_E2E_DOCKER=1`）把后端替换为**独立 Docker 测试容器跑真官方 ezBookkeeping 二进制**（挂生产库 Online Backup 副本，映射 `127.0.0.1:18081` 非生产端口）。两种模式下 daemon 的 `ezapiBaseURL` **都指向 `BackendHarness` 的本地可控 HTTP 代理**，由代理统一记录 POST 请求次数/参数/响应并支持精确延迟挂起与故障注入（模拟服务端 goroutine 延迟完成、断连、502 等）；`localBackendSim` 模式下清空内存去重缓存用 `sim.clearDuplicateMemory()`，Docker 模式用 `docker restart <测试容器名>` 真重启清空后端内存去重缓存。
> - **避免拖慢日常单测**：Z02/Z03 测试文件默认 `describe.skipIf(process.env['EBK_E2E'] !== '1')` 跳过，保证普通 `npx vitest run` / `npm test` 依然快速全绿；跑 E2E 时显式设 `EBK_E2E=1` 并在测试 `it`/`beforeAll` 第三个参数显式传超时（如 `120000`/`180000` ms），**不改 `vitest.config.ts`**（不在 §6.4 允许文件表内）。
> - **防误伤生产与清理**：E2E 脚本/测试开头断言任何后端 URL 端口都不是 `8081`；Docker 容器名只用 `ebk-e2e-*`；工作目录全用 `os.tmpdir()` 下 `mkdtemp` 临时目录，测试结束在 `afterAll` 中关闭 HTTP server、kill 子进程、`docker container rm -f` 测试容器（临时目录留 `/tmp` 由系统回收或用安全临时清理，不在脚本里写无防护 `rm -rf`）。

#### Z01 · E2E 测试台架：可控分页 `fake-s3`、本地后端模拟器与统一 `BackendHarness` 代理
- 规模：M（3 个实现文件分工明确：Go fake-s3 / TS 模拟后端 / TS 统一 harness 与代理）
- 实现文件（3）：
  - `sync-daemon/cmd/fake-s3/main.go`（新增，独立联调辅助小工具，仅绑回环）
  - `src/offline/__tests__/e2e/localBackendSim.ts`（新增）
  - `src/offline/__tests__/e2e/backendHarness.ts`（新增）
- 测试文件：`src/offline/__tests__/e2e/harness.test.ts`（台架自测，不受 `EBK_E2E` 门控或设短测试默认跑纯内存自测——为让普通 `vitest run` 快且稳，本自测默认跑，但单文件总时长控制在 10 秒内）
- 前置依赖：A02, A15
- 可并行：A03、A05–A14、A16–A27、B01–B05、C01–C16、P02–P06、U01–U07
- 内容要点：
  - `sync-daemon/cmd/fake-s3/main.go`（纯标准库 `net/http` + `encoding/xml` 或手写 XML 转义 + `sync.RWMutex` 内存 map，不引第三方依赖）：
    - flags：`--addr`（默认 `127.0.0.1:0` 随机端口，启动后往 stdout 第一行打印 JSON `{"port":<实际端口>,"url":"http://127.0.0.1:<端口>"}` 供 TS spawn 解析）、`--page-size`（整数默认 2 —— **故意设小强制所有 LIST 走多页分页**！）、`--bucket`（默认 `test-bucket`）。
    - 只接受 path-style 请求：`GET /<bucket>`（`?list-type=2` 查询，解析 `prefix`、`start-after`、`continuation-token`）：把内存 key 排序，筛 `strings.HasPrefix(key, prefix)` 且（无 start-after 或 `key > startAfter`）且（无 continuation-token 或 `key > 解码后的token`），最多取 `page-size` 个输出 XML `<ListBucketResult>`（含 `<Name>`、`<Prefix>`、`<IsTruncated>`、`<NextContinuationToken>`（base64 或 URL query 安全的字符串如 `key:`+最后一个 key 原样 UTF-8，确保下一页解析能还原）以及 `<Contents><Key>` XML 转义、`<Size>` 等），末尾 `IsTruncated=false`；非 list 的根 `GET`/`POST` 返回 400/404，**实现代码本身永远不创建桶**。
    - `PUT /<bucket>/<key...>`：读全 body 存 map[key]（同 key 覆盖写）返回 200 + `ETag` 头；`GET /<bucket>/<key...>`：不存在返回 **404** XML `<Error><Code>NoSuchKey</Code>`，存在返回 200 body（支持 `If-None-Match` 匹配 ETag 返回 304 可选加分项）；`DELETE /<bucket>/<key...>`：**无论存在与否返回 204**（幂等）。
    - 支持额外控制端点 `POST /__control/clear` 清空内存 map（测试 fixture 快速重置用）与 `GET /__control/list?prefix=` 直接 JSON 返回全量 key 列表供测试断言桶内最终状态。
  - `src/offline/__tests__/e2e/localBackendSim.ts`：
    - `startLocalBackendSim(opts: {dbPath: string}): Promise<LocalBackendSim>`：在 `opts.dbPath` 用 `node:sqlite` `DatabaseSync` 建真实文件库（表结构可直接复用 `A02` 的 `buildCreateMirrorTableSql` + 若干服务端特有列如 `client_session_id`（核对 `pkg/models` 或简化带 `comment`/`amount`/`transaction_time`/`related_id`/`related_account_id`/`related_account_amount`/`account_id`/`category_id`/`type`/`uid`/`deleted`/`created_unix_time`/`updated_unix_time`/`time_sequence_id` 等——**由于 daemon `snapshot` 用 `tables.go` 显式列清单读快照，所以 `localBackendSim` 建表必须包含 `tables.go` 所有列**！用 `A02 columns.ts` 的 `TableSpec` 列生成完整建表 DDL（注意 `A02` 在 `src/` 前端包而 Go `tables.go` 在 daemon——两者已在各自任务验收中与 model 对齐一致，此处用 `A02` DDL 保证 Go 读所有列都存在！）加 `transaction_tag_index`/`notes`/`picture_info`/`user`/`account`/`transaction_category` 等 10 表及 `tokens` 鉴权表可选）。初始写入默认 `user`（`uid` 固定如 `'10001'`、`username:'test'`）、2 个账户（CNY、USD，`parent_account_id='0'`）、分类若干（含 income/expense type）、标签 3 个（含 tag_ids 字符串供模板用）。
    - 启动 `http.createServer` 监听 `127.0.0.1:0` 处理官方风格 JSON API（`Content-Type: application/json`）：
      - 鉴权：检查 `Authorization: Bearer <token>`（接受 opts 配置的测试 token，默认 `'test-api-token'`）。
      - `POST /api/v1/transactions/add.json`（也兼容检查实际后端路径——以 `P05` 核对路径常量为准）：记录到 `requestsLog` 数组（含 body JSON、`X-Timezone-Offset` 头、到达时间戳、`clientSessionId`）→ 检查 `X-Timezone-Offset` 头缺失或非整数 → 返回 400 `{success:false, errorCode:<ErrClientTimezoneOffsetInvalid数值>, errorMessage:'invalid timezone offset'}`（数值常量用 Node 读 `pkg/errs` 计算值或读源码确认的真实 errorCode 数字写常量，并在 harness 自测用真官方测试容器交叉核对一次）→ 模拟服务端去重缓存（内存 `Map<uid+clientSessionId 或 bodyHash, result>`，仅当 `duplicateIntervalSec > 0` 时启用——本模拟器默认开启窗口模拟并在命中时返回缓存结果，且 **`clearDuplicateMemory()` 方法可清空此 Map 精确等价容器重启清缓存**）→ 参数校验：分类不存在/账户不存在或已删/账户非归属 → 返回 400 JSON `{success:false, errorCode:<真实码>, errorMessage}` → **同秒槽位分配**：从 `floor(time/1000)` 秒查物理表 `transaction_time BETWEEN s*1000 AND s*1000+999`（**含 `deleted=1` 软删行**）得已占槽位，主腿选第一个未占槽位（上限序号 ≤998 或按上游 `999` 规则核对——实现时对照 `transactions.go` 源码主腿分配上限注释核对写准），若该秒全占满则顺延到 `s+1` 秒空槽（最多顺延 60 秒防死循环）；第二腿时间槽 = `主腿transaction_time + 1`，若该槽已被物理行占用 → **不写入任何行，返回 500 `{success:false, errorCode:<ErrOperationFailed值>, errorMessage:'operation failed'}`**（精确复现第二腿撞行 500 且无残留！）；正常时在**一个 SQLite 事务**内插入主腿行（含 `related_id` 指第二腿）+（转账时）第二腿 `type=5` 行 + 临时 `tag_index` 行（自增正数 `tag_index_id`）+ `notes` 行（若有 `notes`）+ 若 `pictureIds` 非空把对应 `transaction_picture_info` 的 `transaction_id` 更新为该主腿 ID（并核对 `transaction_id` 原本是 0）→ 提交后返回 `{success:true, result:{id: String(mainID), timeSequenceId: String(mainTxTime), time: Math.floor(mainTxTime/1000), type: apiType, ...pictures 带 originalUrl}}`。
      - `POST /api/v1/transaction/pictures/upload.json`：解析 multipart boundary 提取文件字节、文件名扩展名、`clientSessionId`：大小超过 opts `maxPictureSize`（默认 10MB）或扩展名不在白名单 → 返回 400 JSON `errorCode`；成功则在本地 `storage/` 目录写入文件并在 `transaction_picture_info` 插入一行（`picture_id` 分配递增正数 ID、`transaction_id = 0`、扩展名列、`created_unix_time = nowSec`）→ 返回 `{success:true, result:{pictureId: String(picId), originalUrl: ''}}`。
      - `POST /api/v1/transaction/pictures/remove_unused.json`：解析请求体（按 `P05` 核对的 body 结构）把指定 `picture_id` 且当前 `transaction_id = 0` 的行物理删除（或标删，记 detail）→ 返回 `{success:true, result:true}`（上游返回类型按 `services.ts` 对齐）。
      - `GET /api/v1/transactions/get.json?id=` 或 `transactions/list.json`（供 `A13` 在线历史图测试与调试）：返回本地库 VO 含 `pictures:[{pictureId, originalUrl: 'http://<本服务host>/pictures/<id>?token=server-generated'}]`（让测试能验证手机拿到的是后端拼好的 URL）。提供 `GET /health` 返回 200 供 harness 探活。
    - 返回控制对象 `{url, dbPath, requestsLog, clearRequestsLog(), clearDuplicateMemory(), close()}`。
  - `src/offline/__tests__/e2e/backendHarness.ts`：提供可复用的**可控 HTTP 反向代理工厂** `startControllableProxy(targetUrl: string)`（**API 与 S3 流量通用**——手机与 daemon 都可通过它访问 fake-s3 或后端）：
    - 转发所有方法（GET/PUT/POST/DELETE）与原始 body Buffer 到 `targetUrl` 对应 path+query，透传响应 status/headers/body；内部维护规则数组：`holdRules: Array<{match: (method, path, bodyText) => boolean, release: Promise<void>, fired: () => boolean, waitUntilFired: () => Promise<void>}>` 与 `faultRules`（返回指定 status/body/直接销毁 socket `socket.destroy()` 模拟 EOF 断连）与 `delayRules`（响应延迟 N ms）。
    - 代理对象方法：`url`（监听地址）、`requests: Array<{method, path, bodyText, headers, startedAt}>`、`addHoldRule(match): {waitForHit: () => Promise<void>, release: () => void, cancelHold: () => void}`（请求到达时记录并挂起响应，同时 **仍然把请求转发给目标后端执行** 或可选“收到响应后再挂起不返回给客户端”两种模式——**默认模式必须支持“已转发给后端且后端已处理，但把响应扣住不发给 daemon”**（`holdAfterResponse`）与“收到请求先不转发”两种模式（`mode: 'before_forward' | 'after_response'`）！这对命中“服务端已建账但响应未达客户端”与“PUT 已落桶但响应未达 daemon”两个最关键 kill 窗口至关重要！写清两种模式都实现）、`addResponseOverride(match, status, body)`、`addSocketDestroy(match)`、`clearRules()`、`close()`。
    - 再导出统一 `BackendHarness` 接口与两个工厂 `createSimHarness(opts)` / `createDockerHarness(opts: {containerName, apiPort, dbPath})`：返回统一对象 `{apiProxyUrl, s3ProxyUrl, backendSimDbPath, postLog(), clearPostLog(), restartBackend(): Promise<void>, dispose(): Promise<void>}`（Docker 工厂 `restartBackend` 执行 `execFile('docker', ['restart', opts.containerName])` 并轮询健康就绪；Sim 工厂 `restartBackend` 调 `sim.clearDuplicateMemory()`）。

- 验收信号：
  - `npx vitest run src/offline/__tests__/e2e/harness.test.ts` 全过（测试内 `beforeAll` 用 `execFileSync('go', ['build', '-o', <tmpDir>/fake-s3, './cmd/fake-s3'], {cwd: 'sync-daemon'})` 编译 fake-s3，`spawn` 启动并读 stdout 第一行 JSON 拿端口，`afterAll` kill 子进程）；`cd sync-daemon && go vet ./cmd/fake-s3` 无输出；`npx vue-tsc --noEmit` 通过。
  - 台架自测断言：① 用 `A15 createS3Client`（endpoint 指向 fake-s3 URL、`rootPrefix:'ebk-sync/v1'`、bucket `test-bucket`）写入 **7 个相对 key**（含 `changes/000000000001-...` 等，fake-s3 `--page-size` 设 **2**）→ `s3.listObjects` 返回全部 7 个相对 key（跨了 4 页无遗漏），`putObject` 同 key 覆盖后 `getObject` 读到新值，`deleteObject` 不存在的 key 不报错，`getObject` 不存在返回 null；② `localBackendSim` 用 `fetch` 调 `add.json`：缺 `X-Timezone-Offset` 返回 400 不写库；正常请求返回 `result.time` 是秒、`timeSequenceId` 是序列值且主/次腿写入 SQLite 正确；同秒预置软删行占槽后槽位顺延；手工把第二腿位置预占物理行再发转账 → 返回 500 且查 SQLite **0 新行写入**（事务回滚干净）；`clearDuplicateMemory()` 清空去重 Map；③ `startControllableProxy` 两种 hold 模式：`after_response` 模式在客户端请求发出后后端确实已执行写库（后端库已变），但客户端 fetch 仍 pending 未收到响应（用 `Promise.race` 50ms 验证未 resolve）→ 调 `release()` 后客户端才收到响应；`before_forward` 模式 hold 期间后端库未变，`release` 后才转发；socket destroy 规则让客户端收到网络异常。

#### Z02 · 跨端正常/乱序/多设备/分页/D23/D26/D27 与逐表 diff 对拍 E2E
- 规模：M（1 个集成测试套件文件，内部按场景分多个 `it`）
- 实现文件（1）：
  - `src/offline/__tests__/e2e/offlineSync.e2e.test.ts`（新增，跨端集成测试套件）
- 测试文件：无（本任务实现文件即集成测试套件）
- 前置依赖：C16, U01, Z01
- 可并行：A09、B01–B05、P06、U02–U07、Z03
- 内容要点：
  - 套件配置：首行/顶部用 `describe.skipIf(process.env['EBK_E2E'] !== '1')('Offline Sync E2E', ...)` 门控；`beforeAll(..., 180000)`：在 `fs.mkdtempSync(path.join(os.tmpdir(), 'ebk-e2e-'))` 下用 `execFileSync('go', ['build', '-o', ...])` 编译 `cmd/sync-daemon` 与 `cmd/fake-s3` 两个二进制并 spawn `fake-s3`（`--page-size 5` 强制多页），启动 `createSimHarness`（Sim 模式，或 `EBK_E2E_DOCKER==='1'` 时连 `Z04` 已启动的真测试容器）；为 daemon 写临时 `config.yaml`（`endpoint` 指向 fake-s3（或套一层 S3 代理以支持 S3 hold 测试）、`bucket: test-bucket`、`region: test`、`accessKey/secretKey` 写测试假值、`ezapiBaseURL` 指向 harness 的 API 代理 URL、`prodDBPath` 指向后端 SQLite 文件、`stateDir` 独立临时目录、`statusListen: ''`、`cronIntervalSec: 300`）；每个测试用独立 `deviceId` 子前缀或重置桶内对象+新建 `state.db` 隔离（提供 `resetScenario` 辅助函数放测试文件内部：清桶、重置 state.db、清后端测试数据/重启后端，保证测试之间互不污染）。
  - daemon 执行器辅助函数：用 `execFile`/`spawnSync` 运行编译好的 daemon `--once --config <tmpConfig>`（支持 `SIGKILL` 的版本在 Z03 用 `spawn`），断言退出码 0 并返回 stdout/stderr 供失败诊断。
  - 手机侧使用 `A02`/`A03` 的 `node:sqlite` 真驱动跑 `openAndMigrate` 建本地手机库 + 按 `A21` 导入 bootstrap + `A06`/`A08`/`A09` 本地写 + `A15` 手机 `S3Client` + `A17` pushOutbox / `A18` pullAcks / `A20` pushConfirm / `A19` pullAndApplyChanges / `A23` engine（用真实各 sync 模块函数组装顺序与 `engine` 一致，直接测 `engine.runOnce()` 或按步骤函数编排覆盖乱序注入）。
  - 必须覆盖的场景（逐项断言，不只测 happy path）：
    1. **首启同源 bootstrap 与端到端闭环**：daemon 先跑一轮生成 `manifest`/`bootstrap`（或调 `--export-bootstrap`）→ 手机首启 `fetchAndImportBootstrap` → 断言 `last_batch_seq`/`last_changes_key` 等于 bootstrap 游标 → 手机离线（不连后端，后端请求日志为证）记 **3 笔收支（含 1 笔普通收入/1 笔普通支出/1 笔 ModifyBalance? 禁传 MODIFY_BALANCE 不记，换 2 支 1 收）+ 1 笔带 2 个标签和备注的多账户转账** → 断言本地 `account.balance` 列未变而本地 Σ 与预期一致 → `pushOutbox`（桶里 `outbox/<dev>/` 下是 12 位 key）→ Mac daemon `--once` → 手机先拉 `pullAcks`（走分支 A re-key：`X1` 变 `Y1` 正数 ID、`editable=false`、`time` 秒与 `timeSequenceId` 一致）→ `pushConfirm` → `pullAndApplyChanges` → 再跑 daemon 一轮消费 confirm → 断言桶内 `outbox/`、`confirm/`、`acks/` 全部清空、`transaction`/`tag_index`/`notes` 无残留临时负数行。最后做**逐表逐主键对拍**：写对拍 helper 从手机 SQLite 10 镜像表读出全部行编码成 `RowData` map（按 `db/columns.ts` kind 规范化）与后端 SQLite 源文件用同样编码规则读出 10 表对比 → **10 张表每张 `rowsDiff` 都为 0**（`user` 按白名单列对比、`transaction` 包含两腿全量对比！）且各账户 `computeLocalBalance` 之和与 `account` 服务端 `balance` 在无初始漂移 fixture 下相等。
    2. **网页版编辑与软删墓碑同步（B1）**：模拟 Mac 网页版直接在后端 SQLite 执行“某普通交易 `deleted=1` **故意不改 `updated_unix_time`**”（墓碑删除）、“移除某交易的 1 个标签（`tag_index.deleted=1`）”、“改 `notes.content`”、“改 `account.name` 并连带后端 `balance` 更新” → daemon 跑一轮 diff 发 changes → 手机 `pullAndApplyChanges` → 手机本地软删行 `deleted=1`（查询 VO 不显示）、标签已移除、notes 已更新、账户 `balance` 列与服务端一致、本地 Σ 与预期对拍一致（且手机对 `changes` 桶里产生的软删行 `origin` 无标不影响更新）。
    3. **重复回放幂等与多设备同 seq 隔离**：人为把已入账并已删桶的某 outbox 信封**原 key 原字节重新 PUT 回桶里 `outbox/<devA>/<seq>`**（模拟手机恢复重推）→ daemon 跑一轮 → 断言后端 `transaction` 表中该笔只存在 **1 份**（没有重复新建！）、账本行未被覆盖、`acks` 不重复破坏；再模拟设备 B（另一 `deviceId`）也有 `seq=1` 且账本里已有 `devA:1`：两个设备 `replay_ledger` 独立、A 收到带 `replayRef="devB:1"` 的 changes 时 `isPendingRef` 恒 false 直接正常 upsert（配合直接对手机本地库构造 B 批次测试）。`deviceId` 不含 `:` 断言通过。
    4. **乱序与 ack 跨多轮延迟 + 批次 M 新编辑（W2）**：手机本地有未 ack 的 `X1/X2` outbox 任务 → daemon 已回放（服务端生成 `Y1/Y2`、changes 批次 k 已含 `origin:'replay'`）但**先不运行手机 `pullAcks`，先手动把 k 批次中两行 `origin` 改掉模拟在线无标记编辑或直接用 `applyChanges` 先于 `pullAcks` 执行**（模拟手机先拉到 changes 后收到 ack 的真实网络乱序）→ 断言本地只有 `X1` 时不会把 `Y1` 插成双账（被跳过且 `deferred_replay` 写入对应记录、`replay_ref` 正确）、`last_batch_seq` 游标照常推进；随后模拟 M 批次到达（含无 `origin` 对 `Y1` 的在线编辑行，其 `comment` 改为 `'M编辑'`）：条件②要求 deferred 的 `replay_ref` 仍 pending → 跳过更新 `batch_key`/`batch_seq` 且 **`replay_ref` 保持原值不变**；再连续 3 轮模拟 `pullAcks` 时桶里 `acks` 尚未生成（deferred 持续保留跨 3 轮、后续其他正常 changes 继续应用不被卡死）→ 第 4 轮 ack 到达 `applySingleAck` 完成分支 A re-key → 下一轮 `applyChanges` 补应用落 M 编辑后的最新版本 → 断言本地只有 `Y1/Y2` 一套行、无 `X1`、最终 `comment` 为 `'M编辑'`、标签/notes/时间/`CreatedUnixTime`/`UpdatedUnixTime`/`CreatedIp`/`ScheduledCreated` 与后端快照逐字段一致（先 re-key 后合并补应用的跨批次覆盖顺序：构造 k 批次含 replay 行、M1 批次 `batchSeq` 更大含新编辑 → 补应用结果落 M1 不回退到 k）。补充测“`batch_key` 历史信封已被清理（GET 404）→ 本轮整轮回滚：本地镜像、deferred、游标全部不变”（单测 A19 已覆盖纯函数层，E2E 这里再跑一遍真文件库验证）。
    5. **`>1000` LIST 分页、`confirm/` 消费清空与数值序**：fake-s3 用 `--page-size 7`（极小页）预置 **1050 个历史 changes 对象**（`batchSeq=1..1050`，内容为空 `rows:[]` 合法信封）和桶内 >100 个 `confirm/` 对象 → 手机本地 `last_batch_seq=0` 执行 `pullAndApplyChanges` → 全程跨 >150 页 LIST 不丢批次、游标推进到 `batchSeq=1050`；再放 1 个 `batchSeq=1051` 新批次 → 验证 `start-after = last_changes_key` 增量 LIST 只拉最新批次且游标到 1051（`batchSeq` 解析数值正确）。造 12 笔 Mac 关机期间离线账 → 联网后 `pushOutbox` 一次推 12 个 key → daemon `--once` → 后端 SQLite 里这 12 笔按 `payload` 中标记序号 `1..12` **严格顺序**落库（按 `serverId`/`transaction_time` 升序读出业务标记完全等于 `1..12`）→ 手机 PULL 全部收敛。另测同秒槽位（直接向模拟后端发同 `time` 的连续请求占满当前秒槽位直到触发顺延）：记录落库 `transaction_time` 最大值与跨秒顺延情况，覆盖 `+998`/软删占槽与顺延下一秒行为并打印实测边界。
    6. **D20 确定性失败与 D23 重试/放弃闭环**：
       - 模拟后端删去某分类或禁用它后，手机新建一笔该分类交易推桶 → daemon `--once` 收到 400 → 后端 **0 笔新增**、daemon 账本写 `failed`、桶内产生失败 ack、outbox 被删；手机 `pullAcks` → `outbox.status='failed'`、`last_error` 有原因、本地 `X1` 临时交易仍在（Σ 仍含该临时笔）；用户在手机点“改分类重试”（调 `A09 retryFailedOutboxItem` 换有效 `categoryId`）→ 旧 outbox 行 `abandoned` 且 `pending_confirm=1`、新行**新 `seq` 沿用旧 `local_id`** → 手机 `pushOutbox` + `pushConfirm` → daemon `--once` 回放新 seq 成功且 confirm 消费清理旧 `abandoned` → 手机 `pullAcks` re-key → 断言后端该笔只入账 1 次、手机本地只剩服务端正数行。
       - 另一笔 `failed`（例如不恢复分类再建一笔失败）用户在手机点“放弃”（`A09 abandonFailedOutboxItem`）→ 本地临时 `X1` 删除、**Σ 立即减少该笔金额**、旧 outbox 行变 `abandoned` → `pushConfirm` 发 `ignoredSeqs` → daemon 跑一轮消费 confirm：删除桶内该 seq 残留 outbox/ack、调用后端 `remove_unused` 清理若有未关联图片 → 桶内 confirm 清空。
       - `before_balance_modification` 专项：先在模拟后端账户建一条 `MODIFY_BALANCE`（时间 T0）→ 手机把一笔账业务时间设为 `T0`（或更早）推桶 → daemon 预检直接判 `before_balance_modification`（后端收到的 POST 请求日志里这笔 **0 次到达后端**）→ 手机收到 `error.code='before_balance_modification'` → 用 `A09 retryFailedOutboxItem` 用户确认改到建议秒 `floor(modifyTimeSec)+1` → 下轮 daemon 回放成功（`floor(newLocalTime/1000)` 与服务端顺延 `transaction_time` 满足 `> modify.transaction_time`）→ 手机 re-key 后 `floor(timeSequenceId/1000)` 与快照 `transaction_time` 一致。`TransactionEditScope` 受限：模拟后端对超范围日期改账请求返回 400 → daemon 归类 `failed` `server_rejected` 而非 unknown 重试（断言后端 `add.json` 调用次数每 seq 仅 1 次失败请求）。
    7. **D26 本地写闸门与 `pushed_once` 并发交错（E2E 层）**：`pushed_once=0` 草稿本地改金额/标签、转账↔非转账切换、本地删 → 桶内**未产生任何该 seq 的 outbox 对象**（因为还没 PUSH）、confirm 里也无它；调 `pushOutbox` 把 `pushed_once` 置 1 并在 PUT 前模拟断网（用 S3 代理对 `PUT outbox/...` 加 `before_forward` hold 或拒绝）→ 重试 PUT 前尝试调 `A08` 改删 → 拒绝且库内 payload 不变 → 放开代理 → 同 key 同 payload 推送成功 → daemon 回放成功入账。
    8. **D27 离线传图全链路（Mac 关机→开机）**：模拟 Mac 后端 API 代理开启 `holdAllAddAndUpload`（拒绝或 hold 所有发往 Mac 后端的 API 请求，模拟 Mac 完全不可达，但 fake-s3 桶网络正常）→ 手机用 `A26` 本地 `uploadTransactionPicture` 选 2 张图（第 1 张作支出图、第 2+3 张做带图转账——传 2 张图建支出与带图转账两组）→ 立即断言 VO `pictures` 全部显示**本地 `memory://`/`convertFileSrc` URI**、历史图接口 0 网络调用 → `pushOutbox` 后断言桶内 `staging_pictures/` 下已有对应图片对象（且 `sha256` 与文件一致），此时桶内 `staging_pictures/` 暂存图与 `outbox/<12位seq>.json` 信封**都已推上桶**（且时间顺序上暂存图 PUT 早于信封 PUT），信封外层 `offlinePictures` 声明了这 2 张图而 `payload.pictureIds` 仍为 `[]`；只因模拟 Mac 后端 API 不可达、daemon 尚未执行回放 → 验证 D27 图片顺序：恢复 Mac 后端可达 → 再跑手机 `pushOutbox`（若有 `uploaded=0` 未传完的项补齐上传）→ daemon `--once`：daemon 从七牛 `staging_pictures/` 下载图片传 Mac `upload.json` → 把 `pictureIds` 填入 `finalPayload` 建交易 → 断言：① daemon `in_flight.payload_hash` 对应 `finalPayload` 的 `pictureIds` 非空有序且**外层 outbox 信封的 `payload.pictureIds` 恒为 `[]`**、原始 `payloadHash` 与外层信封一致；② 桶内 `staging_pictures/` 已入账图片的暂存对象**被 daemon 清理干净**（无残留泄漏）；③ 后端 SQLite `transaction_picture_info` 对应行的 `transaction_id` 等于服务端主腿 `Y1` ID（**没有 `transaction_id=0` 孤儿图片**）；④ 手机 PULL acks + changes 后本地 `transaction_picture_info` 与后端一致，且本地草稿预览经 `offline_picture_cache` 映射显示本地缓存 URI（手机无需重新下载自己拍的图）；⑤ **历史已入账图片三层规则**：关掉 Mac API 可达性（`macReachable=false`）后构造 `withPictures` 查询 → 无 `offline_picture_cache` 的历史图 VO `pictures` 省略且 0 网络请求；开启 Mac 可用且注入有效 `macSession` 后 → VO `pictures` 返回服务端拼好的 `originalUrl`（直接来自模拟后端返回字段）。
- 验收信号：
  - 默认日常单测不被拖慢：`npx vitest run src/offline/__tests__/e2e/offlineSync.e2e.test.ts` 输出全 skipped、退出码 0；`npx vue-tsc --noEmit` 通过。
  - 开启执行：`EBK_E2E=1 npx vitest run src/offline/__tests__/e2e/offlineSync.e2e.test.ts --testTimeout=180000`（或 `bash sync-daemon/scripts/run-e2e-docker.sh` 在真官方后端容器下）**上面 8 组场景全部执行且通过（0 failed、非全 skip）**，测试输出打印每组耗时与关键 diff 计数。
  - 场景 1/2/5 收敛后的**10 张镜像表逐表按主键对拍 diff 必须为 0**（`user` 按白名单列对拍、`transaction` 两腿全量对拍）、各账户 `computeLocalBalance` 与对拍基准一致，且全程桶内 `outbox/`/`confirm/`/`acks/` 在 confirm 消费后清空、无残留临时负数行。

#### Z03 · 跨端 `SIGKILL` 崩溃矩阵、`unknown` 零自动重 POST、两表互斥与三情形/`epoch` 灾难恢复 E2E
- 规模：M（1 个故障注入集成测试套件文件）
- 实现文件（1）：
  - `src/offline/__tests__/e2e/faultInjection.e2e.test.ts`（新增）
- 测试文件：无（本任务实现文件即故障注入测试套件）
- 前置依赖：C16, U01, Z01
- 可并行：A09、B01–B05、P06、U02–U07、Z02
- 内容要点：
  - 同样 `describe.skipIf(process.env['EBK_E2E'] !== '1')` 门控，长超时 `beforeAll(..., 180000)` 编译并启动 fake-s3（带 S3 可控代理，供 S3 流量挂起注入）与 `BackendHarness`（API 可控代理）。daemon 以 **`spawn` 子进程方式运行 `--once`**，测试需要时对其发送真实 **`child.kill('SIGKILL')`** 杀进程（模拟方案 §5 的 `kill -9`）。杀完必须 `await` 子进程 `'exit'` 事件确认已死透再启动下一轮 daemon（防旧进程后台还在写库/发请求）。
  - 覆盖方案 §5、§9.3 与 §14 的关键故障注入测试（每个场景独立隔离 `stateDir`/桶/后端数据，测试间彻底重置）：
    1. **POST 成功后写账本前 `kill -9` + 服务端重启去重失效 → 零自动重 POST**：
       - 手机推 1 笔 outbox → 在 API 代理设置 `mode:'after_response'` hold 规则匹配 `add.json`（后端已建账并返回响应，但响应被代理扣住不发回 daemon）→ spawn daemon `--once` 等代理 `waitForHit()` 触发 → **`child.kill('SIGKILL')`** 强杀 daemon（此时后端 SQLite 里已经有这条交易，daemon `in_flight` 存在）→ 调用 `harness.restartBackend()`（Sim 模式清内存去重缓存，Docker 模式真 `docker restart` 测试容器，**清空服务端内存去重缓存**）→ 放开代理 → 再跑 daemon `--once`：
         - 断言后端这笔交易的 POST 总请求次数 **恰好等于 1**（重启后**绝未自动重发 POST**！日志记录重发次数 = 0）；`in_flight` 状态变 `unknown`（`state` 为 `unknown`、`known_server_id` 为空）；`candidate_json` 包含刚才已入账的那笔候选 `serverId`；手机再推一条新的正常 outbox 时验证 `unknown` 是否阻塞新回放按 D22/§9.3（遇到新 unknown 暂停本轮后续新 POST；`RecoverInFlight` 查证只读不 POST）。
       - 接着测 **`hold` 挂起防 X/Y 与确认后释放**：在手机**本地已镜像有该临时行 `X1` 的场景**（注意此处场景是 daemon 回放手机任务未决，手机本地 `transaction` 有 `X1`、服务端快照已有候选 `Y1`）：跑 daemon 一轮生成 changes（包含打 `origin:'hold'`、`replayRef:'hold:<dev>:<seq>'` 的候选行 `Y1`/`Y2` 等）→ 手机先执行 `pullChanges`（不拉 ack）→ 断言手机本地 `transaction` 表**只有 `X1/X2` 而没有插入 `Y1/Y2`**（deferred 写入了这些行或跳过了它们，总之没出现 X+Y 双份！查询手机 VO 列表该笔只 1 条），`deferred_replay` 保留了对应键且 `replay_ref` 是 `hold:` 前缀 → 然后人工在 daemon 侧触发对应处理：先用指令 A 的 inbox 命令（写 `inbox/*.json` 后跑 daemon `--once` 让持锁主循环执行 `bind_tx` 绑定到该 `serverId`）或指令 B1（先测 B2 释放场景再单独测 B1）→ 再跑手机 `pullAcks`（指令 A 生成了 ack）re-key 完成 + 下轮 `pullChanges` 补应用 → 断言手机本地最终只剩 `Y1` 一套正数行、`X1` 消失、候选行 `hold` 标已释放不残留 deferred。
    2. **四种 `unknown` 来源全覆盖（全部断言 `unknown` 期间自动重 POST 次数严格为 0）**：
       - (a) 上述 `kill -9` + 重启清去重缓存场景（已验证）。
       - (b) **进程在 HTTP 已发出但响应未收到时被杀（无 `known_server_id`）**：API 代理 `mode:'after_response'` hold 住交易 POST 响应 → kill daemon → 放开代理丢弃该响应连接 → 重启 daemon `--once` → 快照里查到候选写入 `candidate_json`，断言后端 `add.json` 收到总次数 **1**（重跑后无自动第 2 次 POST），且**直接自动运行 3 轮 daemon `--once`** 后端 `add.json` 总数依然保持 **1**（彻底证明不会偷偷自动重试 unknown！）。
       - (c) **返回 500 `ErrOperationFailed` 非幂等内部失败**：通过 API 代理或模拟后端构造返回 500 `{success:false, errorCode: 真实ErrOperationFailed数字码, errorMessage:'operation failed'}`（且**后端事务已回滚未写入**或人为模拟“500 但已写入”两种变体——模拟后端支持响应 override 500 但实际不写入，以及代理 override 在响应返回前延迟且后端已写入的 500 情况）→ daemon 收到后把该笔置 `in_flight` `unknown`（D20 500 即使 JSON 带 `errorCode` 也不进确定性 `failed` 账本！断言 `replay_ledger` 中**没有**该 seq 的记录，`in_flight` 有且 `state='unknown'`）→ 连续再跑 2 轮 daemon → `add.json` 总次数仍只 **1 次**（0 自动重 POST）；随后执行人工指令 B2（`return_failed` 写 inbox 命令跑一轮）→ 账本写 `failed` `code='confirmed_not_created'`、发失败 ack → 手机 `pullAcks` 把 `outbox` 转 `failed`（保留本地 `X1`）→ 用户手机端手动重试或放弃后收敛。
       - (d) **图片上传超时但服务端已落图（`transaction_id=0` 候选）**：在图片上传接口经代理设置 `after_response` 延迟（或 `hold` 后把响应改为超时断开）使 `UploadPicture` 客户端 200ms 超时返回 unknown（模拟后端图片已写入 `transaction_picture_info` `transaction_id=0` 或代理延迟后到达落库）→ daemon 把该 `in_flight` 记为 `stage='picture_upload', state='unknown'` → 断言交易 `add.json` 调用 **0 次**、未给任何交易打 `hold` 标（跑一轮 daemon changes 验证手机拉取后本地 `X1` 正常保留且无交易 `hold` deferred）→ 人工指令 `bind_pic`（指定刚查到的 `pictureId`）写 inbox 跑一轮 daemon → `uploaded_picture_map` 写入映射、`in_flight` 删除 → 再跑手机同步触发 daemon 下轮重扫 outbox → daemon 复用 map 中 `pictureId` **不重复上传该图**（断言图片上传接口对该图只成功上传了 **1 次**）并建账成功、暂存清理。
    3. **`known_server_id` 非空自动补账闭环（禁止重 POST）**：通过代理让某笔 `add.json` 在后端成功返回 200，但在 `known_server_id` 落盘前无法精确 pause Go 内部两条语句？方案 §5 说“若 200 后 `known_server_id` 落盘前（未 INSERT 写回内存 map 前）进程崩溃 → `in_flight` 无 `known_server_id` 走 `unknown` 候选查证”——两者都测：在拿到响应后插入极短代理延迟让 daemon 正常落 `known_server_id`，随后在多笔批量处理中途（第 1 笔已落 `known_server_id`，第 2 笔 POST 被 hold 时）`SIGKILL` daemon → 检查 `state.db`：`in_flight` 中第 1 笔 `known_server_id` 非空、第 2 笔 `known_server_id` 为空 → 重启跑 daemon `--once` → **第 1 笔直接自动 D14 快照读回写入 `success` 账本并发 ack（对第 1 笔 0 次重 POST 直接闭环）**，第 2 笔转 `unknown` 查候选交人工 → 指令 A 绑定第 2 笔 → 手机两轮同步后两笔都正确 re-key 且**各自在后端库里只存在一份**。
    4. **`pending_batch` 事务性发件箱 A→B→A 与崩溃恢复**：预置源库某行值为 A 且 daemon 已发布过 `batchSeq` 初批（基线同步到手机）→ 把源库该行改为 B → 通过 **S3 可控代理对 `PUT changes/<下一个key>` 设 `after_response` hold**（fake-s3 已经落桶保存了批次 k 对象，但响应被扣住不发给 daemon！）→ spawn daemon `--once` 等 hold 命中（此刻断言桶内**已存在**该 changes 对象、而 `state.db` 中 `pending_batch` 行**存在且未清**、`snapshot_row_hash` 还是 A 的指纹）→ **`kill -9` daemon** → 把源库该行**从 B 改回 A**（模拟 A→B→A 回退发生在崩溃窗口内）→ 重启 daemon `--once`：验证恢复顺序 —— 首先对**同一个 key 重新 PUT 且请求字节与桶内 k 完全相等**（在 S3 代理请求日志中核对两次 PUT 的 key 与 body sha256 相同），清掉 `pending_batch` 并提交 B 的 `snapshot_row_hash` 指纹，随后再基于当前快照（已是 A）做 diff 发布 **`batchSeq = k+1` 的新批次**（内容含该行回退到 A）→ 让手机连续 PULL changes（k 与 k+1 按 `batchSeq` 顺序应用）→ 断言手机本地该行**最终值是 A**（绝不因为跳过了 k 的指纹提交而卡在 B 或永远收不到 A 的修正）。再测“`pending_batch` 落库后 PUT 前崩溃”（S3 `before_forward` hold 住 PUT 请求并 kill → 桶里没有 k 只有本地 `pending_batch` → 重启 daemon 先 `FlushPendingBatch` 把 k 原字节 PUT 上桶再推进）与“`pending_batch` PUT 成功、提交指纹前模拟 S3 网络响应 502（代理 override）”同理收敛。
    5. **两表互斥与账本优先**：正常回放全流程每次跑完检查 `SELECT COUNT(*) FROM in_flight i INNER JOIN replay_ledger l ON i.device_id=l.device_id AND i.seq=l.seq` **恒等于 0**；人为用 sqlite 往 `state.db` 同时插入一条已存在的账本行与同 key 残留 `in_flight` 行（模拟文件损坏/异常残留）再跑 daemon `--once` → `ReconcileLedgerMutex` 清掉 `in_flight` 保留账本，对账本该 seq **只补发 ack 不重放**（后端 `add.json` 收到次数 0 增加）。
    6. **`ack` 重收与 `confirm` 崩溃恢复（手机侧故障注入）**：
       - 手机完成某 seq re-key 提交本地库后、`pushConfirm` 的 `PUT confirm/` 被 S3 代理 override 返回 **503** → `pushConfirm` 失败保持 `pending_confirm=1` → 桶里该 `acks/<dev>/<seq>.json` 仍在（手机可重收）。再次运行手机同步 `pullAcks` → 同一 ack 被再次读到但 `applySingleAck` 幂等返回 `'skipped'` **不重复 re-key 不撞 PK、不重复写子表**，同时比它更大 `seq` 的另一笔新 ack 正常被应用；确认本批所有已应用 ack 的 `pending_confirm` 仍为 1 → 解除 confirm PUT 故障 → `pushConfirm` 成功把 `pending_confirm` 清 0、桶内出现合法 `confirm/` 对象（不含空 confirm）→ daemon 下一轮消费 `confirm/` 后桶内 `acks/` 与 `confirm/` 全部清空。断言手机从未重复 re-key 且最终数据与后端一致。
       - 手机 PUSH `outbox` 置 `pushed_once=1` 后 PUT 信封请求被代理 `before_forward` hold → 模拟杀手机同步（取消 Promise/直接开始改库测试）→ 验证改删被拒、解除 hold 重推同 key 同字节成功；手机 PULL changes 拉到一半某历史 `batch_key` GET 超时 → 本轮整轮不落库不推游标，下轮网络恢复后正常补齐。
    7. **三种灾难恢复路径端到端（§8.4.2 / §8.4.3）**：
       - **情形 B 全新安装（沿用 `deviceId`）**：手机 A 有 2 笔 `pushed` 未 ack 账在桶内 `outbox/`（让 daemon 还没跑，或跑后人为放回 outbox 对象模拟未处理状态），手机 A 本地库完全丢弃 → 新建空 `node:sqlite` 手机库按情形 B 流程（`A21` bootstrap + 高水位 + `rebuildOutboxFromBucket`）恢复 → 断言恢复的 outbox 行 `status='pushed'`、`pushed_once=1` 不重复推上桶（手机再调 `pushOutbox` 对恢复行 0 次重复 PUT outbox）、不伪造 `X1` 临时行（`listCloudRestoredOutboxTasks` 能看到这 2 条）→ daemon 跑一轮回放这 2 笔 → 手机收到 ack 走**分支 B**落库 re-key → 最终逐表对拍与后端一致、期间无重复建账（后端每笔只 1 条）。
       - **情形 A 整库备份恢复**：在手机有 `pending`（`pushed_once=0`）与 `pushed`（未 ack）任务时把本地 SQLite 文件用 `node:sqlite` `backup` 或关闭驱动后文件级复制到临时备份路径（节点驱动单连接无写时复制安全）→ 继续让 daemon 跑一轮处理掉 `pushed` 任务并把 ack 发到桶里、再模拟 confirm 把 ack 清掉（制造“备份早于 ack 且恢复时 ack 已清理”）→ 恢复手机 SQLite 备份文件 → 跑手机同步高水位恢复 → 对“收到 ack 的”正常 re-key 收敛；对超过阈值且桶内 outbox/ack 均 404 的孤儿 `pushed` 行走 `listOrphanPushedCandidates` → 用户在本地已有服务端行列表中点选对应 `Y1` 执行 `bindExistingServerTransaction` → 临时 `X1` 清理、`id_map` 写好、Σ 不双算；高水位恢复后新记账 `seq` 大于桶 `device_state` 与历史最大 `seq` 不复用。
       - **`state.db` 有备份恢复（`state_db_restored_from_backup`）与无备份全毁 `epoch+1` 重建（情形 C）**：
         - 有备份恢复：在 daemon 处理一部分任务后停 daemon，用 `snapshot.OnlineBackupSQLite` 备份 `state.db` → 再让 daemon 多回放 2 笔（桶内这 2 笔 outbox 已被删或模拟残留放回桶内）→ 用 `C16` 恢复逻辑恢复早先 `state.db`（置恢复标记）→ 跑 daemon：桶内未命中账本的 outbox 全部转 `unknown` 核查（后端 0 新 POST），人工核对绑定后清标记恢复正常。
         - 无备份全毁 `epoch+1`（情形 C 全链闭环）：手机在 `epoch=1` 下有 2 笔未确认任务（1 笔 `pushed` 桶里也有、1 笔 `pending` 只在手机本地 `X1`）→ 模拟 Mac `state.db` **彻底全毁丢失**（移走 `stateDir/state.db*` 到隔离目录）→ 用 `C16` 二进制跑 `--rebuild-from-scratch --i-understand-rebuild`（桶内残留 outbox/acks/confirms 被隔离清空、`manifest.epoch` 变为 **2**、新 bootstrap `batchSeq=k0`）→ 手机跑 `engine.runOnce()`：GET manifest 发现 `epoch=2 != 1` → 自动执行 epoch re-bootstrap（本轮 0 推 outbox）→ 断言手机 `sync_state.epoch===2`、10 镜像表与桶新 bootstrap 对齐、本地旧临时 `X1` 已清（Σ 不含未确认残留）、那 2 笔未确认任务在 `outbox` 中标 `abandoned` + `last_error='epoch_reset_quarantine'` + `pending_confirm=0`（调 `pushConfirm` 桶里无它们的上报）→ 调 `resolveQuarantinedTask`：第 1 笔点“核对已有”（`last_error` 变 resolved）+ 第 2 笔点“重新记为新账”（分配全新临时负数 ID、新 `seq` > 旧所有 `seq`、新 `clientSessionId`）→ 手机 `pushOutbox` + daemon 正常跑 → 第 2 笔在新纪元下成功回放且**服务端只入账一次** → 手机 PULL acks re-key 成功、后续 changes 游标正常推进（无旧 `batchSeq` 被过滤导致锁死）。
- 验收信号：
  - 运行命令（在 `sync-daemon` 已 `go build ./...` 通过后）：
    - 默认跳过验证：`npx vitest run src/offline/__tests__/e2e/faultInjection.e2e.test.ts` 输出全部 skipped、退出码 0（不拖慢日常 `npm test`）。
    - 启用执行：`EBK_E2E=1 npx vitest run src/offline/__tests__/e2e/faultInjection.e2e.test.ts --testTimeout=120000`（或测试内部已写 timeout）**全部测试通过、无 flaky 跳过**。
  - 每个场景测试内部都已硬断言：**后端建账接口对该 `seq` 的自动 POST 次数符合预期（所有 `unknown` 场景自动重 POST 次数 == 0）**、两表互斥交集查询恒 0、手机最终收敛后与后端快照 10 表逐表主键 diff 为空（或场景指定的隔离项符合人工核对状态）。把每次运行总耗时与关键断言计数打印在测试输出供人工复核。

#### Z04 · 独立 Docker 测试容器（真官方后端）+ 可选真七牛测试前缀全链路回归脚本
- 规模：M
- 实现文件（1）：
  - `sync-daemon/scripts/run-e2e-docker.sh`（新增）
- 测试文件：无（脚本执行 Z02/Z03 在 `EBK_E2E_DOCKER=1` 下全部通过作为验收）
- 前置依赖：Z02, Z03
- 可并行：A09、B01–B05、P06、U02–U07
- 内容要点：
  - `run-e2e-docker.sh`（bash，`set -euo pipefail`）：
    - 解析 `REPO_ROOT` 并 `cd`；检查 `docker info` 可用、存在生产库 `docker-data/data/ezbookkeeping.db`（路径可用 `EBK_PROD_DB_PATH` 覆盖）、存在 API Token 来源（env `EBK_E2E_API_TOKEN` 或本地 `~/.config/ebk-sync/ezb.env` / `credentials.env` 中读取，脚本**不打印 token 值**）。
    - 创建隔离临时工作目录 `WORK_DIR="$(mktemp -d /tmp/ebk-e2e-docker.XXXXXX)"`；用 **`/usr/bin/sqlite3 -readonly "$PROD_DB" ".backup '$WORK_DIR/data/ezbookkeeping.db'"`**（先 `mkdir -p "$WORK_DIR/data" "$WORK_DIR/storage"`）做 Online Backup 安全一致副本（绝不直接 `cp` 正在写的生产 `.db`！若 `sqlite3` 不可用回退用 `cd sync-daemon && go run` 调用? 保持简单：断言 `command -v sqlite3` 存在，本机已实测 `/usr/bin/sqlite3` 3.43.2 存在）。再对副本执行 `PRAGMA integrity_check` 必须为 `ok`。
    - 选择未占用回环端口（默认 `API_PORT="${EBK_E2E_API_PORT:-18081}"`；若 18081 已被占用自动探测 `18082..18099` 第一个空闲端口——**绝不使用 8081 生产端口**）。测试容器名 `CONTAINER="ebk-e2e-p1-$$"`（带 PID 后缀防并发冲突）。`trap` 捕获 `EXIT INT TERM`：只清理 `$CONTAINER`（`docker container rm -f "$CONTAINER" >/dev/null 2>&1 || true`），绝不触碰名字不含 `ebk-e2e-` 的容器；保留 `$WORK_DIR` 路径打印供排错（或在成功且 `EBK_E2E_KEEP_TMP != 1` 时提示用户 `/tmp` 由系统清理，不在脚本写危险删除命令）。
    - `docker run -d --name "$CONTAINER" -p "127.0.0.1:${API_PORT}:8080" -e EBK_SECURITY_ENABLE_API_TOKEN=true -e EBK_USER_ENABLE_TRANSACTION_PICTURE=true -e EBK_DUPLICATE_CHECKER_DUPLICATE_SUBMISSIONS_INTERVAL=300 -v "$WORK_DIR/data:/ezbookkeeping/data" -v "$WORK_DIR/storage:/ezbookkeeping/storage" "${EBK_E2E_IMAGE:-docker.m.daocloud.io/mayswind/ezbookkeeping:latest}"`（与生产镜像版本保持一致；如工作目录导致相对路径找不到二进制加 `-w /ezbookkeeping`）。
    - 循环最多 60s 用 `curl -fsS "http://127.0.0.1:${API_PORT}/"` 或 `/api/v1/server_settings` 探测就绪；用 env `EBK_E2E_API_TOKEN` 调只读 `GET /api/v1/user/profile/get.json` 验证鉴权成功（若返回鉴权失败，说明生产 token 存于 DB 方式或 token 不对 → 脚本打印明确指引让用户在测试容器里用自己的测试 token 或核对 `EBK_E2E_API_TOKEN` 来源后退出，不要盲试）。
    - 导出环境变量运行跨端 E2E（串行执行两个测试文件，避免两文件同时改同一个测试后端数据库/桶状态互相干扰）：
      1. `EBK_E2E=1 EBK_E2E_DOCKER=1 EBK_E2E_API_URL="http://127.0.0.1:${API_PORT}" EBK_E2E_CONTAINER_NAME="$CONTAINER" EBK_E2E_DB_COPY_PATH="$WORK_DIR/data/ezbookkeeping.db" EBK_E2E_API_TOKEN="<从安全来源读入>" npx vitest run src/offline/__tests__/e2e/offlineSync.e2e.test.ts --testTimeout=180000`（测试文件内检测 `EBK_E2E_DOCKER==='1'` 时用 `createDockerHarness` 连真后端而非 `localBackendSim`，相应调整 SQL 校验直接查 `$WORK_DIR/data/ezbookkeeping.db` 副本或用 Online Backup 快照）。
      2. 重置测试容器状态（或重建容器+干净副本，推荐在脚本第一步测试之间恢复数据库副本：重新用 `sqlite3` 生成干净基线副本并 `docker container restart "$CONTAINER"`）后同样环境变量跑 `npx vitest run src/offline/__tests__/e2e/faultInjection.e2e.test.ts --testTimeout=180000`。
    - **真七牛测试前缀附加验收（可选开关 `EBK_E2E_QINIU=1`）**：当用户本地 `~/.config/ebk-sync/credentials.env` 已配好七牛子账号与专用测试桶且设 `EBK_E2E_QINIU=1` 时，把 fake-s3 替换为真实七牛 endpoint/bucket/`rootPrefix`（用独立测试根前缀如 `ebk-e2e-<timestamp>/` 隔离所有 key），跑一轮 Z02 基本闭环场景（或专项 smoke 测试块）并在结束后 DELETE 该测试根前缀下本轮创建的全部对象（严格只删自己根前缀下的 key），验证真七牛 S3 与真官方容器之间也全通；若没开该开关则打印提示“已用本地 fake-s3 完成 Docker 真后端全链路；真七牛 spike 已在 P03/P05 单独验收”，并在输出明确区分，绝不把 fake-s3 冒充真七牛结果。
- 验收信号：
  - `bash -n sync-daemon/scripts/run-e2e-docker.sh` 语法检查通过；`shellcheck`（若本机已安装则跑，未安装不强制 brew 装）无高危问题。
  - 用户配好 API Token 后实际运行 `bash sync-daemon/scripts/run-e2e-docker.sh`：退出码 0，真官方后端容器（非模拟器）完成 Z02 正常/乱序/分页/D23/D27 与 Z03 `kill -9` 故障注入矩阵全绿，输出测试摘要（passed 数量 > 0 而非全 skipped——脚本显式 grep vitest 输出断言 `Tests ` 行中 `passed` 且**无 `failed`**，防止环境变量写错导致 E2E 被静默 skip 却报成功的假绿！这个防假绿检查必须写进脚本！）。
  - 脚本运行结束后 `docker ps -a --filter name=ebk-e2e- --format '{{.Names}}'` 无本次残留运行容器（或已被 trap 清理干净）；生产容器 `docker inspect -f '{{.State.StartedAt}}' ezbookkeeping` 与运行前一致（未被重启），生产库文件未被写入测试数据。

#### Z05 · 脱敏扫描脚本、git 卫生审查与 §5 P1 全量验收追踪收口
- 规模：M
- 实现文件（2）：
  - `sync-daemon/scripts/check-privacy.sh`（新增）
  - `task/2026-12-android-offline-sync-tasks.md`（**仅更新本文件末尾的“§5 P1 验收追踪表”勾选与证据栏**，不改动上面各任务定义；本任务是本文档实施期唯一写者）
- 测试文件：无
- 前置依赖：B05、P06、U03、U04、Z04
- 可并行：无
- 内容要点：
  - `sync-daemon/scripts/check-privacy.sh`（bash，严格 `set -euo pipefail`）：
    - 确定扫描文件集合（默认扫描 `git ls-files` 加上未忽略的新增文件：`git ls-files --cached --others --exclude-standard`，再过滤只取以 `task/`、`plans/`、`src/offline/`、`sync-daemon/`、`android-app/`、`vite.config.ts`、`src/lib/services.ts`、`src/lib/userstate.ts`、`src/stores/overview.ts`、`src/MobileApp.vue` 开头的路径，且排除二进制扩展名 `.png`/`.jpg`/`.webp`/`.keystore`/`.jks`/`.gz`/`.db`/`.so`）。
    - **禁止词精确匹配**：若文件 `~/.config/ebk-sync/forbidden-terms.txt` 存在（每行一个真实敏感字符串：真实桶名、S3 空间名、子账号 ID、真实 AK、真实 API Token、真实 Tailnet 完整主机名如 `<你的真实主机>.ts.net`、内网 IP 等），逐行读取（忽略空行与 `#` 注释）作为 `grep -F` 固定字符串对每个待扫描文件匹配：**命中时不把敏感词本身打印到终端/日志**，只打印 `文件名:行号: 命中禁止词 #<序号>` 并把退出码记为失败。若该文件不存在则打印警告提醒用户创建后继续做通用规则扫描。
    - **通用密钥/模式扫描（对候选文件 `grep -nE`）**：匹配 `-----BEGIN [A-Z ]*PRIVATE KEY-----`、`AKIA[0-9A-Z]{16}`、JWT `eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}`、形如真实 `*.ts.net` 域名（排除 `example.ts.net` / `xxx.ts.net` 占位）的字符串 → 输出仅文件名+行号+规则名（不打印整行含疑似密钥原文），命中即失败。
    - **git 卫生检查**：确认 `git check-ignore` 对 `docker-data/data/ezbookkeeping.db`、`docker-compose.yml`、`sync-daemon/state.db`、`sync-daemon/config.yaml`、`android-app/www/index.html`、`test.keystore` 全部命中忽略（注意：`.gitignore` 已忽略 `docker-data`？**前面读根 `.gitignore` 时显示它只忽略了 `/package/`、`/data/`、`node_modules/` 等，根目录 `docker-data/`、`docker-compose.yml`、`backup/` 是否被 git 跟踪？用 `git ls-files docker-data docker-compose.yml backup` 检查：** 若原本就未被 git 跟踪（untracked），则必须在 `.git/info/exclude`（P01 职责）里确保它们被本地忽略防误 `git add .`！`check-privacy.sh` 检查 `git status --short --untracked-files=all` 中**不得出现** `docker-data`、`docker-compose.yml`、`backup/`、`*.keystore`、`credentials`、`state.db` 路径，出现即失败提醒补本地 exclude）。
    - 扫描结果全绿打印 `PRIVACY CHECK PASSED (N files scanned)` 退出 0，否则退出 1。
  - 全量自动化测试与构建复核（Z05 执行，不改实现文件；若发现失败回到对应写者任务修复后重跑）：
    1. 前端：`npx vitest run`（全部单测全绿，E2E 默认跳过）；`npx vue-tsc --noEmit`；`npx eslint src/offline vite.config.ts src/lib/services.ts src/stores/overview.ts src/lib/userstate.ts src/MobileApp.vue`（不带 `--fix`，零 error）。
    2. Go daemon：`cd sync-daemon && go vet ./... && go test -race -count=1 ./...`（全部单测含竞态检查全绿，不连七牛不连 Docker）；`cd sync-daemon && go build ./...`。
    3. 跨端 E2E：`EBK_E2E=1 npx vitest run src/offline/__tests__/e2e` 或跑 `bash sync-daemon/scripts/run-e2e-docker.sh` 全绿（上面前置 `Z04` 已要求通过，Z05 复核一次最终版本代码结果）。
    4. 网页版未污染复核：正常 `npx vite build` 产物无 `sw.js` 缺失（网页版正常应有 `sw.js`）、`dist` 产物 grep 不含 `CapacitorSQLite`；`git diff` 检查老文件改动只落在允许的 5 个文件（`vite.config.ts`/`services.ts`/`userstate.ts`/`overview.ts`/`MobileApp.vue`）且 `src/stores/transaction.ts` 与后端 `pkg/`、`cmd/`、`go.mod` 根目录零改动（用 `git diff --stat` 逐文件核对，列出 diff 清单写进本文档验收记录区）。注意 `src/offline/` 内文件全部为新增。
    5. 脱敏脚本：`bash sync-daemon/scripts/check-privacy.sh` 通过。
  - 真机 + 真七牛 P1 人工全量验收（需用户配合在安卓手机上操作飞行模式/拍照/切网页版，助手跑 Mac daemon/测试容器/查询 SQLite 与 S3 对象）：
    - 使用**专用同步测试桶或专用测试前缀**（首次真机联调建议先用非主力同步前缀跑通；若用用户已配好的专用私有桶作为正式桶，真机测试产生的测试交易由用户在网页版测试账户/测试分类下核对后清理或直接在独立测试账号/测试容器目录下做——**正式真机全量验收优先在“独立测试后端实例（独立容器/端口、指向生产库副本）+ 专用测试桶/测试根前缀”组合环境跑，跑通签字后再切生产后端 `http://127.0.0.1:8081` 与正式私有桶做一轮生产冒烟（只记几笔真实小额账目并在网页版核对删除）**，防止测试脚本异常往生产账本写脏数据。方案 §16.1.6 也明确测试容器隔离原则，真机对拍全量阶段严格用测试后端副本，生产只做只读快照核对与最终受控冒烟）。
    - 按下方“§5 P1 验收追踪表”逐项执行并记录可复核证据（命令输出摘要/查询计数/SQLite diff 结果，**记录脱敏**，绝不贴真实账目明细与密钥）。
  - 在本文档下方更新验收追踪表与最终检查记录（包括 §16.2.6 真机 SQLite 自检数字），并把 `P06` spike 报告未覆盖的“§16.2.7 前端本地适配契约最终实测结论”（已在 `B05`/真机跑通）以一段小结写入本文档验收记录区（`P06` 的 spike 文档不再改动）。

- 验收信号：
  - `bash -n sync-daemon/scripts/check-privacy.sh` 通过；`bash sync-daemon/scripts/check-privacy.sh` 在干净状态下退出码 0 并输出 `PRIVACY CHECK PASSED`。负向自测：在 `mktemp -d` 临时文件? 脚本扫的是仓库路径——测试时用临时测试禁止词文件（环境变量 `EBK_FORBIDDEN_FILE=<临时路径>` 支持覆盖默认路径）写入一个占位词（如 `forbidden-term-demo-xyz`），在 `/tmp` 下建临时测试副本或直接临时往某未跟踪临时文件? 支持给 `check-privacy.sh` 加 `--root <dir>` 参数（默认仓库根），测试时用 `mktemp -d` 建目录放含禁止词/AKIA 假串/JWT 的测试文件跑脚本 `--root <tmpDir>` 断言**退出码 1 且终端输出不包含禁止词本身**——负向测试不污染仓库，非常干净（把 `--root` 参数写进 `check-privacy.sh` 功能要求！）。
  - 前端单测、`vue-tsc`、Go `test -race ./...` 全绿；`Z04` Docker E2E 全绿且非全 skip。
  - 下方“§5 P1 验收追踪表”所有 P1 必过项全部勾选 `[x]` 并填写了非空证据摘要（P2/P3 未做项明确标 `[—]` 或说明不在 P1 范围）；`git status --short` 无未解释的敏感/临时文件；公开 fork push 前由用户本人最终确认 `git log --stat` 与待推远端（助手不擅自 push）。


### 附：拓扑波次速查表（同波次内任务两两无依赖，可按 §1.1 建议每批挑 3–4 个执行）

> 由脚本从各任务 `前置依赖` 计算生成：同一行内的任务全部前置已满足、互相之间没有依赖关系；又因全项目实行“单文件唯一写者”（66 个任务两两文件集合均无交集），同一行内任意挑选若干个（建议每批 3–4 个）都可安全并行。每行内分片仅为方便阅读，先做完的行越多、后续并行池越大；精确并行白名单仍以每任务的 `可并行` 字段为准。

| 波次 | 本波任务 |
|---|---|
| 1 | P01 |
| 2 | A01、A02、A24、B01、B02、C01、C03、C05 |
| 3 | P02、P04、P05 |
| 4 | A03、A04、B03、C02、C04、C06、C15、P03 |
| 5 | U02、U04 |
| 6 | A05、A07、A09、A10、A12、A13、A15、A16 |
| 7 | A18、A20、A21、B04、C07、C10、C12、C13 |
| 8 | P06 |
| 9 | A06、A11、A14、A17、A19、C08、C11、Z01 |
| 10 | A08、A22、A25、C09 |
| 11 | A23、A26、C14 |
| 12 | A27、C16、U05 |
| 13 | U01、U03 |
| 14 | U06、Z02、Z03 |
| 15 | U07、Z04 |
| 16 | B05 |
| 17 | Z05 |

---

## 4. §5 P1 验收追踪表（由 `Z05` 或用户本人勾选与填证据，其他任务不改本节）

> 状态说明：`[ ]` 未验收；`[x]` 已验收通过并在“证据摘要”列写明验证方式/测试名/计数结论。P2 项（如多币种汇率、复杂搜索）不在 P1 必过范围。以下全部对齐方案 §5 的 P1 验收要点：

| # | 验收项（对应方案 §5） | 主要验证任务 | 通过 | 证据摘要 |
|---|---|---|---|---|
| 1 | 任务 1 生产库 Online Backup 快照手动上传七牛私有桶并下载校验完整性；生产容器不停机不重启 | P03 | [x] | 已执行 P03 TestProductionManualBackupUpload PASS（2026-12-31）：生产库 Online Backup + integrity_check=ok 后 gzip 上传至私有桶 `backup/manual-20261231-230612.db.gz`，下载解压 sha256 一致、integrity_check=ok；生产容器 StartedAt 前后均为 2026-12-27T08:12:17.229846459Z 未重启。结论已落 P06 报告 §1/§2.1。 |
| 2 | 任务 2 独立测试容器 HTTP spike：时区头/4xx 确定性 vs 500 unknown 分类、图片 API Token 上传、同秒槽位与 D14 读回；测试库副本无孤儿 `transaction_id=0` 图（除超时设计内候选） | P05, P06 | [x] | 已执行 P05 TestSpikeBackend PASS（独立临时容器 127.0.0.1:18081，临时目录用后即毁，生产容器 StartedAt 未变）：时区头缺失 400/200008、4xx JSON errorCode 全判 failed 且 0 残留、500（含 JSON errorCode）与上传超时归 unknown 且不自动重试、MODIFY_BALANCE 205010/205028 与 floor+1 顺延、同秒槽位 500→unknown、传图关联无 tx=0 残留（除设计内超时候选，测得 1 个候选）全通过；P06 脱敏报告已生成于 `reports/2026-12-android-offline-sync-spike.md`（原在 `plans/` 下，2027-01-01 归档移动至此）。 |
| 3 | 任务 3 七牛 S3 真桶 spike（SigV4、path-style、`list-type=2` 全分页/`start-after`、覆盖写、DELETE 幂等、跨桶 403、无建桶权限）与 Bucket Policy 最小权限核对，结论落脱敏报告 | P03, P06 | [x] | 已执行 P03 真桶实测：SigV4 path-style、覆盖写、list-type=2 全分页与 start-after、DELETE 204 幂等、测试前缀自造 key 全部清理无残留、代码无 CreateBucket/HeadBucket 均通过；跨桶隔离以只读 LIST 跨桶探针实测返回 403 AccessDenied 证实（对另一桶不存在 key 的 GET 返回 404 属 S3 无 ListBucket 权限时的防探测语义，详见 P06 报告 §1）；IAM 子用户密钥（非主账号）+ 最小权限生效。结论落 P06 报告。 |
| 4 | 飞行模式离线冷启动：杀进程后重开本地全量账目/余额/分类/标签在 10 秒内加载，Σ 与重算口径一致，0 toast、0 未捕获 rejection | U03, U07, B05 | [x] | 真机 vivo V2454A（Android 16）实测通过（2026-12-31）：导入全量生产库快照 bootstrap（约 6995 笔流水）后，adb 开启飞行模式断网 → `am force-stop` 杀进程 → 重新冷启动：第 2.5 秒截图首页十二月支出 ¥10,122.50 / 收入 ¥16,146.50、今年支出 ¥132,199.00 / 收入 ¥230,335.65 已完整渲染（10 秒截图一致、无二次跳动），金额与生产库只读 SQL 重算口径分毫不差；PID 存活，logcat 0 FATAL、0 Uncaught、0 错误弹窗 toast。 |
| 5 | 首页卡片有数：本月收支/最近交易/账户资产来自本地 repo；分类统计与资产趋势本地短路 resolve 不报错不弹 toast，固定提示回网页版 | U04, A14, A25 | [x] | 全部完成：本地卡片/VO 与统计短路单测通过；“回网页版”固定提示已实现并推送（commit e48f1589：手机端 `src/views/mobile/overview/OverviewWidget.vue` 分类排行卡片下方、桌面端对应两张卡片，vue-tsc/eslint/overviewLocal.test.ts 全过）；真机同步状态面板固定提示「分类统计、资产趋势等复杂统计请回网页版查看」真机可见；真机断网冷启动与恢复网络后跑同步全程 0 报错弹窗 toast（真机当前首页布局未挂载分类排行卡片，该卡片挂载后由 OverviewWidget.vue 渲染提示）。 |
| 6 | `localBalance` 精确公式：`MODIFY_BALANCE` 用 `related_account_amount` 差额、转账两腿各计自己 `account_id` 的 `amount`、软删排除、临时负数行计入；`account.balance` 列保持服务端对照值不被改写，UI 显示本地 Σ | A05, A11 | [x] | balance.test.ts（31 项：MODIFY_BALANCE 取 related_account_amount、转账两腿各自 account_id/amount、软删排除与临时负数计入、不改写 account.balance 列）与 catalogVo.test.ts（VO balance 用本地 Σ）通过；Z02 s1/s7 对拍与余额一致。 |
| 7 | 无新币对拍 / 同币种跨日多笔 / 多币种账户各自汇总口径与后端对拍（前端无汇率接口本地降级时按现有账户币种口径核对，复杂跨币统计不报错） | A14, Z02 | [x] | overviewAgg.test.ts（按币种分组精确 BigInt、排除转账/软删、跨日日期序列）与 balance.test.ts（跨币种 USD/EUR 两腿各计本账户本币金额）通过；Z04 真后端 Z02 s1/s5/s6 多账户余额与 10 表 diff=0 对拍通过。 |
| 8 | 离线新增正常：3 笔收支 + 1 笔带标签/备注/转账落临时负数行（无唯一时间冲突），临时 ID 取 `MIN-1` 重启/删中间行不撞 PK | A06, Z02 | [x] | create.test.ts（20 项：>2^53 精确 MIN-1 字符串分配、删中间行后第 4 笔不撞 PK、转账双腿与 tag_index/notes 临时行、payload.pictureIds=[]）通过；Z02 s1（离线记 4 笔→回放→re-key）Sim 与 Docker 均通过。 |
| 9 | 协议 `id` 恒字符串：`TransactionInfoResponse.id` 与 `id_map` 均为十进制字符串，>2^53 63bit ID 在 `node:sqlite` 与真机 Capacitor SQLite 往返不丢精度 | A03, B04 | [x] | 真机实测通过：vivo V2454A 飞行模式下运行状态面板「运行本地库自检」（`runDeviceDbProbe`），界面输出「本地 SQLite 自检全部通过（4/4）。insert7000Ms=297.9, aggMs=9」；int64 探针覆盖 >2^53 63bit 大整数 ID 在真机 Capacitor SQLite 往返精确不丢精度（同时 codec/bootstrap 单测与 Go 大 ID 编码测试通过）。 |
| 10 | BLOB 往返字节级一致（`notes.content`、`account.extend` 含中文/emoji/NUL/换行） | A03, C04/P04, B04 | [x] | 真机实测通过：vivo V2454A 飞行模式下运行「运行本地库自检」4/4 全部通过，BLOB 探针含中文/emoji/NUL(\u0000)/换行/单双引号字节往返一致（原生桥 BLOB 入参已按插件要求编码为 Buffer JSON、查询结果字节数组转 Uint8Array，修复提交 da7b77ea）。 |
| 11 | D26 本地改删闸门：`pending && pushed_once=0` 改删只在本地改 `payload` 与临时行（图片仅改 `offline_pictures_json`），不推桶；`pushed_once=1` 后即使 PUT 失败也锁死本地改删 | A08, A17, Z02 | [x] | draftEdit.test.ts（19 项：pending 且 pushed_once=0 仅改本地 payload/子表与 offline_pictures_json；pushed_once=1 或非 pending 拒绝且字节不变）与 writeRoutes.test.ts ④ 通过；Z02 s7 在 Sim 与 Z04 Docker 真后端均通过。 |
| 12 | D23 失败重试与放弃：failed ack 保留临时行标 `failed`；改参数/时间重试新建行新 `seq` 沿用 `local_id`、旧行 `abandoned` 发 `ignoredSeqs`；放弃删临时行使 Σ 回落，`confirm` 后 daemon 清理残留 outbox/ack 并 `remove_unused` | A09, C12, Z02 | [x] | pullAcks.test.ts ④（failed ack 保 X1 标 failed）、retryAbandon.test.ts（新 seq 沿用 local_id、旧行 abandoned+pending_confirm=1、删临时行使 Σ 立减）、pushConfirm.test.ts（abandoned→ignoredSeqs）与 Go TestConfirm_IgnoredSeqsCleansOutboxPicturesAndStaging 通过；Z02 s6 Sim 与 Docker 通过。 |
| 13 | `before_balance_modification` 专属处理：预检/400 命中不发自动重试；用户确认改到 `floor(modify.transaction_time/1000)+1` 后重试成功；禁止 daemon 静默改时间 | P05, C08, A09, Z02 | [x] | Go TestRunReplayStageModifyBalancePrecheckAndSkips 验证预检跳过不自动 POST/重试，panels.test.ts 验证建议时间严格大于最近改余额秒数及 floor+1 展示；Z02 s6（含 before_balance_modification 改时重试）在 Sim 与 Z04 Docker 真后端通过。 |
| 14 | 同步顺序铁律：每轮先 GET manifest 核对 epoch → PUSH outbox → PULL acks → PUSH confirm → PULL changes（acks 先于 changes 应用） | A23 | [x] | engine.test.ts ①（正常轮严格步骤顺序与 epoch 检查）与 Go TestCycleOrderConfirmBeforeReplayBeforeChanges、TestRunReplayStageSerialOrder10AndD18 全过（go test -race 全绿），确认 manifest/epoch → PUSH outbox → PULL acks → PUSH confirm → PULL changes 顺序。 |
| 15 | re-key 分支 A / B：分支 A 以服务端完整行（主/次腿/tag_index/notes/picture_info）替换本地临时行、`time` 为顺延后的秒；分支 B 本地已有 `Y1` 不覆盖仅补缺；ack 重收幂等、更大 `seq` 不被单条坏 ack 卡死 | A18, Z02 | [x] | pullAcks.test.ts（分支 A 完整 X1/X2→Y1/Y2 含子表/time 重排、Y1 保留仅补缺、分支 B 保留已有 Y1、重复 ack 幂等 skipped、坏 ack 跳过继续后续 seq 不卡死）与 engine 分支逻辑通过；Z02 s1 与 Z03 6 通过。 |
| 16 | changes diff 与墓碑：软删 `deleted` 翻转（`updated_unix_time` 不变）与行消失正确反映到手机（软删行 upsert `deleted=1`、物理消失行 delete）；`user` 白名单无 `password`/`salt`/`last_login_unix_time` | P04, A19, Z02 | [x] | Z02 s2（软删墓碑不改 updated/移除标签/改 notes 同步，VO 过滤且 10 表 diff=0）Sim 与 Z04 Docker 通过；Go TestDiffSoftDeleteHardDeleteOrderingAndHashDelta、TestEncodeUserWhitelistExcludesSensitive 与 schema.test.ts user 白名单测试验证无 password/salt/last_login_unix_time。 |
| 17 | `isPendingRef` 与 deferred 合并：普通/`hold:` 前缀规则与设备隔离；条件①②跳过；deferred 指针更新保留原 `replay_ref`；补应用只补 `!isPending` 项；按 `batch_seq` 数值合并最大者胜；以未跳行身份落库后清 deferred；游标照常越过跳过批次 | A16, A19, Z02 | [x] | mergeChanges.test.ts（普通与 hold: 前缀规则、条件①②跳过、deferred 更新保留原 replay_ref、补应用跳过 isPending 项、batch_seq 数值最大者胜与落库清 deferred）与 applyChanges.test.ts 数值游标越过跳过批次测试通过；Z02 s4 通过。 |
| 18 | 乱序专项（W2）：先 changes 后 acks 无双份；ack 跨多轮（≥3 轮）迟到 deferred 持续保留；M 批次无标编辑与补应用合并后字段级完整（含 `CreatedUnixTime`/`UpdatedUnixTime`/`CreatedIp`/`ScheduledCreated`）且不回退 | A16, A19, Z02 | [x] | Z02 s4（先 applyChanges 后 pullAcks 无双份、W2 条件②保留 replay_ref、ack 跨 3 轮延迟、批次 404 整轮回滚）Sim 与 Docker 通过，最终 10 表 diff=0；mergeChanges.test.ts 验证字段级合并不回退（含时间/IP/计划字段列保留）。 |
| 19 | 多设备 `replayRef` 隔离：A 收到 B 的 `replayRef` 恒 `isPendingRef=false` 正常落库；本机无对应 outbox 行返回 false | A16, Z02 | [x] | mergeChanges.test.ts 明确断言“其他设备 replayRef 不查本地库直接 isPendingRef=false”及无对应 outbox 行返回 false；Z02 s3（多设备同 seq=1 账本与 replayRef 隔离）Sim 与 Docker 通过。 |
| 20 | 确定性失败 vs `unknown` 分类（D20）：4xx 合法 JSON `errorCode` → `failed` 标（业务原因码），400 非 JSON/500/502/超时/EOF → `unknown`；`ErrClientTimezoneOffsetInvalid` 头必带 | P05, Z04 | [x] | Go internal/ezapi TestClassifyDirectMatrix、TestAddTransactionHTTP、TestTransportInjection 全过（4xx 合法 errorCode→failed、400 非 JSON/500/502/超时/EOF→unknown、X-Timezone-Offset 请求头与 ErrClientTimezoneOffsetInvalid 常量核对）；Z04 真后端 Z02 s6 与 Z03 2c 500 unknown 分类实测通过。 |
| 21 | **未知不自动重 POST（核心红线）**：四种 `unknown` 场景（`kill -9` 后重启清内存去重缓存、HTTP 在途无 `known_server_id` 被杀、500 `ErrOperationFailed`、服务端 goroutine 延迟完成）自动重 POST 次数全部严格为 0 | C09, Z03 | [x] | Z03 1a（kill -9 提交后且清内存去重缓存→0 重 POST）、1b（HTTP 在途响应未回被杀跨 3 轮→0 重 POST）、2c（500 ErrOperationFailed 回滚与已写入两变体跨多轮 0 重 POST；同文件 2d 覆盖延迟响应已落库场景）全部断言 assertZeroRepost，Sim 与 Z04 Docker 均通过。 |
| 22 | `hold` 挂起防 X/Y 与确认后释放：只读查证候选行（主/次腿/标签/notes/picture_info）打 `origin:'hold'` 候选标记；手机拉 changes 不插候选造成 X+Y；人工指令 A/B1/B2 结案后 `hold` 释放并正常收敛 | C09, Z03 | [x] | Z03 1a（unknown 候选 hold 标记防 X+Y 与绑定后释放）与 2c（B2 return_failed 结案）通过；Go TestRecoverUnknownCandidateHoldTagsAndTimeWindow、TestRecoverMultipleCandidatesNoAutoBindAndSnapshotErrorKeepsCandidates 与 TestCommandBindTxAndDoubleBindRejection 验证候选只读快照不插交易及结案释放。 |
| 23 | 人工核查闭环 A/B1/B2：人工绑定已入账 serverId（指令 A）写账本发 ack；B1 重放前重新拍快照复查有新候选立即中止，无候选才重放一次且不循环；B2 按 `confirmed_not_created` 标失败发失败 ack；**所有人工指令经持 `flock` 主循环串行执行**，独立 CLI/状态页不直接写库 | C09, C14, C15, Z03 | [x] | Go replay recover_test.go B1 候选复查新候选立即中止（ErrNewCandidatesFound、0 POST）与 TestCommandReplayOnceFlow 单次 POST、TestCommandReturnFailedReleasesHold（B2 confirmed_not_created 失败 ack）通过；C14/C15 TestInboxSerialBindAndFailedRedacted、TestEnqueueCommandConcurrentUniqueAndSafeID 与 Z03 1b/2c 通过，指令均经 flock 主循环消费。 |
| 24 | `in_flight.known_server_id` 非空崩溃恢复：重启自动 D14 快照读回写 `success` 账本发 ack，全程 0 重 POST；`in_flight`/`replay_ledger` 两表互斥与账本优先自检生效 | C02, C09, Z03 | [x] | Z03 3（known_server_id 非空中途杀→item1 D14 自动结案 0 重 POST、item2 unknown 绑定）与 Z03 5（in_flight/replay_ledger 互斥与账本优先清理残余）Sim 与 Docker 通过；Go TestRecoverKnownServerIDAutoClose、TestLedgerReconcileMutexDeletesDuplicatesKeepsLedger 全过。 |
| 25 | `pending_batch` 事务性发件箱与 A→B→A：PUT 前落库、`PUT` 成功才提交 `snapshot_row_hash` 与游标；PUT 成功但提交前崩溃/失败时原 key 同字节重发，随后能再发 `k+1` 修正回 A，手机最终收敛 | C10, Z03 | [x] | Z03 4（PUT 后响应前杀 A→B→A 同 key 同字节重发 k 再发 k+1 回 A，及转发前杀与 502 覆盖）通过；Go TestPublishChanges_PersistsPendingBatchBeforePutAndCommitsAfter、TestPublishChanges_AToBToACrashWindowAndFrozenFlush、TestBatchCreate/CommitPendingBatch 全过。 |
| 26 | `acks/` 不主动删、账本驱动补发与 `confirm/` 消费即删：手机未确认 ack 持久在桶内可重收；`state.db` 账本存在而桶内 ack 缺失且 `confirmed=false` 时 daemon 补发；confirm 提交 `confirmed=true` 后删 ack 最后删 confirm，中途崩溃可幂等重试 | A20, C12, C13 | [x] | Go internal/changes TestRepairMissingAcks_ReuploadsOnlyMissingUnconfirmed（账本有 confirmed=false 且桶内缺 ack 时补发）与 TestConfirm_*（confirm 提交后删 ack/失败保留与崩溃幂等重试）通过；Z03 6（ack 重拉幂等、confirm PUT 503 崩溃恢复与非空 confirm 清理 acks）通过。 |
| 27 | `D15` 参数修改图片差异幂等：同 `(dev,seq)` 重放命中账本直接跳过；人工绑定/参数修改涉及 `uploaded_picture_ids` 记录准确，`remove_unused` 只删 `transaction_id=0` 图 | C07, C12, P05 | [x] | Go TestExecutorConcurrentSameItemSinglePost 与账本幂等跳过、TestPreparePictures_ReusesExistingMapWithoutS3OrUpload（uploaded_picture_ids 映射复用不重复传图）、TestConfirm_IgnoredSeqsCleansOutboxPicturesAndStaging 与 ezapi TestRemoveUnusedPictureHTTP 通过；Z03 2d 验证复用 map 仅 1 次上传且清暂存。 |
| 28 | D15/高水位与设备隔离：两表互斥、心跳/flock 单实例，拿到 `flock` 才跑写流程，抢不到锁立即 exit 0 不堆积；cron 间隔 <5 分钟拒绝配置 | C03, C14 | [x] | Go TestLedgerConcurrentClaimVsCommitMutex（两表互斥）、TestAcquireLockNonBlockingAndRunOnceBusy（非阻塞 flock，RunOnce 抢不到锁返回 ran=false/err=nil 主循环退出 0 不堆积）与 config TestCronIntervalSecValidation（MinCronIntervalSec=300，<5 分钟拒绝）全过；Z03 5 验证互斥自检。 |
| 29 | S3 LIST 全分页与 key 规范（D25）：两端所有 LIST 全读完 `IsTruncated`；outbox/acks 12 位、changes `12位batchSeq-13位ts`；手机 `start-after` 增量追平；`>1000` key 对象测试不丢数据；`confirm/` 全分页消费清空 | P02, A15, C12, Z02 | [x] | Z02 s5（1050 changes、pageSize=5 下 210 次 LIST 跨 >150 页、增量 start-after 仅首页、严格数值序回放、>100 confirm 清空）Sim 与 Docker 均通过；s3Client.test.ts 三页 continuation-token/NextMarker 全分页与 Go TestListObjectsThreePagesPaginationAndEncoding、TestKeyConstructorsAreRelativeAndExact、TestParseOutboxAndAckKeysStrict 全过。 |
| 30 | 手机 `id` 与图片载荷：`TransactionInfoResponse` 字段映射（`type` 4/5→4、`time` 秒/`timeSequenceId` 序列值、`tagIds`/`notes`/`editable`、无嵌入对象）与 §7.1.1 逐字段一致，上游 `Transaction.of` 消费正常 | A10, U03 | [x] | transactionQuery.test.ts ①-⑦ 全过：转账仅主腿（DB type 4/5 归一上游 type）、time=floor(timeSequenceId/1000) 且 id/timeSequenceId 字符串、tagIds/notes/editable（仅负 ID pending 且 pushed_once=0 草稿可改）与无嵌入对象，⑦ 验证上游 Transaction.of(vo) 逐字段正常消费。 |
| 31 | D27 离线传图：选图存私有目录生成 sha256，先 PUT `staging_pictures/` 再 PUT outbox 外层 `offlinePictures`（4 字段）；`payload.pictureIds` 恒 `[]`；daemon 先传图再建交易填 `pictureIds`，入账后清理暂存图；本地三层图片 URL（草稿本地 URI > `offline_picture_cache` > Mac 在线 `originalUrl`）无 `token` 手拼 | A07, A26, C07, Z02 | [x] | pictures.test.ts ①-⑤（私有目录 sha256、先 PUT staging_pictures 再推 4 字段 offlinePictures、payload.pictureIds 恒 []、三层 URL 不拼 token）与 writeRoutes.test.ts 通过；Z02 s8（Mac 离线选图→暂存图先于信封→daemon 搬图填 pictureIds 清暂存无孤儿）Sim 与 Z04 Docker 均通过。 |
| 32 | 历史图片离线策略：Mac 不可达时历史图片不发 `/pictures/*` 请求（返回 undefined 走占位）；Mac 可达且有有效会话时拉后端 `originalUrl`；Mac 鉴权失败只刷新一次会话且不触发 `userstate` reload/清 token | A13, A07, Z02 | [x] | onlinePictures.test.ts（13 项：Mac 不可达/无会话 0 请求返回 null、401 仅刷新 1 次会话再试且不触 userstate 重载/清 token、网络失败不清会话不 reload）与 pictures.test.ts ⑤（离线无缓存返回 undefined 走占位、在线合并原样 originalUrl）通过；Z02 s8 覆盖历史三层规则。 |
| 33 | 服务端正常建账重放后字段零丢失：同秒顺延槽位边界（含软删占槽 `+0..+999`、第二腿撞行 500 归 unknown）；手机最终展示 `time` 与后端 `transaction_time` 一致，除漂移修正外快照行字段 diff 为 0 | P05, C08, Z02 | [x] | Z02 s5 同秒槽位边界在 Z04 真官方 Docker 后端实测通过，输出 +998 hit=998、spill=205007 capacity boundary、transfer legs=[998,999]（软删占槽 0..99）；Z02 s1/s5 服务端重放后快照行 10 表 diff=0 与逐笔 time 对齐通过。 |
| 34 | `inbox`/状态页 XSS 与回环安全：`status` 只监听 `127.0.0.1` 回环，用户文本 HTML 转义，写命令只进队列不直接写库；二维码内存生成含密钥不落地不入日志 | C15 | [x] | go test -race 中 internal/status 全部 7 个测试通过：TestStatusPageEscapingAndSections（HTML 转义防 XSS）、TestStartStatusServerLoopbackGuard（仅 127.0.0.1 回环）、TestQREndpoints 与 TestReportReadOnlyAndRenderTextNoSecrets（内存二维码/状态不泄露密钥）、TestPostCommandValidBindTx/TestEnqueueCommandConcurrentUniqueAndSafeID（写命令只入队不直接写库）。 |
| 35 | 配置二维码导入与手机同步状态简版页：扫码/粘贴/文件导入建库，密钥入 SecureStore；状态页分类计数（可改草稿/上传中/核查中/failed）、“从云端恢复的待同步任务”与 epoch 隔离列表及两按钮可用 | U01, U05, U06, C15 | [x] | 按用户拍板（2026-12-31）不实现摄像头扫码，采用粘贴/文件导入：粘贴/文件导入与 SecureStore 密钥存储单测通过；vivo V2454A 真机实测「导入配置 JSON」建库成功自动进首页，杀进程冷启动后免重配直接进入首页（配置非敏感元数据入 Preferences、AK/SK 入 SecureStore 持久化生效），状态页各计数正常显示；测完已删除手机 Download 目录中的临时明文配置 JSON。 |
| 36 | 老文件拦截与网页版零污染：本地路由不经 axios 刷新队列、鉴权错误不清 `userstate` token 不 `location.reload`；非镜像写接口硬拒绝；汇率等只读接口静默降级；`MobileApp.vue` 离线跳过刷新 token 与 SW；网页版构建产物无 Capacitor 原生桥与行为回归 | A27, U02, U03, U07, B01 | [x] | 单测与构建双绿：`route.test.ts`（本地路由不经 axios 拦截器、`silentReadFallback` 静默降级、`OFFLINE_WRITE_UNSUPPORTED` 硬拒、错误不 reload）、`userstateOffline.test.ts`（不清 token）、`mobileAppOffline.test.ts`（离线跳 SW/token 刷新且挂浮层、非离线原行为不变）。初跑发现 Rolldown 在死代码消除前解析 `runtime.ts` 内动态 import 拉入 `@capacitor/core` 致 web 构建失败；已通过 `vite.config.ts` 非离线专用 `enforce:pre` 桩插件修复（commit `5f1952dd`）。复跑 `NODE_ENV=production vite build` 退出码 0：`dist/sw.js` 存在、全 `dist/` 内 `CapacitorSQLite` 0 命中、`__EBK_OFFLINE__` 0 残留（仅多一个极小抛错桩分包，无任何原生桥代码）；同时复跑离线 `bash android-app/scripts/build-assets.sh`（`EBK_OFFLINE=1` 真实 alias）退出码 0：由 `mobile.html` 生成 `www/index.html` 且无 `sw.js`，双模式互不污染。 |
| 37 | 首启建库与就绪门控：未完成 bootstrap 导入前本地读写 await `dbReady` 不抢跑空库，首启 bootstrap 游标取信封值而非 LIST 最新批次 | A21, A25, U01 | [x] | database.test.ts/readRoutes.test.ts（getDbReady 延迟 50ms resolve 前并发 10+ 读全部 await 不抢跑空表）、engine.test.ts ③（bootstrap_done=0 早退 0 outbox/0 changes）与 bootstrap.test.ts ①（导入游标取信封值 50 而非 LIST 最新 99）通过；runtime.test.ts dbReady Promise 测试通过。 |
| 38 | 灾难恢复通用 `seq` 高水位：任何保留 `device_id` 的恢复后 `max_issued_seq = max(本地保留, device_state.maxReplayedSeq, 桶内 outbox 最大 seq) + 100`（`device_state` 404 按 0） | A21, A22 | [x] | bootstrap.test.ts 专项（recoverMaxIssuedSeq 按 max(本地保留, device_state.maxReplayedSeq, 桶内本设备 outbox 最大 seq, extraLocalSeqs)+100 计算并持久化，明确断言 device_state 404/null 按 0、忽略他设备与畸形 key；device_state.maxReplayedSeq=300 时算得 400）及 recovery.test.ts 高水位测试全过。 |
| 39 | 情形 A 整库备份恢复：`deferred` 不手工清，同 epoch 走高水位后正常收敛（分支 A re-key）；ack 已被清理的孤儿 `pushed` 行有手工“关联已有服务端记录”兜底，P1 不自动猜绑 | A22, Z03 | [x] | Z03 7B（情形 A 整库备份恢复：桶内 outbox 与 ack 均清的孤儿 pushed 行走 listOrphanPushedCandidates 候选与 bindExistingServerTransaction 人工绑定 + seq 高水位，不自动猜绑）与 recovery.test.ts（同 epoch recoverAfterFullDbRestore 不清 deferred 正常收敛）通过。 |
| 40 | 情形 B 全新安装：bootstrap + 桶内 outbox 恢复原 `seq` 插入，`status='pushed'`/`pushed_once=1` 不重推，不伪造 `X1` 临时行，单列“从云端恢复的待同步任务”不计入 Σ，ack 到走分支 B | A21, Z03 | [x] | Z03 7A（情形 B 沿用 deviceId 全新安装：rebuildOutboxFromBucket 恢复原 seq 且 status=pushed/pushed_once=1 零重推，daemon 回放后 ack 走分支 B 对齐）Sim 与 Docker 通过；bootstrap.test.ts（仅补缺 seq 行不伪造 X1 不动本地 Σ）与 panels.test.ts（云端恢复任务专标题不计 Σ）通过。 |
| 41 | `state.db` 有备份恢复：`daemon_meta` 置 `state_db_restored_from_backup=true` 期间桶内未命中账本 outbox 全走 `unknown` 候选查证不直接 POST，人工核对后清标记 | C08, C16, Z03 | [x] | Z03 7C1（--restore-state-from 置 state_db_restored_from_backup=true 后残留桶内 outbox 全部转 unknown 候选 0 POST，人工 bind_tx 后 --clear-restored-flag 清标记）Sim 与 Docker 通过；Go TestRestoreStateFromBackup_AndClearFlag_WithC08、TestRunReplayStageRestoredFromBackupProtection 通过。 |
| 42 | `state.db` 无备份全毁重建与情形 C `epoch` 隔离：运维确认后隔离桶内 outbox 到 `quarantine/`、清 ack/confirm 备份、`batchSeq` 基线取 `max(历史最大)+1000`、`manifest.epoch+1` 先更 manifest 再导同源 bootstrap；手机检测 epoch 变化 re-bootstrap，旧未确认任务（pending/pushed）标 `abandoned` + `epoch_reset_quarantine` 不发 confirm，用户可“核对网页版已有”或“重新记为新账”（新临时 ID/新 seq/新 clientSessionId） | C16, A22, U05, Z03 | [x] | Z03 7C2（无备份 --rebuild-from-scratch 隔离 outbox 到 quarantine、batchSeq 基线抬高、epoch+1 先更 manifest、手机自动 re-bootstrap 本轮 0 推、旧任务隔离核对/重记）通过；recovery.test.ts ①③（abandoned+epoch_reset_quarantine 不发 confirm、already_on_web 与 recreate_as_new 新临时 ID/新 seq/新 clientSessionId）与 Go TestRebuildStateFromScratch_FullFlow 全过。 |
| 43 | `manifest.json` 初始化 epoch=1 且已有 manifest 不重置 epoch；`epoch` 与 `schemaVersion` 职责分离（schema 不支持停同步提示升级） | C12, A23 | [x] | Go internal/changes TestManifest_CreateWhenMissingAndPreserveEpoch（缺失初始化 epoch=1、已有 manifest 保持原 epoch）与 TestExportBootstrap_SameSourceAndPreservesManifestEpoch 通过；前端 bootstrap.test.ts 与 engine.test.ts 验证 schemaVersion 不支持时停止同步并提示升级（与 epoch 隔离职责分离）。 |
| 44 | `daemon_state.json` 高水位镜像与 `state.db` 每日私有桶备份：先写 `device_state` 再删 outbox；距上次 >24h 且有变更才备份自身 `state.db`（Online Backup API）gzip 入私有桶并保留最近 7 份 | C08, C13 | [x] | go test -race 中 TestMirrorDaemonState_MatchesBatchCursors（device_state 高水位镜像）与 TestBackupStateDB_DailyGuardSignatureAndIntegrity、TestBackupStateDB_RetentionAndFailureKeepsMeta（>24h 且有变更才 Online Backup gzip 上传自身 state.db、保留最近 7 份）全部通过；daemon 步骤顺序测试 TestCycleOrderConfirmBeforeReplayBeforeChanges 验证先落 device_state 后删 outbox。 |
| 45 | 上游合并面控制与脱敏合规：老文件改动仅 §6.4 允许表内 5 个文件 + `transaction.ts` 零改动、后端 `pkg/` 零改动、根 `package.json`/`go.mod`/`tsconfig.json` 零改动；脱敏扫描通过（含 `plans/`、`task/`、`reviews/`、`reports/` 范围）；2027-01-01 目录约定更新为 `plans/` 仅纯方案、`reviews/` 评审、`reports/` 实测报告、`task/` 任务文档 | B01, U03, Z05 | [x] | BASE=fcb24f4f^ 复核：老文件 diff 仅 vite.config.ts、services.ts、userstate.ts、overview.ts、MobileApp.vue 5 个允许文件；transaction.ts、src/router、pkg/、cmd/、go.mod、go.sum、package.json、package-lock.json、tsconfig.json 与方案文档 git diff 均为 0；check-privacy.sh 通过（222 文件）；git ls-files 确认 plans/ 仅方案文档+既有 reviews/（P06 spike 报告尚未产生）、task/ 仅本任务文档。 |

### Z05 自动化复核与 git diff 审查记录（2026-12-31）

> 本记录由 Z05 在 worktree 分支 `agent/workbuddy/chat-aaf35378263d` 实跑生成；未改动任何生产源码文件，未执行任何 adb/真机操作，未触碰设备 `emulator-5554`。

#### 1. 脱敏脚本 `check-privacy.sh` 与 git 卫生

- 脚本：`sync-daemon/scripts/check-privacy.sh`（`#!/usr/bin/env bash` + `set -euo pipefail`，可执行权限已加）。默认仓库根由脚本目录上溯两级解析；支持 `--root <dir>`、`--forbidden-file <file>` 与 `EBK_FORBIDDEN_FILE` 环境变量覆盖。git 树内候选来自 `git ls-files --cached --others --exclude-standard` 按指定前缀/精确文件与二进制扩展名过滤（本次 222 个）；非 git `--root` 临时目录用 `find` 扫描全部常规文件（同样排除二进制扩展名与 `.git`/`node_modules`）。
- 语法与真实仓库运行：`bash -n sync-daemon/scripts/check-privacy.sh` 通过；`bash sync-daemon/scripts/check-privacy.sh` 退出码 0，输出 `PRIVACY CHECK PASSED (222 files scanned)`（本机无 `~/.config/ebk-sync/forbidden-terms.txt`，按约定打印 1 行 WARN 跳过精确禁止词、继续通用规则扫描，不因缺省词表失败）。
- 负向自测（全部在 `mktemp` 临时目录运行后用 Python `shutil.rmtree` 清理，输出断言）：
  - 禁止词负测：临时 `a.txt` 与 `EBK_FORBIDDEN_FILE` 含占位词 `forbidden-term-demo-xyz` → 退出码 1，stdout/stderr **不含该词原文**，输出为 `a.txt:2: 命中禁止词 #1`（序号 1，仅文件名+行号+规则序号）。
  - 通用规则负测：假 AKIA 16 位串、3 段假 JWT、非占位 `*.ts.net` 测试域名同文件 → 退出码 1，输出 3 行分别为 `命中通用规则 aws-access-key-id` / `jwt-token` / `tailscale-hostname`（行号 1/2/3），**零原文泄露**；单独含 `example.ts.net`、`xxx.ts.net` 的文件不触发第 4 条。
  - 正向干净临时目录：仅 `example-bucket`、`example.ts.net` 等占位文本 → 退出码 0，输出 `PRIVACY CHECK PASSED`（空临时目录同样退出 0）。
- 规则收窄透明说明：仓库测试文件 `s3Client.test.ts:32,827` 与 `client_test.go:27,271` 使用 AWS 官方文档公开示例 AKIA 占位串 `AKIAIOSFODNN7EXAMPLE`（4 处），否则通用规则 2 全仓库误报。脚本仅精确剔除这一个字面占位符后再匹配 `AKIA[0-9A-Z]{16}`，其余任何 AKIA 形态仍命中；已在脚本注释写明，未改动方案文档或测试文件。其他规则（PEM/JWT/ts.net）全仓库零命中，未做任何放宽。
- git 卫生：共享 git common dir 的 `info/exclude`（P01 已配置）使 6 个要求路径（`docker-data/data/ezbookkeeping.db`、`docker-compose.yml`、`sync-daemon/state.db`、`sync-daemon/config.yaml`、`android-app/www/index.html`、`test.keystore`）`git check-ignore` 全部返回 0，脚本幂等检查 0 追加；`git status --short --untracked-files=all` 无 `docker-data`/`docker-compose.yml`/`backup/`/`*.keystore`/`credentials`/`state.db` 命中。除本任务新增的 `sync-daemon/scripts/check-privacy.sh` 与本文档外无其他工作区改动。

#### 2. 全量自动化验证实跑结果（全部前台串行/同组完成）

1. 全量前端单测 `./node_modules/.bin/vitest run`：退出码 0；`Test Files  51 passed | 2 skipped (53)`，`Tests  40425 passed | 20 skipped (40445)`；vitest Duration 4.63s（外层 wall 5.64s）。E2E 文件默认跳过。
2. 类型与 lint：`./node_modules/.bin/vue-tsc --noEmit` 退出码 0（wall 18.32s）；`./node_modules/.bin/eslint src/offline vite.config.ts src/lib/services.ts src/stores/overview.ts src/lib/userstate.ts src/MobileApp.vue`（无 `--fix`）退出码 0、0 error/0 warning 输出（wall 9.70s）。未改任何老文件。
3. Go daemon（`sync-daemon/` 下）：`go vet ./...` 退出码 0（0.40s）；`go test -race -count=1 ./...` 退出码 0（wall 9.18s），11 个含测试包全部 `ok`（`cmd/sync-daemon` 1.946s、`internal/changes` 2.573s、`internal/config` 1.327s、`internal/daemon` 3.351s、`internal/ezapi` 1.868s、`internal/protocol` 2.122s、`internal/replay` 3.685s、`internal/s3` 2.930s、`internal/snapshot` 8.080s、`internal/state` 2.771s、`internal/status` 4.196s），`cmd/fake-s3` 为 `[no test files]`；`go build ./...` 退出码 0（1.71s），执行后 `git status --short` 无构建产物残留。
4. 跨端 Sim E2E：`EBK_E2E=1 ./node_modules/.bin/vitest run src/offline/__tests__/e2e` 退出码 0，3 个文件 39/39 通过（Z02 8/8、Z03 12/12、harness 19/19），vitest Duration 6.05s（wall 6.42s）。
5. 真官方 Docker 后端 E2E：`EBK_PROD_DB_PATH=/Users/yohan/Dev/ezbookkeeping/docker-data/data/ezbookkeeping.db bash sync-daemon/scripts/run-e2e-docker.sh`（与 Sim E2E 严格串行，脚本只用本地 fake-s3 与独立 Docker 容器）：
   - 第 1 跑退出码 1（wall 34.97s）：Z02 7/8 通过，场景 5 末尾同秒转账槽位断言 `offlineSync.e2e.test.ts:1563` 期望 200 实得 500 `errorCode=200001 operation failed`（脚本因失败未进入 Z03；测试容器正常清理）。
   - 第 2 跑串行复跑退出码 0（wall 87.63s）：Z02 `Tests 8 passed (8)`（脚本计 34s，vitest 内 33s 级）、Z03 `Tests 12 passed (12)`（脚本计 52s），非全 skip；槽位边界日志：`[Z02 s5 slot boundary] +998 hit=998 spill=205007 capacity boundary transfer legs=[998,999]`。第 1 跑 s5 失败具有环境/时序偶发性，已如实记录两次结果，未修改 E2E 测试源码。
   - 两跑后 `docker ps -a --filter name=ebk-e2e- --format '{{.Names}}'` 均为空（零残留测试容器）；生产容器 `docker inspect -f '{{.State.StartedAt}}' ezbookkeeping` 始终为 `2026-12-27T08:12:17.229846459Z` 未重启。
6. 网页版构建非污染（初跑失败 → 修复 `vite.config.ts` 后复跑双绿）：
   - 初跑（未修复时）`NODE_ENV=production ./node_modules/.bin/vite build` 退出码 1，Rolldown 报 `@capacitor/core` 解析失败，部分产物 `dist/js/capacitor-*.js` 含 `CapacitorSQLite`。根因：`src/offline/runtime.ts` 动态 `import('./platform/capacitor.ts')` 在 Rolldown 模块解析阶段先于 `if (isOfflineMode())` 死代码消除被解析，而 `@capacitor/*` 按设计只装在 `android-app/node_modules`。 
   - 修复（commit `5f1952dd`）：`vite.config.ts` 仅在非离线构建挂载 `enforce: 'pre'` 的 `offlineCapacitorBridgeStubPlugin`，在解析前把 `src/offline/platform/capacitor.ts` 指向虚拟模块 `\0ebk-disabled-native-platform`（仅导出抛错桩函数与常量，零 Capacitor 代码）；离线构建不挂该插件，继续使用真实 `capacitor.ts` 与 B01 的 7 个 alias。
   - 修复后复跑 `NODE_ENV=production ./node_modules/.bin/vite build`：**退出码 0**，`dist/sw.js` 存在、全 `dist/` 目录 `grep -r CapacitorSQLite` 0 命中、`__EBK_OFFLINE__` 0 命中、无 `capacitor` 命名 chunk（仅一个极小 `_ebk-disabled-native-platform-*.js` 抛错桩）。
   - 交叉复验离线构建 `bash android-app/scripts/build-assets.sh`（`EBK_OFFLINE=1` 走真实 Capacitor alias）：**退出码 0**，`android-app/www/index.html`（由 `mobile.html` 拷贝）存在且无 `{{framework7-`、无 `sw.js`、`server_settings.js` 自检通过，根 `package.json`/lock 仍零 diff。
7. 老文件与保护区 diff 审计（`BASE=$(git rev-parse fcb24f4f^)` = `2b8754f02a5b5a7ca57597a4476c637bb6db5d88`）：
   - 指定老文件/后端/根配置集合内 `git diff --name-only BASE..HEAD` 仅 5 个允许文件：`src/MobileApp.vue`、`src/lib/services.ts`、`src/lib/userstate.ts`、`src/stores/overview.ts`、`vite.config.ts`。
   - 5 文件 `--numstat`（增/删行数）：`src/MobileApp.vue` +22/-2；`src/lib/services.ts` +4/-1；`src/lib/userstate.ts` +80/-0；`src/stores/overview.ts` +34/-0；`vite.config.ts` +53/-3（合计 +193/-6，含 5f1952dd 构建桩插件）。
   - `src/stores/transaction.ts`、`src/router`、`pkg/`、`cmd/`、`go.mod`、`go.sum`、`package.json`、`package-lock.json`、`tsconfig.json` 的 diff 为空；`git diff HEAD -- plans/2026-12-android-offline-sync.md` 为空（方案文档 0 改动）。
   - `git ls-files plans task` 当时输出仅：`plans/2026-12-android-offline-sync.md`、`plans/reviews/2026-12-android-offline-sync-reviews.md`、`task/2026-12-android-offline-sync-tasks.md`（历史验收时快照；2027-01-01 按用户拍板将评审移至顶层 `reviews/`、实测报告移至顶层 `reports/`，`plans/` 现在仅含两份纯方案，相关引用与 `check-privacy.sh` 扫描范围已同步更新）。

#### 3. B05 真机/模拟器冒烟事实与 §16.2.6 探针边界

- B05 既有结果（`emulator-5554` Android 12）：两次冷启动后进程 PID 均存活，logcat 中 0 `FATAL EXCEPTION`、0 `Uncaught` 未捕获异常，且日志确认通过原生 Capacitor SQLite 创建了 `ebk_offlineSQLite.db` 数据库文件；APK 静态核验通过（SQLite native 库与插件签名在包内）。
- 边界如实说明：上述设备验证是未配置离线参数的首装壳冷启动冒烟；未在设备 WebView 内执行 `runDeviceDbProbe` 的 >2^53 int64 与 NUL BLOB 往返探针。`runDeviceDbProbe` 在 `deviceProbe.test.ts` 中基于 `node:sqlite` 全绿（12 项测试），Go `snapshot` 包亦有大整数与 BLOB 编码单测，但不能替代真机 Capacitor SQLite 插件实测，因此第 4、9、10 行保持 `[ ]`。

#### 4. §16.2.7 前端本地适配契约最终结论（本地适配层单测 + 跨端 E2E 验证）

- 入参与返回 `result` 形状：本地路由入参直接接收上游 `services` 的 camelCase 参数（`getTransactionAmounts` 按 4 个位置参数接收并归一 `undefined` 过滤值）；返回值为业务 `result` 本身由 `A27`/`route` 统一包 `{success:true,result}`，**不统一包 `{items}` 也不统一返回裸数组**——严格按 `src/lib/services.ts` 对应 `ApiResponse<T>` 的 `T` 对齐：`getAllAccounts`/tags/tag groups/templates list/scheduled month 返回数组，`getAllTransactionCategories` 返回分组 map，`getTransactions` 返回 `{items, nextTimeSequenceId}`（字符串游标），`getAllTransactionsByMonth` 返回 `{items, totalCount}`（无游标字段），`getAllUserCustomIcons` 返回含 `items` 的对象。
- 详情与字段语义：`getAccount`/`getTransactionTemplate`/`getTransaction` 详情缺行（或已删除）直接拒绝；`getTransaction` 按 `withPictures` 决定嵌入/省略 `pictures`；协议 `id`/`timeSequenceId`/`uid` 恒为十进制字符串；`editable` 仅当本地临时负 ID 草稿处于 `pending` 且 `pushed_once=0`（epoch 匹配、未软删）为 true，服务端正 ID 或已推/已入账草稿为 false。
- 类型对齐与验证证据：`readRoutes.test.ts` 通过显式类型兼容断言与 `services.ts` 的 `Awaited<ReturnType<...>>['data']['result']` 对齐，`vue-tsc --noEmit` 机器校验退出码 0；运行时形状由 `readRoutes.test.ts`（10 项）、`transactionQuery.test.ts` ⑦（上游 `Transaction.of(vo)` 消费）、`servicesEntry.test.ts`（`__EBK_OFFLINE__` false/true 两条入口路径与本地读/阻断写隔离）与 `route.test.ts`（12 项）验证通过。因 P06 报告与真机全量验收未执行，本契约结论限定于上述已实跑的前端本地适配层与 Sim/Docker E2E 范围。

#### 5. §5 P1 追踪表勾选汇总

- 共 45 行（2026-12-31 真机验收完成后更新）：**45 行全部 `[x]`，P1 验收表 100% 通过**。
- 验收闭环过程记录：
  - P03 真桶备份/下载回校与 S3 能力（`#1`、`#3`）、P05 独立容器写接口 spike（`#2`）与 P06 报告于 2026-12-31 白天至晚间完成；桶 CORS 已为 WebView 来源 `https://localhost` 开启（仅允许 App 页面来源跨域，私有桶 SigV4 鉴权不变）。
  - #5“回网页版”固定提示由提交 `e48f1589` 落地。
  - 真机验收（vivo V2454A / Android 16，USB adb 驱动）发现并修复了 3 个模拟器/单测未覆盖的原生桥真实缺陷：`485ddf19`（改用官方 `SQLiteConnection` 管理类获取连接句柄，修复 `Connection ebk_offline already exists`）、`0a973909`（`run`/`execute` 传 `transaction=false`，修复 `Already in transaction` 嵌套事务）、`da7b77ea`（BLOB 入参转原生 `{type:'Buffer',data}` 格式，修复 `No value for type`）；另有快照层可选表兼容修复 `1e4e4eb4`（未开启 `transaction_notes` 表的生产库可正常导出 bootstrap）。相关 Go 与前端单测、`vue-tsc`、ESLint 均全绿。
- 真机验收环境说明（非阻塞后续事项）：
  - 真机当前导入的是验收专用配置：`rootPrefix=ebk-acceptance`（与正式同步前缀 `ebk-sync/v1` 隔离），导入后手机未连正式回放入口，测试期不影响生产数据库。桶内 `ebk-acceptance/` 前缀暂时保留供手机继续联调，待正式切换配置后可清理。
  - 可选项：P06 报告 §2.2 建议的“Online Backup 遇 BUSY 超时回退 `VACUUM INTO`”为防极端并发写的增强建议，非 P1 阻塞项。

---

> 附记（2027-01-01）：P1 验收后另落地了悬浮球/关闭按钮宽度修复（`5c5e7479`）、Online Backup 失败回退 `VACUUM INTO`（`23cbbb3c`）与真机桥修复（`485ddf19`/`0a973909`/`da7b77ea`）及可选备注表兼容（`1e4e4eb4`），并已完成正式 `sync-daemon` LaunchAgent 常驻部署。新功能说明见根目录 `README.android.md`，从零部署手册见 `docs/android-offline-deployment.md`。

## 5. 推荐起步顺序与里程碑速览

- **立即可并行开工（不等七牛桶配置）**：`P01`（装依赖与 Go、建 `go.mod`/忽略规则）→ 完成后同时铺开 **A01、A02、A24、C01、C03、C05、P04**（这 7 个任务文件完全不相交且只依赖 P01，可挑 3–4 个并行）；随后 `B01`/`B02`（Capacitor 壳与 SDK/JDK21 准备）、`P02`/`C02`/`C04`、前端 `A03`→`A04`/`A05` 顺着 DAG 推进。
- **用户配好七牛桶与本地凭据后立即解锁**：`P03`（S3 真桶 spike + 任务 1 手动生产库备份上传）与 `P05`（独立 Docker 测试容器写接口 spike）→ 两者完成后 `P06` 输出脱敏 Spike 报告与参数定稿建议（供 yohan 决定是否回填方案）。
- **三条主线汇合点**：
  1. 前端核心 `A` 系列 + 接线 `U01–U07` 完成 → 可用浏览器/Vitest 跑全部前端离线读写与同步单测。
  2. daemon `C` 系列 + `C16` 完成 + Capacitor 壳 `B01–B03` 完成 → 出可安装的离线 APK 并在真机跑 `B05`/`B04` 本地 SQLite 自检。
  3. 台架 `Z01` 就绪后跑跨端 `Z02`/`Z03` → `Z04` 上独立 Docker 测试容器真后端全量跑通 → `Z05` 脱敏扫描与真机 §5 P1 验收表全部勾选收口。
- 本文档结构自检约定：任务实现文件列表均为 1–3 个（派生锁文件与 `.d.ts` 声明除外并已单独注明），每个文件全局只有一个写者任务，所有 `前置依赖` 构成 DAG 无环，`可并行` 项由脚本按“依赖图互不为祖先/后代且文件无交集”计算保证对称有效。

