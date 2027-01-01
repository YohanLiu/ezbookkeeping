# Android 离线三项只读增强 — 方案与任务拆分评审（v2）

> 评审对象：
> - `plans/2027-01-android-offline-readonly-extensions.md`（v2，下称「方案」）
> - `task/2027-01-android-offline-readonly-extensions-tasks.md`（v2，下称「任务」）
>
> 评审方式：逐条对照仓库源码（`pkg/`、`src/offline/`、`src/stores/`、`src/views/`、`android-app/node_modules/@capacitor/filesystem`）核验方案中标注为「已核实」的事实，并检查任务拆分与方案的一致性、可执行性与验收闭环。
>
> 结论：**整体质量高，可执行**。约 40 处关键源码事实经核验绝大多数准确（统计响应字段、标签过滤 0–3 类型与双列约束、keyword 仅匹配 `comment`、排程五种频率与最小偏移参考、CSV 14 列与 `ReplaceDelimiters` 口径、Android 13+ 权限基线、Vite 桩约束等）。发现 **2 个会导致计算结果错误的问题**、**1 个可从 UI 触达的行为差异**、**1 个红线缺少自动化护栏**，以及若干需要补齐的细节与 4 处事实性表述订正。

---

## 一、必须修（会导致结果错误）

### R1 · 趋势粗窗口公式漏了「客户端偏移」项 —— 方案 §3.3、任务 T01

**上游事实**（`pkg/utils/datetimes.go:534-549` `GetTransactionTimeRangeByYearMonth`）：

```go
startMinUnixTime, _ := ParseFromLongDateTimeToMinUnixTime(fmt.Sprintf("%d-%02d-01 00:00:00", year, month)) // FixedZone(+840)
startMaxUnixTime, _ := ParseFromLongDateTimeToMaxUnixTime(...)                                            // FixedZone(-720)
endMaxUnixTime := startMaxUnixTime.AddDate(0, 1, 0)
minTransactionTime := GetMinTransactionTimeFromUnixTime(startMinUnixTime.Unix())      // (W_start - 14h) * 1000
maxTransactionTime := GetMinTransactionTimeFromUnixTime(endMaxUnixTime.Unix()) - 1     // (W_next + 12h) * 1000 - 1
```

即：把「月初 00:00 这个墙钟时间」**当成 UTC** 得到 `W`，窗口 = `[W_start − 14h, W_next + 12h]`，**与设备时区完全无关**（常量 `easternmostTimezoneUtcOffset = 840` / `westernmostTimezoneUtcOffset = -720`，`datetimes.go:20-21`）。

**方案写法**：「`startYearMonth` 月初零点**按设备时区**算再减 14h，`endYearMonth` 次月月初**按设备时区**算再加 12h」。

**问题**：本地零点 epoch = `W − devOffset`，所以方案算出的窗口是 `[W_start − devOffset − 14h, W_next − devOffset + 12h]`，少了 `+ clientOffsetMinutes` 这一项。

| 设备时区 | 方案下界 | 上游下界 | 方案上界 | 上游上界 | 风险 |
|---|---|---|---|---|---|
| +08:00 | `W_start − 22h` | `W_start − 14h` | **`W_next + 4h`** | `W_next + 12h` | 上界窄 8h |
| −05:00 | **`W_start − 9h`** | `W_start − 14h` | `W_next + 17h` | `W_next + 12h` | 下界窄 5h |

窄的那一侧会漏掉「按行自身时区仍归属区间内」的交易。例：设备 +08，某笔交易行 `timezone_utc_offset = −600`（-10:00），UTC 瞬时 = `W_next + 5h`，其行本地时间是上月最后一天 19:00 → 归属 `endYearMonth`；上游算进来，本地粗窗口直接把它过滤掉（逐行二次过滤根本没机会执行）。

**仓库里已有正确实现可直接复用**：`src/offline/repo/overviewAmounts.ts` 的 `makeRangeWindow()`：

```ts
const startCoarseSec = startTime + startOffset - EASTERNMOST_UTC_OFFSET_MIN; // 840
const endCoarseSec   = endTime   + endOffset   - WESTERNMOST_UTC_OFFSET_MIN; // -720
```

以及 `localDateTimeParts()` / `rowLocalDateTime()`（DST 感知的逐行本地日期时间，注释里明确对齐 `utils/datetimes.go:197-204`）。

**建议**：
1. T01 趋势粗窗口改为 `Date.UTC(y, m-1, 1) / 1000 - 840 * 60` 与 `Date.UTC(nextY, nextM-1, 1) / 1000 + 720 * 60`，**不要掺设备时区**；
2. 或把 `overviewAmounts.ts` 的 `makeRangeWindow` / `localDateTimeParts` / `clientOffsetMinutesAt` 抽到共享模块（`transactionFilter.ts` 或新 `timeWindow.ts`），T01 与 `overviewAmounts.ts` 共用，避免两套窗口口径。

---

### R2 · 统计接口只做毫秒区间、缺逐行本地时间二次过滤，`useTransactionTimezone=true` 时与网页版不一致 —— 方案 §3.3、任务 T01

**上游事实**（`pkg/services/transactions.go:2370-2490` `GetAccountsAndCategoriesTotalInflowAndOutflow`）：

1. 粗窗口取行：`startTransactionTime = (startUnixTime + clientOffset*60 − 840*60) * 1000`，`endTransactionTime = (endUnixTime + clientOffset*60 + 720*60) * 1000 + 999`；
2. **逐行二次过滤**：`localDateTime = FormatUnixTimeToNumericLocalDateTime(txSec, timeZone)`，其中 `timeZone = useTransactionTimezone ? FixedZone(row.TimezoneUtcOffset) : clientTimezone`；`localDateTime` 落在 `[startLocalDateTime, endLocalDateTime]` 之外则 `continue`。

**方案写法**：统一按毫秒区间 `transaction_time >= startTime*1000 AND transaction_time < (endTime+1)*1000` 过滤，并在 §3.3 把 `useTransactionTimezone=true` 的偏差记为「允许存在 1 天内边界差异，验收以整日范围为准」。

**评估**：
- `useTransactionTimezone = false`：前端传的 `startTime/endTime` 就是设备本地整日边界（`getDateRangeByDateType`，`src/lib/datetime.ts:2083+`），紧区间 ⟺ 上游「clientTimezone 逐行过滤」，**完全等价，无问题**。
- `useTransactionTimezone = true`：上游按**每行自己的时区**归属，本地按 UTC 瞬时归属。跨日行会差 1 天。这是设置里的一个可开开关（`settingsStore.appSettings.statistics.defaultTimezoneType`），不是极端边缘场景；「以整日范围为准」不能覆盖它。

**建议**：
1. 补逐行过滤。`useTransactionTimezone=true` 可直接在 SQL 里做（`queryTransactionsByMonth` 已有同类写法，`transactionQuery.ts:357-360`）：
   ```sql
   AND CAST(strftime('%Y%m%d%H%M%S', t."transaction_time"/1000 + COALESCE(t."timezone_utc_offset",0)*60, 'unixepoch') AS INTEGER)
       BETWEEN :startLocalNum AND :endLocalNum
   ```
   `false` 保持现有紧区间即可。
2. 同步把 tag 子查询的 `window` 改成与上游一致的**粗窗口**（上游 `appendFilterTagIdsConditionToQuery(sess, uid, maxTransactionTime, minTransactionTime, ...)` 传的就是粗值，`transactions.go:2429`）。方案 T01 写「`minTimeMs/maxTimeMs` 与统计时间边界同值」，若主查询改粗窗口而子查询仍用紧窗口，会出现「主查询命中但标签子查询漏」的不一致。
3. 顺带修掉方案里一处**自相矛盾**的表述：§3.3 与 §4.1 对趋势「逐行取年月」并列了两种写法（`getUTCFullYear/getUTCMonth` 与本地 `getFullYear/getMonth`）。应明确为：`true` → `new Date(txMs + rowOffset*60000)` 取 `getUTCFullYear()/getUTCMonth()+1`；`false` → `new Date(txMs)` 取本地 `getFullYear()/getMonth()+1`。混用会直接算错。

---

## 二、建议修（可达的行为差异 / 缺护栏）

### R3 · 趋势「缺失或非法年月 → 返回 `[]`」与前端实际行为冲突 —— 方案 §3.3、任务 T01

- 上游 `GetNumericYearMonthRange`（`pkg/models/transaction.go:739-760`）：空串 = **不限**（startYear/startMonth 留 0），只有格式非法才返回错误。
- 前端 `src/stores/statistics.ts`：`trendChartStartYearMonth` / `trendChartEndYearMonth` 初值就是 `''`（:201-202）；`trendChartDateType === DateRange.Custom` 且未选年月时**显式置 `''`**（:1558-1567）；`loadTrendAnalysis`（:2026-2030）原样透传。
- 方案 §3.3 声称「前端趋势页恒传年月」——**该前提不成立**。用户选「自定义」趋势范围但不填年月时，网页版返回全部有数据月份，离线版返回 `[]` → 趋势图显示「没有数据」。

**建议**：空/缺省 → 不限（等同上游 0）；仅格式非法才返回 `[]`。`readRoutes.test.ts` 空参数遍历只要求「不抛错」，全表聚合对个人账本量级可接受。

### R4 · 新增 `src/offline/export/` 不在架构守卫测试覆盖范围内 —— 方案 §8 红线 2、任务 T06

- `src/offline/platform/__tests__/ports.test.ts:336-362` 的「db / repo / outbox 顶层源文件不得 import `@capacitor/*`」只扫 `db`、`repo`、`outbox` 三个目录。新增的 `export/` 目录不在其中 → 红线 2 对新目录**没有自动化约束**。
- 建议：T06（本已拥有 `ports.test.ts`）把 `fileURLToPath(new URL('../../export', import.meta.url))` 加进 `dirs`。
- **陷阱**：`ports.test.ts:365-374` 对 `ports.ts` / `memory.ts` 用的是 `expect(source).not.toContain('@capacitor')`（整串匹配）。T06 给 `ports.ts` 的 `writePublicDocumentText` 写注释时**不能出现 `@capacitor` 字样**（任务卡现有注释文案没有，符合，但值得在卡里显式提醒）。

### R5 · `transactionFilter.ts` 与已有 `overviewAmounts.ts` 的标签过滤重复且语义不同 —— 方案 §3.3、任务 T01

`src/offline/repo/overviewAmounts.ts` 已有 `buildTagFilterCondition`（0–3 类型、`transaction_id`/`related_id` 双约束、非法项 `console.debug` 跳过），但有两处**有意**偏离上游：
- 子查询**不带** `transaction_time` 窗口（注释：为兼容 legacy 零时间戳 tag index 行）；
- `none` 视为**不过滤**（对齐 `getTransactionAmounts` 的 `noTags=false`）。

方案新建的 `transactionFilter.ts` 两处都反过来（带窗口、`none` 走 `NOT IN`）。统计接口确实需要 `none` → `NOT IN`（上游 `noTags=true`），所以不能直接复用；但仓库里会存在两套标签过滤，日后容易漂移。

**建议**：二选一 —— (a) 把 `overviewAmounts.ts` 纳入 T01 归属，抽出带参数（`noTags` / 是否带窗口）的共享实现；或 (b) 在方案里显式写明「两套实现的有意差异与各自依据」，并各加一条回归测试锁住。

### R6 · `NOT IN (子查询)` 遇 NULL 会静默丢行 —— 方案 §3.3、任务 T01

本地镜像 `transaction_tag_index.transaction_id` 是可空列（`src/offline/db/columns.ts:266` `idFk('transaction_id', false)`）。若存在 NULL，`t."transaction_id" NOT IN (sub)` 求值为 NULL → 该行被排除，负向类型（2/3）与 `none` 会**静默少算**。方案只对 `t."related_id"` 提了 `COALESCE(..., 0)`，没管子查询侧。

**建议**：子查询加 `AND "transaction_id" IS NOT NULL`，或负向条件改用 `NOT EXISTS`。

### R7 · CSV 会导出「未确认的本地草稿」 —— 方案 §3.5、任务 T06

离线新建交易会以**负数临时 ID** 写入 `transaction` 镜像表（`src/offline/outbox/ids.ts` `nextNegativeId`）。导出 SQL 只过滤 `deleted = 0 AND type IN (1,2,3,4)`，因此未推送/未确认草稿会进 CSV；上游导出不可能包含这些行。

**建议**：明确产品口径 —— 排除 `t."transaction_id" < 0`（或排除 `outbox` 里有 pending 记录的行），或在成功文案里提示「含 N 笔本地未确认草稿」。统计 / 趋势 / `getAllTransactions` 同样包含草稿（对离线一致性是合理的），但应在验收说明里写清「与网页版对拍会存在未确认差额」。

### R8 · 0 行导出不可回导 —— 方案 §6.3、任务 T03 / T06

方案定为「0 行也输出表头 + `\n`」。但默认导入器 `createNewDefaultPlainTextDataTable`（`pkg/converters/default/default_transaction_plain_text_data_table.go:169-185`）把 `"header\n"` 拆成 `["header", ""]`，`DataRowCount() = 1` 通过 `TransactionRowCount() < 1` 校验（`converter/data_table_transaction_data_importer.go:34`），随后迭代到那个空行，会在 `Time` 解析处报导入错误。上游导出至少 1 行，碰不到该边界。

**建议**：0 行时不写文件、面板提示「本地暂无可导出的流水」；或至少在文档注明该边界。

---

## 三、事实性表述订正（不影响实现，但会误导执行者）

| # | 位置 | 现表述 | 核实结果 |
|---|---|---|---|
| C1 | 方案 §7.1 / T06 | 「`SyncStatusPanel.vue` 目前**没有** `getDbReady` 引用，必须按此方式动态 import」 | 不准确。`defaultPanelActions` 的 retry / abandon / bindExisting / discardOrphan / quarantineResolve 都已动态 `import('../db/database.ts')` 取 `getDbReady`（`SyncStatusPanel.vue:168-201`）。结论（用动态 import）正确，理由写错。 |
| C2 | 方案 §3.5 | 「本地只导出 `type IN (1,2,3,4)`，不会导出上游会输出的『孤儿 `type=5` 第二腿』」（列为已知差异） | 默认导出路径 `GetAllSpecifiedTransactions(..., noDuplicated=true)` 在无 `accountIds` 时上游本身就只取 `type IN (1,2,3,4)`（`transactions.go:3117-3122`），导出器「跳过有主腿的 type=5」分支在默认路径不会触发。**这不是差异**，建议从「已知差异」列表删除。 |
| C3 | 方案 §6.1 | 「上游 `TransactionAllListRequest`（`models/transaction.ts:663`）只有 `startTime/endTime/withPictures`」 | 那是前端 TS 模型。Go 侧 `TransactionAllListRequest` 还支持 `type / category_ids / account_ids / tag_filter / amount_filter / keyword / match_mode / must_have_pictures`（`pkg/api/transactions.go:358-381`）。本地保留这些参数是对的，表述应改为「前端 service 层当前只传 3 个」。 |
| C4 | T02 | 「`frequencyType=0` 或空 `frequency` 返回 `[]`」 | 上游在 `utils.StringArrayToInt64Array` 解析失败时也返回空（`models/transaction_template.go:252-256`）。应补「`scheduled_frequency` 含非数字项 → `[]`」。 |

### 任务卡需补齐的实现细节

| # | 位置 | 补充内容 |
|---|---|---|
| D1 | T02 | 上游 `ScheduledTransactionOccurrenceResponseSlice.Less`（`models/transaction_template.go:477-483`）在 `scheduledTime` 相同时按 **`templateId` 数值升序**。任务卡只写「按 `scheduledTime` 升序」，应补次级键，且必须按数值比较（不能按字符串）。 |
| D2 | T02 SQL | `scheduled_frequency_type` 在本地镜像是可空列（`columns.ts:239`），`"scheduled_frequency_type" != 0` 对 NULL 判为 NULL → 整行排除。语义与 Go（NULL→0→DISABLED）一致，但建议写 `COALESCE("scheduled_frequency_type", 0) != 0` 让意图显式。 |
| D3 | T01 keyword | `keyword.trim()` 后再拼 `%…%` 与上游不同（上游 `buildTransactionQueryCondition` 直接 `"%%"+keyword+"%%"`，不 trim，`transactions.go:3213-3222`）。带首尾空格的关键词会有细微差异，建议注明「有意 trim」或改为原样。 |
| D4 | T01 tagFilter 非法项 | 上游 `ParseTransactionTagFilter` 对格式错误是**返回 400**（`models/transaction.go:596-604`），本地方案是 `console.debug` 静默跳过 → 离线展示「未过滤」结果而网页版报错。建议至少在文档写明该差异，或对非空非法串抛错（空参数遍历仍安全）。 |
| D5 | T06 | `defaultPanelActions` 的类型标注是 `Required<Pick<PanelActions, 'retry'\|'abandon'\|'bindExisting'\|'discardOrphan'\|'quarantineResolve'\|'probe'>> & { syncNow: () => Promise<void> }`（`SyncStatusPanel.vue:166`）。新增 `exportCsv` 必须同步扩这个类型，否则 `vue-tsc` 报错。任务卡未提。 |
| D6 | T04 测试清单 | 除遍历用例（`readRoutes.test.ts:326-349`，16→19）外，还有两处 `getScheduledTransactionsInMonth` 旧断言（:659-663 传 `{year:2026, month:12}` 断言 `[]`；:684 并发用例），以及并发用例的 `expect(getDriver).toHaveBeenCalledTimes(12)`（:705，**不要动**）。任务卡只提了一处，建议写全。 |
| D7 | T01 趋势实现 | 趋势要「逐行算年月」= 把粗窗口内所有行拉回 JS。应明确：只 SELECT 必需列（`type / category_id / account_id / related_account_id / transaction_time / timezone_utc_offset / amount`，ID 与 amount 走 `CAST AS TEXT`），并说明数据量级与是否分页（上游 1000/页循环）。 |
| D8 | T07 验收 | `getAllTransactions` 放开后 Explorer 带 `withPictures: true`（`stores/explorer.ts:1702`），`toTransactionInfoVOs` 逐笔解析图片；大账本首屏可能变慢，建议加一条耗时观察。 |
| D9 | 文档 | 统计 `items` 顺序：上游是 Go map 遍历（随机序），本地 SQL `GROUP BY` 给确定序；前端不依赖顺序，无需处理，但建议写进文档避免后人「对齐顺序」。 |

---

## 四、已核实无误的关键事实（抽样清单）

**路由与测试断言**
- `routeTable.ts` 现有 16 读 + 5 写；新增 3 个读 → 19 / 24。README 第 102/103 行 `21 → 24` 与 `silentReadFallback 21 → 18` 自洽（24 + 1 透传 + 18 静默 + 95 拦截 = 138）。
- `readRoutes.test.ts:329/349`、`route.test.ts:171`、`routeTable.test.ts:53-63`、`panels.test.ts:337`、`overviewLocal.test.ts` 的断言位置与方案描述一致。
- `route.ts` local 分支把原始入参透传给 handler；`getScheduledTransactionsInMonth({year, month})`、`getAllTransactions({startTime, endTime, withPictures})` 的入参形状与 `services.ts:581/892`、`stores/explorer.ts:1702` 一致。
- `runLocalCall` 自动包 `{ data: { success: true, result } }`，handler 直接返回业务 result —— 与方案 §3.1 一致。

**统计与趋势**
- 响应字段名 `amount`（Go `TotalAmount string \`json:"amount"\``，`models/transaction.go:516`）、`relatedAccountId` / `relatedAccountType` 的 `omitempty`、非转账项不含这两个键 —— 正确。
- 转账 `relatedAccountType` 映射 4→2（TransferTo）/ 5→1（TransferFrom）—— 与 `ToTransactionRelatedAccountType`（`models/transaction.go:101-110`）一致。
- 聚合口径 `deleted=0 AND type IN (2,3,4,5)`、分组键（非转账 `category_id + account_id`；转账四键含 `type`）—— 与 `transactions.go:2455-2478` 一致。
- 标签过滤：类型 0–3、`none`、正向 `(transaction_id IN sub OR related_id IN sub)` / 负向 `NOT IN … AND NOT IN …`、HasAll/NotHasAll 的 `GROUP BY transaction_id HAVING COUNT(DISTINCT tag_id) >= n` —— 与 `transactions.go:3227-3283` 一致；`none` 常量值 `'none'` 正确。
- keyword 只匹配 `comment`、`LOWER(comment) LIKE LOWER(?)`、`%%kw%%` 不转义 —— 与 `transactions.go:3213-3222` 一致。
- 趋势：只返回有数据月份、`sort.Sort` 升序、`year = yearMonth/100`、`month = yearMonth%100` —— 与 `api/transactions.go:721-748` 一致。
- 本地镜像列齐备：`transaction.related_id / comment / geo_longitude / geo_latitude / related_account_amount / timezone_utc_offset`、`transaction_tag_index.transaction_time / transaction_id / tag_id / deleted`、`transaction_template.created_unix_time` 等均存在（`src/offline/db/columns.ts`）。
- `SqlValue = string | number | Uint8Array | null`（`db/driver.ts:19`）—— 方案绑定 tagIds 字符串、`HAVING` 绑定 number 均合法。

**计划交易**
- `scheduled_at = (1440 − minOffset) % 1440`、参考时区用 `FixedZone(minOffset)` 而非存储偏移（Berlin 夏令时例：`+120` 存储偏移 / `scheduled_at=1380` / 最小偏移 `+60` → 00:00）—— 与 `utils/datetimes.go:402-430` 一致。
- `GetScheduledTransactionFinalTime` 的零点特判 + `firstTime` 日期一致性校验（不一致返回 nil → 跳过该日）—— 一致。
- `GetScheduledTimes` 窗口裁剪（`scheduled_end_time < endTime − 1` → `endTime = scheduled_end_time + 1`；`startTime >= endTime` 返回空）、起点 UTC 日 `AddDate(0,0,-2)`、UTC 日步进、`[startTime, endTime)` 过滤 —— 一致。
- 五种频率：周（`value == Weekday()`，0=Sunday）、月（负数 `maxDayOfMonth + v + 1`）、日（恒 true）、年（`month*100 + day`）、每 N 天（以 `scheduled_start_time` 在模板时区的本地日期为锚，`GetDaysBetweenDates` 取模）—— 与 `models/transaction_template.go:206-242` 一致。
- 模板筛选 SQL（`template_type=2`、`scheduled_frequency_type<>0`、`scheduled_end_time IS NULL OR >= now`）—— 与 `services/transaction_templates.go:71-80` 一致。
- Handler：客户端时区当月零点、`now > monthStart` 抬升起点、`scheduledTime` 为 **Unix 秒**、排序 —— 与 `api/transaction_templates.go:119-138` 一致。
- `getScheduledStatus` 的 DISABLED / EXPIRED / ACTIVE 判定 —— 一致。

**CSV**
- 14 列表头逐字、`\n` 换行、`,` 分隔、上游无 BOM —— 与 `default_transaction_data_plain_text_converter.go` 一致。
- `ReplaceDelimiters`：`\r\n` / `\r` / `\n` / 列分隔符 / 行分隔符 → 单空格，不包引号、`"` 原样保留 —— 与 `default_transaction_plain_text_data_table.go:118-127` 一致。
- `Geographic Location`：`fmt.Sprintf("%f%s%f", lon, " ", lat)` = 6 位小数 + 单空格；任一非 0 才输出 —— 一致。
- `Tags`：标签名内 `;` → 空格，再以 `;` 连接，最后整体 `ReplaceDelimiters` —— 一致。
- `Category` 取父分类名（一级分类 `parent_category_id == 0` 取自身）、`Sub Category` 始终取自身名 —— 与 `LevelOneTransactionCategoryParentId = 0` 及导出器一致。
- `Account2` 三列仅 `type = 4` 输出；`type = 5` 分支本地不涉及 —— 一致。
- `FormatAmount`：`5 → "0.05"`、`105 → "1.05"`、`1805 → "18.05"`、负号保留 —— 与 `utils/converter.go:192-217` 一致。
- `FormatTimezoneOffset`：`±HH:MM` —— 与 `utils/datetimes.go:440-454` 一致。
- 默认导入器不剥 BOM（仅 custom DSV 用 `unicode.BOMOverride`）—— 一致。

**落盘与构建**
- `Directory.Documents` → `Environment.getExternalStoragePublicDirectory(DIRECTORY_DOCUMENTS)` = `/storage/emulated/0/Documents`（`LegacyFilesystemImplementation.kt:53`）；写外部存储后自动 `MediaScannerConnection.scanFile`。
- `isStoragePermissionGranted`（`FilesystemPlugin.kt:404-411`）：Android 13+（TIRAMISU）直接 `true`；Android 11–12 仅在 `uri.parentFolder == null` 时要权限；Android ≤10 要 `PUBLIC_STORAGE` —— 与方案 §3.6 一致。
- `encoding` 必须显式传（否则字符串按 base64 处理），`'utf8'` 可用；`capacitor-types.d.ts:189-195` 确实只有 `encoding?: string`、**没有** `Encoding` 枚举 —— 方案正确。
- `WriteFileResult { uri: string }` —— 方案返回 `result.uri` 正确。
- Vite 桩 `offlineCapacitorBridgeStubPlugin`（`vite.config.ts:38-67`）只导出 3 个符号；在 `platform/capacitor.ts` **内部**新增方法（不新增导出）不会破坏非离线构建 —— 方案 §6.3 推理正确。
- `runtime.ts` 导出 `getOfflinePlatform()`（:240）、`db/database.ts` 导出 `getDbReady`（`route.ts:15` 已用）—— T06 的动态 import 路径可用。
- `panels.test.ts` 从 `../SyncStatusPanel.vue` 具名导入纯函数 —— T06 把 `buildExportCsvSuccessMessage` / `buildExportCsvErrorMessage` 放在非 setup `<script>` 块可行。
- `ports.test.ts` 的 `assertPlatformShape` 只查必填字段，`Platform` 新增**可选**方法不会破坏 memory fake —— 方案判断正确。
- 脚本齐备：`android-app/scripts/{make-apk,verify-apk,install-apk}.sh`、`sync-daemon/scripts/check-privacy.sh`、`docs/android-offline-deployment.md` 均存在。

---

## 五、修订建议汇总（按优先级）

| 优先级 | 项 | 位置 | 动作 |
|---|---|---|---|
| P0 | R1 趋势粗窗口漏 `+ clientOffset` | 方案 §3.3、T01 | 改用 `Date.UTC(...) ∓ 840/720 分钟`；或复用 `overviewAmounts.ts` 的 `makeRangeWindow` |
| P0 | R2 统计缺逐行本地时间过滤 | 方案 §3.3、T01 | `useTransactionTimezone=true` 补 SQL 侧 `strftime` 逐行过滤；tag 子查询 window 同步改粗窗口；修正趋势年月取值的矛盾表述 |
| P1 | R3 趋势空年月 → `[]` | 方案 §3.3、T01 | 空/缺省改为不限，仅非法格式返回 `[]` |
| P1 | R4 `export/` 无架构守卫 | 方案 §8、T06 | `ports.test.ts` 的 `dirs` 增加 `../../export`；提醒 `ports.ts` 注释不得含 `@capacitor` |
| P1 | R6 `NOT IN` 遇 NULL 丢行 | 方案 §3.3、T01 | 子查询加 `AND "transaction_id" IS NOT NULL` 或改 `NOT EXISTS` |
| P2 | R5 两套标签过滤 | 方案 §3.3、T01 | 抽出共享实现，或文档写明有意差异 + 各加回归测试 |
| P2 | R7 CSV 含未确认草稿 | 方案 §3.5、T06 | 排除负数 ID / pending outbox，或文案提示 |
| P2 | R8 0 行导出不可回导 | 方案 §6.3、T03/T06 | 0 行不写文件并提示 |
| P3 | C1–C4 事实订正 | 方案 §3.5/§6.1/§7.1、T02/T06 | 按第三节表格订正 |
| P3 | D1–D9 任务卡补齐 | T01/T02/T04/T06/T07 | 按第三节表格补齐 |
