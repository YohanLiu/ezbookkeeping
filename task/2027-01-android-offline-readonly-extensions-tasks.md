# Android 离线三项只读增强 — 编码任务拆分（tasks）

> 日期：2027-01-01 ｜ 基线分支：`android`
> 配套设计方案：`plans/2027-01-android-offline-readonly-extensions.md`（下称「方案」，规则与字段口径以方案 §3～§7 为准）

## 目录

- [1. 执行总则与并行纪律](#1-执行总则与并行纪律)
- [2. 全局文件归属表（一个文件只有一个写者任务）](#2-全局文件归属表一个文件只有一个写者任务)
- [3. 推荐波次与并行关系](#3-推荐波次与并行关系)
- [4. 任务明细（T01～T07）](#4-任务明细t01t07)
  - [T01 · 分类统计与收支趋势本地聚合](#t01--分类统计与收支趋势本地聚合)
  - [T02 · 计划交易排程本地推算](#t02--计划交易排程本地推算)
  - [T03 · CSV 内容纯函数生成](#t03--csv-内容纯函数生成)
  - [T04 · 本地路由白名单接入与全量流水查询](#t04--本地路由白名单接入与全量流水查询)
  - [T05 · 首页分类统计放开与卡片提示收口](#t05--首页分类统计放开与卡片提示收口)
  - [T06 · Platform 公共文档写入桥与状态面板导出按钮](#t06--platform-公共文档写入桥与状态面板导出按钮)
  - [T07 · 全量回归、文档回填与真机打包验收](#t07--全量回归文档回填与真机打包验收)
- [5. 本专项总验收记录表](#5-本专项总验收记录表)

---

## 1. 执行总则与并行纪律

1. **纯只读扩展**：不改后端 `pkg/`、不改 `sync-daemon`、不改根 `package.json`/`package-lock.json`/`tsconfig.json`、不装新 npm 依赖、不碰 `sync-daemon` 二进制与生产容器。
2. **文件唯一写者**：第 2 节列出的每个文件只属于一个任务。任务内只允许改动自己名下的实现文件与测试文件，需要别的文件配合时通过「已约定的导出函数签名」调用（签名在方案与各任务卡中钉死，不得擅自改名或改返回结构）。
3. **不碰的文件**：`src/offline/repo/templateVo.ts` 与 `src/offline/repo/__tests__/templateVo.test.ts` **一律不改**（`getScheduledInMonthLocalResult` 保留给原单测，路由改调新模块即可）；方案原文 `plans/2026-12-android-offline-sync.md` 不动。
4. **63 位 ID 与精度红线**：所有返回给 JS 的 SQL ID 列 `CAST(... AS TEXT)`；金额累计与分转元格式化用 BigInt；原生桥参数走现有 `SqliteDriver`（不在业务层碰 `@capacitor/*`）。
5. **勾选规则**：每个任务验收全绿后，负责人只勾选**自己任务卡内的 `- [ ]` 验收项并写明结果摘要**；第 5 节总验收表由 T07 或用户本人填写。若并行开发，各自提交代码时避免同时对本文档同一行产生冲突（建议先各自 commit 代码，文档勾选在收尾串行更新）。
6. 手机真机验证时：用 `ANDROID_SERIAL` 指定实体手机（禁止误装 `emulator-5554` 模拟器），一律用 `-r` 覆盖安装保留手机现有配置和数据；含真实金额的导出 CSV 或截图核对完删除临时文件，绝不提交进 git。

## 2. 全局文件归属表（一个文件只有一个写者任务）

| 任务 | 独占实现文件 | 独占测试文件 | 独占文档文件 |
|---|---|---|---|
| T01 | `src/offline/repo/statisticsQuery.ts`（新增） | `src/offline/repo/__tests__/statisticsQuery.test.ts`（新增） | 无 |
| T02 | `src/offline/repo/scheduledQuery.ts`（新增） | `src/offline/repo/__tests__/scheduledQuery.test.ts`（新增） | 无 |
| T03 | `src/offline/export/csv.ts`（新增） | `src/offline/export/__tests__/csv.test.ts`（新增） | 无 |
| T04 | `src/offline/adapter/routeTable.ts`、`src/offline/adapter/readRoutes.ts`、`src/offline/repo/transactionQuery.ts` | `src/offline/adapter/__tests__/readRoutes.test.ts`、`src/offline/repo/__tests__/transactionQuery.test.ts`、`src/offline/adapter/__tests__/route.test.ts`（仅当分类断言需要同步时改） | 无 |
| T05 | `src/stores/overview.ts`、`src/views/mobile/overview/OverviewWidget.vue`、`src/views/desktop/overview/OverviewWidget.vue` | `src/offline/adapter/__tests__/overviewLocal.test.ts` | 无 |
| T06 | `src/offline/platform/ports.ts`、`src/offline/platform/capacitor.ts`、`src/offline/platform/capacitor-types.d.ts`（仅当 Filesystem 类型需补全）、`src/offline/platform/memory.ts`、`src/offline/export/exportCsv.ts`（新增）、`src/offline/ui/SyncStatusPanel.vue` | `src/offline/export/__tests__/exportCsv.test.ts`（新增）、`src/offline/ui/__tests__/panels.test.ts`、`src/offline/platform/__tests__/ports.test.ts`（仅当接口断言需要时改） | 无 |
| T07 | 无（不改代码；只读验收） | 无（只跑现有测试与构建，不修代码） | `README.android.md`、`docs/android-offline-deployment.md`、本任务文件第 5 节 |

## 3. 推荐波次与并行关系

- **波次 1（3 个可全并行，互不重叠、零前置依赖）**：T01、T02、T03
- **波次 2（2 个可并行）**：T04（依赖 T01、T02）、T06（依赖 T03）—— T04 与 T06 的文件集合无交集
- **波次 3（1 个）**：T05（依赖 T04；与 T06 剩余部分也不改同一文件，若 T06 仍在收尾也可并行，但建议串行稳妥）
- **波次 4（1 个）**：T07（依赖 T04、T05、T06 全部完成）

---

## 4. 任务明细（T01～T07）

### T01 · 分类统计与收支趋势本地聚合

- 前置依赖：无 ｜ 可并行：T02、T03、T06（T06 仅依赖 T03，亦不冲突）
- 方案依据：方案 **§3.2、§3.3、§4.1**

#### 实现内容
- 新建 `src/offline/repo/statisticsQuery.ts`，导出（签名一字不差）：
  - `queryTransactionStatisticsLocal(driver: SqliteDriver, req?: { startTime?: number; endTime?: number; tagFilter?: string; keyword?: string; matchMode?: number; useTransactionTimezone?: boolean }): Promise<TransactionStatisticResponse>`
  - `queryTransactionStatisticsTrendsLocal(driver: SqliteDriver, req?: { startYearMonth?: string; endYearMonth?: string; tagFilter?: string; keyword?: string; matchMode?: number; useTransactionTimezone?: boolean }): Promise<TransactionStatisticTrendsResponseItem[]>`
- 按方案 §3.3 口径实现：
  - 过滤本地 `transaction` 表：`deleted = 0 AND type IN (2, 3, 4, 5)`；时间区间毫秒比较（`>= startTime*1000` 且 `< (endTime+1)*1000`，入参缺省或 ≤0 不加该边界）。
  - 非转账（type 2/3）按 `(category_id, account_id)` 分组，输出 `{ categoryId, accountId, amount }`；转账（type 4/5）按 `(category_id, account_id, related_account_id, type)` 分组，额外输出 `relatedAccountId`（`related_account_id` 字符串）和 `relatedAccountType`（type 4 → `2`，type 5 → `1`）。
  - `amount` 为**分整数求和后的十进制字符串**（建议 `CAST(SUM("amount") AS TEXT)` 或取行在 JS 用 BigInt 累加；所有分组键 ID 列 `CAST(... AS TEXT)`）。
  - tagFilter/keyword 过滤与列表口径一致：注意 `transactionQuery.ts` 的 `buildBaseWhere` 是 T04 名下的文件，**T01 不修改 `transactionQuery.ts`**——若 T04 在波次 2 才提供抽取函数会互相卡依赖，因此本任务**在 `statisticsQuery.ts` 内部自带一个小的 tagFilter/keyword 条件构造函数**（逻辑照抄 `transactionQuery.ts` 中 `tagFilter`（`none` 与 `1:...;...`）和 `keyword` LIKE comment/notes 两段即可，语义一致且不跨文件改依赖）。SQL 别名统一用 `t`。
  - 趋势接口按 `useTransactionTimezone` 决定行偏移（行 `timezone_utc_offset`）或设备固定偏移（`-(new Date().getTimezoneOffset())`），把秒数加偏移秒后按本地年月分组（`startYearMonth`/`endYearMonth` 闭区间月，非法格式或缺参返回 `[]`），只返回有数据的月份，按 `(year, month)` 升序输出。

#### 测试要求（`statisticsQuery.test.ts`）
- 用 `createTestDriverWithSchema()` 造数据覆盖：
  1. 支出/收入按 `(category, account)` 分组金额精确（构造大数金额验证字符串与 BigInt 精度），`amount` 是整数字符串且非转账项无 `relatedAccountId`。
  2. 63 位非 float64 精确 ID（如 `'3861054316206882833'`）`categoryId`/`accountId` 原样精确返回。
  3. 转账双腿 type 4 与 type 5 各成一项，`relatedAccountType` 分别为 2 和 1，`relatedAccountId` 正确。
  4. 软删行与 `type=1`（MODIFY_BALANCE）不计入；时间边界过滤生效；`tagFilter`（含 `'none'`）与 `keyword` 生效。
  5. 趋势接口多月排序升序、不含空月份、过滤起止年月（含跨年如 `2026-12` 到 `2027-02`），非法参数返回 `[]`；两个函数传 `{}` 空调用不抛错。

#### 本任务验收勾选
- [ ] 单测全过：`npx vitest run src/offline/repo/__tests__/statisticsQuery.test.ts`（记录通过用例数：__ ）
- [ ] 类型与 lint 通过：`npx vue-tsc --noEmit && npx eslint src/offline/repo/statisticsQuery.ts src/offline/repo/__tests__/statisticsQuery.test.ts`

---

### T02 · 计划交易排程本地推算

- 前置依赖：无 ｜ 可并行：T01、T03
- 方案依据：方案 **§3.2、§3.4、§5**（算法逐条对齐上游 Go `GetScheduledTimes` 与 `IsScheduledOnDate`）

#### 实现内容
- 新建 `src/offline/repo/scheduledQuery.ts`，导出（签名一字不差）：
  - `queryScheduledOccurrencesInMonthLocal(driver: SqliteDriver, params?: { year?: number; month?: number }, options?: { nowSec?: number; localOffsetMinutes?: number }): Promise<ScheduledTransactionOccurrenceResponse[]>`
  - 另导出一个纯函数供单测直接覆盖算法：`computeTemplateOccurrences(template: { frequencyType: number; frequency: string; scheduledAt: number; startTimeSec: number | null; endTimeSec: number | null; timeZoneName: string; timeZoneUtcOffsetMinutes: number }, rangeStartSec: number, rangeEndSec: number): number[]`
- SQL 只查询必要列：`template_id` 用 `CAST("template_id" AS TEXT)`；条件 `deleted=0 AND template_type=2 AND scheduled_frequency_type != 0 AND (scheduled_end_time IS NULL OR scheduled_end_time >= ?)`（绑定 `nowSec`，`nowSec` 缺省用 `Math.floor(Date.now()/1000)`）。
- 参数兜底：`year`/`month` 非有效整数（如空参数）时，用 `new Date(nowSec*1000)` 按 `localOffsetMinutes`（缺省 `-(new Date().getTimezoneOffset())`）对应的本地当前年月兜底，保证遍历调用 resolve。
- 月份窗口按 `localOffsetMinutes` 计算当月零点秒与次月零点秒；若 `nowSec > monthStartSec` 则 `windowStart = nowSec`（上游行为：只列未来未发生点）。对每个模板调纯函数收集命中秒，去重、按 `scheduledTime` 升序，映射为 `{ templateId: row.template_id（精确字符串）, scheduledTime }`。
- 纯函数算法严格按方案 §3.4 的五步实现（UTC 日步进 `Date.UTC(...)/1000 + 86400`；`referenceOffset` 先用 `timeZoneUtcOffsetMinutes` 算 `(Y,M,D,H,Min)`；优先 IANA `timeZoneName` 用 `Intl.DateTimeFormat` 两遍反推偏移转 UTC 秒，失败回退固定偏移；五种频率 1～5 的 `IsScheduledOnDate` 判定，含月末负数和每 N 天本地日期差取模）。

#### 测试要求（`scheduledQuery.test.ts`）
- 直接测纯函数（完全确定性，不依赖当前墙钟）+ 少量 DB 集成测：
  1. 每日（type 3）连续命中；每周（type 1）周一/周五与周日的 `weekday`（0=周日…6=周六）边界正确。
  2. 每月（type 2）：正数日与负数 `-1`（月末，含 2 月小月/闰年 28/29 天）、`-2`；窗口起点在月中时不返回已过日期。
  3. 每年（type 4）`月*100+日`（如 `1205` 与闰日 `0229` 平年不中/闰年中按日期是否存在）；每 N 天（type 5）以 `startTimeSec` 为锚点按本地日期差取模（非整天秒差不误算）。
  4. `startTimeSec` / `endTimeSec` 截断窗口边界（左闭右开）生效；`frequency_type=0` 或空 `frequency` 返回空。
  5. DB 集成：软删模板、非计划模板（`template_type != 2`）不返回；63 位 `template_id` 字符串精确；`options.nowSec` 大于月初时只输出 `nowSec` 之后的 occurrence；结果按 `scheduledTime` 升序；`params` 传 `{}` 不抛错。

#### 本任务验收勾选
- [ ] 单测全过：`npx vitest run src/offline/repo/__tests__/scheduledQuery.test.ts`（记录通过用例数：__ ）
- [ ] 类型与 lint 通过：`npx vue-tsc --noEmit && npx eslint src/offline/repo/scheduledQuery.ts src/offline/repo/__tests__/scheduledQuery.test.ts`

---

### T03 · CSV 内容纯函数生成

- 前置依赖：无 ｜ 可并行：T01、T02
- 方案依据：方案 **§3.5、§6.2**

#### 实现内容
- 新建 `src/offline/export/csv.ts`（纯 TS，**严禁 import `@capacitor/*` 或 Vue/Store**），导出方案 §6.2 钉死的类型与函数：
  - `CsvTransactionInputRow`（字段按方案 §6.2，含 `categoryId`/`accountId`/`relatedAccountId` 精确字符串）
  - `formatMinorAmountForCsv(minor: string | number): string`
  - `buildTransactionsCsv(input: { rows: CsvTransactionInputRow[]; accountMap: Record<string, { name: string; currency: string }>; categoryMap: Record<string, { name: string; parentCategoryId: string }>; tagsByTransactionId?: Record<string, string[]>; includeBom?: boolean }): string`
- 规则要点（严格对齐 §3.5）：
  - `includeBom` 缺省视为 `true`（返回串首加 `\uFEFF`；传 `false` 时不加）；换行 `\n`，无尾空行问题（最后一行末尾带 `\n` 与后端一致）。
  - 14 列表头逐字一致（见方案）；`Time` 按 `timezoneUtcOffsetMinutes` 将 `transactionTimeMs` 平移后用 UTC 取值格式化为 `YYYY-MM-DD HH:MM:SS`；`Timezone` 格式 `±HH:MM`（如 `+08:00`、`-05:00`）。
  - `Type`：`1`→`Balance Modification`、`2`→`Income`、`3`→`Expense`、`4`→`Transfer`（其他值空串）。
  - `Category` 按 `parentCategoryId === '0'` 判定（兼容数字 `0` 做防御：`String(parentCategoryId) === '0'`）取自身名或父名；`Sub Category` 取自身 `name`；查不到分类则两列空串。
  - `Account`/`Account Currency` 查 `accountMap`（缺则空串）；金额用 `formatMinorAmountForCsv`（BigInt 处理负号、绝对值整除 100 与余数补零成 2 位：`5n`→`'0.05'`、`1805n`→`'18.05'`、`-205n`→`'-2.05'`）。
  - `Account2` 三列只在 `dbType === 4` 时填（`relatedAccountId` 对应账户名、币种和 `relatedAccountAmountMinor` 格式化），其他行三个空串。
  - 经纬度：`geoLongitude` 或 `geoLatitude` 非 0 时输出 `longitude.toFixed(6) + ' ' + latitude.toFixed(6)`，否则空串；`Tags`：数组用 `;` 连接（每个标签名内的 `;` 替换为单个空格）。
  - 所有字符串字段经标准 CSV 转义（含 `,` `"` `\n` `\r` 时包双引号，内部 `"` 双写）。

#### 测试要求（`csv.test.ts`）
- 表头与 BOM 开关断言；两种金额精度边界（`5`→`0.05`、`105`→`1.05`、负数与超 2^53 分累加大数 `9007199254740993`→精确字符串不丢精度）。
- 一级分类（parent `'0'`）Category 与 Sub Category 相同；二级分类 Category 取父名、Sub Category 取子名。
- 转账行填 Account2 三列，非转账行 Account2 三列全空；`Type` 四种英文标签。
- 特殊字符（英文逗号、双引号、换行、中文/emoji、标签内 `;` 转空格）转义正确（可用简单解析断言还原）。
- 经纬度非 0 格式 `'120.123456 30.000000'`，全 0 时为空串；`Timezone` 负偏移 `-05:00` 与正偏移 `+08:00`。

#### 本任务验收勾选
- [ ] 单测全过：`npx vitest run src/offline/export/__tests__/csv.test.ts`（记录通过用例数：__ ）
- [ ] 类型与 lint 通过：`npx vue-tsc --noEmit && npx eslint src/offline/export/csv.ts src/offline/export/__tests__/csv.test.ts`

---

### T04 · 本地路由白名单接入与全量流水查询

- 前置依赖：**T01、T02**（调用其导出函数）｜ 可并行：T06
- 方案依据：方案 **§3.1、§3.2、§4.2、§6.1**

#### 实现内容
1. `src/offline/repo/transactionQuery.ts`：
   - 新增导出 `queryAllTransactionsLocal(driver: SqliteDriver, req?: { type?: number | string; startTime?: number | string; endTime?: number | string; tagFilter?: string; keyword?: string; matchMode?: number }): Promise<TransactionInfoResponse[]>`。
   - SQL 复用文件里已有的 `SELECT_FROM_TRANSACTION_T_SQL`（已含 ID `CAST AS TEXT`），条件 `t."deleted" = 0 AND t."type" IN (1, 2, 3, 4)`；可选 `type` 传 API 类型时映射 DB 类型（沿用文件里的 `API_TYPE_TO_DB_TYPE`）；`startTime`/`endTime`（秒，>0 才生效）转毫秒上下限；`tagFilter`/`keyword` 直接复用 `buildBaseWhere(driver, { tagFilter, keyword })` 的筛选子句（`buildBaseWhere` 默认带 `deleted=0 AND type IN (1,2,3,4)` 正好与本查询一致，把 `buildBaseWhere` 的返回 `where` 拿来用时替换掉重复条件或直接用其结果，注意不要拼出重复或冲突别名）。排序 `ORDER BY t."transaction_time" DESC, t."transaction_id" DESC` 后调 `toTransactionInfoVOs` 返回数组。
2. `src/offline/adapter/routeTable.ts`：`LOCAL_READ_METHODS` 增加 3 项：`'getAllTransactions'`、`'getTransactionStatistics'`、`'getTransactionStatisticsTrends'`（总数变为 19）。**不要**把 `getTransactionStatisticsAssetTrends` 加进列表。
3. `src/offline/adapter/readRoutes.ts`：
   - 新增 3 个 handler（`getAllTransactions`、`getTransactionStatistics`、`getTransactionStatisticsTrends`），每个**第一行** `const driver = await deps.getDriver();`，再调用对应 repo 函数（传 `req` 或默认 `{}`），返回业务 result 本身。
   - `getScheduledTransactionsInMonth` 改为接收 `(params?: { year?: number; month?: number })`，首行 `await deps.getDriver()` 后调用 `queryScheduledOccurrencesInMonthLocal(driver, { year: params?.year, month: params?.month })`。
   - 删除不再使用的 `getScheduledInMonthLocalResult` import（**不改 `templateVo.ts`**）。更新文件顶部如有涉及注释数量说明。

#### 测试要求
- 修改 `readRoutes.test.ts` 中 `'provides exactly the 16 LOCAL_READ_METHODS keys...'` 用例：标题改为 `19`，在遍历 `call(...)` 列表补上 `'getAllTransactions'`、`'getTransactionStatistics'`、`'getTransactionStatisticsTrends'` 调用，`getDriver` 调用次数期望改为 `19`。
- 在 `transactionQuery.test.ts` 追加 `queryAllTransactionsLocal` 用例（过滤软删/第二腿、63 位精确 ID、排序稳定、空参数正常返回数组）。
- 在 `readRoutes.test.ts` 新增用例：4 个新接入接口在 mock 小数据下分别返回非空数组或预期对象，且 `getScheduledTransactionsInMonth` 传入 `{year, month}` 走新排程逻辑。
- 若 `route.test.ts` / `routeTable.test.ts` 中有把这三个方法断言为 `silentReadFallback` 或写死数量的断言，同步改为 `local` 后重跑。

#### 本任务验收勾选
- [ ] 相关单测全过：`npx vitest run src/offline/adapter src/offline/repo/__tests__/transactionQuery.test.ts src/offline/repo/__tests__/templateVo.test.ts`
- [ ] 类型与 lint 通过：`npx vue-tsc --noEmit && npx eslint src/offline/adapter/routeTable.ts src/offline/adapter/readRoutes.ts src/offline/repo/transactionQuery.ts`

---

### T05 · 首页分类统计放开与卡片提示收口

- 前置依赖：**T04**（路由已能把 `services.getTransactionStatistics` 导到本地）｜ 可并行：无（建议在 T04 后串行，避免与全局 `vue-tsc` 并发打架）
- 方案依据：方案 **§7.2**

#### 实现内容
1. `src/stores/overview.ts`：在 `loadTransactionCategoryStatistics` 中删除整个 `if (isOfflineMode()) { ... return Promise.resolve(emptyResult); }` 离线空短路块（连带删掉该分支内的局部 `requestDateRange`/`emptyResult` 变量），使其走正常 `services.getTransactionStatistics` 流程。`loadTransactionAssetTrends` 的离线短路**原样保留**。
2. `src/views/mobile/overview/OverviewWidget.vue`：
   - 把之前包成 `<template v-else-if="widget.type === OverviewWidgetType.ExpenseCategoryRanking"> ... <f7-card ...>离线模式下分类统计暂不在本地计算…</f7-card> </template>` 的结构恢复为单个 `<expense-category-ranking-widget ... v-else-if="widget.type === OverviewWidgetType.ExpenseCategoryRanking" />`（参数 props 与改动前一致）。
   - 移除 `offlineMode` 常量与不再使用的 `isOfflineMode` import（若该文件还有其他地方用到 `offlineMode` 则只删卡片那一处）。同步检查文件内若还有 `offline-complex-widget-hint` 无用样式可一并清理（仅本文件内）。
3. `src/views/desktop/overview/OverviewWidget.vue`：
   - `ExpenseCategoryRanking` 模板恢复为不带提示 `<div>` 的单个 `<expense-category-ranking-widget ... />`。
   - `NetAssetsTrend` 的离线提示**保留**（资产趋势仍未适配）；保留 `offlineMode` 与 `isOfflineMode` 引用（若清理后 `NetAssetsTrend` 还用就保留）。
   - **注意**：本任务**不要改 `SyncStatusPanel.vue`**（面板内说明文案统一由 T06 负责更新）。

#### 测试要求
- 更新 `src/offline/adapter/__tests__/overviewLocal.test.ts` 第一个用例（原断言离线不调 `services` 且返回 `[]`）改为：
  - `getTransactionStatistics` spy mock resolve 一组非空 `items`（`amount` 等字段随意合法即可）时，`loadTransactionCategoryStatistics({ force: true, dateType })` 在离线模式下**正常返回该结果且调用 services**；
  - `getTransactionStatisticsAssetTrends` spy 在离线模式下**不被调用**且 `loadTransactionAssetTrends` 返回 `[]`；
  - `getTransactionAssetTrends`（名字按现有测试里的 `getAssetTrends` spy）保持断言未调用。测试标题同步改成符合新语义。

#### 本任务验收勾选
- [ ] `overviewLocal.test.ts` 及相关测试通过：`npx vitest run src/offline/adapter/__tests__/overviewLocal.test.ts src/offline/__tests__`
- [ ] 普通网页版构建不受影响（无原生模块泄露）：`NODE_ENV=production npx vite build` 退出码 0
- [ ] 类型与 lint 通过：`npx vue-tsc --noEmit && npx eslint src/stores/overview.ts src/views/mobile/overview/OverviewWidget.vue src/views/desktop/overview/OverviewWidget.vue`

---

### T06 · Platform 公共文档写入桥与状态面板导出按钮

- 前置依赖：**T03**（import `buildTransactionsCsv` 与 `formatMinorAmountForCsv` 等）｜ 可并行：T04、T05（T05 不动面板，与本任务文件不重叠）
- 方案依据：方案 **§6.3、§7.1、§8**

#### 实现内容
1. `src/offline/platform/ports.ts`：`Platform` 接口新增可选方法签名 `writePublicDocumentText?(fileName: string, content: string): Promise<{ uri: string }>;`（注释说明：Android 写入公共 `Documents` 目录，测试可用内存实现）。
2. `src/offline/platform/capacitor.ts`：
   - 在 `createCapacitorPlatform()` 返回对象中实现 `writePublicDocumentText`（文件内已 import `Filesystem`，补充导入 `Directory, Encoding` 若未导入；调用 `Filesystem.writeFile({ path: fileName, data: content, directory: Directory.Documents, encoding: Encoding.UTF8, recursive: true })`，返回 `{ uri: result.uri }`）。
   - 文件名安全校验（防止路径穿越）：拒绝含 `/`、`\`、`..` 的 `fileName`，抛普通 `Error('Invalid file name')`。
   - 检查 `capacitor-types.d.ts` 若对 `@capacitor/filesystem` 的 `Encoding`/`writeFile` 签名声明不完整：若只需改声明可新增在 `capacitor-types.d.ts`（**该文件归 T06 顺带修改，不与 T01–T05 冲突，请在任务卡确认无人动它**）。
3. `src/offline/platform/memory.ts`：在 `createMemoryPlatform` 返回对象中实现 `writePublicDocumentText`（存到内部 `Map<string, string>`，返回 `{ uri: 'memory://documents/' + fileName }`，同时如果 `memory.ts` 已有文件存储结构可复用；无需为额外 getter 改 `ports.ts` 别的字段）。
4. 新建 `src/offline/export/exportCsv.ts`（纯 TS，**不 import `@capacitor/*`、不 import `capacitor.ts`**）：
   - 导出 `export async function exportLocalTransactionsCsv(deps: { getDriver: () => Promise<SqliteDriver>; writePublicFile?: ((fileName: string, content: string) => Promise<{ uri: string }>) | undefined }, now?: Date): Promise<{ fileName: string; uri: string; rowCount: number }>`。
   - 若 `deps.writePublicFile` 未提供则抛 `Error('当前环境不支持写入公共文档目录')`。
   - 用 `driver.query` 查询本地全部非软删且 `type IN (1,2,3,4)` 流水原始行（所有 ID 列如 `transaction_id`、`account_id`、`related_account_id`、`category_id` 全部 `CAST(... AS TEXT)`，其余 `amount`、`related_account_amount`、`transaction_time`、`timezone_utc_offset`、`geo_longitude`、`geo_latitude`、`type`、`comment`），按 `transaction_time DESC, transaction_id DESC` 排序。
   - 查询 `account`（`deleted=0`，ID `CAST AS TEXT`，取 `account_id, name, currency`）、`transaction_category`（`deleted=0`，ID 与 `parent_category_id` 均 `CAST AS TEXT`）、`transaction_tag`（`deleted=0`，`tag_id` CAST）与 `transaction_tag_index`（`deleted=0`，`transaction_id`、`tag_id` CAST，`ORDER BY tag_index_id ASC`）组装映射。
   - 组装 `CsvTransactionInputRow[]` 与映射表，调用 T03 的 `buildTransactionsCsv` 生成内容；`rowCount` 为 `rows.length`；文件名 `ezbookkeeping-<YYYYMMDD-HHmmss>.csv`（按本地 `now` 或当前时间格式化）；调 `writePublicFile` 后返回 `{ fileName, uri, rowCount }`。
5. `src/offline/ui/SyncStatusPanel.vue`：
   - 在 `.ebk-panel-actions` 里「运行本地库自检」按钮后加第 3 个按钮：文案 `{{ exportingCsv ? '正在导出…' : '导出流水 CSV' }}`，`:disabled="isBusy || exportingCsv"`，点击调 `onExportCsvClick`。
   - `onExportCsvClick` 内部：
     - 动态 `const { getOfflinePlatform } = await import('../runtime.ts');`（面板其他按钮已这样动态 import `runtime.ts`，沿用同款写法，不直接 import `capacitor.ts`！）取得 `platform`。
     - 若 `!platform.writePublicDocumentText` 则设置失败提示；否则构造 `writePublicFile: (n, c) => platform.writePublicDocumentText!(n, c)` 调 `exportLocalTransactionsCsv({ getDriver: deps?... })`——注意取 driver 的方式：使用面板现有 `getDbReady`（文件里已有或从 `../db/database.ts` 动态 `import('../db/database.ts')` 取 `getDbReady`，与面板其他动作保持一致）。
     - 成功设置 `exportCsvMessage = '已导出 ' + fileName + '（' + rowCount + ' 笔），请到手机「文件管理 → 文档」查看'` 并清空错误状态；失败设置错误行提示 `导出失败：` + 错误消息（静默本地 reject 若无 `message` 则显示通用提示）。加 `finally` 复位 `exportingCsv = false`。
     - 模板在操作按钮下方渲染结果行（`<p v-if="exportCsvMessage" class="ebk-note">{{ exportCsvMessage }}</p>` 或复用现有样式类；失败用 `ebk-panel-error`）。
   - **顺带把本文件中**「分类统计、资产趋势等复杂统计请回网页版查看」的静态说明文案改为「**资产趋势等复杂报表请回网页版查看**」（分类统计现已本地支持）。

#### 测试要求
- 新建 `exportCsv.test.ts`：用 `createTestDriverWithSchema()` 造账户/分类/标签/主腿转账与软删数据，注入内存 `writePublicFile` spy 调 `exportLocalTransactionsCsv`，断言落盘文件名匹配正则、返回 `rowCount` 正确（不含软删和第二腿）、生成内容能被解析回预期表头与数值；注入缺省 `writePublicFile` 时抛错。
- 更新 `panels.test.ts`：若原有对按钮数量的断言则同步更新；补一条点击「导出流水 CSV」走 `action builders`（若面板通过 `panelActions` 模式触发）或直接验证导出状态文案的测试（遵循 `panels.test.ts` 现有测试模式，不强行破坏其结构）。

#### 本任务验收勾选
- [ ] 单测全过：`npx vitest run src/offline/export src/offline/ui src/offline/platform`
- [ ] 类型与 lint 通过：`npx vue-tsc --noEmit && npx eslint src/offline/export src/offline/ui/SyncStatusPanel.vue src/offline/platform`

---

### T07 · 全量回归、文档回填与真机打包验收

- 前置依赖：**T04、T05、T06** 全部完成且各自验收勾选为 `[x]` ｜ 不与其他改代码任务并行
- 方案依据：方案 **§8、§9**

#### 执行步骤
1. 全量静态与测试回归（仓库根目录依次执行，记录实际退出码与数字）：
   - `npx vue-tsc --noEmit`
   - `npx eslint src/offline src/stores/overview.ts`（若全目录历史告警干扰，至少覆盖本专项所有改动文件零告警）
   - `npx vitest run src/offline`（全绿）
   - `NODE_ENV=production npx vite build`（确认普通网页版产物 0 Capacitor 原生桥污染：`dist` 内不出现 `CapacitorSQLite` 或原生桥调用代码）
2. 打签名 release APK：
   - `EBK_KEYSTORE_PROPERTIES=<本机已有 keystore 属性文件路径> bash android-app/scripts/make-apk.sh`
   - `bash android-app/scripts/verify-apk.sh` 可选手动确认 APK 静态检查通过（注意脚本默认会装到连接设备，务必用 `ANDROID_SERIAL` 或确认设备列表，别装错模拟器）。
3. 真机覆盖安装（确认手机在线且是实体手机序列号）：
   - `ANDROID_SERIAL=<手机序列号> bash android-app/scripts/install-apk.sh`（脚本内部用 `-r`，保留 App 数据；或者 `adb -s <序列号> install -r android-app/android/app/build/outputs/apk/release/app-release.apk`）。
4. 按方案 **§9.2** 逐条在手机实测并核对 `logcat`（0 `FATAL EXCEPTION`、0 `Uncaught`）：
   - 统计页饼图与趋势有数；首页无异常弹窗。
   - 计划交易按本地模板有值或合理为空（无报错）。
   - 面板点「导出流水 CSV」出现成功提示，`adb shell ls -l /sdcard/Documents/`（或按实际 `uri` 核对）确认文件落盘非空。
5. 回填文档：
   - `README.android.md` §7 对照表：把「分类统计（饼图/条形图）与收支趋势」「计划交易」「全量流水查询/CSV 导出」对应行更新为已本地支持（说明资产趋势仍回网页版）；`routeTable` 数字说明同步从「16 个读」更新为「**19 个读**」（若 §7 开头有写 `16 个读 + 5 个写 = 21 个` 也要同步改成 `19 个读 + 5 个写 = 24 个`）。
   - `docs/android-offline-deployment.md`：更新相关差异说明与 FAQ（导出 CSV 入口在「本地同步」面板，文件位于手机「文件管理 → 文档」目录）。
   - 本文件第 5 节总验收表勾选并写证据；提交推送 `android`（**不含任何真实金额截图或导出 CSV 文件**）。

#### 本任务验收勾选
- [ ] 全量 `vitest run src/offline`、`vue-tsc`、普通网页版 `vite build` 全过（记录通过总数：__ ）
- [ ] 真机 `-r` 安装验证：统计页/趋势有数、无崩溃无 toast 报错
- [ ] 真机 CSV 导出落盘确认，临时验证文件已清理
- [ ] README 与部署文档已同步更新并推送 `android`（提交号：________ ）

---

## 5. 本专项总验收记录表

> 填写人：T07 负责人或用户本人。状态：`[ ]` 未完成，`[x]` 已完成并附证据。

| # | 验收项 | 对应任务 | 通过 | 证据摘要 |
|---|---|---|---|---|
| 1 | 分类统计（`getTransactionStatistics`）本地聚合结果与字段格式（金额分字符串、转账 `relatedAccountType` 映射、ID 精度）经单测验证通过 | T01、T04 | [ ] | 待填 |
| 2 | 收支趋势（`getTransactionStatisticsTrends`）按月非空分组、区间过滤与升序排列经单测验证通过 | T01、T04 | [ ] | 待填 |
| 3 | 计划交易（`getScheduledTransactionsInMonth`）五种频率、负数日、每 N 天与 now 窗口抬升规则经纯函数与 DB 单测验证通过 | T02、T04 | [ ] | 待填 |
| 4 | `getAllTransactions` 与 CSV 导出内容格式（表头、金额、父子分类、转账 Account2、转义）经单测验证通过，文件写入抽象不破坏非离线构建 | T03、T04、T06 | [ ] | 待填 |
| 5 | 首页分类统计不再离线短路为空、提示文案同步收口，普通网页版 `vite build` 零原生桥污染 | T05、T06 | [ ] | 待填 |
| 6 | 全量 `vitest run src/offline`、`vue-tsc --noEmit`、脱敏脚本全部通过 | T07 | [ ] | 待填 |
| 7 | 真机 `-r` 覆盖安装实测：统计页饼图/趋势正常显示、日志 0 异常、CSV 成功导出到手机目录并可定位 | T07 | [ ] | 待填 |
