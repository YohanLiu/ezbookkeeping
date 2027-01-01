# Android 离线 App 三项只读能力增强 — 设计方案（v3）

> 日期：2027-01-01 ｜ 目标分支：`android` ｜ 文档性质：纯只读扩展方案（不含代码实现）
> 配套任务拆分：`task/2027-01-android-offline-readonly-extensions-tasks.md`（已与本文 v3 同步）
>
> v3 修订（第二轮评审后，评审报告见 `plans/reviews/2027-01-android-offline-readonly-extensions-reviews.md`）：
> ① **修正趋势粗窗口公式**——上游窗口与设备时区无关（`[W_start − 14h, W_next + 12h]`，`W` 为把月初墙钟当 UTC 的 epoch），旧稿「按设备时区零点 ∓14h/12h」漏了 `+ clientOffset` 项，会有一侧变窄而漏行；
> ② **统计补逐行本地日期时间过滤**——`useTransactionTimezone=false` 用紧区间（与上游等价）、`=true` 用「粗窗口 + 行自身偏移 `strftime` 过滤」，取消旧稿「允许 1 天内边界差异」的口径；
> ③ 趋势空/缺省年月改为**不限**（对齐上游 `GetNumericYearMonthRange`），仅格式非法返回 `[]`；
> ④ 标签子查询补 `transaction_id IS NOT NULL`（`NOT IN` 遇 NULL 会静默丢行）；明确与 `overviewAmounts.ts` 已有标签过滤的有意差异；
> ⑤ CSV 排除负数临时 ID 的未确认本地草稿并回传 `excludedDraftCount`；0 行不写文件；
> ⑥ 修正 4 处事实性表述（`getDbReady` 引用、孤儿 `type=5`、`TransactionAllListRequest`、排程排序次级键与 `scheduled_frequency` 解析失败）；
> ⑦ 红线 2 的架构守卫测试目录补 `src/offline/export/`。
>
> v2 修订（评审后）：① R2 时区参考偏移改用创建年份最小偏移并补本地零点特判；② 抽出共享 `transactionFilter.ts` 按上游实现 0–3 类标签过滤与仅 `comment` 的关键词匹配；③ CSV 改为上游 `ReplaceDelimiters` 口径、默认不加 BOM；④ 明确趋势粗窗口、统计 DST 本地时间、`getAllTransactions` 边界与 `withPictures`；⑤ 明确 Android 13+ 权限基线、`Encoding` 类型差异、`PanelActions.exportCsv` 可测试化与漏改清单。

## 目录

- [1. 背景与目标](#1-背景与目标)
- [2. 范围与非目标](#2-范围与非目标)
- [3. 已核实的源码与接口事实（实施前必读）](#3-已核实的源码与接口事实实施前必读)
- [4. R1 方案：分类统计 + 收支趋势本地计算](#4-r1-方案分类统计--收支趋势本地计算)
- [5. R2 方案：计划交易本月本地推算](#5-r2-方案计划交易本月本地推算)
- [6. R3 方案：全量流水查询与 CSV 导出](#6-r3-方案全量流水查询与-csv-导出)
- [7. UI 联动调整](#7-ui-联动调整)
- [8. 架构与构建约束（红线）](#8-架构与构建约束红线)
- [9. 验收标准与真机验证清单](#9-验收标准与真机验证清单)

---

## 1. 背景与目标

离线 App 已完成 P1 验收（45/45 通过），但按原方案裁剪，以下三项只读能力在手机上尚未适配（`README.android.md` §7 已存档对照）：

1. 统计页的**分类统计（饼图/条形图）**与**收支趋势**目前走 `silentReadFallback`（静默拒绝），显示「没有数据」；首页「分类排行」卡片在 `overview.ts` 中被离线短路为空数组。
2. 计划交易 `getScheduledTransactionsInMonth` 本地固定返回 `[]`（`templateVo.ts` 的 `getScheduledInMonthLocalResult()`），首页/计划页的本月计划日历空白。
3. 全量流水查询 `getAllTransactions` 走静默降级空数组；导出 CSV 需请求后端 `/data/export.csv` 接口并在 WebView 中用 `<a download>` 下载 Blob（安卓 WebView 中不可靠），离线无法导出到手机目录。

本方案在不改后端、不改同步协议、不改 daemon 写回放的前提下，用本地 SQLite 查询与计算补齐这三项**只读能力**。

## 2. 范围与非目标

### 2.1 本次范围内
- `getTransactionStatistics`（分类/账户维度的统计项聚合）本地实现并接入路由；`overview.ts` 的 `loadTransactionCategoryStatistics` 同步放开走本地接口（首页分类排行卡片显示真实数据）。
- `getTransactionStatisticsTrends`（按月的分类/账户趋势聚合）本地实现并接入路由。
- `getScheduledTransactionsInMonth` 按本地 `transaction_template` 表与上游排程算法推算本月未发生时间点。
- `getAllTransactions` 本地全量流水查询（非软删主腿）接入路由；新增 **CSV 导出**能力，写文件到手机公共 **`Documents`（文档）目录**（详见 §6 对落盘目录的取舍说明），在「本地同步」状态面板提供显式入口按钮。

### 2.2 非目标（本期明确不做）
- **资产趋势** `getTransactionStatisticsAssetTrends`：仍保持本地静默降级空态（历史逐日全账户余额重算逻辑较重，本期不扩展），对应桌面卡片离线提示保留。
- 任何写操作扩展（账户/分类/标签/模板编辑、批量操作、历史流水改删放开等）一律维持现状。
- 不改 `sync-daemon`、不改桶结构、不改 10 张镜像表范围、不重启生产容器。
- 不做自研摄像头扫码。

## 3. 已核实的源码与接口事实（实施前必读）

以下事实均已对照仓库源码或调用真实后端只读接口确认，实施时不得凭猜测改口径：

### 3.1 路由与调用链现状
- `src/offline/adapter/routeTable.ts`：白名单 `LOCAL_READ_METHODS`（当前 16 个）与 `LOCAL_WRITE_METHODS`（5 个）。其余方法中 `get*`/`query*` 归为 `silentReadFallback`（`route.ts:170` 返回 `rejectLocal(..., { silent: true })`），其他归为 `blocked`。
- `src/offline/adapter/readRoutes.ts`：
  - 当前导出 `getScheduledTransactionsInMonth` 调用 `templateVo.ts` 的 `getScheduledInMonthLocalResult()`（返回 `[]`）。**`templateVo.ts` 与 `getScheduledInMonthLocalResult` 保持不删不改**（`templateVo.test.ts` 已有断言依赖），在 `readRoutes.ts` 改为调用新模块 `scheduledQuery.ts` 即可。
  - 返回对象必须满足 `Object.keys(routes)` 等于 `LOCAL_READ_METHODS`（`readRoutes.test.ts:326` 有严格断言，且测试会遍历调用全部 handler 检查 `deps.getDriver` 调用次数与 `Object.keys` 一致性）。**新增方法的 handler 必须容忍缺省/空参数传入且不抛错**（见各小节参数默认值设计）。
- `src/offline/adapter/response.ts` `runLocalCall`：local 路由 handler 直接返回业务 `result`（数组就是数组，对象就是对象），由 `runLocalCall` 自动包成 `{ data: { success: true, result } }`。不要自行包 `{ result }`。

### 3.2 63 位 ID 精度红线（刚踩过的坑，commit `528d058f`）
- 生产库 `transaction_id`、`category_id`、`account_id` 均为约 `3.86e18` 的 63 位整数，**远超 JS 安全整数 `2^53`**。原生 Capacitor SQLite 桥会把未 CAST 的整数列作为 JS `Number` 传回造成精度舍入。
- **任何把 ID 列返回给 JS 的 SELECT 都必须写成 `CAST("xxx_id" AS TEXT) AS "xxx_id"`**（纯 SQL 内部子查询/IN 比较不传回 JS 则无需 CAST）。
- 查询参数绑定传精确十进制字符串没问题（SQLite INTEGER 列 affinity 会把字符串精确转整型比较，已实测验证）。

### 3.3 统计接口的真实返回格式与聚合口径
对照后端 `pkg/services/transactions.go` `GetAccountsAndCategoriesTotalInflowAndOutflow`（行 2370 起）及真实生产接口实测返回：
- `TransactionStatisticResponse`：`{ startTime: number, endTime: number, items: TransactionStatisticResponseItem[] }`。
- `items` 元素：`{ categoryId: string, accountId: string, amount: string, relatedAccountId?: string, relatedAccountType?: number }`。
  - **`amount` 是「分（最小货币单位）整数」的十进制字符串**，例如后端实测返回 `'1337700'`、`'108800'`（对应 ¥13,377.00、¥1,088.00）。累加**必须用 BigInt** 相加后 `.toString()`，不可先转 Number 求和。
  - 非转账项 JSON **不含 `relatedAccountId` 和 `relatedAccountType` 字段**（后端 `omitempty`），前端实测样本 keys 仅为 `['categoryId','accountId','amount']`。
  - 聚合 SQL/循环口径：条件为 `uid` 对应本人、`deleted = 0` 且 `type IN (2, 3, 4, 5)`（`2` 收入、`3` 支出、`4` 转账转出主腿、`5` 转账转入第二腿；**不包含 `type=1` 余额调整**）。
  - 分组键（`groupKey`）：
    - 非转账（type 2/3）：`category_id + account_id` 两键聚合，`amount` 累加该行 `amount`。
    - 转账（type 4/5）：按 `(category_id, account_id, related_account_id, type)` 四键聚合（即转账双腿各自按所在账户形成一个独立聚合项）。主腿 DB `type=4` 输出 `relatedAccountId = row.related_account_id`（对方账户 ID 字符串）且 **`relatedAccountType = 2`**（上游 `TransactionRelatedAccountType.TransferTo = 2`）；第二腿 DB `type=5` 输出 `relatedAccountId` 与 **`relatedAccountType = 1`**（`TransferFrom = 1`）。
    - 前端 `statistics.ts` 汇总时会自动跳过 `relatedAccountType === TransferFrom(1)` 的项防止双算，因此本地**如实同时返回 type 4 与 type 5 两类聚合项**就是上游原生行为。
- `startTime` / `endTime` 单位是**秒**。上游 `GetAccountsAndCategoriesTotalInflowAndOutflow`（`pkg/services/transactions.go:2370-2470`）是**两段式**过滤，缺一不可：
  1. **粗窗口取行**（`utils/datetimes.go:197-204` `GetMinUnixTimeWithSameLocalDateTime` / `GetMaxUnixTimeWithSameLocalDateTime`）：
     `startCoarseSec = startTime + clientOffsetMin(startTime) − 840`、`endCoarseSec = endTime + clientOffsetMin(endTime) + 720`（`840` = 最东 UTC+14:00、`720` = 最西 UTC−12:00 的绝对值，`datetimes.go:20-21`），SQL 边界为 `transaction_time >= startCoarseSec*1000 AND transaction_time <= endCoarseSec*1000 + 999`。
  2. **逐行本地日期时间二次过滤**：对每行 `txSec = floor(transaction_time / 1000)`，按 `useTransactionTimezone` 取行 `timezone_utc_offset` 或客户端时区（`new Date(ms)` 本地时间，DST 感知，不可用固定当前偏移）格式化为数值 `YYYYMMDDhhmmss`，落在 `[startLocal, endLocal]`（同样由 `startTime`/`endTime` 按客户端时区格式化而来）之外则丢弃。
  - **本地实现按 `useTransactionTimezone` 分两支**（不再采用旧稿「统一紧区间 + 允许 1 天内边界差异」的口径）：
    - `useTransactionTimezone` 为 **假**（默认）：客户端时区固定为设备时区，`localDateTime` 对 `txSec` 单调不减，因此逐行条件**等价于**紧区间 `transaction_time >= startTime*1000 AND transaction_time < (endTime+1)*1000`（要求 `startTime`/`endTime` 为整数秒；统计页/首页日期范围由 `getDateRangeByDateType` 产生整日边界，天然满足）。**直接用紧区间即可，无需粗窗口与逐行过滤。**
    - `useTransactionTimezone` 为 **真**：必须「粗窗口 + 逐行按行自身偏移过滤」。粗窗口按上面公式计算；逐行过滤可直接在 SQL 里做（与 `transactionQuery.ts:357-360` 的 `queryTransactionsByMonth` 同类写法）：
      `AND CAST(strftime('%Y%m%d%H%M%S', t."transaction_time" / 1000 + COALESCE(t."timezone_utc_offset", 0) * 60, 'unixepoch') AS INTEGER) BETWEEN :startLocalNum AND :endLocalNum`
      （`startLocalNum` / `endLocalNum` 为 `startTime`/`endTime` 在**设备时区**下的 `YYYYMMDDhhmmss` 数值，与上游 `startLocalDateTime`/`endLocalDateTime` 同义）。
  - `startTime` / `endTime` 为 0 或空则不加对应边界（上游同样跳过，`transactions.go:2385-2398`）；两者都为 0 时退化为全量聚合。
  - **标签子查询的 `window` 必须与主查询同源**：上游 `appendFilterTagIdsConditionToQuery(sess, uid, maxTransactionTime, minTransactionTime, ...)` 传的就是上面的**粗窗口**毫秒值（`transactions.go:2429`）。`useTransactionTimezone=false` 时主查询用紧区间，则子查询也用紧区间（两者都只作粗筛，语义自洽）；`=true` 时子查询用粗窗口。
- 筛选参数（`tagFilter`、`keyword`、`matchMode`）：
  - **不要复用 `transactionQuery.ts` 的 `buildBaseWhere` 做统计筛选**：它只解析 `1:`（HasAll）、只查 `transaction_id` 且不带时间窗口，keyword 还匹配 `transaction_notes`，均与上游不一致（详见配套任务卡 T01）。
  - 新增共享纯模块 `src/offline/repo/transactionFilter.ts`（T01 创建并由 T01/T04 使用，只读导入不跨任务改文件），按 Go `appendFilterTagIdsConditionToQuery`（`pkg/services/transactions.go:3227-3283`）实现：
    - `tagFilter === 'none'`：排除 `transaction_id` 或 `related_id` 命中「非删 `transaction_tag_index`（按当前查询 transaction_time 窗口限定）」的交易，即 Go 的 `NotIn("transaction_id", sub).NotIn("related_id", sub)`（`related_id` 默认 0，不在子查询集合中，`NOT IN` 成立）。
    - 否则按 `;` 拆项、每项 `type:tagIds`，`type` 支持 `0` HasAny、`1` HasAll、`2` NotHasAny、`3` NotHasAll（`src/core/transaction.ts:69-72`、`models/transaction.ts:518`）。子查询 `SELECT transaction_id FROM transaction_tag_index WHERE deleted=0 AND transaction_id IS NOT NULL AND transaction_time BETWEEN 窗口 AND tag_id IN (...)`；HasAll/NotHasAll 追加 `GROUP BY transaction_id HAVING COUNT(DISTINCT tag_id) >= ?`（标签数）。正向类型（0/1）条件为 `(t.transaction_id IN sub OR COALESCE(t.related_id, 0) IN sub)`，负向类型（2/3）为 `(t.transaction_id NOT IN sub AND COALESCE(t.related_id, 0) NOT IN sub)`；非法项/空 tagIds `console.debug` 跳过。
    - **子查询必须带 `AND "transaction_id" IS NOT NULL`**：本地镜像 `transaction_tag_index.transaction_id` 是可空列（`src/offline/db/columns.ts:266` `idFk('transaction_id', false)`）。一旦存在 NULL，`t."transaction_id" NOT IN (sub)` 求值为 NULL → 该行被静默排除，负向类型（2/3）与 `none` 会少算。`t."related_id"` 侧统一用 `COALESCE(t."related_id", 0)` 防御。
    - **与 `src/offline/repo/overviewAmounts.ts` 已有 `buildTagFilterCondition` 的关系（有意重复，需写入文档）**：该文件已有一套 0–3 类型 + `transaction_id`/`related_id` 双约束的实现，但有两处**有意**偏离上游——① 子查询**不带** `transaction_time` 窗口（注释说明为兼容 legacy 零时间戳 tag index 行）；② `none` 视为**不过滤**（对齐 `getTransactionAmounts` 的 `noTags=false`）。统计接口需要 `none` → `NOT IN`（上游 `noTags=true`）且需要时间窗口，因此**不能直接复用**。本期不改 `overviewAmounts.ts`（跨任务文件归属），两套实现并存；后续如需收敛，另立任务把窗口与 `noTags` 提成参数后合并。**两套实现各自加回归测试锁住语义。**
    - **非法 `tagFilter` 的行为差异（需写入文档）**：上游 `ParseTransactionTagFilter`（`pkg/models/transaction.go:585-625`）对格式错误（项不是两段、`type` 不在 0–3、tagId 非整数）**返回 400 错误**；本地为保证路由空参数遍历安全与页面不崩，改为 `console.debug` 静默跳过。后果：非法过滤串在网页版报错、在离线版展示「未过滤」的结果。`''` 与 `'none'` 之外的非法串建议后续改为抛错（空参数遍历传 `{}`/`undefined` 仍安全），本期先按静默跳过实现并记录差异。
    - `keyword`：只匹配 `t."comment"`（**不含 `transaction_notes`**，与 Go 统计/列表的 `buildTransactionQueryCondition` 一致）；`matchMode === 1`（IgnoreCase，`pkg/core/match_mode.go:11`、`src/core/text.ts:14`）用 `LOWER(t."comment") LIKE LOWER(?)`，否则 `t."comment" LIKE ?`；模式为 `'%' + keyword + '%'`（不转义 `%`/`_`，与上游 `"%%"+keyword+"%%"` 一致）；空串跳过。**注意上游不 trim**（`transactions.go:3213-3222` 直接拼原串），本地为避免「只输空格」误命中统一 `trim()` 后再拼模式，属**有意差异**：带首尾空格的关键词在两端结果会略有不同，验收不覆盖该场景。
- `getTransactionStatisticsTrends`：
  - 入参 `{ startYearMonth: 'YYYY-MM', endYearMonth: 'YYYY-MM', tagFilter, keyword, matchMode, useTransactionTimezone }`。
  - 返回 `Array<{ year: number, month: number, items: TransactionStatisticResponseItem[] }>`（`month` 为 1～12）。上游遍历聚合 map 输出，实测只有**存在数据的月份**且按年月升序返回（如 `[(2026, 11), (2026, 12)]`；`api/transactions.go:721-748` 用 `sort.Sort` 升序）。
  - **取值窗口（v3 修正，勿按旧稿实现）**：上游 `GetTransactionTimeRangeByYearMonth`（`pkg/utils/datetimes.go:534-549`）把「`YYYY-MM-01 00:00:00` 这个墙钟时间」**当成 UTC** 得到 `W`，分别用 `FixedZone(+840)` / `FixedZone(-720)` 解析（`datetimes.go:277-286`），因此窗口是
    `minTransactionTime = (W_start − 840×60) × 1000`、`maxTransactionTime = (W_next + 720×60) × 1000 − 1`，
    **与设备时区完全无关**。本地实现必须严格照抄：
    ```ts
    const startMs = (Date.UTC(startYear, startMonth - 1, 1) / 1000 - 840 * 60) * 1000;
    const endMs   = (Date.UTC(endYear, endMonth, 1)       / 1000 + 720 * 60) * 1000 - 1;
    ```
    **不要**用「设备本地零点 ∓14h/12h」——那样会少一个 `+ clientOffsetMinutes` 项：设备时区为正偏移（如 +08:00）时上界会窄 8h、为负偏移时下界会窄，导致「按行自身时区仍归属区间内」的跨时区行被漏掉（例：设备 +08、行 `timezone_utc_offset = −600`、UTC = `W_next + 5h`，行本地仍是上月 → 上游算进来、本地漏掉）。
    - 只给 `startYearMonth` 时只用 `startMs` 下界；只给 `endYearMonth` 时只用 `endMs` 上界；两者都不给则不加窗口（全量）。
    - 标签子查询 `window` 传同一对 `minTimeMs`/`maxTimeMs`（上游 `transactions.go:2591` 传的就是这两个粗窗口值）。
  - **月份归属（逐行，v3 明确两支写法，勿混用）**：粗窗口只负责圈行，真正归属必须逐行算：
    - `useTransactionTimezone === true`：`new Date(txMs + rowOffsetMinutes * 60000)` 取 **`getUTCFullYear()` / `getUTCMonth() + 1`**（行自身 `timezone_utc_offset`，确定性）；
    - `useTransactionTimezone === false`：`new Date(txMs)` 取**本地** `getFullYear()` / `getMonth() + 1`（设备时区，DST 感知；**不能**对全部行用固定 `-(new Date().getTimezoneOffset())`，否则历史月份边界差 1 小时）。
    - 归属年月 `ym = year * 100 + month` 落在 `[startYM, endYM]` 闭区间才保留（`startYM`/`endYM` 为 0 表示该侧不限）。
  - **聚合方式**：趋势必须逐行算年月（设备时区分组无法在 SQL 里可靠完成），因此**把粗窗口内的行拉回 JS 聚合**。只 SELECT 必需列 `type, category_id, account_id, related_account_id, transaction_time, timezone_utc_offset, amount`（ID 与 `amount` 一律 `CAST(... AS TEXT)`），用 BigInt 累加、按 `ym` + 分组键（转账含 `related_account_id` 与 `type`）归组。上游按 1000/页循环拉取（`pageCountForLoadTransactionAmounts`），本地单次查询即可，但需在验收里记录大账本（≥1 万笔）的耗时。
  - `startYearMonth` / `endYearMonth`（v3 修正）：格式接受 `/^\d{4}-(0?[1-9]|1[0-2])$/`（与 Go `ParseNumericYearMonth` 接受 `2023-4` 一致）。**空串/缺省 = 不限**（对齐上游 `GetNumericYearMonthRange`，`models/transaction.go:739-760`：空串直接跳过解析、留 0）；**格式非法 → 返回 `[]` 不抛错**（上游是报错，本地降级为空以保证路由空参数遍历安全）。
    - 旧稿「缺失或非法直接返回 `[]`，前端趋势页恒传年月」的前提**不成立**：`src/stores/statistics.ts` 中 `trendChartStartYearMonth`/`trendChartEndYearMonth` 初值就是 `''`（:201-202），且 `trendChartDateType === DateRange.Custom` 且未选年月时**显式置 `''`**（:1558-1567），`loadTrendAnalysis`（:2026-2030）原样透传。若按旧稿实现，用户选「自定义」趋势范围但不填年月时，网页版返回全部有数据月份、离线版返回 `[]` 显示「没有数据」。

### 3.4 计划交易上游 Go 算法事实
源码位置：`pkg/api/transaction_templates.go` `ScheduledTransactionMonthListHandler` 与 `pkg/models/transaction_template.go`（`GetScheduledTimes`、`IsScheduledOnDate`、`GetScheduledStatus`）及 `pkg/utils/datetimes.go` `GetScheduledTransactionFinalTime`、`GetMinimumTimezoneOffsetMinutes`、`GetDateFirstTimeInTimezone`：
- 返回类型：`ScheduledTransactionOccurrenceResponse[]`，元素 **`{ templateId: string, scheduledTime: number }`**，其中 **`scheduledTime` 单位是秒（Unix 秒）**，不是毫秒（组件用 `parseDateTimeFromUnixTime` 消费）。
- 后端筛选模板条件：属于当前用户、`deleted=0`、`template_type = 2`（`TRANSACTION_TEMPLATE_TYPE_SCHEDULE = 2`）、`GetScheduledStatus(now) === ACTIVE(1)`。`GetScheduledStatus` 逻辑：`scheduled_frequency_type === 0` → DISABLED；`scheduled_end_time != null && scheduled_end_time < now` → EXPIRED；其余为 ACTIVE。因此 SQL 查询条件可用：
  `deleted = 0 AND template_type = 2 AND COALESCE(scheduled_frequency_type, 0) != 0 AND (scheduled_end_time IS NULL OR scheduled_end_time >= ?)`（参数传 `nowSec`）。此外逐模板计算需要 `created_unix_time`（见下），SQL 必须一并查询。
  - **`scheduled_frequency_type` 在本地镜像是可空列**（`src/offline/db/columns.ts:239` `intCol('scheduled_frequency_type', false)`），裸写 `"scheduled_frequency_type" != 0` 对 NULL 求值为 NULL → 整行被排除。语义上与 Go（NULL 扫描成 0 → DISABLED）一致，但用 `COALESCE(..., 0) != 0` 让意图显式、也避免以后改口径时踩坑。
- `GetScheduledTimes` 的前置短路（`pkg/models/transaction_template.go:245-256`）：`template_type != 2`、或 `scheduled_frequency_type == 0`、或 **`scheduled_frequency` 为空串** → 返回空；随后 `utils.StringArrayToInt64Array(strings.Split(scheduled_frequency, ","))` **解析失败（任一项非整数）同样返回空**。本地实现必须覆盖这条：`frequency` 含非数字项 → `[]`（不能只判空串）。
- **`scheduled_at` 与参考偏移口径（关键，易踩坑）**：
  - 模板写入时（`pkg/api/transaction_templates.go:374`、`pkg/utils/datetimes.go:403-408`）`scheduled_at = (1440 - minOffset) % 1440`，其中 `minOffset = GetMinimumTimezoneOffsetMinutes(createdUnixTime, location)` 是**创建时间所在 UTC 年在模板时区内的最小偏移分钟数**（有 DST 的 IANA 时区取最靠西/标准时偏移，如 Europe/Berlin=+60、America/New_York=-300；固定偏移时即该偏移；`createdUnixTime` 为 0 的历史模板也按固定偏移）。因此 `scheduled_at` 不是“本地一天中的分钟数”，而是“把模板本地 00:00 对齐到 UTC 日的分钟偏移”。
  - 模板时区 `location`：`scheduled_timezone_name` 非空且能被 `time.LoadLocation` 解析时用 IANA 时区，否则用 `FixedZone(scheduled_timezone_utc_offset)`（`pkg/models/transaction_template.go:270-278`）。
  - `GetScheduledTransactionFinalTime(dayUtcMidnightSec, scheduledAt, createdUnixTime, location)` 的参考时区固定为 `FixedZone(minOffset)`，**不是** `scheduled_timezone_utc_offset`。用存储偏移代替最小偏移会让 DST 时区模板整体错 1 小时（例：Berlin 夏令时创建模板，存储偏移 +120、`scheduled_at=1380`，存储偏移算出 01:00，最小偏移 +60 才得 00:00）。
- 当月时间窗口（后端以客户端时区 `clientTimezone` 求当月零点）：`monthStart = 当月1日0点秒`、`monthEnd = 次月1日0点秒`；若 `nowSec > monthStart`，**起点抬升为 `startUnixTime = nowSec`**（即只列出当月剩余未来时间，已经过去的计划时间不再列出；历史月份查询结果可能为空，属上游原生行为）。本地实现用设备本地时区（`new Date(nowSec*1000)` 的本地年月与本地零点换算，DST 感知；对可注入偏移的纯函数直接用传入参数 `localOffsetMinutes`）。
- `GetScheduledTimes(startTime, endTime)` 单次窗口过滤细节：
  - 若 `scheduled_start_time != null && scheduled_start_time > startTime`，令 `startTime = scheduled_start_time`。
  - 若 `scheduled_end_time != null && scheduled_end_time < endTime - 1`，令 `endTime = scheduled_end_time + 1`。
  - 若 `startTime >= endTime` 返回空。
- 逐日扫描算法（可直接用 `Date.UTC(y, m, d)` 实现日步进避免本地夏令时步长误差）：
  - 起点日：取 `startTime` 对应的 UTC 日期 `y/m/d`，`day0 = Date.UTC(y, m-1, d - 2)`（比窗口起点往前多扫 2 个 UTC 日，覆盖大时区偏移跨界，与上游 `AddDate(0,0,-2)` 一致）。
  - 循环条件：`dayUtcMidnightSec < endTime`，每次加 86400 秒（UTC 日），对每个候选日计算 `finalTimeSec`（见下）：
    1. 计算预期本地日期时间：`refOffsetMinutes = getMinimumTimezoneOffsetMinutes(createdUnixTime, location)`；`expected = new Date((dayUtcMidnightSec + scheduledAt * 60 + refOffsetMinutes * 60) * 1000)`，取其 UTC 的 `(Y, M, D, H, Min)`。默认模板下该时刻恰好是模板本地 `00:00:00`（H=0, Min=0）。
    2. **本地零点特判**（对齐 Go `pkg/utils/datetimes.go:417-425`）：当 `H === 0 && Min === 0`（默认模板恒成立）时，令 `firstSec = getDateFirstTimeInTimezone(Y, M, D, location)`（该本地日期在模板时区的首个合法时刻：通常为 00:00；DST 跳过午夜的时区为当日 01:00 或按规则不存在）。用模板时区把 `firstSec` 格式化回本地日期，若其 `(Y,M,D)` 与预期 `(Y,M,D)` 不一致（该本地日期因 DST/日期线变更不存在）则**跳过该日**；否则 `finalUnixSec = firstSec`。
    3. 非零点常规分支（仅历史/特殊 `scheduled_at` 数据）：把本地 `(Y, M, D, H, Min, 0)` 按模板时区转回 UTC 秒——IANA 时区用 `Intl.DateTimeFormat` 两次反推偏移（先按 UTC 猜 `guess = Date.UTC(Y,M-1,D,H,Min,0)`，取模板时区在该时刻的偏移量修正 `finalUtcMs = guess - offsetMs`，再迭代一次稳定 DST）；`scheduled_timezone_name` 为空或非法则回退固定偏移 `finalUnixSec = Date.UTC(Y,M-1,D,H,Min,0)/1000 - scheduled_timezone_utc_offset*60`。
    4. 过滤 `finalUnixSec` 不在 `[startTime, endTime)` 内则跳过。
    5. 判定 `IsScheduledOnDate`：`(ty, tm, td, weekday)` 统一从 `finalUnixSec` 在模板时区的本地日期取（IANA 时区用 `Intl.DateTimeFormat` 的 `year/month/day/weekday` parts 映射 `Sun..Sat → 0..6`；固定偏移用 `new Date((finalUnixSec + offsetMinutes*60)*1000)` 的 `getUTC*` 取值），**不要**用存储偏移近似：
       - `frequency_type = 1`（每周）：`scheduled_frequency` 按 `,` 拆成整数数组，包含 `weekday`（`0=Sunday`…`6=Saturday`，对应 Go `time.Weekday()`）即中。
       - `frequency_type = 2`（每月）：遍历数组每个整数 `v`：`v < 0` 时换算为 `maxDayOfMonth(ty, tm) + v + 1`；`v === td` 即中。
       - `frequency_type = 3`（每天）：恒 true。
       - `frequency_type = 4`（每年）：数组中有 `v === tm * 100 + td` 即中（如 `1205` = 12 月 5 日）。
       - `frequency_type = 5`（每 N 天）：要求 `scheduled_start_time` 非空、`frequencyValues.length === 1` 且 `n = frequencyValues[0] > 0`。把 `scheduled_start_time` 转换到同一模板时区的本地日期 `(sy, sm, sd)`，`daysDiff = Math.round((Date.UTC(ty, tm-1, td) - Date.UTC(sy, sm-1, sd)) / 86400000)`，满足 `daysDiff >= 0 && daysDiff % n === 0` 即中。
    6. 命中则收集，去重后排序输出 `{ templateId: String(template_id), scheduledTime }`。**排序必须复刻上游 `ScheduledTransactionOccurrenceResponseSlice.Less`（`pkg/models/transaction_template.go:477-483`）**：先按 `scheduledTime` 升序；`scheduledTime` 相同时按 **`templateId` 数值升序**（`templateId` 是 int64，必须按数值比较，**不能**按字符串比较，否则 `'10' < '9'` 会排错）。
- 需要的纯辅助函数（都放 `scheduledQuery.ts` 内并导出供单测）：
  - `getZoneOffsetMinutesAt(unixMs, location)`：固定偏移直接返回；IANA 优先 `Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'longOffset' })` 解析 `GMT+HH:MM`，环境不支持时用 parts 反推。
  - `getMinimumTimezoneOffsetMinutes(createdUnixTime, location)`：固定偏移时直接返回该偏移；IANA 对 `createdUnixTime` 所在 UTC 年的 1/1～次年 1/1 按半月采样（或按月取 12 个点，并覆盖 1 月和 7 月）取最小偏移；结果可按 `(zone, year)` 记忆化。
  - `getDateFirstTimeInTimezone(Y, M, D, location)`：对本地目标日 `00:00` 用偏移反推候选 UTC 秒，再向前后校验格式化后的本地日期仍为 `(Y,M,D)`；不满足时向前取该日实际首个合法时刻；无论如何都无法落在该日则返回 null。
  - 验收测试必须含一个 DST IANA 时区（如 Europe/Berlin 在夏令时月份创建、跨 10 月切换）与一个“本地零点不存在”的时区（如 America/Santiago 春季切换日）用例。

### 3.5 CSV 导出上游格式事实
对照 `pkg/converters/default/default_transaction_data_plain_text_converter.go` 与 `data_table_transaction_data_exporter.go` 及真实 `/data/export.csv` 实测：
- 14 列表头逐字固定：
  `Time,Timezone,Type,Category,Sub Category,Account,Account Currency,Amount,Account2,Account2 Currency,Account2 Amount,Geographic Location,Tags,Description`
- 换行 `\n`（LF）；列分隔符 `,`；上游无 BOM，本地方案**默认同样不加 BOM**。原因：ezbookkeeping 默认 CSV 导入器（`createNewDefaultPlainTextDataTable`）按 `\n` 分行、按 `,` 直接切分、不剥 BOM，首列带 `\uFEFFTime` 会导致回导失败（仅 custom DSV 导入器用 `unicode.BOMOverride`）。纯函数保留 `includeBom?: boolean` 参数且**默认 `false`**；手机 WPS/Excel 若出现中文乱码，可在导入向导中按 UTF-8 打开，不把 BOM 作为默认。
- 导出范围：上游遍历查询出的交易，跳过「能找到对应 `type=4` 主腿的 `type=5` 第二腿」，再对每笔输出一行。本地统一导出 **`deleted = 0 AND type IN (1, 2, 3, 4)`**（type 1 余额调整 `Type` 列输出 `Balance Modification`，2=`Income`，3=`Expense`，4=`Transfer`），按 `ORDER BY transaction_time DESC, transaction_id DESC` 稳定排序（与 App 列表一致；上游只按 `transaction_time desc`，平序不确定，本地补 `transaction_id DESC` 是有意稳定化）。
  - 说明（v3 订正）：默认导出路径 `GetAllSpecifiedTransactions(..., noDuplicated=true)` 在**无 `accountIds` 过滤**时上游本身就只取 `type IN (1,2,3,4)`（`pkg/services/transactions.go:3117-3122`），导出器里「跳过有主腿的 `type=5`」分支在默认路径**不会触发**。因此本地 `type IN (1,2,3,4)` 与上游默认导出**完全一致**，不存在「漏导出孤儿 `type=5`」的差异（旧稿把它列为已知差异，属误判）。
  - **排除未确认的本地草稿（v3 新增）**：离线新建的交易会以**负数临时 ID** 写入 `transaction` 镜像表（`src/offline/outbox/ids.ts` `nextNegativeId`），这些行在确认入账后会被替换成服务端 ID。上游导出不可能包含它们，导出到 CSV 会产生「网页版不存在、且 ID 稍后会变」的幻影行（同一笔交易后续确认后再次导出还会重复）。因此导出 SQL 追加 **`AND t."transaction_id" >= 0`**，并在返回结果里回传 `excludedDraftCount`（被排除的草稿笔数），面板在 `excludedDraftCount > 0` 时追加提示「另有 N 笔本地未确认草稿未导出」。
- 各列取值规则：
  - `Time`：按该行 `timezone_utc_offset`（分钟）计算当地日期时间 `YYYY-MM-DD HH:MM:SS`。
  - `Timezone`：偏移格式 `+08:00` / `-05:00`（整数分钟转 `±HH:MM`）。
  - `Type`：上表英文标签。
  - `Category`：查 `category_id` 对应分类 `cat`；若 `cat.parent_category_id` 为 `0`（一级分类）则取 `cat.name`，否则取其父分类 `parent.name`；找不到则为空串。
  - `Sub Category`：始终取 `cat.name`（与上游 `getExportedTransactionSubCategoryName` 一致——因此一级分类时 Category 与 Sub Category 相同）。
  - `Account` / `Account Currency` / `Amount`：取该主腿行 `account_id` 对应账户的 `name` 和 `currency`，`Amount` 为该行 `amount` 原值（分）转两位小数字符串（如分 `1805` → `'18.05'`，分 `5` → `'0.05'`，用 BigInt 取绝对值后整除余数拼字符串并由符号决定前缀，禁止浮点除法精度误差）。ezbookkeeping 的 `transaction.amount` 按类型存正数幅值（`type=3/4` 的负数语义由类型推导，见 `balance.ts`），**不要按类型补负号**；若历史数据本身为负则原样保留负号（与 Go `FormatAmount(transaction.Amount)` 一致）。
  - `Account2` / `Account2 Currency` / `Account2 Amount`：**仅当 `type = 4`（转账转出主腿）**时输出 `related_account_id` 对应账户名、币种和 `related_account_amount` 格式化的值；非转账行三列均空串。
  - `Geographic Location`：若 `geo_longitude != 0` 或 `geo_latitude != 0`，输出 `longitude latitude`（两者固定 6 位小数，中间**一个空格**，如 `'120.123456 30.123456'`）；否则空串。
  - `Tags`：按 `transaction_tag_index`（`deleted=0`，按 `tag_index_id` 升序）关联 `transaction_tag`（`deleted=0`）名称，用 `;` 拼接（标签名内的 `;` 先替换为空格，与上游一致）。
  - `Description`：该行 `comment` 原文（再经下方统一清洗）。
- 字段清洗（对齐上游 `ReplaceDelimiters`，**不采用 RFC4180 引号包裹**）：所有文本列（Type/Category/Sub Category/Account/Account2/标签名/Description 等）依次把 `\r\n`、`\r`、`\n`、`,` 替换为单个空格（`;` 仅在标签名内替换，列分隔符是 `,` 不替换 `;`），字段内的 `"` 原样保留不作为引号。理由：上游导出即如此（`data_table_transaction_data_exporter.go:46,72`、`default_transaction_plain_text_data_table.go:118-125`），且 ezbookkeeping 默认导入器不解析引号与字段内换行，保持清洗规则才能保证导出文件可无歧义按行/逗号解析并可回导网页版。
- 与上游的有意/已知差异（写入文档）：① 本地排序补了 `transaction_id DESC` 次级键；② `includeBom` 开关默认关闭；③ 本地额外排除负数临时 ID 的未确认草稿并回传 `excludedDraftCount`（见上）。**不存在**「漏导出孤儿 `type=5` 第二腿」的差异（v3 订正，见上）。
- **0 行导出的边界（v3 新增）**：纯函数 `buildTransactionsCsv` 在 `rows` 为空时仍输出「表头 + `\n`」（保持上游文本形态，单测照此断言）；但**编排层 `exportCsv.ts` 在 `rowCount === 0` 时不写文件**，直接抛 `Error('本地暂无可导出的流水')` 由面板显示。原因：默认导入器 `createNewDefaultPlainTextDataTable`（`default_transaction_plain_text_data_table.go:169-185`）会把 `"header\n"` 拆成 `["header", ""]`，`DataRowCount() = 1` 通过 `TransactionRowCount() < 1` 校验（`converter/data_table_transaction_data_importer.go:34`），随后迭代到那个空行并在 `Time` 解析处报导入错误——上游导出至少 1 行，碰不到该边界，写一个不可回导的空文件没有价值。

### 3.6 落盘目录取舍与 Android 权限基线（为什么写到 `Documents` 而不是 `Download` 根目录）
- 手机为 Android 16（Android 11+ 分区存储），Capacitor `Filesystem` 对公共 `Download` 根目录直接 `writeFile` 会受到 Scoped Storage 限制（需 MediaStore 专用写入，插件未直接暴露该简化 API）。
- Capacitor `Filesystem.writeFile` 写入 **`Directory.Documents`** 对应公共 `Documents`（文档）目录（`/storage/emulated/0/Documents`），手机自带「文件管理 → 文档」即可看到。Android 11+ 只能访问**本 App 创建的文件**（`@capacitor/filesystem` README 第 123 行），导出新建文件可用，但删除/覆盖他方创建文件不可行。
- **权限基线（以插件 v7.1.9 实际代码为准，`FilesystemPlugin.kt:404-411`）**：
  - Android 13+（API 33+）：不检查运行时存储权限，写入 `Documents` 无需授权——目标机 Android 16 属于这一档，正常可用。
  - Android 11–12（API 30–32）：写 `Documents` 根目录（`parentFolder == null`）时插件会检查并申请 `READ_EXTERNAL_STORAGE`；Android 10 及以下需要 `READ/WRITE_EXTERNAL_STORAGE`（可通过 `android:requestLegacyExternalStorage` 兼容 Android 10）。当前 `AndroidManifest.xml` 只声明了 `INTERNET`，`minSdk=23`，**Android 12 及以下会因权限未声明而失败**。
  - 本期范围决定：**支持基线定为 Android 13+**（真机 Android 16 验收）；Android 12 及以下不补权限声明/运行时申请，写入失败时面板显示明确错误（提示「当前系统版本暂不支持导出到公共文档目录」）。若后续需兼容旧机型，另立任务补清单权限与运行时申请，不在本期改动清单内。
- 因此本期导出文件命名 `ezbookkeeping-YYYYMMDD-HHmmss.csv` 写入 `Documents`，面板直接提示「已导出到手机 文件管理→文档 目录：文件名（共 N 笔）」。真机验收时用 `adb shell ls -l /sdcard/Documents/` 核对落盘（若插件实际映射路径不同，以 `Filesystem.getUri` 返回的 URI 为准在真机核实并把准确路径写进文档）。
- `src/offline/platform/memory.ts` **不实现** `writePublicDocumentText`（可选方法保持缺省），避免在离线浏览器/本地调试环境误报「导出成功（memory://…）」；单测直接注入内存 `writePublicFile` spy，无需依赖 memory 平台实现。

## 4. R1 方案：分类统计 + 收支趋势本地计算

### 4.1 新增模块 `src/offline/repo/statisticsQuery.ts` 与共享筛选 `src/offline/repo/transactionFilter.ts`
`statisticsQuery.ts` 导出纯查询函数：
```ts
export interface LocalStatisticsFilterInput {
    tagFilter?: string;
    keyword?: string;
    matchMode?: number;
    useTransactionTimezone?: boolean;
}

export async function queryTransactionStatisticsLocal(
    driver: SqliteDriver,
    req?: { startTime?: number; endTime?: number } & LocalStatisticsFilterInput
): Promise<TransactionStatisticResponse>;

export async function queryTransactionStatisticsTrendsLocal(
    driver: SqliteDriver,
    req?: { startYearMonth?: string; endYearMonth?: string } & LocalStatisticsFilterInput
): Promise<TransactionStatisticTrendsResponseItem[]>;
```

`transactionFilter.ts`（T01 新建、T01/T04 只读复用，不依赖数据库驱动）导出与 §3.3 口径一致的纯条件构造器：
```ts
export interface TransactionFilterWindow { minTimeMs?: number; maxTimeMs?: number; }

// 返回 SQL 片段（不含前导 AND/WINDOW）+ 绑定参数；alias 用调用方传入（统计用 't'）
export function buildTagFilterCondition(tagFilter: string | undefined, window: TransactionFilterWindow, alias?: string): { sql: string | null; params: SqlValue[] };
export function buildKeywordCondition(keyword: string | undefined, matchMode: number | undefined, alias?: string): { sql: string | null; params: SqlValue[] };
export function combineFilterConditions(...conds: Array<{ sql: string | null; params: SqlValue[] }>): { sql: string; params: SqlValue[] };
```
- tagFilter 解析与 SQL 形状严格按 §3.3：支持 `none` 与 0/1/2/3 四种类型，子查询带 `transaction_time` 窗口、带 **`AND "transaction_id" IS NOT NULL`**（防 `NOT IN` 遇 NULL 静默丢行）并同时约束 `transaction_id`/`related_id`（`related_id` 侧用 `COALESCE(..., 0)`）；keyword 仅匹配 `comment` 并按 `matchMode` 选择 `LOWER(...) LIKE LOWER(...)` 或 `LIKE`。非法项 `console.debug` 跳过、不抛错（与上游 400 的差异见 §3.3）。
- `statisticsQuery.ts` 不再从 `transactionQuery.ts` 复制/导出 `buildBaseWhere`（其 tagFilter/keyword 语义不完整，见 §3.3）。
- `statisticsQuery.ts` 内部实现并**导出**下列纯函数（供单测直接覆盖，不依赖数据库与进程时区；口径与 `src/offline/repo/overviewAmounts.ts` 的 `makeRangeWindow` / `localDateTimeParts` / `rowLocalDateTime` 一致，属**有意重复**——`overviewAmounts.ts` 归既有任务所有、本期不改，收敛另立任务）：
  ```ts
  /** 设备本地 UTC 偏移（分钟，东正西负），DST 感知 */
  export function clientOffsetMinutesAt(epochMs: number): number; // -new Date(epochMs).getTimezoneOffset()
  /** 数值 YYYYMMDDhhmmss 与 YYYY-MM-DD，按固定 offsetMinutes 平移 unixSec */
  export function localDateTimeParts(unixSec: number, offsetMinutes: number): { numeric: number; date: string };
  /** 上游粗窗口（datetimes.go:197-204）：startTime/endTime 为秒 */
  export function computeCoarseRangeWindow(startTime: number, endTime: number): { startCoarseMs: number; endCoarseMs: number; startLocalNum: number; endLocalNum: number };
  /** 趋势粗窗口（datetimes.go:534-549）：W 为把月初墙钟当 UTC 的 epoch */
  export function computeYearMonthCoarseWindow(startYear: number, startMonth: number, endYear: number, endMonth: number): { minTimeMs?: number; maxTimeMs?: number };
  /** 单行归属年月（两支写法见 §3.3） */
  export function rowYearMonth(txMs: number, rowOffsetMinutes: number, useTransactionTimezone: boolean): number; // year*100+month
  ```

`statisticsQuery.ts` 实现要点：
- **统计接口聚合**：`useTransactionTimezone === false` 时可直接用 SQL 分组——非转账 `type IN (2,3)` 按 `GROUP BY category_id, account_id, type`，转账 `type IN (4,5)` 按 `GROUP BY category_id, account_id, related_account_id, type`；金额 `CAST(SUM("amount") AS TEXT) AS "sum_amount"` 返回 JS 后用 BigInt 归一为十进制字符串（不逐行拉回 JS 累加；SQLite `SUM` 超过 int64 才溢出，单分组金额不会触达；`CAST AS TEXT` 规避原生桥 Number 精度）。分组键与 `amount` 均 `CAST(... AS TEXT)` 或字符串化；`type` 用于映射 `relatedAccountType`（4→2、5→1，非转账不带该字段）。
  - `useTransactionTimezone === true` 时**仍可 SQL 分组**（分组键与金额都与时区无关），只需把 §3.3 的逐行 `strftime` 条件加进 `WHERE`（`AND CAST(strftime('%Y%m%d%H%M%S', t."transaction_time" / 1000 + COALESCE(t."timezone_utc_offset", 0) * 60, 'unixepoch') AS INTEGER) BETWEEN ? AND ?`），无需拉回 JS。
- 所有 SELECT 列名带双引号，ID 列全部 `CAST(... AS TEXT)`；参数值中的 ID 字符串直接绑定 `?`；`WHERE` 基础条件为 `t."deleted" = 0 AND t."type" IN (2, 3, 4, 5)` 再拼 `transactionFilter.ts` 的 tag/keyword 条件。
- **统计时间边界按 §3.3 分两支**（v3 修正，勿用旧稿「统一紧区间」）：
  - `useTransactionTimezone` 为假：`startTime > 0` 加 `t."transaction_time" >= startTime*1000`；`endTime > 0` 加 `t."transaction_time" < (endTime+1)*1000`；缺省/≤0 不加。标签子查询 `window` 传同一对 `minTimeMs = startTime*1000` / `maxTimeMs = endTime*1000+999`。
  - `useTransactionTimezone` 为真：用 `computeCoarseRangeWindow` 的 `startCoarseMs` / `endCoarseMs` 作主查询边界，并追加上面的 `strftime` 逐行条件（绑定 `startLocalNum`/`endLocalNum`）；标签子查询 `window` 传同一对粗窗口毫秒值。
  - 返回对象 `startTime`/`endTime` 用入参或 `0` 兜底；缺省/≤0 时不加时间限制（满足 `readRoutes.test.ts` 空参数遍历调用不抛错）。
- **趋势接口**（v3 修正）：
  - `startYearMonth`/`endYearMonth` 按 `/^\d{4}-(0?[1-9]|1[0-2])$/` 解析；**空串/缺省 = 该侧不限**（`startYM`/`endYM` 留 0），**格式非法 → 返回 `[]` 不抛错**（空参数遍历安全）。
  - 用 `computeYearMonthCoarseWindow` 得到与设备时区无关的粗窗口 `[W_start − 840min, W_next + 720min]`（见 §3.3，**不要**用设备本地零点 ∓14h/12h）；只给一侧时只用该侧边界；两侧都不给则不加窗口。
  - 粗窗口只负责圈行，**必须把行拉回 JS 逐行算年月**（`rowYearMonth`，两支写法见 §3.3），再按 `ym ∈ [startYM, endYM]` 过滤、按 `ym` + 分组键（转账含 `related_account_id` 与 `type`）用 BigInt 归组；只输出非空月份并按 `(year, month)` 升序。
  - 只 SELECT 必需列 `type, category_id, account_id, related_account_id, transaction_time, timezone_utc_offset, amount`（ID 与 `amount` 一律 `CAST(... AS TEXT)`）；标签子查询 `window` 传同一粗窗口。
- 63 位 ID 注：分组 SQL 中 `GROUP BY category_id, account_id, ...` 用原始整数列分组，仅在投影时 `CAST(... AS TEXT)` 输出给 JS；不要对分组键使用 `CAST(... AS TEXT)` 以外的别名导致错组（同值与否均安全，但保持 id 语义一致）。
- 统计 `items` 顺序：上游是 Go map 遍历（**随机序**），本地 SQL `GROUP BY` 会给出确定序；前端 `statistics.ts` 不依赖顺序，无需对齐，也不要为此加 `ORDER BY` 以外的额外处理。

### 4.2 路由接入与 `getAllTransactions` 边界（并入 R1/R3）
- `routeTable.ts`：`LOCAL_READ_METHODS` 新增 `'getTransactionStatistics'`、`'getTransactionStatisticsTrends'`、`'getAllTransactions'`（共 19 个读），`LOCAL_ROUTE_METHODS` 派生自动更新。`getTransactionStatisticsAssetTrends` **不加**，仍为 `silentReadFallback`。
- `readRoutes.ts`：新增对应 3 个 handler，首行 `const driver = await deps.getDriver();`，调用新 repo 函数并返回结果。`getAllTransactions` handler 需支持 `req?.withPictures === true` 时向 `toTransactionInfoVOs` 传 `deps.resolvePictures`（与 `getTransactions` 一致，`explorer.ts:1702` 会传 `withPictures: true`）。
- 更新 `src/offline/adapter/__tests__/readRoutes.test.ts` 中 `'provides exactly the 16 LOCAL_READ_METHODS keys...'`（改名为 19）的遍历调用数组与 `expect(deps.getDriver).toHaveBeenCalledTimes(19)`；`route.test.ts:171` 的 `'ALL 21 local...'` 用例标题改为 24；`routeTable.test.ts:55-63` 的 `expectedLocal` 列表补上 3 个新方法。

## 5. R2 方案：计划交易本月本地推算

- 新增 `src/offline/repo/scheduledQuery.ts`，内部分层：
  - 纯函数 `computeTemplateOccurrences(template, rangeStartSec, rangeEndSec)`：输入模板字段（`frequencyType`、`frequency`、`scheduledAt`、`startTimeSec`、`endTimeSec`、`timeZoneName`、`timeZoneUtcOffsetMinutes`、**`createdUnixTime`**）、窗口起止秒，按 §3.4 规则返回命中 Unix 秒数组（纯函数方便不依赖数据库充分单测）。`createdUnixTime` 必填：参考偏移 `minOffset = getMinimumTimezoneOffsetMinutes(createdUnixTime, location)` 的计算依赖它。
  - 导出辅助纯函数 `getZoneOffsetMinutesAt`、`getMinimumTimezoneOffsetMinutes`、`getDateFirstTimeInTimezone`（见 §3.4 末尾），全部走 `Intl` 或固定偏移分支，不依赖数据库与进程时区。
  - 导出 `queryScheduledOccurrencesInMonthLocal(driver, params?: { year?: number; month?: number }, options?: { nowSec?: number; localOffsetMinutes?: number })`：首行取 `driver`（由 `readRoutes` 保证先 `getDriver`）；非法 `year/month` 或 `params` 缺省时按当前时间年月兜底（保证 `readRoutes.test.ts` 空参数调用正常 resolve）。月份窗口：`localOffsetMinutes` 未传时用本地时区构造当月零点 `new Date(year, month - 1, 1).getTime() / 1000` 与次月零点 `new Date(year, month, 1).getTime() / 1000`（DST 感知，`nowSec` 缺省 `Math.floor(Date.now() / 1000)`）；显式传入 `localOffsetMinutes`（单测确定性用）时改用固定偏移公式 `Math.floor(Date.UTC(year, month - 1, 1) / 1000) - localOffsetMinutes * 60`（次月同理）。查询 SQL：
    `SELECT CAST("template_id" AS TEXT) AS "template_id", "scheduled_frequency_type", "scheduled_frequency", "scheduled_start_time", "scheduled_end_time", "scheduled_at", "scheduled_timezone_name", "scheduled_timezone_utc_offset", "created_unix_time" FROM "transaction_template" WHERE "deleted" = 0 AND "template_type" = 2 AND COALESCE("scheduled_frequency_type", 0) != 0 AND ("scheduled_end_time" IS NULL OR "scheduled_end_time" >= ?) ORDER BY "template_id" ASC`（`?` 绑定 `nowSec`）。`scheduled_timezone_name` 可能为 `NULL`，用 `toStr(...)` 兜底空串；`scheduled_start_time`/`scheduled_end_time` 可能为 `NULL`，转 `number | null`。
  - **结果排序必须复刻上游**（`models/transaction_template.go:477-483`）：先按 `scheduledTime` 升序；`scheduledTime` 相同时按 **`templateId` 数值升序**（int64 数值比较，**不能**按字符串比较，否则 `'10' < '9'` 会排错）。
  - `frequency` 解析：`scheduled_frequency` 为空串 → 该模板无命中；按 `,` 拆项后**任一项非整数 → 该模板无命中**（对齐上游 `StringArrayToInt64Array` 失败返回空，`models/transaction_template.go:252-256`），不能只判空串。
- `readRoutes.ts` 的 `getScheduledTransactionsInMonth` 改为调用该函数（传 `params?.year` / `params?.month`），删除对 `getScheduledInMonthLocalResult` 的 import。`templateVo.ts` 本身不改。

## 6. R3 方案：全量流水查询与 CSV 导出

### 6.1 全量流水查询接口
- 在 `src/offline/repo/transactionQuery.ts` 新增 `queryAllTransactionsLocal(driver, req?: { type?: number | string; startTime?: number | string; endTime?: number | string; tagFilter?: string; keyword?: string; matchMode?: number; withPictures?: boolean }, options?: { resolvePictures?: (transactionId: string) => Promise<TransactionPictureInfoBasicResponse[] | undefined> }): Promise<TransactionInfoResponse[]>`：
  - 复用已加的 `SELECT_FROM_TRANSACTION_T_SQL`（含全量 ID `CAST AS TEXT`）。基础条件：调用 `buildBaseWhere(driver, { maxTime: endMs, minTime: startMs, type })` 取得 `deleted=0 AND type IN (1,2,3,4)` 及类型条件（**不要**把 `tagFilter`/`keyword` 传给 `buildBaseWhere`，其语义与上游不一致，见 §3.3）。
  - 时间边界换算（与上游 `api/transactions.go:376-384` 一致）：`startTime`（秒）> 0 → `minTime = startTime*1000`（含）；`endTime`（秒）> 0 → `maxTime = endTime*1000 + 999`（含，`GetMaxTransactionTimeFromUnixTime`），即 `>= startTime*1000 AND <= endTime*1000+999`；非正值/空则不加该边界。注意不要误把秒值直接当毫秒传入。
  - 标签与关键词用 `transactionFilter.ts` 的 `buildTagFilterCondition`（`window` 传同一毫秒上下限）与 `buildKeywordCondition` 追加条件与参数。
  - 排序 `ORDER BY t."transaction_time" DESC, t."transaction_id" DESC`（上游只按 `transaction_time desc`，本地补主键次序稳定化）；交 `toTransactionInfoVOs(rows, { db: driver, resolvePictures: req?.withPictures ? options?.resolvePictures : undefined })`。
  - **入参范围（v3 订正）**：前端 TS 模型 `TransactionAllListRequest`（`src/models/transaction.ts:663`）只有 `startTime/endTime/withPictures`，`src/lib/services.ts:581` 也只拼这 3 个参数，`explorer.ts:1702` 实际调用会传 `withPictures: true`。**但 Go 侧 `TransactionAllListRequest` 支持更多**：`type / category_ids / account_ids / tag_filter / amount_filter / keyword / match_mode / must_have_pictures`（`pkg/api/transactions.go:358-381`）。因此本地保留 `type/tagFilter/keyword/matchMode` 是**对齐上游能力**而非多余兼容；service 层目前不会传，测试可覆盖。
- 接入 `LOCAL_READ_METHODS` 与 `readRoutes.ts`（同 R1 一起把数量从 16 改为 **19**：新增 `getAllTransactions`、`getTransactionStatistics`、`getTransactionStatisticsTrends`）。注意放开 `getAllTransactions` 会让「洞察/Explorer」页在离线模式下由静默空变为有数据，需在真机验收加该页不报错检查。

### 6.2 CSV 纯生成模块 `src/offline/export/csv.ts`（不 import 任何 `@capacitor/*`）
定义纯函数：
```ts
export interface CsvTransactionInputRow {
    transactionTimeMs: number; // 毫秒 transaction_time
    timezoneUtcOffsetMinutes: number;
    dbType: number; // 1 余额调整 / 2 收入 / 3 支出 / 4 转账主腿
    amountMinor: string | number; // 分（字符串或安全整数），内部用 BigInt 处理
    relatedAccountAmountMinor?: string | number;
    comment: string;
    geoLongitude?: number | null;
    geoLatitude?: number | null;
    categoryId: string;
    accountId: string;
    relatedAccountId?: string;
}

export function formatMinorAmountForCsv(minor: string | number): string; // BigInt 精确 'xx.xx'
export function buildTransactionsCsv(input: {
    rows: CsvTransactionInputRow[];
    accountMap: Record<string, { name: string; currency: string }>;
    categoryMap: Record<string, { name: string; parentCategoryId: string }>;
    tagsByTransactionId?: Record<string, string[]>;
    includeBom?: boolean; // 默认 false（保持上游无 BOM、可回导 ezbookkeeping）
}): string;
```
- 行遍历 `input.rows`（已过滤 `type IN (1,2,3,4)` 且未软删，调用方保证），完全按 §3.5 的列映射与 `ReplaceDelimiters` 清洗规则生成（不做引号包裹）。
- 注意：`buildTransactionsCsv` 内部对每个文本列调用 `sanitizeDelimiters`（`\r\n`/`\r`/`\n`/`,` → 单个空格，先替换 `\r\n` 再 `\r`/`\n`），标签名先 `;`→空格 再以 `;` 连接；`includeBom === true` 时才在首行前加 `\uFEFF`，默认不加。

### 6.3 文件写入桥接（严禁在 `src/offline/export/` 直接 import `@capacitor/filesystem`）
原因（历史教训 commit `5f1952dd`）：
- `src/offline/` 中只有 `src/offline/platform/capacitor.ts` 允许直接 import `@capacitor/*`；非离线网页版构建由 Vite 插件在模块解析前把 `platform/capacitor.ts` 整个替换为桩模块（桩只导出 `DEFAULT_OFFLINE_DB_NAME`、`createCapacitorSqliteDriver`、`createCapacitorPlatform`）。
- 如果其他文件（如 `SyncStatusPanel.vue` 或 `export/` 模块）静态或动态 import 新的 `@capacitor/*` 路径，或从 `capacitor.ts` import 新导出，会导致非离线网页版构建报错（`"xxx" is not exported by "\0ebk-disabled-native-platform"`）。

因此采用 **`Platform` 接口可选方法**收口：
- `src/offline/platform/ports.ts` 的 `Platform` 接口新增可选方法：
  ```ts
  writePublicDocumentText?(fileName: string, content: string): Promise<{ uri: string }>;
  ```
  （可选方法使现有测试里的内存 fake `Platform` 对象无需修改也能通过 TS 类型检查。）
- `src/offline/platform/capacitor.ts` 实现该方法：
  - 文件顶部第 43 行已有 `import { Directory, Filesystem } from '@capacitor/filesystem'`，**不要新增 `Encoding` 导入**——`capacitor-types.d.ts:189-195` 只声明了 `encoding?: string`，**没有导出 `Encoding` 枚举**，按旧稿写法会直接 `vue-tsc` 报错且无需改 d.ts；直接传 `encoding: 'utf8'` 即可。
  - 调 `Filesystem.writeFile({ path: fileName, data: content, directory: Directory.Documents, encoding: 'utf8', recursive: true })`，用返回结果的 `result.uri` 返回 `{ uri: result.uri }`（不额外调 `getUri`，若真机上 uri 不含可见路径再按验收步骤调整）。
  - `fileName` 安全校验：非空字符串且不含 `/`、`\`、`..`，否则抛 `Error('Invalid file name')`；文件名是纯文件名（如 `ezbookkeeping-20270101-011500.csv`），不要拼路径。
  - 文件写入失败（含 Android 12 及以下权限异常）原样抛出，由面板转换为可读错误提示。
- `src/offline/platform/memory.ts` **不实现** `writePublicDocumentText`（保持可选方法缺省，理由见 §3.6）。
- `src/offline/platform/__tests__/ports.test.ts`：
  - 现有 `assertPlatformShape` 只检查必填字段（`ports.test.ts:16-23`），可选方法不破坏它，预计无需改。
  - **必须补一处（v3 新增）**：`'db, repo and outbox top-level source files never import @capacitor packages'` 用例（`ports.test.ts:336-362`）的 `dirs` 数组只扫 `db`、`repo`、`outbox`，**新增的 `src/offline/export/` 不在覆盖范围内** → 红线 2 对新目录没有自动化约束。把 `fileURLToPath(new URL('../../export', import.meta.url))` 加进 `dirs`（该用例对不存在的目录会 `continue` 跳过，加进去即生效）。
  - **陷阱**：同文件 `'ports.ts and memory.ts have no @capacitor imports or references'`（`ports.test.ts:365-374`）用的是 `expect(source).not.toContain('@capacitor')`（整串匹配），因此 `ports.ts` 里 `writePublicDocumentText` 的注释**不得出现 `@capacitor` 字样**（现有文案「Android 写入公共 `Documents` 目录，仅 Android 13+ 为正式支持基线」符合，勿改）。
- 新建 `src/offline/export/exportCsv.ts` 纯编排函数（**不 import `@capacitor/*` 与 `platform/capacitor.ts`**）：
  ```ts
  export async function exportLocalTransactionsCsv(deps: {
      getDriver: () => Promise<SqliteDriver>;
      writePublicFile?: ((fileName: string, content: string) => Promise<{ uri: string }>) | undefined;
  }, now?: Date): Promise<{ fileName: string; uri: string; rowCount: number; excludedDraftCount: number }>
  ```
  - `deps.writePublicFile` 未传/为 `undefined` 时抛 `Error('当前环境不支持写入公共文档目录')`（浏览器离线等无原生桥环境；参数必须为可选，使调用方能在运行时判断）。
  - 写入前先查数据：
    - 交易：`SELECT CAST(t."transaction_id" AS TEXT) AS "transaction_id", CAST(t."category_id" AS TEXT) AS "category_id", CAST(t."account_id" AS TEXT) AS "account_id", CAST(t."related_account_id" AS TEXT) AS "related_account_id", t."type", t."transaction_time", t."timezone_utc_offset", CAST(t."amount" AS TEXT) AS "amount", CAST(t."related_account_amount" AS TEXT) AS "related_account_amount", t."comment", t."geo_longitude", t."geo_latitude" FROM "transaction" t WHERE t."deleted" = 0 AND t."type" IN (1, 2, 3, 4) AND t."transaction_id" >= 0 ORDER BY t."transaction_time" DESC, t."transaction_id" DESC`（排序用带表别名 `t` 的原始整数列，避免 `ORDER BY` 落到同名 `CAST` 输出列的文本序；`amount`/`related_account_amount` 一并 `CAST AS TEXT` 防止极端大额经 JS Number 丢精度；**`AND t."transaction_id" >= 0` 排除负数临时 ID 的未确认本地草稿**，理由见 §3.5）。
    - 草稿计数（用于 `excludedDraftCount`）：`SELECT COUNT(*) AS "c" FROM "transaction" t WHERE t."deleted" = 0 AND t."type" IN (1, 2, 3, 4) AND t."transaction_id" < 0`。
    - 账户：`SELECT CAST(account_id AS TEXT) AS account_id, name, currency FROM "account" WHERE deleted = 0`。
    - 分类：`SELECT CAST(category_id AS TEXT) AS category_id, CAST(parent_category_id AS TEXT) AS parent_category_id, name FROM "transaction_category" WHERE deleted = 0`。
    - 标签名：`SELECT CAST(tag_id AS TEXT) AS tag_id, name FROM "transaction_tag" WHERE deleted = 0`。
    - 标签索引：`SELECT CAST(idx."transaction_id" AS TEXT) AS "transaction_id", CAST(idx."tag_id" AS TEXT) AS "tag_id" FROM "transaction_tag_index" idx WHERE idx."deleted" = 0 ORDER BY idx."tag_index_id" ASC`，按 `transaction_id` 聚成有序标签名数组（找不到标签名的跳过）。
  - 所有返回给 JS 的 ID 列必须 `CAST AS TEXT`（否则 63 位 ID 被舍入后 `tagsByTransactionId[transactionId]` 对不上、账户/分类映射查不到）。
  - 组装 `CsvTransactionInputRow[]` 与映射表，调 `csv.ts` 的 `buildTransactionsCsv` 生成内容（`includeBom` 不传，默认 `false`）；`rowCount = rows.length`；文件名按本地时间 `ezbookkeeping-YYYYMMDD-HHmmss.csv`（`now ?? new Date()` 取本地 `getFullYear/getMonth/getDate/getHours/getMinutes/getSeconds` 零填充，不用 UTC）；调 `deps.writePublicFile(fileName, content)` 落盘并返回 `{ fileName, uri, rowCount, excludedDraftCount }`。
  - **`rowCount === 0` 时不写文件**（v3 修正）：直接抛 `Error('本地暂无可导出的流水')`，由面板显示失败提示。纯函数 `buildTransactionsCsv` 对空 `rows` 仍输出「表头 + `\n`」（保持上游文本形态、单测照此断言），但编排层不落盘——理由见 §3.5「0 行导出的边界」（该文件回导时会在默认导入器报 `Time` 解析错误）。

## 7. UI 联动调整

### 7.1 `SyncStatusPanel.vue`（导出按钮，走 `PanelActions` 可注入动作）
- 在 `.ebk-panel-actions` 操作按钮组中，「运行本地库自检」之后增加第三个按钮 **「导出流水 CSV」**（复用现有 `.ebk-p-btn` 样式，注意不要受全局 `button{width:100%}` 异常影响——现有 `.ebk-p-btn` 全宽堆叠样式正常）；文案 `{{ exportingCsv ? '正在导出…' : '导出流水 CSV' }}`，`:disabled="isBusy || exportingCsv"`。
- 为可测性把导出动作纳入现有动作管道（不要像旧稿那样在组件点击里直接 import runtime，否则 `panels.test.ts` 无法用既有 fake actions 模式注入）：
  - `PanelActions` 增加可选 `exportCsv?: () => Promise<ExportCsvResultLike | unknown>`，`ExportCsvResultLike = { fileName?: string; uri?: string; rowCount?: number; excludedDraftCount?: number }`。
  - `PanelRuntimeApi` 增加可选 `exportCsv?: PanelActions['exportCsv']`；`PanelAction` 增加 `{ type: 'exportCsv' }`；`buildActionForButton` 增加 `case 'exportCsv': return { type: 'exportCsv' };`（必须放在 `default` 之前，否则会被 `default` 吞掉变成 `probe`）。
  - `resolveExecutor()` 在 `runtimeApi` 分支映射 `exportCsv: api.exportCsv`。
  - **必须同步扩展 `defaultPanelActions` 的类型标注**（`SyncStatusPanel.vue:166`）：现为
    `Required<Pick<PanelActions, 'retry' | 'abandon' | 'bindExisting' | 'discardOrphan' | 'quarantineResolve' | 'probe'>> & { syncNow: () => Promise<void> }`，
    新增 `exportCsv` 后要把 `'exportCsv'` 加进 `Pick<...>`（否则 `vue-tsc` 报「对象字面量缺少属性 / 多余属性」）。
  - `defaultPanelActions.exportCsv`（组件文件内默认实现，放在 `defaultPanelActions` 对象中，不新增模块级静态 import）：
    - `const [{ getDbReady }, { exportLocalTransactionsCsv }, { getOfflinePlatform }] = await Promise.all([import('../db/database.ts'), import('../export/exportCsv.ts'), import('../runtime.ts')]);`（写法与现有 `defaultPanelActions.retry/abandon/bindExisting/discardOrphan/quarantineResolve` 完全一致——它们已经在各自方法体内动态 `import('../db/database.ts')` 取 `getDbReady`，`SyncStatusPanel.vue:168-201`；**不要**改成模块级静态 import，否则会把 `db/database.ts` 拖进面板的同步依赖）。
    - `const platform = getOfflinePlatform(); const write = platform.writePublicDocumentText; if (!write) throw new Error('当前环境不支持写入公共文档目录'); return await exportLocalTransactionsCsv({ getDriver: getDbReady, writePublicFile: (n, c) => platform.writePublicDocumentText!(n, c) });`
- 点击处理 `onExportCsvClick`：若 `exportingCsv || isBusy` 直接返回；置 `exportingCsv = true`、清空 `exportCsvMessage` 与错误提示；`try { const result = await (resolveExecutor().exportCsv ?? defaultPanelActions.exportCsv)(); 校验 result 有 fileName/rowCount 后写成功文案 } catch (err) { 写失败文案 } finally { exportingCsv = false }`。
- 新增本地 `ref`：`exportingCsv`（布尔防重复点击）、`exportCsvMessage`（成功文案）、`exportCsvError`（失败文案，用 `ebk-panel-error` 样式渲染）。
- 成功提示文案：`已导出 <fileName>（<rowCount> 笔），请到手机「文件管理 → 文档」查看`；当 `excludedDraftCount > 0` 时追加 `（另有 <excludedDraftCount> 笔本地未确认草稿未导出）`。失败提示：`<p v-if="exportCsvError" class="ebk-panel-error">导出失败：{{ exportCsvError }}</p>`，`Error.message` 为空时回退通用文案（`err instanceof Error && err.message ? err.message : '未知错误'`）；`rowCount === 0` 时编排层抛出的 `本地暂无可导出的流水` 也走这条失败提示。
- 写文件前确保 `getDbReady()` 就绪；`getOfflinePlatform()` 未初始化抛出时也走失败提示。
- 注意同时更新 `panels.test.ts:337` 的固定文案断言（见 T06 任务卡），文案由「分类统计、资产趋势等复杂统计请回网页版查看」改为「资产趋势等复杂报表请回网页版查看」。

### 7.2 `overview.ts` 与 `OverviewWidget.vue`（首页分类统计放开）
- `src/stores/overview.ts` `loadTransactionCategoryStatistics`：**移除 `if (isOfflineMode()) { ... return Promise.resolve(emptyResult) }` 整块离线空短路**，使其自然走下方原有 `services.getTransactionStatistics` 调用（离线模式下由 Proxy 路由到本地新实现）。保留 `loadTransactionAssetTrends` 的离线短路不动。
- `src/views/mobile/overview/OverviewWidget.vue`：分类排行卡片现在展示真实本地数据，**移除之前在分类排行卡片下方加的 `<f7-card v-if="offlineMode">离线模式下分类统计暂不在本地计算…</f7-card>` 提示块**（模板恢复为直接 `<expense-category-ranking-widget ... />`），并清理不再使用的 `offlineMode` 变量与 `isOfflineMode` import（若无其他引用）。
- `src/views/desktop/overview/OverviewWidget.vue`：桌面端 `ExpenseCategoryRanking` 同样移除离线提示，`NetAssetsTrend`（资产趋势本期仍未适配）**保留提示**（或者把提示文案改为「离线模式下资产趋势暂不在本地计算，请回网页版查看完整统计。」保持不变）；清理无用的 `offlineMode` 若不再被引用则一并清理，仍被 `NetAssetsTrend` 引用则保留。
- 同步检查 `SyncStatusPanel.vue` 内说明文案「分类统计、资产趋势等复杂统计请回网页版查看」：改成「资产趋势等复杂报表请回网页版查看」（**该文件归任务 T06 修改**，任务 T05 不碰；`panels.test.ts:337` 有该文案的硬断言，随 T06 一并改）。
- 更新 `src/offline/adapter/__tests__/overviewLocal.test.ts`：把第一处测试改为「离线模式下分类统计正常调用 services.getTransactionStatistics（由本地路由接管）并返回 mock 的非空 items，而资产趋势仍短路返回空且不调用 services」；第二处（非离线模式）测试保持不动。
- 已知限制（写入验收说明，不作为缺陷）：离线无汇率表时，`statistics.ts` 的 `assembleAccountAndCategoryInfo` 对「账户币种 ≠ 用户默认币种且无本地汇率」的项 `amountInDefaultCurrency = null`，分类排行/统计图会跳过这些外币账户；真机验收若存在外币账户且看到少算，按此口径解释（可先切默认币种或补充本机汇率数据再核对）。

## 8. 架构与构建约束（红线）

1. 根 `package.json` / `package-lock.json` / `tsconfig.json` **零改动**；不新增 npm 依赖。
2. 除 `src/offline/platform/capacitor.ts` 外，`src/offline/` 其他新增/修改文件**一律不得 import `@capacitor/*`**；`SyncStatusPanel.vue` 也不直接 import `@capacitor/*`。**该红线必须有自动化守卫**：`src/offline/platform/__tests__/ports.test.ts:336-362` 的 `dirs` 需覆盖 `db`、`repo`、`outbox` **与新增的 `export`**（v3 新增，见 §6.3）；同时 `ports.ts` / `memory.ts` 的源码里不得出现 `@capacitor` 字样（含注释，`ports.test.ts:365-374` 是整串 `not.toContain`）。
3. 所有把 ID 列带回 JS 的 SQL 必须 `CAST(... AS TEXT)`（见 §3.2）。
4. 单条 SQL `run`/`exec` 走现有 `driver` 封装（已处理原生 `transaction=false` 与 BLOB Buffer JSON），不要在新增模块里绕过 `SqliteDriver` 直连插件。
5. 金额累加与 CSV 分转元格式化必须用 BigInt，禁止浮点运算。
6. 测试期间**不动 `templateVo.ts`**，不破坏 `templateVo.test.ts`；新增方法参数做默认值兜底，确保 `readRoutes.test.ts` 遍历调用不抛错。
7. 不新增 `@capacitor/*` 导入符号（`Encoding` 未声明，用 `encoding: 'utf8'` 字符串）；不修改 `capacitor-types.d.ts`。
8. CSV 输出必须保持上游 `ReplaceDelimiters` 清洗口径与默认无 BOM（不做 RFC4180 引号包裹），保证导出文件可被 ezbookkeeping 默认 CSV 导入器回导；有意的差异仅限 §3.5 列出的三项（排序次级键、`includeBom` 默认关闭、排除未确认草稿）并写入文档。
9. 标签/关键词筛选必须走 `transactionFilter.ts`（0–3 类型、`transaction_id`/`related_id` 双约束、子查询带 `transaction_id IS NOT NULL`、仅 `comment`），`transactionQuery.ts` 的 `buildBaseWhere` 不再用于统计/全量查询的筛选。
10. **时间窗口口径不得自行发挥（v3 新增）**：统计按 §3.3 的「`useTransactionTimezone` 分两支」（假=紧区间、真=粗窗口 + 行偏移 `strftime` 逐行过滤）；趋势粗窗口必须是 `[W_start − 840min, W_next + 720min]`（`W` = 月初墙钟当 UTC，**与设备时区无关**）。**禁止**用「设备本地零点 ∓14h/12h」——会少一个 `+ clientOffset` 项导致一侧变窄漏行。窗口与本地日期时间工具统一走 `statisticsQuery.ts` 导出的纯函数（与 `overviewAmounts.ts` 同口径）。
11. **排程结果排序必须复刻上游**：先 `scheduledTime` 升序，同值按 `templateId` **数值**升序（`models/transaction_template.go:477-483`）；不得按字符串比较 ID。

## 9. 验收标准与真机验证清单

### 9.1 自动化验收（全部通过才算编码完成）
```bash
npx vue-tsc --noEmit
npx eslint src/offline/repo/statisticsQuery.ts src/offline/repo/transactionFilter.ts src/offline/repo/scheduledQuery.ts src/offline/export src/offline/adapter src/stores/overview.ts src/offline/ui/SyncStatusPanel.vue
npx vitest run src/offline
# 普通网页版构建不受破坏（验证 platform 桩仍有效）：
NODE_ENV=production npx vite build
```
另外跑 `bash sync-daemon/scripts/check-privacy.sh` 确保脱敏合规；文档不写入真实桶名、密钥与真实账目明细（截图只用于本地查看、验证后删除，不提交进 git）。

### 9.2 真机验收清单（`adb install -r` 覆盖安装，保留现有配置与数据）
1. 手机连接电脑并解锁，`ANDROID_SERIAL=<真机序列号> bash android-app/scripts/install-apk.sh` 安装新包（确认不是装到 `emulator-5554` 模拟器）。
2. **分类统计**：进入「统计」tab，默认「一级分类支出」饼图不再显示「没有数据」；底部日期区间正常显示起止日期；切换「支出/收入/分类排行/收支趋势（趋势分析）」均有数据与图形。切换日期范围到 `2026年12月` 时，合计与列表页月度合计完全一致（抽样核对支出与收入总额对拍通过），点某一分类能跳到对应明细列表。可选：在统计页设置标签过滤（含任一/全部/排除）或关键词，确认结果随之变化（验证 `transactionFilter.ts` 口径）。若含外币账户且本机无汇率，按 §7.2 已知限制说明，不作为缺陷。
   - **v3 新增必测项**：
     - 把「统计设置 → 默认时区类型」切到「**交易时区**」（`useTransactionTimezone=true`）后重看同一日期范围，与切回「设备时区」对比：若账本里存在行时区与设备跨日的交易，两次结果**应当不同**（按行自身时区归属），且与网页版同设置下的结果一致——这是 R2 修正的核心验收点，旧稿的「允许 1 天内边界差异」口径已作废。
     - 趋势分析选「自定义」范围但**不填起止年月**时应返回全部有数据月份（与网页版一致），**不得**显示「没有数据」。
     - 统计/趋势/全量查询都会包含**本地未确认草稿**（负数临时 ID），因此与网页版对拍时会存在未确认差额，属预期，不作为缺陷。
3. **首页联动**：回首页若布局挂了分类排行卡片，能看到真实分类占比与金额；无报错 toast。资产趋势卡片仍为离线空态并保留提示（符合预期）。
4. **计划交易**：若账户里已配置计划模板，「本月计划交易」日历显示本月剩余未来时间点；无计划模板时显示空但不报错（`logcat` 无 Uncaught 异常）。单测覆盖五种频率算法、DST 时区（创建年份最小偏移 + 本地零点特判）与“窗口起点在月中”规则。
5. **导出 CSV**：在「本地同步」面板点「导出流水 CSV」，稍等出现成功提示与文件名/笔数（笔数应与本地**已确认**主腿非删流水数基本一致；若有未确认草稿，成功文案会追加「另有 N 笔本地未确认草稿未导出」）；电脑执行 `adb shell ls -l /sdcard/Documents/ | grep ezbookkeeping`（或按 `getUri` 返回的实际路径核对）确认文件存在且大小非 0；`adb shell head -c 32 /sdcard/Documents/ezbookkeeping-*.csv | xxd` 确认首字节为 `54 69 6d 65 2c`（`Time,`，无 UTF-8 BOM），并抽几行核对表头/金额/逗号转义（含真实金额的文件核对完即删除临时副本，不上传公开处）。可选：把导出文件回导 ezbookkeeping 网页版（用「导入」默认 CSV 模板识别表头）确认可解析，该文件同样不得提交或上传。
   - **v3 新增必测项**：
     - 导出后立即用 `adb shell ls -l /sdcard/Documents/` 与手机「文件管理 → 文档」各确认一次——插件写外部存储后会自动 `MediaScannerConnection.scanFile`（`FilesystemPlugin.kt:116-120`），文件应能被文件管理器索引到。
     - 构造「本地只有未确认草稿、无已确认流水」的场景（或临时把已确认流水软删）点导出，应显示失败提示「导出失败：本地暂无可导出的流水」且**不产生空文件**（`rowCount === 0` 不落盘，见 §3.5 / §6.3）。
     - 大账本（≥1 万笔）下记录一次导出耗时与内存表现；趋势接口同样需要记录一次耗时（粗窗口内行会拉回 JS 聚合）。
6. **Explorer 页**：进入洞察/Explorer 的全量流水相关页面，确认离线模式下不再因 `getAllTransactions` 静默空而异常，页面可展示数据且 `logcat` 无 `FATAL EXCEPTION`/`Uncaught`（该页其余未适配接口仍可能为空）。
7. 更新文档（T07 负责）：
   - `README.android.md` 第 102-103 行：`16 个读 + 5 个写 = 21 个` → `19 个读 + 5 个写 = 24 个`；**同两行 `silentReadFallback` 的 `21 个` 要改成 `18 个`**（两个 21 数值巧合，勿漏）；核对 `blocked` 95 不变、总数 138 自洽。
   - `README.android.md` §7.1 表格「分类统计饼图/条形图、收支趋势、资产趋势」行改为「分类统计与收支趋势已本地支持；资产趋势仍回网页版」；「计划交易」行改为已本地支持。
   - `README.android.md` §7.3 第 126 行「`getAllTransactions` 属静默空」改为已本地支持且 CSV 导出入口在「本地同步」面板；§7.4 第 138-140 行三条「后续可扩展方向」标记为已完成（资产趋势除外）。
   - `docs/android-offline-deployment.md` FAQ/差异说明：补充导出 CSV 入口、文件位于手机「文件管理 → 文档」、Android 13+ 权限基线与低版本失败提示、默认无 BOM 可回导。
   - **v3 新增**：在 `docs/android-offline-deployment.md` 增补「与网页版的有意差异」小节，至少覆盖——① 统计 `useTransactionTimezone=true` 时按行自身时区归属（已与上游对齐，非差异，但需说明口径）；② 趋势空/缺省年月 = 不限、格式非法降级为空（上游报错）；③ 非法 `tagFilter` 静默跳过（上游 400）；④ `keyword` 本地会 `trim()`（上游不 trim）；⑤ 统计/趋势/全量查询与 CSV 会包含（或 CSV 排除）本地未确认草稿；⑥ CSV 0 行不落盘；⑦ 统计 `items` 顺序上游为随机序、本地为确定序（前端不依赖）。
