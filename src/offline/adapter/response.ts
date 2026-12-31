import type { AxiosResponse } from 'axios';

import type { ApiResponse } from '@/core/api.ts';

export interface LocalRejectOptions {
    errorCode?: number;
    silent?: boolean;
    code?: string;
}

export interface LocalRejectError {
    message: string;
    processed: boolean;
    code?: string;
    response?: {
        data: {
            success: false;
            errorCode: number;
            errorMessage: string;
        };
    };
}

export function okResponse<T>(result: T): AxiosResponse<ApiResponse<T>> {
    return {
        data: { success: true, result },
        status: 200,
        statusText: 'OK',
        headers: {},
        config: {} as AxiosResponse<ApiResponse<T>>['config']
    };
}

export function rejectLocal(message: string, options?: LocalRejectOptions): Promise<never> {
    if (options?.silent) {
        return Promise.reject({
            message,
            processed: true,
            code: options.code
        } satisfies LocalRejectError);
    }

    return Promise.reject({
        message,
        processed: false,
        code: options?.code,
        response: {
            data: {
                success: false,
                errorCode: options?.errorCode ?? 0,
                errorMessage: message
            }
        }
    } satisfies LocalRejectError);
}

export function runLocalCall<T>(fn: () => Promise<T>): Promise<AxiosResponse<ApiResponse<T>>> {
    return Promise.resolve()
        .then(fn)
        .then(okResponse)
        .catch((err: unknown) => {
            if (err && typeof err === 'object' && 'processed' in err) {
                const processed = (err as { processed?: unknown }).processed;
                if (typeof processed === 'number' || typeof processed === 'boolean') {
                    return Promise.reject(err);
                }
            }

            const message = err instanceof Error && err.message
                ? err.message
                : (err && typeof err === 'object' && 'message' in err && typeof (err as { message?: unknown }).message === 'string'
                    ? (err as { message: string }).message
                    : String(err ?? 'Unknown local error'));
            const code = err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
                ? (err as { code: string }).code
                : undefined;

            return rejectLocal(message, { code });
        });
}
