export type ServiceMethodCategory = 'local' | 'passthrough' | 'blocked' | 'silentReadFallback';

export const LOCAL_READ_METHODS = [
    'getAllAccounts',
    'getAccount',
    'getAllTransactionCategories',
    'getAllTransactionTags',
    'getAllTransactionTagGroups',
    'getAllTransactionTemplates',
    'getTransactionTemplate',
    'getTransactions',
    'getAllTransactionsByMonth',
    'getAllTransactions',
    'getTransaction',
    'getTransactionAmounts',
    'getUnreconciledTransactionCounts',
    'getTransactionDailyAmounts',
    'getTransactionStatistics',
    'getTransactionStatisticsTrends',
    'getProfile',
    'getAllUserCustomIcons',
    'getScheduledTransactionsInMonth'
] as const;

export const LOCAL_WRITE_METHODS = [
    'addTransaction',
    'modifyTransaction',
    'deleteTransaction',
    'uploadTransactionPicture',
    'removeUnusedTransactionPicture'
] as const;

export const LOCAL_ROUTE_METHODS: readonly string[] = [...LOCAL_READ_METHODS, ...LOCAL_WRITE_METHODS];

export const LOCAL_PASSTHROUGH_METHODS: readonly string[] = ['setLocale'];

export function classifyServiceMethod(name: string): ServiceMethodCategory {
    if (LOCAL_ROUTE_METHODS.includes(name)) {
        return 'local';
    }

    if (LOCAL_PASSTHROUGH_METHODS.includes(name)) {
        return 'passthrough';
    }

    if (name.startsWith('get') || name.startsWith('query')) {
        return 'silentReadFallback';
    }

    return 'blocked';
}
