# ezBookkeeping Android 本地优先 + 混合模式同步（`android` 分支）

本文件说明本 fork `android` 分支新增的「**离线优先安卓客户端 + Mac 同步守护进程（`sync-daemon`）+ 七牛 S3 私有桶中继**」功能。

> **想从零把整套环境搭起来？请直接看部署与使用手册：[`docs/android-offline-deployment.md`](docs/android-offline-deployment.md)**（七牛私有桶/IAM/CORS 配置、`sync-daemon` 常驻部署、APK 打包签名与安装、手机配置导入、故障排查一应俱全）。

## 1. 这套功能是什么

在保持上游网页版（PWA）与后端行为不变的前提下，为 Android 手机增加一套**断网也能完整记账**的能力：

- **本地优先**：账目、账户、分类、标签、余额直接读写手机本地的原生 SQLite（`Capacitor SQLite`），冷启动无需等待网络，飞行模式可用。
- **离线草稿改删（D26）**：本地新建流水先落在本地临时负数 ID 行并进入 `outbox` 队列；在尚未推送到 Mac 前（`pending` 且 `pushed_once=0`）可直接在本地修改/删除。推走后锁定本地改删，避免双写冲突。
- **Mac 做唯一写生产库的入口**：`sync-daemon` 常驻运行在 macOS 上，通过官方 REST API（带 `X-Timezone-Offset` 和 API Token）把桶里的 `outbox` 串行回放到生产后端，**绝不直接写生产 SQLite**。
- **安全回放红线**：4xx 带 JSON `errorCode` 判确定性失败 `failed`；5xx、超时、断连、EOF 一律判 **`unknown` 且绝不自动重 POST**，转入 D14 快照只读核查 / 候选挂起（`hold`）与人工结案流程，杜绝重复入账。
- **本地统计与实用工具**：支持本地分类统计（饼图/条形图）与收支趋势、本月计划交易推算、`getAllTransactions` 全量查询与面板一键导出 CSV 到手机「文档」目录。
- **S3 私有桶中继**：手机与 Mac 之间通过七牛 Kodo 的 S3 接口（SigV4 签名、path-style）交换 `outbox/`、`acks/`、`confirm/`、`changes/` 批次与快照 `bootstrap`，桶内数据保持私有桶 ACL 保护。
- **图片支持**：离线选图存手机私有目录并生成 sha256，先 PUT 暂存图片到 `staging_pictures/` 再推信封；历史图片在 Mac 可达且有会话时从后端 `originalUrl` 拉取，断网走本地缓存/占位。
- **灾难与幂等保护**：`clientSessionId` 持久化幂等去重、`epoch` 灾难隔离（情形 A/B/C 恢复）、`seq` 高水位重算、`MODIFY_BALANCE` 时间冲突顺延建议、daemon 每日状态库 gzip 备份到私有桶。

## 2. 分支与仓库关系

| 分支 / 远端 | 指向 | 用途 |
|---|---|---|
| `android`（开发主分支） | `origin/android`（本 fork 仓库） | 日常所有开发与功能合入都在这里，PR 目标分支请选 `android` |
| `main`（本地） | `upstream/main`（上游原仓库 `mayswind/ezbookkeeping`） | 跟踪上游官方主分支，用于定期把上游更新合入 `android` |
| `upstream` 远端 | 上游原仓库 | 已配置 `no-push` 禁止推送，防止误推到原作者仓库 |

> 注意：本 fork 在 GitHub 上的默认分支仍是 `main`，提 PR 时**务必确认 base 分支选 `android`**。

### 对上游老文件的改动范围
为便于后续合并上游 `main`，改动保持最小收口：
- 原有核心入口文件小改：`vite.config.ts`、`src/lib/services.ts`、`src/lib/userstate.ts`、`src/stores/overview.ts`、`src/MobileApp.vue`。
- 另外 `src/views/mobile/overview/OverviewWidget.vue` 与 `src/views/desktop/overview/OverviewWidget.vue` 在获得授权后调整过离线提示（分类统计支持本地计算后，已移除分类排行卡片的提示、仅保留未适配资产趋势的提示，commit `e48f1589` 与 `d9b90810`），`SyncStatusPanel.vue` / `OfflineRootOverlay.vue` 修了一个全局按钮宽度兼容（commit `5c5e7479`）。
- `src/stores/transaction.ts`、路由、`package.json`/`package-lock.json`、后端 `pkg/`、根 `go.mod`/`go.sum` 均保持零改动。

## 3. 目录速览

| 路径 | 内容 |
|---|---|
| `src/offline/` | 前端离线核心：`db/`（迁移与编解码）、`repo/`（本地 VO 与余额）、`outbox/`（本地队列与草稿改删/重试）、`sync/`（S3 客户端、bootstrap、增量应用、ack、epoch 恢复、引擎）、`adapter/`（本地路由替换上游 API）、`platform/`（Capacitor 原生桥封装）与 `ui/`（首次导入引导、悬浮同步状态面板） |
| `android-app/` | 独立 npm 包的 Capacitor 7 安卓壳（根 `package.json` 零改动）、原生 `android/` 工程、打包/安装/静态核验脚本 `scripts/` |
| `sync-daemon/` | 独立 Go module：`cmd/sync-daemon`（正式守护进程）、`cmd/fake-s3`（联调 S3 模拟服务）、`internal/`（回放、changes 发布、快照 Online Backup/VACUUM、幂等账本、状态 HTTP 服务）、`scripts/`（Docker E2E、脱敏扫描） |
| `docs/` | 部署与日常使用手册、文档（含 `android-offline-deployment.md`） |
| `plans/` | **只放纯设计方案**（`2026-12-android-offline-sync.md` 主设计稿 v11、`2027-01-android-offline-readonly-extensions.md` 三项只读扩展方案 v3），不混放评审或实测报告 |
| `reviews/` | **方案与任务评审报告**（主项目评审合并档案 + 三项只读扩展评审报告），平级独立目录 |
| `task/` | **编码任务拆分与验收勾选表**（`*-tasks.md`，各批次一一对应） |
| `reports/` | **实测 / Spike / 验收报告**（`2026-12-android-offline-sync-spike.md` 等 P03/P05/P06 实测与参数结论报告，独立平级目录） |

### 文档目录分类约定（四类平级目录，互不混放）

```text
plans/      # 只放纯设计方案（不混放评审或实测报告，不放子目录）
reviews/    # 方案与任务的评审报告
task/       # 编码任务拆分（*-tasks.md）与验收勾选记录
reports/    # 实测 / Spike / 验收报告（如真桶、写接口、压测结论报告）
docs/       # 部署手册、使用指南等说明文档
```

新增文档时按上面类型落位：写新需求方案放 `plans/` 并在 `task/` 配对应 `-tasks.md` 拆分；方案评审进 `reviews/`；实测结论进 `reports/`。

## 4. 常用开发与验证命令

前置环境：Node 22+、Go（支持 cgo，macOS 需 Xcode Command Line Tools）、JDK 21、Android SDK（platform 35 / build-tools）。

```bash
# 前端离线模块单测与类型检查（仓库根目录）
npx vitest run src/offline
npx vue-tsc --noEmit

# daemon Go 全量单测（默认单测不触网、不碰生产容器）
cd sync-daemon && go test ./... && cd ..

# 构建并签名 release APK（默认读取 ~/.config/ebk-sync/android-keystore.properties，可用 EBK_KEYSTORE_PROPERTIES 覆盖）
bash android-app/scripts/make-apk.sh

# 安装 APK 到指定真机（多设备时务必用 ANDROID_SERIAL 指定，避免误装模拟器）
ANDROID_SERIAL=<手机序列号> bash android-app/scripts/install-apk.sh

# 静态核验 + 冷启动冒烟（脚本会安装并拉起当前连接的设备，多设备时请配合目标选择）
bash android-app/scripts/verify-apk.sh

# 公开仓库脱敏扫描
bash sync-daemon/scripts/check-privacy.sh
```

### 构建产物说明
- 离线 App 使用 `EBK_OFFLINE=1` 构建移动版前端，产物输出到 `android-app/www/` 并由 Capacitor 打进 APK，**不注册 Service Worker**，不请求远端首页。
- 普通网页版构建（不带 `EBK_OFFLINE=1`）会在模块解析前用 Vite 插件把 `src/offline/platform/capacitor.ts` 替换为抛错桩，保证网页版 `dist/` 内不含任何 Capacitor 原生桥代码。

## 5. 安全与隐私红线

- **不要**把七牛 AK/SK、桶名、API Token、含密钥的导入 JSON 或二维码截图发到公开仓库或群聊。手机导入完成后，及时删除 Download 目录里的明文配置 JSON（密钥已在 App 的 SecureStore 中持久保存）。
- 生产数据库只读使用 SQLite Online Backup（失败回退 `VACUUM INTO`）生成快照，**绝不直接修改生产 DB 文件、不删 `-journal`、不为了同步随意重启生产容器**。
- 任何写接口 spike / E2E 测试只能打**独立的临时 Docker 测试容器**（非生产端口），绝不能打生产容器端口。


## 6. 日常网络与 Tailscale 依赖速查

手机上的离线 App 与后端解耦，两边只通过七牛云公网私有桶中转；因此日常大部分场景**不需要 Tailscale**。对照如下：

| 场景 | 需要开 Tailscale 吗 | 实际走的网络 |
|---|---|---|
| App 本地查看账目、记账、改草稿、查余额 | **不需要**（连 Wi-Fi 都不用） | 纯手机本地 SQLite，飞行模式可用 |
| App 同步文字流水（推到桶 / 由 Mac 同步入账） | **不需要** | 走七牛云 S3 公网域名（`qiniucs.com` 后缀的 HTTPS 地址）；Mac 端 daemon 用本机回环 `127.0.0.1:<后端端口>` 访问本地后端 |
| App 查看**历史图片原图**（手机里尚未缓存的） | **同一局域网 Wi-Fi 下不需要；出门在外才需要** | 在线原图 URL 指向 Mac 后端；同 Wi-Fi 走局域网地址即可，出门后需 `mobileMacBaseURL` 配 Tailscale 或公网可达地址 |
| 手机浏览器访问**网页版**（与 Mac 同一 Wi-Fi） | **不需要** | 直接访问 `http://<Mac 局域网 IP>:<后端端口>`（Mac 防火墙需放行该端口入站） |
| 手机浏览器访问**网页版**（出门在外、5G 或外部 Wi-Fi） | **需要**（除非已有其他公网反代/穿透） | 网页版无本地库需实时请求后端；建议手机与 Mac 同开 Tailscale，用 `100.x.x.x` 地址访问 |

补充提醒：
- **Mac 关机或睡眠时也不会丢账**：手机先写本地 SQLite；手机有公网时可先把任务上传到七牛桶里暂存，Mac 醒来后由 daemon 下一轮自动回放入账（持久化幂等账本与 `clientSessionId` 防重复入账）。前提是**不要在还没同步上桶前卸载 App 或清除应用数据**。
- 出门在外使用网页版时，Tailscale 隧道本身已加密；若改用公网反向代理暴露后端，则务必配置 **HTTPS** 保护密码与 Token。


## 7. 网页版（手机浏览器）与离线 App 功能适配对照

> 对照依据：本地路由白名单 `src/offline/adapter/routeTable.ts`（截至最新代码）。前端共 138 个 service 方法，本地有真实实现的为 **19 个读 + 5 个交易/图片写 = 24 个**，另有 `setLocale` 直接透传。其余分为两类处理：
> - **静默显示为空（`silentReadFallback`）**：18 个以 `get`/`query` 开头的未镜像查询方法，本地拒绝并带 `silent` 标记（不弹报错 toast），页面显示空图表/空列表。
> - **本地拦截（`blocked`）**：95 个其余写/管理方法，不发网络请求，弹提示「本地模式不支持…请到网页版操作」（批量操作提示「本地模式不支持批量修改/删除，请到网页版操作」），错误码 `OFFLINE_WRITE_UNSUPPORTED`。

### 7.1 日常高频差异一览

| 功能 | 网页版（手机浏览器） | 离线安卓 App 现状 |
|---|---|---|
| 分类统计饼图/条形图、收支趋势、资产趋势 | 完整可看 | **分类统计与收支趋势已本地支持**（`getTransactionStatistics` / `getTransactionStatisticsTrends` 本地聚合，首页分类排行同步启用）；**资产趋势**（`getTransactionStatisticsAssetTrends`）仍静默空并回网页版查看 |
| 计划交易（本月计划交易展示） | 按计划正常生成显示 | **已本地支持**：`getScheduledTransactionsInMonth` 按本地 `transaction_template` 与上游五种排程规则（含时区最小参考偏移）推算本月未发生时间点 |
| 汇率与多币种自动折算 | 可拉最新汇率、自定义改汇率 | 仅按本地已有汇率/本币口径做基础汇总；`getLatestExchangeRates` 静默空，自定义汇率改删被拦截。汇率表不在 10 张同步镜像表内，网页版改汇率后不会经 changes 自动下发到手机 |
| 账户管理（新增/改名/删除/隐藏/调序） | 全部可用 | 只读查看账户；所有写账户方法被本地拦截 |
| 分类、标签、标签组的新建/改名/隐藏/删除/移动 | 全部可用 | 只读查看和使用已有项；所有增改删写方法被本地拦截（`getTransactionCategory` 等单条查询为静默空，不影响列表渲染） |
| 交易模板的新增/修改/隐藏/删除/移动 | 全部可用 | 只能查看和选用已有模板，写操作全部拦截 |

### 7.2 交易修改边界与批量操作

- **本地改删仅限未推送草稿**：`modifyTransaction` / `deleteTransaction` 仅对 `status='pending'` 且 `pushed_once=0` 的本地草稿执行本地修改/删除；一旦推送过（`pushed_once=1`）或已入账，本地直接拒绝（D26 防冲突约束）。网页版不受此限制。
- **批量操作全部未适配**：批量改分类、批量改账户、批量增/删/清标签、批量删除、跨账户批量转移流水全部拦截并提示到网页版操作。
- **交易建账/传图本地可用**：单笔收支/转账创建（含离线选图本地暂存池、`uploadTransactionPicture` / `removeUnusedTransactionPicture` 本地处理）正常走本地路由；重复图片清理仅作用于本地未关联图片池。

### 7.3 批量工具、报表与其他高级功能

- **账单导入未适配**：文件解析（`parseImportCustomFile` / `parseImportTransaction`）、执行导入（`importTransactions`）、导入进度查询、导入预设增删改全部不支持；离线只能逐笔记账。
- **全量流水查询已本地支持，CSV 可在面板导出**：`getAllTransactions` 已接入本地查询（支持 `withPictures`，供 Explorer 等页使用）；「本地同步」面板新增 **「导出流水 CSV」** 按钮，把已确认主腿流水写入手机「文件管理 → 文档」（`Documents`）目录（默认无 BOM、`ReplaceDelimiters` 清洗口径与上游一致、可回导；排除未确认负数临时草稿并在提示中注明笔数；0 笔已确认流水时不落盘并提示）。`getExportedUserData`（导出全部用户数据包）仍静默空需在网页版完成。
- **对账功能部分可用**：未对账笔数（`getUnreconciledTransactionCounts`）本地可用；但对账区间报表（`getReconciliationStatements`）静默空，更新最后对账时间（`updateAccountLastReconciledTime`）被拦截。
- **AI 记账与 AI 洞察未适配**：文本/小票图片识别（`recognizeTransactionText` / `recognizeReceiptImage`）被拦截；AI 洞察列表/详情（`getAllExplorations` / `getExploration` 及写操作）均为空/拦截。
- **账户与系统设置未适配**：修改资料/头像、修改应用偏好设置、开启/关闭 2FA、生成/吊销 API/MCP Token、第三方账号绑定解绑等写操作全部拦截（本地使用离线会话，无需网页登录）。
- **自定义图标**：查看已有自定义图标（`getAllUserCustomIcons`）正常；上传、移动排序、删除自定义图标被拦截。
- **地图选点未适配**：地图瓦片/脚本/代理地址生成类接口被拦截，记账编辑页地图选点离线不可用（已同步的经纬度数值保留在库中）。
- **清空数据操作保护性禁用**：`clearAllData` / `clearAllTransactions` / `clearAllTransactionsOfAccount` 被拦截（防止在本地误触发全量清空）。

### 7.4 为什么这样裁剪 & 后续可扩展方向

- **设计原则（P1 口径）**：「手机只写单笔流水，不改基础资料结构（账户/分类/标签/模板）」，因为流水回放容易靠 `clientSessionId` 与账本保证幂等，基础资料结构修改牵涉服务端 ID 映射与多设备冲突合并，风险高。
- **已完成的低成本只读增强（2027-01 落地）**：
  1. ✅ 分类统计（饼图/条形图）+ 收支趋势（本地聚合）；
  2. ✅ 本月计划交易本地推算；
  3. ✅ 本地全量流水查询与导出 CSV（写入手机公共 `Documents` 文档目录，非 `Download` 根目录）。
  方案与任务拆分见 `plans/2027-01-android-offline-readonly-extensions.md` 和 `task/2027-01-android-offline-readonly-extensions-tasks.md`。资产趋势为上述之外仍未适配的复杂报表。
- **写类基础资料（账户/分类/标签/模板改删）**：若未来放开，需要在 `outbox`/daemon 回放器中新增对应操作类型及幂等与冲突协议设计，不能简单放开拦截了事。
