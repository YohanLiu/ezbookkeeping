# Android 离线 App 三项只读能力增强 — 设计方案（v1）

> 日期：2027-01-01 ｜ 目标分支：`android` ｜ 文档性质：纯只读扩展方案（不含代码实现）
> 配套任务拆分：`task/2027-01-android-offline-readonly-extensions-tasks.md`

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
- `startTime` / `endTime` 单位是**秒**。上游按本地日期时间字符串区间过滤：转成本地数值日期时间（`YYYYMMDDHHmm` 或秒等价判断）过滤，本地实现统一按毫秒区间 `transaction_time >= startTime*1000 AND transaction_time < (endTime+1)*1000` 即可满足日常自然日边界（`startTime` 为当天零点秒、`endTime` 为当天 23:59:59 秒时完全等价）；若 `startTime`/`endTime` 为 0 或空则不加上下限。
- 筛选参数（`tagFilter`、`keyword`、`matchMode`）：
  - `transactionQuery.ts` 内部已有 `buildBaseWhere`（含 `tagFilter`（支持 `'none'`、`'1:id1,id2;1:...'` 格式）、`keyword` LIKE 匹配 comment/notes 等逻辑）。**为避免重复实现一套不同的筛选语义，将该函数（或其中 tagFilter/keyword 部分）导出复用**；注意 `buildBaseWhere` 默认加了 `t."type" IN (1,2,3,4)`，统计这里需要 `type IN (2,3,4,5)`，实现时用只取筛选子句的小函数（如把 `tagFilter` 与 `keyword` 过滤拆成导出的小工具函数 `buildTagAndKeywordFilter(req)`），再由统计查询拼上 `deleted=0 AND type IN (2,3,4,5)`。
- `getTransactionStatisticsTrends`：
  - 入参 `{ startYearMonth: 'YYYY-MM', endYearMonth: 'YYYY-MM', tagFilter, keyword, matchMode, useTransactionTimezone }`。
  - 返回 `Array<{ year: number, month: number, items: TransactionStatisticResponseItem[] }>`（`month` 为 1～12）。上游遍历聚合 map 输出，实测只有**存在数据的月份**且按年月升序返回（如 `[(2026, 11), (2026, 12)]`）。
  - 月份归属：根据 `useTransactionTimezone` 决定取每行自己的 `t.timezone_utc_offset` 分钟偏移还是设备固定偏移（`-(new Date().getTimezoneOffset())`），计算 `(t."transaction_time" / 1000 + offsetSec)` 转本地时间得年月，可用 SQL `strftime('%Y', ..., 'unixepoch')` / `'%m'` 或按月份 SQL 范围过滤后分组。

### 3.4 计划交易上游 Go 算法事实
源码位置：`pkg/api/transaction_templates.go` `ScheduledTransactionMonthListHandler` 与 `pkg/models/transaction_template.go`（`GetScheduledTimes`、`IsScheduledOnDate`、`GetScheduledStatus`）及 `pkg/utils/datetimes.go` `GetScheduledTransactionFinalTime`：
- 返回类型：`ScheduledTransactionOccurrenceResponse[]`，元素 **`{ templateId: string, scheduledTime: number }`**，其中 **`scheduledTime` 单位是秒（Unix 秒）**，不是毫秒（组件用 `parseDateTimeFromUnixTime` 消费）。
- 后端筛选模板条件：属于当前用户、`deleted=0`、`template_type = 2`（`TRANSACTION_TEMPLATE_TYPE_SCHEDULE = 2`）、`GetScheduledStatus(now) === ACTIVE(1)`。`GetScheduledStatus` 逻辑：`scheduled_frequency_type === 0` → DISABLED；`scheduled_end_time != null && scheduled_end_time < now` → EXPIRED；其余为 ACTIVE。因此 SQL 查询条件可用：
  `deleted = 0 AND template_type = 2 AND scheduled_frequency_type != 0 AND (scheduled_end_time IS NULL OR scheduled_end_time >= ?)`（参数传 `nowSec`）。
- 当月时间窗口（后端以客户端时区 `clientTimezone` 求当月零点）：`monthStart = 当月1日0点秒`、`monthEnd = 次月1日0点秒`；若 `nowSec > monthStart`，**起点抬升为 `startUnixTime = nowSec`**（即只列出当月剩余未来时间，已经过去的计划时间不再列出；历史月份查询结果可能为空，属上游原生行为）。本地实现用设备当前偏移分钟数（`-(new Date().getTimezoneOffset())`，对可注入偏移的纯函数直接用传入参数）计算这两个秒值。
- `GetScheduledTimes(startTime, endTime)` 单次窗口过滤细节：
  - 若 `scheduled_start_time != null && scheduled_start_time > startTime`，令 `startTime = scheduled_start_time`。
  - 若 `scheduled_end_time != null && scheduled_end_time < endTime - 1`，令 `endTime = scheduled_end_time + 1`。
  - 若 `startTime >= endTime` 返回空。
- 逐日扫描算法（可直接用 `Date.UTC(y, m, d)` 实现日步进避免本地夏令时步长误差）：
  - 起点日：取 `startTime` 对应的 UTC 日期 `y/m/d`，`day0 = Date.UTC(y, m-1, d - 2)`（比窗口起点往前多扫 2 个 UTC 日，覆盖大时区偏移跨界，与上游 `AddDate(0,0,-2)` 一致）。
  - 循环条件：`dayUtcMidnightSec < endTime`，每次加 86400 秒（UTC 日），对每个候选日计算 `finalTimeSec`（见下）：
    1. 计算预期本地时间：上游 `GetScheduledTransactionFinalTime` 中 `referenceTimezone` 用 `scheduled_timezone_utc_offset` 分钟偏移，`expectedLocalUtcMs = (dayUtcMidnightSec + scheduledAt * 60 + refOffsetMinutes * 60) * 1000`（`scheduled_at` 列语义是**一天中的分钟数** 0～1439）。用 `new Date(expectedLocalUtcMs)` 的 `getUTCFullYear/Month/Date/Hours/Minutes` 取得预期日期的 `(Y, M, D, H, Min)`。
    2. 构造模板时区下的实际 Unix 秒：优先使用 IANA 时区名 `scheduled_timezone_name`（非空时）把本地日期时间 `(Y, M, D, H, Min, 0)` 转为 UTC 秒（用 `Intl.DateTimeFormat('en-US', { timeZone, year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', second:'2-digit', hour12:false })` 两次反推偏移法：先按 UTC 猜 `guess = Date.UTC(Y,M-1,D,H,Min,0)`，格式化成模板时区时间算出与 guess 的偏移量，二次修正 `finalUtcMs = Date.UTC(Y,M-1,D,H,Min,0) - offsetMs`，再算一次即可稳定处理 DST）；若 `scheduled_timezone_name` 为空或非法则回退固定偏移 `finalUnixSec = Date.UTC(Y,M-1,D,H,Min,0)/1000 - scheduled_timezone_utc_offset*60`。
    3. 过滤 `finalUnixSec` 不在 `[startTime, endTime)` 内则跳过。
    4. 判定 `IsScheduledOnDate`（`ty` = 该模板本地日期年、`tm` 1-12 月、`td` 日、`weekday` = 该模板本地日期的星期 `0` 周日…`6` 周六，可直接由 `(finalUnixSec + 模板实际偏移秒)*1000` 用 `getUTCDay/getUTCFullYear` 等取值；若用 `scheduled_timezone_name` 可取 Intl 的 `year/month/day/weekday` 部件避免偏移近似）：
       - `frequency_type = 1`（每周）：`scheduled_frequency` 按 `,` 拆成整数数组，包含 `weekday`（`0=Sunday`…`6=Saturday`，对应 Go `time.Weekday()`）即中。
       - `frequency_type = 2`（每月）：遍历数组每个整数 `v`：`v < 0` 时换算为 `maxDayOfMonth(ty, tm) + v + 1`；`v === td` 即中。
       - `frequency_type = 3`（每天）：恒 true。
       - `frequency_type = 4`（每年）：数组中有 `v === tm * 100 + td` 即中（如 `1205` = 12 月 5 日）。
       - `frequency_type = 5`（每 N 天）：要求 `scheduled_start_time` 非空、`frequencyValues.length === 1` 且 `n = frequencyValues[0] > 0`。把 `scheduled_start_time` 转换到同一模板时区的本地日期 `(sy, sm, sd)`，`daysDiff = Math.round((Date.UTC(ty, tm-1, td) - Date.UTC(sy, sm-1, sd)) / 86400000)`，满足 `daysDiff >= 0 && daysDiff % n === 0` 即中。
    5. 命中则收集，去重后按 `scheduledTime` 升序排列，输出 `{ templateId: String(template_id), scheduledTime }`。

### 3.5 CSV 导出上游格式事实
对照 `pkg/converters/default/default_transaction_data_plain_text_converter.go` 与 `data_table_transaction_data_exporter.go` 及真实 `/data/export.csv` 实测：
- 14 列表头逐字固定：
  `Time,Timezone,Type,Category,Sub Category,Account,Account Currency,Amount,Account2,Account2 Currency,Account2 Amount,Geographic Location,Tags,Description`
- 换行 `\n`（LF）；列分隔符 `,`；上游无 BOM，但**手机 WPS/Excel 直接打开无 BOM UTF-8 中文易乱码，本地导出默认加 UTF-8 BOM `\uFEFF`**（在方案中明确记录这一处为移动端体验的刻意小改进，纯函数支持参数开关）。
- 导出范围：上游遍历查询出的交易，跳过「能找到对应 `type=4` 主腿的 `type=5` 第二腿」，再对每笔输出一行。本地统一导出 **`deleted = 0 AND type IN (1, 2, 3, 4)`**（type 1 余额调整 `Type` 列输出 `Balance Modification`，2=`Income`，3=`Expense`，4=`Transfer`），按 `ORDER BY transaction_time DESC, transaction_id DESC`（或上游默认导出顺序——以稳定排序为准，方案定为 `ASC` 或 `DESC` 时保持与查询一致即可，建议 `DESC` 与 App 列表一致）。
- 各列取值规则：
  - `Time`：按该行 `timezone_utc_offset`（分钟）计算当地日期时间 `YYYY-MM-DD HH:MM:SS`。
  - `Timezone`：偏移格式 `+08:00` / `-05:00`（整数分钟转 `±HH:MM`）。
  - `Type`：上表英文标签。
  - `Category`：查 `category_id` 对应分类 `cat`；若 `cat.parent_category_id` 为 `0`（一级分类）则取 `cat.name`，否则取其父分类 `parent.name`；找不到则为空串。
  - `Sub Category`：始终取 `cat.name`（与上游 `getExportedTransactionSubCategoryName` 一致——因此一级分类时 Category 与 Sub Category 相同）。
  - `Account` / `Account Currency` / `Amount`：取该主腿行 `account_id` 对应账户的 `name` 和 `currency`，`Amount` 为该行的 `amount` 分转两位小数字符串（如分 `1805` → `'18.05'`，分 `5` → `'0.05'`，用 BigInt 整除余数拼字符串，禁止浮点除法精度误差）。`amount` 分本身为负时保留负号（后端余额调整或反向流水按原值 `FormatAmount` 处理）。
  - `Account2` / `Account2 Currency` / `Account2 Amount`：**仅当 `type = 4`（转账转出主腿）**时输出 `related_account_id` 对应账户名、币种和 `related_account_amount` 格式化的值；非转账行三列均空串。
  - `Geographic Location`：若 `geo_longitude != 0` 或 `geo_latitude != 0`，输出 `longitude latitude`（两者固定 6 位小数，中间**一个空格**，如 `'120.123456 30.123456'`）；否则空串。
  - `Tags`：按 `transaction_tag_index`（`deleted=0`，按 `tag_index_id` 升序）关联 `transaction_tag`（`deleted=0`）名称，用 `;` 拼接（标签名内的 `;` 替换为空格，与上游一致）。
  - `Description`：该行 `comment` 原文。
  - CSV 转义：字段含 `,`、`"`、`\n`、`\r` 时用双引号包裹，内部 `"` 双写为 `""`（标准 RFC4180）。

### 3.6 落盘目录取舍（为什么写到 `Documents` 而不是 `Download` 根目录）
- 手机为 Android 16（Android 11+ 分区存储），Capacitor `Filesystem` 对公共 `Download` 根目录直接 `writeFile` 会受到 Scoped Storage 限制（需 MediaStore 专用写入，插件未直接暴露该简化 API）。
- Capacitor `Filesystem.writeFile` 写入 **`Directory.Documents`** 对应公共 `Documents`（文档）目录（`/storage/emulated/0/Documents`），Android 11+ 可写且无需运行时存储权限，手机自带「文件管理 → 文档」即可看到。
- 因此本期导出文件命名 `ezbookkeeping-YYYYMMDD-HHmmss.csv` 写入 `Documents`，面板直接提示「已导出到手机 文件管理→文档 目录：文件名（共 N 笔）」。真机验收时用 `adb shell ls -l /sdcard/Documents/` 核对落盘（若插件实际映射路径不同，以 `Filesystem.getUri` 返回的 URI 为准在真机核实并把准确路径写进文档）。

## 4. R1 方案：分类统计 + 收支趋势本地计算

### 4.1 新增模块 `src/offline/repo/statisticsQuery.ts`
导出纯查询函数：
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
实现要点：
- 函数内部 SQL 返回给 JS 的列只取聚合结果（`category_id`/`account_id`/`related_account_id` 均 `CAST AS TEXT`、`SUM` 转字符串或用 BigInt 累加行结果；考虑到 SQLite `SUM` 在超过 int64 才会溢出且单分组金额远小于 int64，**推荐直接取 `SELECT ... "amount"` 行在 JS 用 `BigInt` 累加** 或 SQL `SUM(amount) AS sum_amount` 后用 `String(...)` 归一，保证精确无精度损失；若用 `SUM` 结果在原生桥为 integer 且金额小于 2^53，Number 也是安全的——为稳妥统一用 `CAST(SUM("amount") AS TEXT) AS sum_amount` 再在 JS BigInt 求和，绝对安全）。
- 所有 SELECT 列名带双引号，ID 列全部 `CAST(... AS TEXT)`；参数值中的 ID 字符串直接绑定 `?`。
- `startTime`/`endTime` 缺省或 ≤0 时不加时间限制（满足 `readRoutes.test.ts` 空参数遍历调用不抛错）；返回对象 `startTime`/`endTime` 用入参或 `0` 兜底。
- 趋势接口对非法或缺失的 `startYearMonth`/`endYearMonth`（正则 `/^\d{4}-(0[1-9]|1[0-2])$/`）返回 `[]`，不抛错（空参数遍历安全）；时间窗口换算为 `startSec`/`endSec` 后按 `3.3` 规则分组返回非空月份。

### 4.2 路由接入
- `routeTable.ts`：`LOCAL_READ_METHODS` 新增 `'getTransactionStatistics'`、`'getTransactionStatisticsTrends'`（以及 R3 的 `'getAllTransactions'`），`LOCAL_ROUTE_METHODS` 派生自动更新。`getTransactionStatisticsAssetTrends` **不加**，仍为 `silentReadFallback`。
- `readRoutes.ts`：新增对应 3 个 handler，首行 `const driver = await deps.getDriver();`，调用新 repo 函数并返回结果。
- 更新 `src/offline/adapter/__tests__/readRoutes.test.ts` 中 `'provides exactly the 16 LOCAL_READ_METHODS keys...'`（改名为 19）的遍历调用数组与 `expect(deps.getDriver).toHaveBeenCalledTimes(19)`。

## 5. R2 方案：计划交易本月本地推算

- 新增 `src/offline/repo/scheduledQuery.ts`，内部分两层：
  - 纯函数 `computeTemplateOccurrences(...)`：输入模板字段（`scheduled_frequency_type`、`scheduled_frequency`、`scheduled_at`、`scheduled_start_time`、`scheduled_end_time`、`scheduled_timezone_name`、`scheduled_timezone_utc_offset`）、窗口起止秒与参考时区偏移，按 §3.4 规则返回命中 Unix 秒数组（纯函数方便不依赖数据库充分单测）。
  - 导出 `queryScheduledOccurrencesInMonthLocal(driver, params?: { year?: number; month?: number }, options?: { nowSec?: number; localOffsetMinutes?: number })`：首行查 `driver`（由 `readRoutes` 保证先 `getDriver`）；非法 `year/month` 或 `params` 缺省时按当前时间年月兜底（保证 `readRoutes.test.ts` 空参数调用正常 resolve）。查询 SQL：
    `SELECT CAST("template_id" AS TEXT) AS "template_id", "scheduled_frequency_type", "scheduled_frequency", "scheduled_start_time", "scheduled_end_time", "scheduled_at", "scheduled_timezone_name", "scheduled_timezone_utc_offset" FROM "transaction_template" WHERE "deleted" = 0 AND "template_type" = 2 AND "scheduled_frequency_type" != 0 AND ("scheduled_end_time" IS NULL OR "scheduled_end_time" >= ?)`（`?` 绑定 `nowSec`）。
- `readRoutes.ts` 的 `getScheduledTransactionsInMonth` 改为调用该函数（传 `params?.year` / `params?.month`），删除对 `getScheduledInMonthLocalResult` 的 import。`templateVo.ts` 本身不改。

## 6. R3 方案：全量流水查询与 CSV 导出

### 6.1 全量流水查询接口
- 在 `src/offline/repo/transactionQuery.ts` 新增 `queryAllTransactionsLocal(driver, req?: { type?: number | string; startTime?: number | string; endTime?: number | string; tagFilter?: string; keyword?: string; matchMode?: number }): Promise<TransactionInfoResponse[]>`：
  - 复用已加的 `SELECT_FROM_TRANSACTION_T_SQL`（含全量 ID `CAST AS TEXT`），过滤 `deleted=0 AND type IN (1,2,3,4)`，支持可选时间上下限（`startTime`/`endTime` 为秒则 ×1000 转毫秒）与复用的 tag/keyword 过滤，按 `ORDER BY t."transaction_time" DESC, t."transaction_id" DESC` 排序后交给 `toTransactionInfoVOs`（`getDriver` 由 handler 保证先调）。
- 接入 `LOCAL_READ_METHODS` 与 `readRoutes.ts`（同 R1 一起把数量从 16 改为 **19**：新增 `getAllTransactions`、`getTransactionStatistics`、`getTransactionStatisticsTrends`）。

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
    includeBom?: boolean; // 默认 true
}): string;
```
- 行遍历 `input.rows`（已过滤 `type IN (1,2,3,4)` 且未软删，调用方保证），完全按 §3.5 的列映射与转义规则生成。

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
- `src/offline/platform/capacitor.ts` 实现该方法（在文件内新增 `import { Filesystem, Directory, Encoding } from '@capacitor/filesystem'` 或复用文件里已有的 `Filesystem` import，补充 `Directory`/`Encoding` 若未 import；并在 `createCapacitorPlatform()` 返回对象中挂上实现）：
  - 调 `Filesystem.writeFile({ path: fileName, data: content, directory: Directory.Documents, encoding: Encoding.UTF8, recursive: true })`，再取返回的 `uri`（`writeFile` 结果本身含 `uri`，直接用其 `uri` 或 `Filesystem.getUri`）返回 `{ uri }`。
  - 文件名为纯文件名（如 `ezbookkeeping-20270101-011500.csv`），不要拼路径或 `..`。
- `src/offline/platform/memory.ts` 可选实现 `writePublicDocumentText`（存到内存 Map 供测试断言即可，或返回 `{ uri: 'memory://' + fileName }`）。
- 检查 `src/offline/platform/__tests__/ports.test.ts` 若有枚举接口属性的断言，跑测试时按结果同步更新。
- 新建 `src/offline/export/exportCsv.ts` 纯编排函数（接收显式注入的 `writePublicFile` 函数参数，**不在本文件 import `platform/capacitor`**）：
  ```ts
  export async function exportLocalTransactionsCsv(deps: {
      getDriver: () => Promise<SqliteDriver>;
      writePublicFile: (fileName: string, content: string) => Promise<{ uri: string }>;
  }, now?: Date): Promise<{ fileName: string; uri: string; rowCount: number }>
  ```
  - 内部用 `getDriver()` 查询本地全部非删主腿交易及 ID CAST、账户/分类/标签映射，调 `csv.ts` 生成内容，调 `deps.writePublicFile(fileName, content)` 落盘并返回统计。
  - 若 `deps` 未传 `writePublicFile` 时给一个清晰报错提示；在 `SyncStatusPanel.vue` 中通过 `runtime.ts` 已暴露的 `getOfflinePlatform()` 取 `platform.writePublicDocumentText`，缺失时按钮提示不支持（仅浏览器非原生环境才缺，安卓原生包必有）。

## 7. UI 联动调整

### 7.1 `SyncStatusPanel.vue`（导出按钮）
- 在 `.ebk-panel-actions` 操作按钮组中，「运行本地库自检」之后增加第三个按钮 **「导出流水 CSV」**（复用现有 `.ebk-p-btn` 样式，注意不要受全局 `button{width:100%}` 异常影响——现有 `.ebk-p-btn` 全宽堆叠样式正常）。
- 新增本地 `ref` 状态：`exportingCsv`（布尔，防重复点击）与 `exportCsvMessage`（成功显示绿色/普通文字、失败显示 `ebk-panel-error` 样式行）。
- 成功提示文案：`已导出 <fileName>（<rowCount> 笔），请到手机「文件管理 → 文档」查看`。失败提示显示具体 `Error.message`（例如未同步数据/写入权限异常）。

### 7.2 `overview.ts` 与 `OverviewWidget.vue`（首页分类统计放开）
- `src/stores/overview.ts` `loadTransactionCategoryStatistics`：**移除 `if (isOfflineMode()) { ... return Promise.resolve(emptyResult) }` 整块离线空短路**，使其自然走下方原有 `services.getTransactionStatistics` 调用（离线模式下由 Proxy 路由到本地新实现）。保留 `loadTransactionAssetTrends` 的离线短路不动。
- `src/views/mobile/overview/OverviewWidget.vue`：分类排行卡片现在展示真实本地数据，**移除之前在分类排行卡片下方加的 `<f7-card v-if="offlineMode">离线模式下分类统计暂不在本地计算…</f7-card>` 提示块**（模板恢复为直接 `<expense-category-ranking-widget ... />`），并清理不再使用的 `offlineMode` 变量与 `isOfflineMode` import（若无其他引用）。
- `src/views/desktop/overview/OverviewWidget.vue`：桌面端 `ExpenseCategoryRanking` 同样移除离线提示，`NetAssetsTrend`（资产趋势本期仍未适配）**保留提示**（或者把提示文案改为「离线模式下资产趋势暂不在本地计算，请回网页版查看完整统计。」保持不变）；清理无用的 `offlineMode` 若不再被引用则一并清理，仍被 `NetAssetsTrend` 引用则保留。
- 同步检查 `SyncStatusPanel.vue` 内说明文案「分类统计、资产趋势等复杂统计请回网页版查看」：改成「资产趋势等复杂报表请回网页版查看」（**该文件归任务 T06 修改**，任务 T05 不碰）。
- 更新 `src/offline/adapter/__tests__/overviewLocal.test.ts`：把第一处测试改为「离线模式下分类统计正常调用 services.getTransactionStatistics（由本地路由接管）而资产趋势仍短路返回空且不调用 services」。

## 8. 架构与构建约束（红线）

1. 根 `package.json` / `package-lock.json` / `tsconfig.json` **零改动**；不新增 npm 依赖。
2. 除 `src/offline/platform/capacitor.ts` 外，`src/offline/` 其他新增/修改文件**一律不得 import `@capacitor/*`**；`SyncStatusPanel.vue` 也不直接 import `@capacitor/*`。
3. 所有把 ID 列带回 JS 的 SQL 必须 `CAST(... AS TEXT)`（见 §3.2）。
4. 单条 SQL `run`/`exec` 走现有 `driver` 封装（已处理原生 `transaction=false` 与 BLOB Buffer JSON），不要在新增模块里绕过 `SqliteDriver` 直连插件。
5. 金额累加与 CSV 分转元格式化必须用 BigInt，禁止浮点运算。
6. 测试期间**不动 `templateVo.ts`**，不破坏 `templateVo.test.ts`；新增方法参数做默认值兜底，确保 `readRoutes.test.ts` 遍历调用不抛错。

## 9. 验收标准与真机验证清单

### 9.1 自动化验收（全部通过才算编码完成）
```bash
npx vue-tsc --noEmit
npx eslint src/offline/repo/statisticsQuery.ts src/offline/repo/scheduledQuery.ts src/offline/export src/offline/adapter src/stores/overview.ts src/offline/ui/SyncStatusPanel.vue
npx vitest run src/offline
# 普通网页版构建不受破坏（验证 platform 桩仍有效）：
NODE_ENV=production npx vite build
```
另外跑 `bash sync-daemon/scripts/check-privacy.sh` 确保脱敏合规；文档不写入真实桶名、密钥与真实账目明细（截图只用于本地查看、验证后删除，不提交进 git）。

### 9.2 真机验收清单（`adb install -r` 覆盖安装，保留现有配置与数据）
1. 手机连接电脑并解锁，`ANDROID_SERIAL=<真机序列号> bash android-app/scripts/install-apk.sh` 安装新包（确认不是装到 `emulator-5554` 模拟器）。
2. **分类统计**：进入「统计」tab，默认「一级分类支出」饼图不再显示「没有数据」；底部日期区间正常显示起止日期；切换「支出/收入/分类排行/收支趋势（趋势分析）」均有数据与图形。切换日期范围到 `2026年12月` 时，合计与列表页月度合计完全一致（抽样核对支出与收入总额对拍通过），点某一分类能跳到对应明细列表。
3. **首页联动**：回首页若布局挂了分类排行卡片，能看到真实分类占比与金额；无报错 toast。资产趋势卡片仍为离线空态并保留提示（符合预期）。
4. **计划交易**：若账户里已配置计划模板，「本月计划交易」日历显示本月剩余未来时间点；无计划模板时显示空但不报错（`logcat` 无 Uncaught 异常）。单测覆盖五种频率算法。
5. **导出 CSV**：在「本地同步」面板点「导出流水 CSV」，稍等出现成功提示与文件名/笔数（笔数应与本地主腿非删流水数基本一致）；电脑执行 `adb shell ls -l /sdcard/Documents/ | grep ezbookkeeping`（或按 `getUri` 返回的实际路径核对）确认文件存在且大小非 0。可选抽几行核对表头与金额格式（含真实金额的文件核对完即删除临时副本，不上传公开处）。
6. 更新 `README.android.md` §7 对照表（把这三项从「未适配/静默空」改为「已本地支持」，标注资产趋势/其余项仍未适配）及 `docs/android-offline-deployment.md` FAQ 中相关条目。
