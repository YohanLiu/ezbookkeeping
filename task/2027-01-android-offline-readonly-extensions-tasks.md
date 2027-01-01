# Android 离线三项只读增强 — 编码任务拆分（tasks，v3）

> 日期：2027-01-01 ｜ 基线分支：`android`
> 配套设计方案：`plans/2027-01-android-offline-readonly-extensions.md`（下称「方案」，v3；规则与字段口径以方案 §3～§7 为准）
> 评审报告：`plans/reviews/2027-01-android-offline-readonly-extensions-reviews.md`
>
> v3 同步修订（第二轮评审后）：
> ① **T01 统计时间边界改两支**（`useTransactionTimezone` 假=紧区间、真=粗窗口 + 行偏移 `strftime` 逐行过滤），并新增导出窗口/本地时间纯函数；**趋势粗窗口改为与设备时区无关的 `[W_start − 840min, W_next + 720min]`**（旧稿漏 `+ clientOffset` 项会漏行），趋势改为拉回 JS 逐行算年月、只 SELECT 必需列；趋势**空/缺省年月 = 不限**（仅格式非法返回 `[]`）；
> ② `transactionFilter.ts` 子查询补 `AND "transaction_id" IS NOT NULL`（`NOT IN` 遇 NULL 静默丢行）；注明与 `overviewAmounts.ts` 已有实现的有意差异、非法 `tagFilter` 与上游 400 的差异、`keyword` trim 的有意差异；
> ③ T02 补 `COALESCE(scheduled_frequency_type, 0)`、`scheduled_frequency` 非数字项 → `[]`、排序次级键按 `templateId` **数值**升序；
> ④ T03 纯函数 0 行仍输出「表头 + `\n`」（不变），但 T06 编排层 `rowCount === 0` **不写文件**并抛错；导出 SQL 追加 `AND t."transaction_id" >= 0` 排除未确认草稿并回传 `excludedDraftCount`；
> ⑤ T04 补齐 `readRoutes.test.ts` 另两处 `getScheduledTransactionsInMonth` 旧断言与 `toHaveBeenCalledTimes(12)` 的注意事项；
> ⑥ T06 修正「面板无 `getDbReady` 引用」的表述、必须扩展 `defaultPanelActions` 类型标注、`buildActionForButton` 的 `case 'exportCsv'` 必须放在 `default` 之前、**`ports.test.ts` 必须把 `../../export` 加进架构守卫 `dirs`**；
> ⑦ T07 补 v3 必测项（交易时区开关对比、趋势自定义空年月、0 行不落盘、草稿提示、MediaScanner 索引、大账本耗时）与「与网页版的有意差异」文档小节。
>
> v2 同步修订：新增共享 `transactionFilter.ts`（T01 产出）；R2 时区算法改最小偏移+零点特判（T02）；CSV 改上游清洗口径/默认无 BOM（T03）；`getAllTransactions` 边界与 `withPictures`（T04）；导出动作走 `PanelActions.exportCsv`、去掉 `Encoding`/memory 实现（T06）；补齐测试与文档漏改项（T04/T06/T07）。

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
7. **（v3 新增）口径以方案 §3 为准，时间窗口与排序不得自行发挥**：统计时间边界按 `useTransactionTimezone` 分两支（方案 §3.3 / 红线 10）、趋势粗窗口必须与设备时区无关（`[W_start − 840min, W_next + 720min]`）、排程结果同秒按 `templateId` **数值**升序（红线 11）。若实现时发现方案口径与上游源码不一致，**先停下来在评审报告里记录并与用户确认**，不要在任务内私自改口径。

## 2. 全局文件归属表（一个文件只有一个写者任务）

| 任务 | 独占实现文件 | 独占测试文件 | 独占文档文件 |
|---|---|---|---|
| T01 | `src/offline/repo/statisticsQuery.ts`（新增）、`src/offline/repo/transactionFilter.ts`（新增，共享筛选） | `src/offline/repo/__tests__/statisticsQuery.test.ts`（新增）、`src/offline/repo/__tests__/transactionFilter.test.ts`（新增） | 无 |
| T02 | `src/offline/repo/scheduledQuery.ts`（新增） | `src/offline/repo/__tests__/scheduledQuery.test.ts`（新增） | 无 |
| T03 | `src/offline/export/csv.ts`（新增） | `src/offline/export/__tests__/csv.test.ts`（新增） | 无 |
| T04 | `src/offline/adapter/routeTable.ts`、`src/offline/adapter/readRoutes.ts`、`src/offline/repo/transactionQuery.ts` | `src/offline/adapter/__tests__/readRoutes.test.ts`、`src/offline/repo/__tests__/transactionQuery.test.ts`、`src/offline/adapter/__tests__/routeTable.test.ts`（expectedLocal 列表补 3 个新方法）、`src/offline/adapter/__tests__/route.test.ts`（仅同步用例标题 21→24） | 无 |
| T05 | `src/stores/overview.ts`、`src/views/mobile/overview/OverviewWidget.vue`、`src/views/desktop/overview/OverviewWidget.vue` | `src/offline/adapter/__tests__/overviewLocal.test.ts` | 无 |
| T06 | `src/offline/platform/ports.ts`、`src/offline/platform/capacitor.ts`、`src/offline/export/exportCsv.ts`（新增）、`src/offline/ui/SyncStatusPanel.vue` | `src/offline/export/__tests__/exportCsv.test.ts`（新增）、`src/offline/ui/__tests__/panels.test.ts`、`src/offline/platform/__tests__/ports.test.ts`（**v3：必须改**——架构守卫 `dirs` 补 `../../export`） | 无 |
| T07 | 无（不改代码；只读验收） | 无（只跑现有测试与构建，不修代码） | `README.android.md`、`docs/android-offline-deployment.md`、本任务文件第 5 节 |

## 3. 推荐波次与并行关系

- **波次 1（3 个可全并行，互不重叠、零前置依赖）**：T01、T02、T03
- **波次 2（2 个可并行）**：T04（依赖 T01、T02）、T06（依赖 T03）—— T04 与 T06 的文件集合无交集
- **波次 3（1 个）**：T05（依赖 T04；与 T06 剩余部分也不改同一文件，若 T06 仍在收尾也可并行，但建议串行稳妥）
- **波次 4（1 个）**：T07（依赖 T04、T05、T06 全部完成）

---

## 4. 任务明细（T01～T07）

### T01 · 分类统计与收支趋势本地聚合（含共享筛选模块）

- 前置依赖：无 ｜ 可并行：T02、T03
- 方案依据：方案 **§3.2、§3.3、§4.1**

#### 实现内容
1. 新建 `src/offline/repo/transactionFilter.ts`（纯 TS，零数据库/原生依赖，**T01 独占，T04 只读复用**），导出签名钉死：
   - `export interface TransactionFilterWindow { minTimeMs?: number; maxTimeMs?: number; }`
   - `export function buildTagFilterCondition(tagFilter: string | undefined, window?: TransactionFilterWindow, alias?: string): { sql: string | null; params: SqlValue[] }`
   - `export function buildKeywordCondition(keyword: string | undefined, matchMode: number | undefined, alias?: string): { sql: string | null; params: SqlValue[] }`
   - `export function combineFilterConditions(...conds: Array<{ sql: string | null; params: SqlValue[] }>): { sql: string; params: SqlValue[] }`（把非空片段用 ` AND ` 连接并合并参数，空则 `sql: ''`）
   - 实现口径严格按方案 §3.3（Go `appendFilterTagIdsConditionToQuery`）：
     - `alias` 默认 `'t'`；`tagFilter` 为 `''`/纯空白 → `sql: null`。
     - `tagFilter === 'none'`：子查询 `SELECT "transaction_id" FROM "transaction_tag_index" WHERE "deleted" = 0 AND "transaction_id" IS NOT NULL` + 可选 `AND "transaction_time" >= ? AND "transaction_time" <= ?`（`minTimeMs`/`maxTimeMs`，有值才加）；条件 `(${alias}."transaction_id" NOT IN (sub) AND COALESCE(${alias}."related_id", 0) NOT IN (sub))`。
     - 其他按 `;` 拆项；每项必须 `type:tagIds` 两段，`type` 为整数 0/1/2/3（`0` HasAny、`1` HasAll、`2` NotHasAny、`3` NotHasAll），`tagIds` 按 `,` 拆并过滤非十进制数字/空；非法项或空 tagIds `console.debug` 跳过而不抛错；`tagIds` 保持字符串绑定（63 位安全）。
     - 子查询 `SELECT "transaction_id" FROM "transaction_tag_index" WHERE "deleted" = 0 AND "transaction_id" IS NOT NULL` + 时间窗口 + `AND "tag_id" IN (?,...)`，`isAll = type === 1 || type === 3` 时追加 `GROUP BY "transaction_id" HAVING COUNT(DISTINCT "tag_id") >= ?`（绑定 tagIds.length）；正向（0/1）条件 `(${alias}."transaction_id" IN (sub) OR COALESCE(${alias}."related_id", 0) IN (sub))`，负向（2/3）条件 `(${alias}."transaction_id" NOT IN (sub) AND COALESCE(${alias}."related_id", 0) NOT IN (sub))`。
     - **（v3 新增）子查询必须带 `AND "transaction_id" IS NOT NULL`**：本地镜像 `transaction_tag_index.transaction_id` 是可空列（`src/offline/db/columns.ts:266`）。一旦存在 NULL，`NOT IN (sub)` 求值为 NULL → 该行被静默排除，负向类型（2/3）与 `none` 会少算。`${alias}."related_id"` 侧统一用 `COALESCE(..., 0)` 防御。
     - **（v3 新增）三处必须写进代码注释的有意差异**（避免后人「修成上游」）：
       1. 与 `src/offline/repo/overviewAmounts.ts` 已有 `buildTagFilterCondition` 并存且**语义不同**——那一套子查询不带时间窗口（兼容 legacy 零时间戳）、`none` 视为不过滤（对齐 `getTransactionAmounts` 的 `noTags=false`）；本模块统计口径需要窗口 + `none`→`NOT IN`（上游 `noTags=true`）。本期不改 `overviewAmounts.ts`（跨任务归属），两套各自加回归测试锁住。
       2. 非法 `tagFilter`（项不是两段 / `type` 不在 0–3 / tagId 非整数）上游 `ParseTransactionTagFilter` 返回 **400**（`pkg/models/transaction.go:596-604`），本地静默跳过 → 离线会展示「未过滤」结果。保留静默跳过（保证空参数遍历安全与页面不崩），注释里写明。
       3. `keyword` 上游**不 trim**（`pkg/services/transactions.go:3213-3222` 直接 `"%%"+keyword+"%%"`），本地 `trim()` 属有意差异（避免「只输空格」误命中），注释里写明。
     - `keyword`：`keyword.trim()` 为空 → `sql: null`；否则用 trim 后的值构造模式 `'%' + kw + '%'`（`%`/`_` 不转义，与上游一致）；`matchMode === 1` 用 `LOWER(${alias}."comment") LIKE LOWER(?)`，否则 `${alias}."comment" LIKE ?`；**只匹配 `comment`，不查 `transaction_notes`**。
2. 新建 `src/offline/repo/statisticsQuery.ts`，导出（签名一字不差）：
   - `queryTransactionStatisticsLocal(driver: SqliteDriver, req?: { startTime?: number; endTime?: number; tagFilter?: string; keyword?: string; matchMode?: number; useTransactionTimezone?: boolean }): Promise<TransactionStatisticResponse>`
   - `queryTransactionStatisticsTrendsLocal(driver: SqliteDriver, req?: { startYearMonth?: string; endYearMonth?: string; tagFilter?: string; keyword?: string; matchMode?: number; useTransactionTimezone?: boolean }): Promise<TransactionStatisticTrendsResponseItem[]>`
   - **（v3 新增）同时导出下列纯函数**（供单测直接覆盖，不依赖数据库与进程时区；口径与 `src/offline/repo/overviewAmounts.ts` 的 `makeRangeWindow` / `localDateTimeParts` / `rowLocalDateTime` 一致，属**有意重复**——`overviewAmounts.ts` 归既有任务所有、本期不改，收敛另立任务）：
     - `clientOffsetMinutesAt(epochMs: number): number` → `-new Date(epochMs).getTimezoneOffset()`（DST 感知）
     - `localDateTimeParts(unixSec: number, offsetMinutes: number): { numeric: number; date: string }`（`numeric` 为 `YYYYMMDDhhmmss`，`date` 为 `YYYY-MM-DD`）
     - `computeCoarseRangeWindow(startTime: number, endTime: number): { startCoarseMs: number; endCoarseMs: number; startLocalNum: number; endLocalNum: number }`（对齐 `utils/datetimes.go:197-204`：`startCoarseSec = startTime + clientOffsetMin(startTime) − 840`、`endCoarseSec = endTime + clientOffsetMin(endTime) + 720`，毫秒边界 `startCoarseSec*1000` 与 `endCoarseSec*1000 + 999`）
     - `computeYearMonthCoarseWindow(startYear: number, startMonth: number, endYear: number, endMonth: number): { minTimeMs?: number; maxTimeMs?: number }`（对齐 `utils/datetimes.go:534-549`：**`W` = 把月初墙钟当 UTC 的 epoch，与设备时区无关**；`minTimeMs = (Date.UTC(startYear, startMonth-1, 1)/1000 − 840*60) * 1000`、`maxTimeMs = (Date.UTC(endYear, endMonth, 1)/1000 + 720*60) * 1000 − 1`）
     - `rowYearMonth(txMs: number, rowOffsetMinutes: number, useTransactionTimezone: boolean): number`（返回 `year*100 + month`；两支写法见方案 §3.3）
   - 聚合实现按方案 §4.1：**SQL `GROUP BY` + `CAST(SUM("amount") AS TEXT)`**，非转账按 `(category_id, account_id)`、转账（type 4/5）按 `(category_id, account_id, related_account_id, type)` 分组；投影 ID 列全部 `CAST(... AS TEXT)`；转账行输出 `relatedAccountId` 与 `relatedAccountType`（4→2、5→1），非转账行不输出这两个键；基础 WHERE `t."deleted" = 0 AND t."type" IN (2, 3, 4, 5)`；返回项的 `amount` 为 BigInt 归一后的十进制整数字符串。
   - **（v3 修正）统计时间边界按 `useTransactionTimezone` 分两支**，不得统一用紧区间：
     - **假**（默认）：`startTime > 0` 加 `t."transaction_time" >= startTime*1000`；`endTime > 0` 加 `t."transaction_time" < (endTime+1)*1000`；缺省/≤0 不加。标签子查询 `window` 传 `{ minTimeMs: startTime*1000, maxTimeMs: endTime*1000 + 999 }`（无边界时传 `{}`）。此支与上游「clientTimezone 逐行过滤」**完全等价**（要求 `startTime`/`endTime` 为整数秒，`getDateRangeByDateType` 产生的整日边界天然满足）。
     - **真**：用 `computeCoarseRangeWindow` 的 `startCoarseMs`/`endCoarseMs` 作主查询边界，并**追加逐行 `strftime` 条件**（与 `transactionQuery.ts:357-360` 同类写法）：
       `AND CAST(strftime('%Y%m%d%H%M%S', t."transaction_time" / 1000 + COALESCE(t."timezone_utc_offset", 0) * 60, 'unixepoch') AS INTEGER) BETWEEN ? AND ?`（绑定 `startLocalNum` / `endLocalNum`）。标签子查询 `window` 传**同一对粗窗口毫秒值**（上游 `appendFilterTagIdsConditionToQuery` 传的就是粗窗口，`transactions.go:2429`）。
     - 仍可 SQL 分组（分组键与金额都与时区无关），无需拉回 JS。
   - 筛选：调用 `transactionFilter.ts` 的 `buildTagFilterCondition(req?.tagFilter, window, 't')` 与 `buildKeywordCondition(req?.keyword, req?.matchMode, 't')`，以 `combineFilterConditions` 合并后拼到基础 WHERE（**不 import/复制 `transactionQuery.ts` 的 `buildBaseWhere`**）。
   - **（v3 修正）趋势接口**：
     - `startYearMonth`/`endYearMonth` 按 `/^\d{4}-(0?[1-9]|1[0-2])$/` 解析；**空串/缺省 = 该侧不限**（`startYM`/`endYM` 留 0，对齐上游 `GetNumericYearMonthRange`）；**格式非法 → 返回 `[]` 不抛错**。
       - 旧稿「缺失或非法一律 `[]`，前端恒传年月」的前提**不成立**：`src/stores/statistics.ts:201-202` 初值就是 `''`，`:1558-1567` 在自定义范围未选年月时显式置 `''`，`:2026-2030` 原样透传 → 按旧稿实现会让「自定义范围不填年月」在离线显示「没有数据」而网页版有数据。
     - 粗窗口用 `computeYearMonthCoarseWindow`（**与设备时区无关**；**禁止**用「设备本地零点 ∓14h/12h」——会少 `+ clientOffset` 项：+08 设备上界窄 8h、负偏移设备下界窄，漏掉按行自身时区仍归属区间的跨时区行）。只给一侧时只用该侧边界；两侧都不给则不加窗口（全量）。
     - **必须把行拉回 JS 逐行算年月**（`rowYearMonth`），再按 `ym ∈ [startYM, endYM]`（0 = 不限）过滤、按 `ym` + 分组键（转账含 `related_account_id` 与 `type`）用 BigInt 归组；只输出非空月份并按 `(year, month)` 升序；每个月的 `items` 与统计接口同口径（含转账 related 字段）。
     - 只 SELECT 必需列 `type, category_id, account_id, related_account_id, transaction_time, timezone_utc_offset, amount`（ID 与 `amount` 一律 `CAST(... AS TEXT)`）；标签子查询 `window` 传同一粗窗口。
   - 所有函数对 `undefined`/`{}` 入参与缺失字段容忍，不抛错（`readRoutes.test.ts` 空参数遍历安全）；返回对象 `startTime`/`endTime` 用 `req?.startTime ?? 0`、`req?.endTime ?? 0`。
   - 统计 `items` 顺序：上游是 Go map 遍历（随机序），本地 SQL `GROUP BY` 给确定序；前端不依赖顺序，**不要**为此额外加排序或对齐逻辑。

#### 测试要求
- `src/offline/repo/__tests__/transactionFilter.test.ts`（新增）：
  1. `tagFilter` 4 种类型：`0` HasAny、`1` HasAll（多个标签必须全部具备）、`2` NotHasAny、`3` NotHasAll 的结果集正确；标签挂在 `related_id` 指向的交易上时也命中/排除（验证双列约束，构造转账主腿与第二腿）。
  2. `none` 排除有标签交易（含相关交易关联的标签），`''`/纯空白不产生条件。
  3. 子查询时间窗口生效（窗口外标签索引不参与匹配；用两种构造至少验证带 window 时窗口外交易不被命中）。
  4. `keyword` 只匹配 `comment`（构造仅 `transaction_notes` 含关键词、comment 为空的行，断言不命中）；`matchMode` 0 与 1 对 ASCII 大小写的差异；`%`/`_` 按通配符行为（不转义）；非法/空 tagIds 项被跳过不抛错。
  5. **（v3 新增）NULL 防御**：手工插入一条 `transaction_tag_index` 行且 `transaction_id` 为 `NULL`（该列在本地镜像可空，`columns.ts:266`），断言 `none` 与负向类型（2/3）**不会**因此把无关交易静默排除（即子查询 `IS NOT NULL` 生效）；同时断言 `t."related_id"` 为 `NULL` 的行在 `COALESCE` 下行为正确。
- `src/offline/repo/__tests__/statisticsQuery.test.ts`（新增），用 `createTestDriverWithSchema()` 造数据覆盖：
  1. 支出/收入按 `(category, account)` 分组金额精确（构造大额如分 `9007199254740993` 级别字符串求和验证 BigInt 精度，结果仍为整数字符串）；非转账项无 `relatedAccountId`/`relatedAccountType` 键。
  2. 63 位非 float64 精确 ID（如 `'3861054316206882833'`）`categoryId`/`accountId`/`relatedAccountId` 原样精确返回。
  3. 转账双腿 type 4 与 type 5 各成一项，`relatedAccountType` 分别为 2 和 1，`relatedAccountId` 正确。
  4. 软删行与 `type=1`（MODIFY_BALANCE）不计入；`tagFilter`（含 `none` 与 0–3 类型）与 `keyword`（仅 comment，notes 不命中）生效。
  5. **（v3 新增）时间边界两支**：
     - `useTransactionTimezone=false`：紧区间闭区间生效（`startTime` 起点秒内、`endTime` 最后一秒内毫秒行都命中；`endTime*1000+1000` 排除）；`startTime`/`endTime` 为 0/缺省不加限制。
     - `useTransactionTimezone=true`：构造行 `timezone_utc_offset` 与设备时区跨日的交易（例：设备 UTC、某行 `transaction_time` 落在 `endTime` 之后但按行自身偏移仍在区间内），断言**被计入**；再构造反向案例断言被排除。这一条专门锁死 R2 修正（防止回退成「统一紧区间」）。
     - `computeCoarseRangeWindow` 纯函数单测：给定 `startTime/endTime`，在用例开始前设置 `process.env.TZ`（Node 会重置时区缓存；至少覆盖 `UTC` 与 `Asia/Shanghai`）后断言 `startCoarseSec = startTime + clientOffset − 840`、`endCoarseSec = endTime + clientOffset + 720` 的具体数值，并断言两种 TZ 下结果**不同**（说明确实含 `clientOffset` 项）。
  6. **（v3 新增）趋势**：
     - `computeYearMonthCoarseWindow` 纯函数单测：断言窗口 = `[W_start − 840min, W_next + 720min]`（`W` = 月初墙钟当 UTC），且**不随设备时区变化**（同一入参在 `process.env.TZ = 'UTC'` 与 `'Asia/Shanghai'` 下结果完全相同）——专门锁死 R1 修正。
     - 构造「行自身时区在另一侧、按行时区仍归属 `endYM`」的跨时区行（例：行 `timezone_utc_offset = −600`，UTC = `W_next + 5h`），断言在 `useTransactionTimezone=true` 下**被计入 `endYM`**；并加一条断言说明「若按旧稿设备时区零点 ∓14h/12h 实现则会漏掉该行」。
     - 空/缺省 `startYearMonth`/`endYearMonth` → **不限**（返回全部有数据月份）；格式非法（如 `'2026/12'`、`'2026-13'`）→ `[]`；只给一侧 → 另一侧不限。
  7. 趋势接口：多月排序升序、不含空月份、闭区间过滤（含跨年 `2026-12` 到 `2027-02`）；`useTransactionTimezone=true` 与 `false` 在跨时区/月边界行上的归属正确；两个函数传 `{}` 空调用不抛错。
  8. `buildTagFilterCondition`/`buildKeywordCondition` 结果可直接拼入统计 SQL（回归别名 `t` 与参数顺序）。

#### 本任务验收勾选
- [x] 单测全过：`npx vitest run src/offline/repo/__tests__/transactionFilter.test.ts src/offline/repo/__tests__/statisticsQuery.test.ts`（实际结果：12 passed）
- [x] 类型与 lint 通过：`npx vue-tsc --noEmit && npx eslint src/offline/repo/transactionFilter.ts src/offline/repo/statisticsQuery.ts src/offline/repo/__tests__/transactionFilter.test.ts src/offline/repo/__tests__/statisticsQuery.test.ts`

---

### T02 · 计划交易排程本地推算

- 前置依赖：无 ｜ 可并行：T01、T03
- 方案依据：方案 **§3.2、§3.4、§5**（算法逐条对齐上游 Go `GetScheduledTimes`、`IsScheduledOnDate`、`GetScheduledTransactionFinalTime`、`GetMinimumTimezoneOffsetMinutes`、`GetDateFirstTimeInTimezone`）

#### 实现内容
- 新建 `src/offline/repo/scheduledQuery.ts`，导出（签名与字段名钉死）：
  - `queryScheduledOccurrencesInMonthLocal(driver: SqliteDriver, params?: { year?: number; month?: number }, options?: { nowSec?: number; localOffsetMinutes?: number }): Promise<ScheduledTransactionOccurrenceResponse[]>`
  - 纯函数 `computeTemplateOccurrences(template: { frequencyType: number; frequency: string; scheduledAt: number; startTimeSec: number | null; endTimeSec: number | null; timeZoneName: string; timeZoneUtcOffsetMinutes: number; createdUnixTime: number }, rangeStartSec: number, rangeEndSec: number): number[]`
  - 辅助纯函数（供单测直接覆盖，全部不依赖数据库与进程时区）：
    - `getZoneOffsetMinutesAt(unixMs: number, timeZoneName: string, utcOffsetMinutes: number): number`（固定偏移直接返回；IANA 用 `Intl` `longOffset` 或 parts 反推，非法时区名按固定偏移）
    - `getMinimumTimezoneOffsetMinutes(createdUnixTime: number, timeZoneName: string, utcOffsetMinutes: number): number`（固定偏移/非法 IANA 直接返回 `utcOffsetMinutes`；合法 IANA 对创建时间所在 UTC 年的 1 月至次年 1 月按月/半月采样取最小偏移，可按 `(zone, year)` 缓存）
    - `getDateFirstTimeInTimezone(year: number, month: number, day: number, timeZoneName: string, utcOffsetMinutes: number): number | null`（该本地日期在模板时区的首个合法 Unix 秒；整日不存在返回 `null`）
- **时区参考偏移与本地零点特判（方案 §3.4，不得按旧稿用 `scheduled_timezone_utc_offset` 直接做参考偏移）**：
  - `refOffsetMinutes = getMinimumTimezoneOffsetMinutes(createdUnixTime, timeZoneName, timeZoneUtcOffsetMinutes)`；预期时刻 `expected = new Date((dayUtcMidnightSec + scheduledAt * 60 + refOffsetMinutes * 60) * 1000)`，取 UTC 分量 `(Y, M, D, H, Min)`。
  - `H === 0 && Min === 0`（默认模板恒成立）走零点分支：`firstSec = getDateFirstTimeInTimezone(Y, M, D, ...)`；为 `null` 或用模板时区格式化 `firstSec` 得到的本地 `(Y,M,D)` 与预期不一致 → 跳过该日；否则 `finalUnixSec = firstSec`。
  - 非零点分支（历史/特殊数据）：按模板时区把本地 `(Y,M,D,H,Min,0)` 转为 UTC 秒（IANA 两遍反推偏移，非法/空 IANA 用 `Date.UTC(Y,M-1,D,H,Min,0)/1000 - utcOffsetMinutes*60`）。
- `computeTemplateOccurrences` 其余规则按方案 §3.4：窗口裁剪（`startTimeSec`/`endTimeSec` 左闭右开截断）、`startRange` 的 UTC 日往前多扫 2 日、UTC 日步进 86400 秒、`[rangeStartSec, rangeEndSec)` 过滤、五种频率（周/月含负日/日/年/每 N 天，每 N 天以模板 `startTimeSec` 为锚按模板时区本地日期差取模，`startTimeSec` 为空返回无命中）、`frequencyType=0` 或空 `frequency` 返回 `[]`、`IsScheduledOnDate` 的 `(ty,tm,td,weekday)` 必须取 `finalUnixSec` 在模板时区的本地日期（IANA 用 `Intl` parts/weekday，固定偏移用 `new Date((finalUnixSec + utcOffsetMinutes*60)*1000)` 的 `getUTC*`）。
  - **（v3 新增）`frequency` 解析失败也要返回 `[]`**：上游 `utils.StringArrayToInt64Array(strings.Split(scheduled_frequency, ","))` 解析失败（任一项非整数）时 `GetScheduledTimes` 直接返回空（`pkg/models/transaction_template.go:252-256`）。本地不能只判空串——`scheduled_frequency = '1,abc'` 必须无命中且不抛错。
- SQL 查询必要列（**必须包含 `created_unix_time`**）：
  `SELECT CAST("template_id" AS TEXT) AS "template_id", "scheduled_frequency_type", "scheduled_frequency", "scheduled_start_time", "scheduled_end_time", "scheduled_at", "scheduled_timezone_name", "scheduled_timezone_utc_offset", "created_unix_time" FROM "transaction_template" WHERE "deleted" = 0 AND "template_type" = 2 AND COALESCE("scheduled_frequency_type", 0) != 0 AND ("scheduled_end_time" IS NULL OR "scheduled_end_time" >= ?) ORDER BY "template_id" ASC`（`?` 绑定 `nowSec`；`nowSec` 缺省 `Math.floor(Date.now()/1000)`；`scheduled_timezone_name` 可能为 NULL，转字符串兜底 `''`；`scheduled_start_time`/`scheduled_end_time` 可能为 NULL，转 `number | null`）。
  - **（v3 新增）用 `COALESCE("scheduled_frequency_type", 0) != 0`**：`scheduled_frequency_type` 在本地镜像是可空列（`src/offline/db/columns.ts:239`），裸写 `!= 0` 对 NULL 求值为 NULL → 整行被排除。语义与 Go（NULL→0→DISABLED）一致，但显式写法避免以后改口径时踩坑。
- 月份窗口与参数兜底：`year`/`month` 非有效整数或 `params` 缺省时按当前时间年月兜底（保证空参数遍历 resolve）。`localOffsetMinutes` 未传时用本地时区构造零点 `new Date(year, month - 1, 1).getTime() / 1000`、`new Date(year, month, 1).getTime() / 1000`（DST 感知）；显式传入时用固定偏移公式 `Math.floor(Date.UTC(year, month - 1, 1) / 1000) - localOffsetMinutes * 60` 与次月同理。若 `nowSec > monthStartSec` 则窗口起点抬升为 `nowSec`。
- 对每个模板调 `computeTemplateOccurrences` 收集命中秒，去重（同一模板同日重复），映射 `{ templateId: row.template_id（CAST 后精确字符串）, scheduledTime: 秒 }`（**Unix 秒，不是毫秒**）。
  - **（v3 修正）排序必须复刻上游 `ScheduledTransactionOccurrenceResponseSlice.Less`（`pkg/models/transaction_template.go:477-483`）**：先按 `scheduledTime` 升序；`scheduledTime` 相同时按 **`templateId` 数值升序**（int64 数值比较，**不能**按字符串比较，否则 `'10' < '9'` 会排错）。SQL 的 `ORDER BY "template_id" ASC` 只是稳定输入顺序，最终排序以 JS 侧为准。

#### 测试要求（`scheduledQuery.test.ts`）
- 纯函数确定性测试 + 少量 DB 集成测：
  1. 每日（type 3）连续命中；每周（type 1）周一/周五与周日的 `weekday`（0=周日…6=周六）边界正确。
  2. 每月（type 2）：正数日与负数 `-1`（月末，含 2 月平年 28 / 闰年 29 天）、`-2`；窗口起点在月中时不返回已过日期。
  3. 每年（type 4）`月*100+日`（如 `1205` 与闰日 `0229` 平年不中、闰年 2 月 29 日命中）；每 N 天（type 5）以模板 `startTimeSec`（不是 rangeStart）为锚点按模板时区本地日期差取模；`startTimeSec=null` 或 `frequency=[]/0` 无命中。
  4. `startTimeSec` / `endTimeSec` 截断窗口边界（左闭右开）生效；`startTimeSec > endTimeSec` 返回 `[]`；`frequencyType=0` 或空 `frequency` 返回 `[]`；**（v3 新增）`frequency` 含非整数项（如 `'1,abc'`、`'x'`）返回 `[]` 且不抛错**。
  5. **DST 时区**：
     - Europe/Berlin：`createdUnixTime` 在 2027 年夏令时期间（如 2027-07-01），`scheduled_timezone_utc_offset=120`、`scheduled_at=1380`（最小偏移 +60 对应），断言 2027-07 与 2027-01 的 occurrence 都落在 Berlin 本地 `00:00:00`（UTC 分别为前一日 22:00 与 23:00）；再断言若误用存储偏移 +120 参考值会得到 01:00，以锁死实现。
     - America/Santiago 或同类 DST 跳过午夜的时区：本地零点不存在的当日不被返回（`getDateFirstTimeInTimezone` 返回当日 01:00 或 `null`，按 Go 语义 Y/M/D 校验跳过），相邻日正常。
     - `getMinimumTimezoneOffsetMinutes` 对固定偏移、Berlin、New York 的返回值为 `+120/-60/+60/-300`（固定偏移等于入参偏移）；非法 IANA 名称回退固定偏移不抛错。
  6. DB 集成：软删模板、非计划模板（`template_type != 2`）、`scheduled_frequency_type = 0` 不返回；**（v3 新增）`scheduled_frequency_type` 为 `NULL` 的行也不返回**（`COALESCE(...,0) != 0` 生效）；63 位 `template_id` 字符串精确；`options.nowSec` 大于月初时只输出 `nowSec` 之后的 occurrence；结果按 `scheduledTime` 升序，**同 `scheduledTime` 时按 `templateId` 数值升序**（构造 `template_id` 为 `'9'` 与 `'10'` 且命中同一秒的两个模板，断言 `'9'` 在前——锁死「不能按字符串比较」）；`params` 传 `{}` 或省略不抛错；SQL 确实读取并透传 `created_unix_time`（构造 DST 模板验证）。

#### 本任务验收勾选
- [x] 单测全过：`npx vitest run src/offline/repo/__tests__/scheduledQuery.test.ts`（实际结果：7 passed）
- [x] 类型与 lint 通过：`npx vue-tsc --noEmit && npx eslint src/offline/repo/scheduledQuery.ts src/offline/repo/__tests__/scheduledQuery.test.ts`

---

### T03 · CSV 内容纯函数生成

- 前置依赖：无 ｜ 可并行：T01、T02
- 方案依据：方案 **§3.5、§6.2**

#### 实现内容
- 新建 `src/offline/export/csv.ts`（纯 TS，**严禁 import `@capacitor/*` 或 Vue/Store**），导出方案 §6.2 钉死的类型与函数：
  - `CsvTransactionInputRow`（字段按方案 §6.2，含 `categoryId`/`accountId`/`relatedAccountId` 精确字符串）
  - `formatMinorAmountForCsv(minor: string | number): string`（BigInt：number 先 `Math.trunc` 后转 BigInt，string `trim()` 后转 BigInt；非法输入 `console.debug` 并回退 `'0.00'` 不抛错以不中断整体导出）
  - `buildTransactionsCsv(input: { rows: CsvTransactionInputRow[]; accountMap: Record<string, { name: string; currency: string }>; categoryMap: Record<string, { name: string; parentCategoryId: string }>; tagsByTransactionId?: Record<string, string[]>; includeBom?: boolean }): string`
- 规则要点（严格对齐方案 §3.5，**不是 RFC4180**）：
  - `includeBom` 缺省视为 `false`（不返回 `\uFEFF`）；仅 `includeBom === true` 时在首行前加 `\uFEFF`。表头一行 + 每个数据行一行，行尾 `\n`（LF），0 行数据时仍输出「表头 + `\n`」。
    - **（v3 说明）0 行仍输出表头是纯函数层的既定行为、单测照此断言，不要改**；「0 行不落盘」由 T06 的 `exportCsv.ts` 编排层负责（`rowCount === 0` 时抛 `本地暂无可导出的流水`）。原因：默认导入器会把 `"header\n"` 拆成 `["header", ""]`、`DataRowCount()=1` 通过校验后迭代到空行并在 `Time` 解析报错（`default_transaction_plain_text_data_table.go:169-185` + `converter/data_table_transaction_data_importer.go:34`），写一个不可回导的空文件没有价值。
  - 14 列表头逐字一致：
    `Time,Timezone,Type,Category,Sub Category,Account,Account Currency,Amount,Account2,Account2 Currency,Account2 Amount,Geographic Location,Tags,Description`
  - `Time`：按 `transactionTimeMs + timezoneUtcOffsetMinutes*60000` 后用 UTC 分量格式化为 `YYYY-MM-DD HH:MM:SS`（不依赖进程时区）。
  - `Timezone`：`±HH:MM`（分钟偏移取符号 + 绝对值 divmod 60；如 `+08:00`、`-05:00`、`+00:00`；注意 `-0` 偏移按 `+00:00`）。
  - `Type`：`1`→`Balance Modification`、`2`→`Income`、`3`→`Expense`、`4`→`Transfer`（其他值空串）。
  - `Category` 按 `String(parentCategoryId ?? '0') === '0'` 判定（兼容数字 0 与字符串 `'0'`）：一级分类取自身 `name`；二级取父分类 `parentCategoryId` 对应的 `name`（父找不到时取空串）；自身分类查不到两列为空串。`Sub Category` 始终取自身 `name`。
  - `Account`/`Account Currency` 查 `accountMap`（缺则空串）；`Amount` 用 `formatMinorAmountForCsv(amountMinor)`（例：`5`→`'0.05'`、`105`→`'1.05'`、`1805`→`'18.05'`、`-205`→`'-2.05'`；**不按 dbType 补负号**，按存储值原样格式化）。
  - `Account2` 三列只在 `dbType === 4` 时填（`relatedAccountId` 对应账户名、币种和 `formatMinorAmountForCsv(relatedAccountAmountMinor)`；缺 `relatedAccountAmountMinor` 时按 `'0.00'`），其他行三个空串。
  - 经纬度：`geoLongitude`/`geoLatitude` 任一非 0 时输出 `${Number(geoLongitude ?? 0).toFixed(6)} ${Number(geoLatitude ?? 0).toFixed(6)}`（中间一个空格），都 0/缺省为空串。
  - `Tags`：`tagsByTransactionId` 中对应数组按顺序先把每个标签名内 `;` 替换为空格，再用 `;` 连接；无标签为空串。
  - **文本清洗 `sanitizeDelimiters`**：对 Type/Category/Sub Category/Account/Account2/Account2 Currency/标签名/Description 等所有文本输出，依次把 `\r\n`→`' '`、`\r`→`' '`、`\n`→`' '`、`,`→`' '`（与上游 `ReplaceDelimiters` 一致；`"` 原样保留，不包引号、不双写）。清洗后的任一字段内不再含 `,`/换行，因此整行可按 `,` split 回 14 列。

#### 测试要求（`csv.test.ts`）
- 表头逐字断言、每行以 `\n` 结尾、0 行输出仅表头；`includeBom` 缺省/false 时首字符不是 `\uFEFF`，`true` 时以 `\uFEFF` 开头。
- 金额精度边界：`5`→`'0.05'`、`105`→`'1.05'`、`1805`→`'18.05'`、`-205`→`'-2.05'`；**必须用字符串** `'9007199254740993'` 验证超 `2^53` 分精确输出 `'90071992547409.93'`（不要用 JS number 字面量，会被舍入）。
- 一级分类（parent `'0'`）Category 与 Sub Category 相同；二级分类 Category 取父名、Sub Category 取子名；分类/父分类缺失时相应列为空串。
- 转账行（dbType 4）填 Account2 三列，非转账行三列全空；四种 `Type` 英文标签与未知 dbType 空串。
- 清洗规则：Description/Account/分类名/标签名内的英文逗号、`\r\n`、`\r`、`\n` 均被替换为单个空格；`"` 原样保留且不额外包引号；整行按 `\n` 分行后按 `,` split 每行恰好 14 列；中文/emoji 保留；标签内 `;` 转空格后多标签仍以 `;` 正确连接（与上游 testdata 期望 `Test,Tag`→`Test Tag` 风格一致）。
- 经纬度非 0 输出 `'120.123456 30.000000'`、全 0 为空串；`Timezone` 负偏移 `-05:00`、正偏移 `+08:00`、0 偏移 `+00:00`；`Time` 按行偏移跨日换算正确。

#### 本任务验收勾选
- [x] 单测全过：`npx vitest run src/offline/export/__tests__/csv.test.ts`（实际结果：6 passed）
- [x] 类型与 lint 通过：`npx vue-tsc --noEmit && npx eslint src/offline/export/csv.ts src/offline/export/__tests__/csv.test.ts`

---

### T04 · 本地路由白名单接入与全量流水查询

- 前置依赖：**T01、T02**（读取 T01 的 `transactionFilter.ts`/`statisticsQuery.ts` 与 T02 的 `scheduledQuery.ts`）｜ 可并行：T06
- 方案依据：方案 **§3.1、§3.2、§4.2、§6.1**

#### 实现内容
1. `src/offline/repo/transactionQuery.ts`：
   - 新增导出 `queryAllTransactionsLocal(driver: SqliteDriver, req?: { type?: number | string; startTime?: number | string; endTime?: number | string; tagFilter?: string; keyword?: string; matchMode?: number; withPictures?: boolean }, options?: { resolvePictures?: (transactionId: string) => Promise<TransactionPictureInfoBasicResponse[] | undefined> }): Promise<TransactionInfoResponse[]>`。
   - 基础条件：调用文件内 `buildBaseWhere(driver, { maxTime, minTime, type })`（其内部已带 `t."deleted" = 0 AND t."type" IN (1, 2, 3, 4)` 与 API→DB 类型映射）；**不要把 `tagFilter`/`keyword` 传给 `buildBaseWhere`**。时间换算（秒→毫秒，与 Go `GetMinTransactionTimeFromUnixTime`/`GetMaxTransactionTimeFromUnixTime` 一致）：`startTime > 0` → `minTime = startTime * 1000`；`endTime > 0` → `maxTime = endTime * 1000 + 999`；非数值/≤0 传 0（`buildBaseWhere` 忽略）。注意 `buildBaseWhere` 的 `maxTime/minTime` 参数单位是**毫秒**，不要把秒直接传入。
   - 标签与关键词：从 `src/offline/repo/transactionFilter.ts`（只读 import，不改其文件）导入 `buildTagFilterCondition` 与 `buildKeywordCondition`，`window` 传同一毫秒上下限（`minTimeMs: startTime>0 ? startTime*1000 : undefined`、`maxTimeMs: endTime>0 ? endTime*1000+999 : undefined`），`combineFilterConditions` 合并后拼到 WHERE 末尾并追加参数（顺序 `[...baseParams, ...filterParams]`）。
   - 复用 `SELECT_FROM_TRANSACTION_T_SQL`，`ORDER BY t."transaction_time" DESC, t."transaction_id" DESC`，调用 `toTransactionInfoVOs(rows, { db: driver, resolvePictures: req?.withPictures ? options?.resolvePictures : undefined })` 返回数组；空参数/`undefined` 正常返回数组不抛错。
2. `src/offline/adapter/routeTable.ts`：`LOCAL_READ_METHODS` 增加 3 项：`'getAllTransactions'`、`'getTransactionStatistics'`、`'getTransactionStatisticsTrends'`（总数 16→**19**）。**不要**把 `getTransactionStatisticsAssetTrends` 加进列表。
3. `src/offline/adapter/readRoutes.ts`：
   - 新增 3 个 handler（`getAllTransactions`、`getTransactionStatistics`、`getTransactionStatisticsTrends`），每个**第一行** `const driver = await deps.getDriver();`，再调用对应 repo 函数（传 `req ?? {}`），返回业务 result 本身（数组/对象，不自行包 `{ result }`）。
   - `getAllTransactions` handler 接收 `req?: { startTime?: number | string; endTime?: number | string; withPictures?: boolean; ... }`，调用 `queryAllTransactionsLocal(driver, req, { resolvePictures: req?.withPictures ? deps.resolvePictures : undefined })`。
   - `getScheduledTransactionsInMonth` 改为 `(params?: { year?: number; month?: number })`，首行 `const driver = await deps.getDriver();` 后调用 `queryScheduledOccurrencesInMonthLocal(driver, { year: params?.year, month: params?.month })`。
   - 删除不再使用的 `getScheduledInMonthLocalResult` import（**不改 `templateVo.ts`**）；同步更新文件头注释里旧的数量/回退说明。

#### 测试要求
- `readRoutes.test.ts`：
  - 修改 `'provides exactly the 16 LOCAL_READ_METHODS keys...'` 用例：标题改 19；遍历调用列表补上 `'getAllTransactions'`（可传 `{ startTime: 0, endTime: 0 }` 或 `{}`）、`'getTransactionStatistics'`（可传 `{}` 或覆盖 seed 数据的时间区间）、`'getTransactionStatisticsTrends'`（**v3：传 `{}` 现在表示「年月不限」会全量聚合，seed 数据量小可接受；若想避免全表聚合可传 `{ startYearMonth: '2026-06', endYearMonth: '2026-06' }`**）；`expect(deps.getDriver).toHaveBeenCalledTimes(19)`。
  - 新增用例：4 个接口在 seed/小数据下返回预期：`getAllTransactions` 返回数组（含主腿、排除软删与 type=5；传 `withPictures: true` 时断言 `resolvePictures` 被用于组装 `pictures`）；`getTransactionStatistics` 返回 `{ startTime, endTime, items }` 且 items 非空、字段为字符串；`getTransactionStatisticsTrends` 返回非空月份数组且不含空月份；`getScheduledTransactionsInMonth` 传入 `{ year, month }` 走新排程逻辑：新增一个活跃计划模板（`template_type=2`、`scheduled_frequency_type=3` 每日、`scheduled_frequency='1'`、`scheduled_at=0`、`scheduled_timezone_name=''`、`scheduled_timezone_utc_offset=0`、`created_unix_time` 非 0、`scheduled_start_time/end_time` 为 NULL，月份取远未来避开 now 抬升）后返回非空 occurrence，断言 `templateId` 精确字符串、`scheduledTime` 为 **Unix 秒**（数量级 1e9，不是毫秒）并按升序。原有 seed 模板 503 因 `scheduled_frequency_type=0` 仍返回 `[]` 的旧断言保留。
  - **（v3 新增）本文件另有两处 `getScheduledTransactionsInMonth` 旧断言必须一并核对**：
    - 约 `:659-663`：以 `{ year: 2026, month: 12 }` 调用并断言 `[]`。新实现下该月已是过去月份 → `nowSec > monthStartSec` 抬升起点后 `start >= end` → 仍返回 `[]`，**断言不用改**（顺带验证了 now 抬升规则）。
    - 约 `:684` 的「waits for getDbReady … 10+ concurrent reads」并发用例：它显式列了 12 个调用并断言 `expect(getDriver).toHaveBeenCalledTimes(12)`（`:705`）。**不要改这个 12**（本任务只在遍历用例里把 16 改成 19）；新实现下 `getScheduledTransactionsInMonth` 会真的走 SQL（此前是 `void driver`），需确认该用例仍通过。
  - **（v3 新增）空参数安全**：`getTransactionStatisticsTrends` 传 `{}` / 省略时按「年月不限」处理（返回全部有数据月份、不抛错）；`getTransactionStatistics` 传 `{}` 时不加时间边界（返回全量聚合、不抛错）。两者都要在遍历用例里覆盖。
- `transactionQuery.test.ts` 追加 `queryAllTransactionsLocal` 用例：
  - 过滤软删与 type=5 第二腿，保留 type 1/2/3/4；63 位 ID 原样精确；排序按 `transaction_time DESC, transaction_id DESC` 稳定。
  - 时间边界：`startTime` 含起点秒（`>= start*1000`），`endTime` 含最后一毫秒（`end*1000+999` 被包含、`end*1000+1000` 被排除）；`startTime=0/endTime=0` 不加限制。
  - `tagFilter` 覆盖 0–3 类型（尤其 HasAny 与排除）与 `none`；`keyword` 只匹配 comment（仅 notes 命中不返回）；`matchMode` 1 大小写不敏感。
  - 空参数/`{}` 正常返回数组；`withPictures: true` 时仅在传入 `options.resolvePictures` 时附 `pictures`。
- `routeTable.test.ts`：`expectedLocal` 数组补上 3 个新方法名（现有测试无数量断言，但应覆盖新分类）。
- `route.test.ts`：第 171 行用例标题 `'routes ALL 21 local read/write methods...'` 改为 `24`（用例本身遍历 `LOCAL_ROUTE_METHODS`，无逻辑改动；若后续新增断言再同步）。
- 无既有用例断言这 3 个方法为 `silentReadFallback`（`silentReadFallback` 用例测的是 `getExchangeRates`），无需改其逻辑。
- `templateVo.test.ts` 保持通过（本任务不改 `templateVo.ts`）。

#### 本任务验收勾选
- [x] 相关单测全过：`npx vitest run src/offline/adapter src/offline/repo/__tests__/transactionQuery.test.ts src/offline/repo/__tests__/statisticsQuery.test.ts src/offline/repo/__tests__/scheduledQuery.test.ts src/offline/repo/__tests__/templateVo.test.ts`（实际结果：相关套件 75 passed（修复 lint 后保持全绿））
- [x] 类型与 lint 通过：`npx vue-tsc --noEmit && npx eslint src/offline/adapter/routeTable.ts src/offline/adapter/readRoutes.ts src/offline/repo/transactionQuery.ts`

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
  - `setOfflineFlag(true)` 下 `getTransactionStatistics` spy `mockResolvedValue({ data: { success: true, result: { startTime: 1, endTime: 2, items: [{ categoryId: 'c1', accountId: 'a1', amount: '1234' }] } } })`；
  - `loadTransactionCategoryStatistics({ force: true, dateType: DateRange.ThisMonth.type })` 解析为该非空结果且 `getTransactionStatistics` 被调用 1 次（离线不再短路，交由本地路由）；
  - 再次 `loadTransactionCategoryStatistics({ force: false, dateType: DateRange.ThisMonth.type })` 走缓存仍解析同一结果，spy 总调用次数仍为 1；
  - `getTransactionStatisticsAssetTrends` spy 不被调用，`loadTransactionAssetTrends({ force: true, months: 6 })` 仍解析 `[]`（离线短路保留）；用例标题改为「offline mode calls services.getTransactionStatistics for category statistics while asset trends stay short-circuited」之类新语义。
- 第二个用例（非离线模式正常调用 services）保持不变。
- 说明：不新增对多币种无汇率的断言（该限制属既有 `statistics.ts` 行为，写入验收说明即可，见方案 §7.2）。

#### 本任务验收勾选
- [x] `overviewLocal.test.ts` 及相关测试通过：`npx vitest run src/offline/adapter/__tests__/overviewLocal.test.ts src/offline/__tests__`（实际结果：37 passed，网页版 vite build 成功且 dist 0 CapacitorSQLite）
- [x] 普通网页版构建不受影响（无原生模块泄露）：`NODE_ENV=production npx vite build` 退出码 0
- [x] 类型与 lint 通过：`npx vue-tsc --noEmit && npx eslint src/stores/overview.ts src/views/mobile/overview/OverviewWidget.vue src/views/desktop/overview/OverviewWidget.vue`

---

### T06 · Platform 公共文档写入桥与状态面板导出按钮

- 前置依赖：**T03**（import `buildTransactionsCsv`）｜ 可并行：T04（T05 不动面板，与本任务文件不重叠；但 T05 若在收尾仍建议串行）
- 方案依据：方案 **§3.6、§6.3、§7.1、§8**

#### 实现内容
1. `src/offline/platform/ports.ts`：`Platform` 接口新增可选方法签名 `writePublicDocumentText?(fileName: string, content: string): Promise<{ uri: string }>;`（注释说明：Android 写入公共 `Documents` 目录，仅 Android 13+ 为正式支持基线；可选方法使现有 fake 实现无需修改）。
2. `src/offline/platform/capacitor.ts`：
   - 文件第 43 行已 `import { Directory, Filesystem } from '@capacitor/filesystem'`，**不要新增 `Encoding` 导入、不要修改 `capacitor-types.d.ts`**（该 d.ts 未声明 `Encoding` 枚举，且 `WriteFileOptions.encoding?: string` 已够用）。
   - 在 `createCapacitorPlatform()` 返回对象中实现 `writePublicDocumentText`：先校验 `fileName` 为非空字符串且不含 `/`、`\`、`..`，否则抛 `Error('Invalid file name')`；调用 `Filesystem.writeFile({ path: fileName, data: content, directory: Directory.Documents, encoding: 'utf8', recursive: true })`，返回 `{ uri: result.uri }`。
   - 插件写入失败（含 Android 12 及以下权限异常）捕获后抛出更可读的错误：`throw new Error('写入公共文档目录失败（Android 12 及以下可能缺少存储权限）：' + msg)`（保留原始 message 供面板显示）；不要吞掉错误返回假成功。
3. `src/offline/platform/memory.ts`：**不实现 `writePublicDocumentText`**（保持可选方法缺省，避免离线浏览器/本地调试误报导出成功）；`ports.test.ts` 的 `assertPlatformShape`（`:16-23`）只查必填字段，可选方法不破坏它。
   - **（v3 新增，必须改）`src/offline/platform/__tests__/ports.test.ts` 的架构守卫用例** `'db, repo and outbox top-level source files never import @capacitor packages'`（`:336-362`）的 `dirs` 数组只扫 `db`、`repo`、`outbox`，**新增的 `src/offline/export/` 不在覆盖范围内** → 方案 §8 红线 2 对新目录没有自动化约束。把 `fileURLToPath(new URL('../../export', import.meta.url))` 加进 `dirs`（该用例对不存在的目录会 `continue` 跳过，加进去即生效；`expect(checkedCount).toBeGreaterThan(0)` 不受影响）。
   - **陷阱**：同文件 `'ports.ts and memory.ts have no @capacitor imports or references'`（`:365-374`）用的是 `expect(source).not.toContain('@capacitor')`（整串匹配），因此 `ports.ts` 里 `writePublicDocumentText` 的注释**不得出现 `@capacitor` 字样**（现有文案「Android 写入公共 `Documents` 目录，仅 Android 13+ 为正式支持基线」符合，勿改）。
4. 新建 `src/offline/export/exportCsv.ts`（纯 TS，**不 import `@capacitor/*`、不 import `capacitor.ts`/`runtime.ts`**）：
   - 导出 `export async function exportLocalTransactionsCsv(deps: { getDriver: () => Promise<SqliteDriver>; writePublicFile?: ((fileName: string, content: string) => Promise<{ uri: string }>) | undefined }, now?: Date): Promise<{ fileName: string; uri: string; rowCount: number; excludedDraftCount: number }>`（**v3：返回值新增 `excludedDraftCount`**）。
   - `if (!deps.writePublicFile) throw new Error('当前环境不支持写入公共文档目录');`（调用前先判断，避免无用查询；也可在查询前校验 `deps.getDriver`）。
   - 用 `driver.query` 查询（全部带表别名，排序字段用原始整数列而非 `CAST` 输出列）：
     - 交易：`SELECT CAST(t."transaction_id" AS TEXT) AS "transaction_id", CAST(t."category_id" AS TEXT) AS "category_id", CAST(t."account_id" AS TEXT) AS "account_id", CAST(t."related_account_id" AS TEXT) AS "related_account_id", t."type", t."transaction_time", t."timezone_utc_offset", CAST(t."amount" AS TEXT) AS "amount", CAST(t."related_account_amount" AS TEXT) AS "related_account_amount", t."comment", t."geo_longitude", t."geo_latitude" FROM "transaction" t WHERE t."deleted" = 0 AND t."type" IN (1, 2, 3, 4) AND t."transaction_id" >= 0 ORDER BY t."transaction_time" DESC, t."transaction_id" DESC`
       - **（v3 新增）`AND t."transaction_id" >= 0` 排除负数临时 ID 的未确认本地草稿**（`src/offline/outbox/ids.ts` `nextNegativeId`）：上游导出不可能包含它们，导出后确认入账会换成服务端 ID，会产生「网页版不存在、ID 稍后会变」的幻影行，重复导出还会重复。理由写进代码注释。
     - **（v3 新增）草稿计数**：`SELECT COUNT(*) AS "c" FROM "transaction" t WHERE t."deleted" = 0 AND t."type" IN (1, 2, 3, 4) AND t."transaction_id" < 0` → `excludedDraftCount`。
     - 账户：`SELECT CAST("account_id" AS TEXT) AS "account_id", "name", "currency" FROM "account" WHERE "deleted" = 0`
     - 分类：`SELECT CAST("category_id" AS TEXT) AS "category_id", CAST("parent_category_id" AS TEXT) AS "parent_category_id", "name" FROM "transaction_category" WHERE "deleted" = 0`
     - 标签：`SELECT CAST("tag_id" AS TEXT) AS "tag_id", "name" FROM "transaction_tag" WHERE "deleted" = 0`
     - 标签索引：`SELECT CAST(i."transaction_id" AS TEXT) AS "transaction_id", CAST(i."tag_id" AS TEXT) AS "tag_id" FROM "transaction_tag_index" i WHERE i."deleted" = 0 ORDER BY i."tag_index_id" ASC`，按 `transaction_id` 聚成有序标签名数组（无名字的标签跳过）。
   - 所有 ID 列 `CAST AS TEXT`（`related_account_id` 可能是 NULL/`'0'`，用 `String(raw ?? '0')`），`amount`/`related_account_amount` 也取字符串；数值列 `type/transaction_time/timezone_utc_offset/geo_longitude/geo_latitude` 可经 Number 归一。
   - 组装 `CsvTransactionInputRow[]` 与 `accountMap/categoryMap/tagsByTransactionId`；调用 T03 的 `buildTransactionsCsv({ rows, accountMap, categoryMap, tagsByTransactionId })`（不传 `includeBom`，默认无 BOM）；`rowCount = rows.length`。
   - **（v3 修正）`rowCount === 0` 时不写文件**：直接 `throw new Error('本地暂无可导出的流水')`（不要落一个只有表头的空文件——该文件回导时会在默认导入器报 `Time` 解析错误，见方案 §3.5「0 行导出的边界」）。纯函数 `buildTransactionsCsv` 对空 `rows` 仍输出「表头 + `\n`」，不变。
   - 文件名：`const d = now ?? new Date();` 取本地 `getFullYear/getMonth+1/getDate/getHours/getMinutes/getSeconds` 零填充拼 `ezbookkeeping-YYYYMMDD-HHmmss.csv`（不用 UTC）。
   - 调 `await deps.writePublicFile(fileName, content)` 后返回 `{ fileName, uri, rowCount, excludedDraftCount }`。
5. `src/offline/ui/SyncStatusPanel.vue`：
   - 类型/动作管道（保持面板可注入、可单测）：
     - 导出 `export interface ExportCsvResultLike { fileName?: string; uri?: string; rowCount?: number; excludedDraftCount?: number; }`（**v3：新增 `excludedDraftCount`**）。
     - `PanelActions` 增加可选 `exportCsv?: () => Promise<ExportCsvResultLike | unknown> | ExportCsvResultLike | unknown;`；`PanelRuntimeApi` 增加 `exportCsv?: PanelActions['exportCsv']`；`PanelAction` 增加 `{ type: 'exportCsv' }`；`buildActionForButton` 增加 `case 'exportCsv': return { type: 'exportCsv' };`——**必须放在 `default` 之前**（该 `switch` 的 `default` 返回 `{ type: 'probe' }`，放在后面会被吞掉）；`resolveExecutor()` 的 `runtimeApi` 分支映射 `exportCsv: api.exportCsv`。
   - **（v3 新增）必须同步扩展 `defaultPanelActions` 的类型标注**（`SyncStatusPanel.vue:166`）：现为
     `Required<Pick<PanelActions, 'retry' | 'abandon' | 'bindExisting' | 'discardOrphan' | 'quarantineResolve' | 'probe'>> & { syncNow: () => Promise<void> }`，
     要把 `'exportCsv'` 加进 `Pick<...>`（否则 `vue-tsc` 会报对象字面量属性问题）。
   - `defaultPanelActions` 增加 `async exportCsv()`：
     - `const [{ getDbReady }, { exportLocalTransactionsCsv }, { getOfflinePlatform }] = await Promise.all([import('../db/database.ts'), import('../export/exportCsv.ts'), import('../runtime.ts')]);`——写法与现有 `defaultPanelActions.retry/abandon/bindExisting/discardOrphan/quarantineResolve` **完全一致**（它们已在各自方法体内动态 `import('../db/database.ts')` 取 `getDbReady`，见 `SyncStatusPanel.vue:168-201`；**v3 订正**：旧稿说「面板当前没有 `getDbReady` 引用」不准确）。**不要**改成模块级静态 import（会把 `db/database.ts` 拖进面板同步依赖）；不直接 import `capacitor.ts`。
     - `const platform = getOfflinePlatform(); const write = platform.writePublicDocumentText; if (!write) throw new Error('当前环境不支持写入公共文档目录'); return await exportLocalTransactionsCsv({ getDriver: getDbReady, writePublicFile: (n, c) => platform.writePublicDocumentText!(n, c) });`
   - 导出两个纯格式化函数（供模板与 `panels.test.ts` 直接断言，无需模拟 DOM 点击）：
     - `export function buildExportCsvSuccessMessage(result: { fileName: string; rowCount: number; excludedDraftCount?: number }): string` → `已导出 ${fileName}（${rowCount} 笔），请到手机「文件管理 → 文档」查看`；**（v3）当 `excludedDraftCount > 0` 时追加** `（另有 ${excludedDraftCount} 笔本地未确认草稿未导出）`
     - `export function buildExportCsvErrorMessage(err: unknown): string` → `导出失败：${message}`，`message` 取 `err instanceof Error && err.message ? err.message : (typeof err === 'string' && err ? err : '未知错误')`
   - 状态与模板：`const exportingCsv = ref(false); const exportCsvMessage = ref(''); const exportCsvError = ref('');`
     - `.ebk-panel-actions` 中「运行本地库自检」按钮后加第 3 个按钮：`{{ exportingCsv ? '正在导出…' : '导出流水 CSV' }}`，`:disabled="isBusy || exportingCsv"`，`@click="onExportCsvClick"`。
     - `onExportCsvClick`：若 `exportingCsv || isBusy` 直接 return；置 `exportingCsv = true`、清空 `exportCsvMessage/exportCsvError`；`try { const result = await (resolveExecutor().exportCsv ?? defaultPanelActions.exportCsv)(); 校验 result 为对象且含字符串 fileName 与有限数字 rowCount，否则抛错；exportCsvMessage = buildExportCsvSuccessMessage({ fileName, rowCount, excludedDraftCount }) } catch (err) { exportCsvError = buildExportCsvErrorMessage(err) } finally { exportingCsv = false }`。（`rowCount === 0` 由编排层抛 `本地暂无可导出的流水`，走 `catch` 分支显示失败提示，不落空文件。）
     - 按钮下方渲染 `<p v-if="exportCsvMessage" class="ebk-note">{{ exportCsvMessage }}</p>` 与 `<p v-if="exportCsvError" class="ebk-panel-error">{{ exportCsvError }}</p>`。
   - **顺带把本文件中**「分类统计、资产趋势等复杂统计请回网页版查看」的静态说明文案改为「**资产趋势等复杂报表请回网页版查看**」（分类统计现已本地支持）。

#### 测试要求
- 新建 `src/offline/export/__tests__/exportCsv.test.ts`：
  - `createTestDriverWithSchema()` 造 2 个账户、一级/二级分类、2 个标签、type 1/2/3/4 主腿 + type 5 第二腿、软删行、含逗号/换行/引号的 `comment`、非 0 经纬度、转账 `related_account_amount`；注入内存 `writePublicFile` spy 和固定 `now = new Date(2027, 0, 1, 1, 15, 0)`。
  - 断言文件名 `ezbookkeeping-20270101-011500.csv`（本地时间）匹配 `/^ezbookkeeping-\d{8}-\d{6}\.csv$/`；`rowCount` 等于非删且 `type IN (1,2,3,4)` **且 `transaction_id >= 0`** 的行数（不含软删、type 5 与负数草稿）；spy 收到同内容字符串。
  - **（v3 新增）草稿排除**：额外插入 2 行 `transaction_id` 为负数（`-1`、`-2`）的未确认草稿（`type=2`、`deleted=0`），断言它们**不出现在 CSV**、不计入 `rowCount`，且 `excludedDraftCount === 2`。
  - 生成内容断言：首字符不是 `\uFEFF`（无 BOM）；按 `\n` 分行后每行按 `,` split 恰好 14 列；表头逐字；某行金额 `formatMinorAmountForCsv` 精确；二级分类 Category/Sub Category 正确；转账行 Account2 三列有值；`comment` 中逗号/换行替换为空格且不破坏列数；标签按 `tag_index_id` 升序以 `;` 连接；经纬度 6 位小数。
  - 未传 `writePublicFile`（`undefined`）时 `rejects.toThrow('当前环境不支持写入公共文档目录')`。
  - **（v3 修正）0 笔交易**：`rejects.toThrow('本地暂无可导出的流水')` 且 **`writePublicFile` spy 未被调用**（不落空文件）。纯函数层（T03 `csv.test.ts`）仍断言 0 行输出「表头 + `\n`」，两者不冲突。
- 更新 `src/offline/ui/__tests__/panels.test.ts`：
  - **同步更新现有固定文案断言（约第 337 行）**：`'分类统计、资产趋势等复杂统计请回网页版查看'` 改为 `'资产趋势等复杂报表请回网页版查看'`，并断言新按钮「导出流水 CSV」存在（现有 HTML 断言附近补 `expect(html).toContain('导出流水 CSV')`）。
  - 新增用例（沿用现有 SSR + 注入模式，不强行触发真实点击）：`buildActionForButton('exportCsv')` 返回 `{ type: 'exportCsv' }`（**同时断言不是 `{ type: 'probe' }`**，锁死 `case` 必须放在 `default` 之前）；`buildExportCsvSuccessMessage({ fileName: 'ezbookkeeping-20270101-011500.csv', rowCount: 3 })` 等于期望成功文案；**（v3）`buildExportCsvSuccessMessage({ fileName: 'x.csv', rowCount: 3, excludedDraftCount: 2 })` 末尾包含「另有 2 笔本地未确认草稿未导出」**、`excludedDraftCount` 为 0/缺省时不含该后缀；`buildExportCsvErrorMessage(new Error('拒绝访问'))` 为 `导出失败：拒绝访问`、无消息对象回退 `导出失败：未知错误`；向 `SyncStatusPanel` 注入含 `exportCsv` 的 `actions` 与 `runtimeApi` 时 SSR 渲染不抛错（类型通过）。
  - 若面板用 `@vue/test-utils` 或可直接调用 `wrapper.vm` 触发点击，可再加一条点击成功/失败渲染断言；否则上述纯函数 + 静态渲染足够，不破坏现有结构。
- **`ports.test.ts`（v3：必须改）**：把 `fileURLToPath(new URL('../../export', import.meta.url))` 加进架构守卫用例的 `dirs`；并加一条断言确认 `src/offline/export/` 下已存在的源文件确实被纳入扫描（防止 `existsSync` 早退导致空跑），例如 `expect(collectTopLevelSourceFiles(<export dir>).length).toBeGreaterThan(0)`。

#### 本任务验收勾选
- [x] 单测全过：`npx vitest run src/offline/export src/offline/ui src/offline/platform`（实际结果：57 passed（含 export 架构守卫））
- [x] 类型与 lint 通过：`npx vue-tsc --noEmit && npx eslint src/offline/export src/offline/ui/SyncStatusPanel.vue src/offline/platform`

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
   - 统计页饼图/条形图与趋势有数；可选：标签过滤（含任一/全部/排除）与关键词过滤生效；首页分类排行与统计一致、无异常弹窗（外币无本地汇率的已知限制按方案 §7.2 说明，不作为缺陷）。
   - **（v3 必测）统计时区开关**：把「统计设置 → 默认时区类型」切到「**交易时区**」（`useTransactionTimezone=true`）后重看同一日期范围，与切回「设备时区」对比——若账本存在行时区与设备跨日的交易，两次结果**应当不同**（按行自身时区归属），且与网页版同设置一致。这是 R2 修正的核心验收点，旧稿「允许 1 天内边界差异」口径已作废。
   - **（v3 必测）趋势自定义空年月**：趋势分析选「自定义」范围但**不填起止年月**，应返回全部有数据月份（与网页版一致），**不得**显示「没有数据」。
   - 计划交易按本地模板有值或合理为空（无报错）；DST 边界由单测覆盖，真机有 DST 时区模板时可抽查。
   - 面板点「导出流水 CSV」出现成功提示；`adb shell ls -l /sdcard/Documents/`（或按实际 `uri` 核对）确认文件落盘非空；`adb shell head -c 32 /sdcard/Documents/ezbookkeeping-*.csv | xxd` 确认首字节为 `54 69 6d 65 2c`（`Time,`，无 BOM）；抽查表头与金额格式后删除含真实金额的临时副本；可选回导网页版验证可解析（同样不得提交/上传）。
   - **（v3 必测）导出边界**：
     - 导出后立即用 `adb shell ls -l /sdcard/Documents/` 与手机「文件管理 → 文档」各确认一次——插件写外部存储后会自动 `MediaScannerConnection.scanFile`（`FilesystemPlugin.kt:116-120`），文件应能被文件管理器索引到。
     - 「本地只有未确认草稿、无已确认流水」时点导出，应显示失败提示「导出失败：本地暂无可导出的流水」且**不产生空文件**。
     - 有未确认草稿时成功文案应追加「另有 N 笔本地未确认草稿未导出」。
     - 大账本（≥1 万笔）记录一次导出耗时与内存表现；趋势接口同样记录一次耗时（粗窗口内行会拉回 JS 聚合）。
   - Explorer/洞察页在离线模式下不再因 `getAllTransactions` 静默空而异常，`logcat` 无异常。
   - 若手机/用户配置为 Android 13+（目标机 Android 16）导出应成功；Android 12 及以下按方案 §3.6 属于未支持基线（会显示明确失败提示，不作为缺陷）。
5. 回填文档：
   - `README.android.md` 第 102 行：`16 个读 + 5 个写 = 21 个` → `19 个读 + 5 个写 = 24 个`；**第 103 行 `silentReadFallback` 的 `21 个` 必须同步改为 `18 个`**（两个 21 数值易混，逐处核对；`blocked` 95 不变，总数 138 自洽）。
   - `README.android.md` §7.1 表格：「分类统计饼图/条形图、收支趋势、资产趋势」行改为分类统计与收支趋势已本地支持、资产趋势仍回网页版；「计划交易」行改为本地支持。§7.3 第 126 行「`getAllTransactions` 属静默空…CSV/全量导出需在网页版完成」改为已本地支持、导出入口在「本地同步」面板；§7.4 第 138-140 行三条「后续可扩展方向」更新为已完成（资产趋势除外）。
   - `docs/android-offline-deployment.md`：更新相关差异说明与 FAQ（导出 CSV 入口在「本地同步」面板，文件位于手机「文件管理 → 文档」目录；Android 13+ 权限基线及低版本失败提示；默认无 BOM、逗号/换行清洗口径与可回导特性）。
   - **（v3 新增）`docs/android-offline-deployment.md` 增补「与网页版的有意差异」小节**，至少覆盖：① 统计 `useTransactionTimezone=true` 按行自身时区归属（已与上游对齐，但需说明口径）；② 趋势空/缺省年月 = 不限、格式非法降级为空（上游报错）；③ 非法 `tagFilter` 静默跳过（上游 400）；④ `keyword` 本地会 `trim()`（上游不 trim）；⑤ 统计/趋势/全量查询**包含**本地未确认草稿、CSV **排除**草稿并提示笔数；⑥ CSV 0 行不落盘；⑦ 统计 `items` 顺序上游为随机序、本地为确定序（前端不依赖）。
   - 本文件第 5 节总验收表勾选并写证据；提交推送 `android`（**不含任何真实金额截图或导出 CSV 文件**）。

#### 本任务验收勾选
- [x] 全量 `vitest run src/offline`、`vue-tsc`、普通网页版 `vite build` 全过（实际：41 个测试文件通过 2 跳过，625 通过 20 跳过；vue-tsc 与全目录 eslint 通过；dist 0 `CapacitorSQLite`）
- [x] 真机 `-r` 安装验证（vivo V2454A / Android 16 实机覆盖安装、保留正式配置与全量数据；统计页分类饼图与趋势有数、交易列表金额正常、日志 0 FATAL / 0 Uncaught；Explorer 仅桌面路由 `desktop.ts` 存在，移动路由无此页）
- [x] **（v3）真机统计时区开关对比通过**（真机切换「时间范围使用的时区 → 交易时区」后统计/趋势正常渲染、再切回默认「应用时区」已还原；与生产后端 `use_transaction_timezone` 两档对拍一致；趋势 `''` 空年月返回全部月份由 `statisticsQuery.test.ts` 单测验证通过——UI 自定义日期弹窗强制选起止年月，「取消」已还原未改范围）
- [x] 真机 CSV 导出落盘确认（面板点「导出流水 CSV」提示成功 6992 笔；落盘 `/sdcard/Documents/ezbookkeeping-20270101-082254.csv` 共 6993 行（表头+6992 笔）、大小 595,310 字节与后端 `/data/export.csv` 实时导出完全一致；首 6 字节 hex `54 69 6d 65 2c 54` 为 `Time,T` 无 BOM；无未确认草稿笔数为零故未附草稿后缀，排除草稿逻辑单测已覆盖；验证用临时 CSV 已按隐私要求删除）
- [x] README 与部署文档已同步更新（含第 103 行 18 个静默方法/§7.1/§7.3/§7.4/「与网页版的有意差异」小节），随文档提交推送 `android`

---

## 5. 本专项总验收记录表

> 填写人：T07 负责人或用户本人。状态：`[ ]` 未完成，`[x]` 已完成并附证据。

| # | 验收项 | 对应任务 | 通过 | 证据摘要 |
|---|---|---|---|---|
| 1 | 分类统计（`getTransactionStatistics`）本地聚合结果与字段格式（金额分字符串、转账 `relatedAccountType` 映射、ID 精度）、**时间边界两支（`useTransactionTimezone` 假=紧区间 / 真=粗窗口 + 行偏移 `strftime` 逐行过滤）**及共享 `transactionFilter`（0–3 标签类型、`none`、双列约束、子查询 `transaction_id IS NOT NULL`、仅 comment 关键词）经单测验证通过 | T01、T04 | [x] | 单测覆盖 `transactionFilter.test.ts` + `statisticsQuery.test.ts`（T01 12 项通过）；`useTransactionTimezone` 两支时间边界、63 位 ID 与 NULL 防御均已测，commit `cc9a524d` / `496d96d2` |
| 2 | 收支趋势（`getTransactionStatisticsTrends`）按月非空分组、**与设备时区无关的粗窗口 `[W_start − 840min, W_next + 720min]`**、逐行 DST 感知年月归属、**空/缺省年月 = 不限（仅非法格式返回 `[]`）**与升序排列经单测验证通过 | T01、T04 | [x] | `statisticsQuery.test.ts` 覆盖无设备时区依赖粗窗口 `W∓840/720min`、跨时区归属、空/缺省年月不限与非法 `[]`、多月升序，全部通过 |
| 3 | 计划交易（`getScheduledTransactionsInMonth`）五种频率、负数日、每 N 天、`created_unix_time` 最小偏移参考、本地零点特判、now 窗口抬升、**`frequency` 非数字项 → `[]`**、**同秒按 `templateId` 数值升序**规则经纯函数（含 DST）与 DB 单测验证通过 | T02、T04 | [x] | `scheduledQuery.test.ts` 7 项通过（五种频率、负数日、最小偏移 Berlin 跨冬夏、Apia 整日跳过、非数字 frequency、同秒 9<10 数值序），commit `04642b5a` |
| 4 | `getAllTransactions`（秒边界 `endTime*1000+999`、`withPictures`）与 CSV 导出内容格式（表头、金额、父子分类、转账 Account2、`ReplaceDelimiters` 清洗、默认无 BOM、**排除负数 ID 草稿并回传 `excludedDraftCount`**、**0 行不落盘**）经单测验证通过，文件写入抽象不破坏非离线构建 | T03、T04、T06 | [x] | `csv.test.ts` 6 项 + `exportCsv.test.ts` 3 项通过（ReplaceDelimiters、无 BOM、负 ID 草稿排除与计数、0 行不写文件）；网页版 `vite build` 通过，commit `f0852023`/`ff4d264d`/`2a43c3ba` |
| 5 | 首页分类统计不再离线短路为空、面板文案与导出按钮动作管道（`PanelActions.exportCsv`、`defaultPanelActions` 类型已扩展、`case 'exportCsv'` 在 `default` 之前）可测、`panels.test.ts` 断言同步、**架构守卫 `dirs` 已覆盖 `src/offline/export/`**，普通网页版 `vite build` 零原生桥污染 | T05、T06 | [x] | `overviewLocal.test.ts` 与 `panels.test.ts`/`ports.test.ts` 全过（57 项 UI/export/platform 用例），`case exportCsv` 在 default 前、守卫覆盖 `export/`，commit `2a43c3ba`/`d9b90810` |
| 6 | 全量 `vitest run src/offline`、`vue-tsc --noEmit`、脱敏脚本全部通过 | T07 | [x] | `vue-tsc --noEmit` 0 错误、`eslint src/offline ...` 通过（commit `ccd22e95`）、`vitest run src/offline` 625 通过 20 跳过 0 失败 |
| 7 | 真机 `-r` 覆盖安装实测：统计页饼图/趋势正常显示、日志 0 异常、CSV 无 BOM 导出到手机目录并可定位 | T07 | [x] | vivo V2454A（Android 16）实测：12 月饼图总支出与生产 SQL 一致、趋势与交易列表金额对拍一致；交易时区开关切换正常且已还原默认；导出 6992 行/595,310B 与后端导出同字节数、无 BOM，验证文件已清理（Explorer 仅桌面路由无移动端入口） |
