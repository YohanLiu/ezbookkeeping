/**
 * Local read routes (A25, plan §6.4 / §7.1.1, task A25).
 *
 * - Every method's first line awaits `deps.getDriver()` (production passes `getDbReady`) so cold-start
 *   concurrent reads wait for local DB migration/readiness instead of reading an empty/unmigrated DB.
 * - Every method resolves the business `result` value itself (A27 wraps with `okResponse` and
 *   converts thrown/rejected errors via `runLocalCall` into local business rejects).
 * - Return shapes match `src/lib/services.ts` `ApiResponse<T>` generic `T` exactly (arrays stay
 *   arrays, maps stay maps, `{items}` wrappers only where `T` declares them).
 * - `getTransaction` / `getTransactionTemplate` throw plain `Error` on missing rows so A27
 *   `runLocalCall` turns them into local rejects; `getAccount` relies on `getAccountVOById` throwing.
 */

import type { AccountInfoResponse } from '@/models/account.ts';
import type { TransactionCategoryInfoResponse } from '@/models/transaction_category.ts';
import type { TransactionTagInfoResponse } from '@/models/transaction_tag.ts';
import type { TransactionTagGroupInfoResponse } from '@/models/transaction_tag_group.ts';
import type { ScheduledTransactionOccurrenceResponse, TransactionTemplateInfoResponse } from '@/models/transaction_template.ts';
import type {
    TransactionAmountsRequestParams,
    TransactionAmountsResponse,
    TransactionDailyAmountsRequest,
    TransactionDailyAmountsResponseItem,
    TransactionInfoPageWrapperResponse,
    TransactionStatisticResponse,
    TransactionStatisticTrendsResponseItem,
    TransactionInfoPageWrapperResponse2,
    TransactionInfoResponse,
    TransactionUnreconciledCountRequest,
    TransactionUnreconciledCountResponse
} from '@/models/transaction.ts';
import type { UserProfileResponse } from '@/models/user.ts';
import type { UserCustomIconListResponse } from '@/models/user_custom_icon.ts';
import type { TransactionPictureInfoBasicResponse } from '@/models/transaction_picture_info.ts';
import type { SqliteDriver } from '../db/driver.ts';
import { listAccountVOs, getAccountVOById } from '../repo/accountVo.ts';
import { listCategoryVOMap, listTagVOs, listTagGroupVOs } from '../repo/catalogVo.ts';
import { getProfileVO, getCustomIconsVO } from '../repo/profileVo.ts';
import { listTemplateVOs, getTemplateVOById } from '../repo/templateVo.ts';
import {
    queryTransactionsPage,
    queryTransactionsByMonth,
    getTransactionVODetail,
    queryAllTransactionsLocal
} from '../repo/transactionQuery.ts';
import type { QueryTransactionsPageRequest, QueryTransactionsByMonthRequest } from '../repo/transactionQuery.ts';
import { aggregateTransactionAmounts, aggregateTransactionDailyAmounts } from '../repo/overviewAmounts.ts';
import { aggregateUnreconciledCounts } from '../repo/overviewUnreconciled.ts';
import { queryTransactionStatisticsLocal, queryTransactionStatisticsTrendsLocal } from '../repo/statisticsQuery.ts';
import { queryScheduledOccurrencesInMonthLocal } from '../repo/scheduledQuery.ts';

export interface ReadRoutesDeps {
    getDriver: () => Promise<SqliteDriver>;
    resolvePictures: (mainLocalOrServerId: string) => Promise<TransactionPictureInfoBasicResponse[] | undefined>;
}

export function createReadRoutes(
    deps: ReadRoutesDeps
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- A25 spec-pinned heterogeneous route map signature
): Record<string, (...args: any[]) => Promise<unknown>> {
    return {
        getAllAccounts: async (params?: { visibleOnly?: boolean }): Promise<AccountInfoResponse[]> => {
            const driver = await deps.getDriver();
            return listAccountVOs(driver, { visibleOnly: params?.visibleOnly === true });
        },

        getAccount: async (params: { id: string }): Promise<AccountInfoResponse> => {
            const driver = await deps.getDriver();
            return getAccountVOById(driver, String(params?.id ?? ''));
        },

        getAllTransactionCategories: async (): Promise<Record<number, TransactionCategoryInfoResponse[]>> => {
            const driver = await deps.getDriver();
            return listCategoryVOMap(driver);
        },

        getAllTransactionTags: async (): Promise<TransactionTagInfoResponse[]> => {
            const driver = await deps.getDriver();
            return listTagVOs(driver);
        },

        getAllTransactionTagGroups: async (): Promise<TransactionTagGroupInfoResponse[]> => {
            const driver = await deps.getDriver();
            return listTagGroupVOs(driver);
        },

        getAllTransactionTemplates: async (params?: {
            templateType?: number;
            scheduledStatus?: number;
        }): Promise<TransactionTemplateInfoResponse[]> => {
            const driver = await deps.getDriver();
            return listTemplateVOs(driver, {
                templateType: params?.templateType,
                scheduledStatus: params?.scheduledStatus
            });
        },

        getTransactionTemplate: async (params: { id: string }): Promise<TransactionTemplateInfoResponse> => {
            const driver = await deps.getDriver();
            const id = String(params?.id ?? '');
            const vo = await getTemplateVOById(driver, id);
            if (!vo) {
                throw new Error(`Transaction template not found: ${id}`);
            }
            return vo;
        },

        getTransactions: async (
            req?: QueryTransactionsPageRequest
        ): Promise<TransactionInfoPageWrapperResponse> => {
            const driver = await deps.getDriver();
            const page = await queryTransactionsPage(driver, req ?? {}, {
                resolvePictures: req?.withPictures ? deps.resolvePictures : undefined
            });
            // Plan §7.1.1: runtime `nextTimeSequenceId` is a decimal string (upstream `json:",string"`),
            // while `TransactionInfoPageWrapperResponse.nextTimeSequenceId` is typed `number` only as a
            // stale TS annotation; store passes it straight back as `maxTime` (which accepts string).
            // `totalCount` is always a JS number and only present when `withCount` is true.
            return {
                items: page.items,
                ...(page.nextTimeSequenceId !== undefined
                    ? { nextTimeSequenceId: page.nextTimeSequenceId as unknown as number }
                    : {}),
                ...(page.totalCount !== undefined ? { totalCount: page.totalCount } : {})
            };
        },

        getAllTransactionsByMonth: async (
            req: QueryTransactionsByMonthRequest
        ): Promise<TransactionInfoPageWrapperResponse2> => {
            const driver = await deps.getDriver();
            return queryTransactionsByMonth(driver, req, {
                resolvePictures: req?.withPictures ? deps.resolvePictures : undefined
            });
        },

        getTransaction: async (params: {
            id: string;
            withPictures?: boolean;
            withNotes?: boolean;
        }): Promise<TransactionInfoResponse> => {
            const driver = await deps.getDriver();
            const includePictures = params?.withPictures !== false;
            const vo = await getTransactionVODetail(
                driver,
                String(params?.id ?? ''),
                includePictures ? { resolvePictures: deps.resolvePictures } : undefined
            );
            if (!vo) {
                throw new Error(`Transaction not found: ${String(params?.id ?? '')}`);
            }
            return vo;
        },

        getTransactionAmounts: async (
            params: TransactionAmountsRequestParams,
            excludeAccountIds: string[],
            excludeCategoryIds: string[],
            tagFilter: string
        ): Promise<TransactionAmountsResponse> => {
            const driver = await deps.getDriver();
            return aggregateTransactionAmounts(
                driver,
                params ?? ({ useTransactionTimezone: false } as TransactionAmountsRequestParams),
                Array.isArray(excludeAccountIds) ? excludeAccountIds : [],
                Array.isArray(excludeCategoryIds) ? excludeCategoryIds : [],
                typeof tagFilter === 'string' ? tagFilter : ''
            );
        },

        getUnreconciledTransactionCounts: async (
            req?: TransactionUnreconciledCountRequest
        ): Promise<TransactionUnreconciledCountResponse> => {
            const driver = await deps.getDriver();
            return aggregateUnreconciledCounts(driver, req ?? { accountIds: [] });
        },

        getTransactionDailyAmounts: async (
            req: TransactionDailyAmountsRequest
        ): Promise<TransactionDailyAmountsResponseItem[]> => {
            const driver = await deps.getDriver();
            return aggregateTransactionDailyAmounts(driver, req);
        },

        getProfile: async (): Promise<UserProfileResponse> => {
            const driver = await deps.getDriver();
            return getProfileVO(driver);
        },

        getAllUserCustomIcons: async (): Promise<UserCustomIconListResponse> => {
            const driver = await deps.getDriver();
            void driver;
            return getCustomIconsVO();
        },

        getAllTransactions: async (req?: Parameters<typeof queryAllTransactionsLocal>[1]): Promise<TransactionInfoResponse[]> => {
            const driver = await deps.getDriver();
            return queryAllTransactionsLocal(driver, req ?? {}, {
                resolvePictures: req?.withPictures ? deps.resolvePictures : undefined
            });
        },

        getTransactionStatistics: async (req?: Parameters<typeof queryTransactionStatisticsLocal>[1]): Promise<TransactionStatisticResponse> => {
            const driver = await deps.getDriver();
            return queryTransactionStatisticsLocal(driver, req ?? {});
        },

        getTransactionStatisticsTrends: async (req?: Parameters<typeof queryTransactionStatisticsTrendsLocal>[1]): Promise<TransactionStatisticTrendsResponseItem[]> => {
            const driver = await deps.getDriver();
            return queryTransactionStatisticsTrendsLocal(driver, req ?? {});
        },

        getScheduledTransactionsInMonth: async (params?: { year?: number; month?: number }): Promise<ScheduledTransactionOccurrenceResponse[]> => {
            const driver = await deps.getDriver();
            return queryScheduledOccurrencesInMonthLocal(driver, { year: params?.year, month: params?.month });
        }
    };
}
