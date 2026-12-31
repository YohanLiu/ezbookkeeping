/**
 * Local transaction write routes for offline mode (A26, D26, D27, plan §7.3).
 *
 * - All methods return business `result` values directly (`TransactionInfoResponse` VO or `boolean`);
 *   A27 `route.ts` wraps them with `okResponse` via `runLocalCall` and converts thrown errors into
 *   `rejectLocal` local rejects. ZERO network calls are made here.
 * - `addTransaction` resolves `draftpic:` tokens into full `OfflinePictureLocalItem[]` stored in
 *   `outbox.offline_pictures_json` while `payload.pictureIds` is forced to `[]`.
 * - `modifyTransaction` / `deleteTransaction` only succeed on negative local IDs whose outbox row is
 *   `status='pending' AND pushed_once=0` (re-checked inside A08's transaction; otherwise throws with
 *   `code === DRAFT_NOT_EDITABLE`).
 */

import type {
    TransactionCreateRequest,
    TransactionDeleteRequest,
    TransactionInfoResponse,
    TransactionModifyRequest
} from '../../models/transaction.ts';
import type { TransactionPictureInfoBasicResponse } from '../../models/transaction_picture_info.ts';
import type { SqliteDriver } from '../db/driver.ts';
import { createLocalTransaction } from '../outbox/create.ts';
import { deleteLocalDraft, modifyLocalDraft } from '../outbox/draftEdit.ts';
import { deleteLocalFileIfUnreferenced } from '../pictures/localStore.ts';
import { parseLocalPictureItems } from '../pictures/uploadQueue.ts';
import { createPictureResolver } from '../pictures/urlResolver.ts';
import type { Platform } from '../platform/ports.ts';
import type { OfflinePictureLocalItem } from '../protocol/types.ts';
import { getTransactionVODetail } from '../repo/transactionQuery.ts';
import { generateUuid } from '../outbox/ids.ts';
import type { DraftPicturePool, PoolGetDriver } from './draftPicturePool.ts';
import type { PictureWriteRoutes } from './pictureWriteRoutes.ts';
import { createPictureWriteRoutes } from './pictureWriteRoutes.ts';

export type ResolvePicturesFn = (
    transactionId: string
) => Promise<TransactionPictureInfoBasicResponse[] | undefined>;

export interface WriteRoutesDeps {
    getDriver: PoolGetDriver;
    pool: DraftPicturePool;
    platform: Platform;
    resolvePictures?: ResolvePicturesFn;
}

export interface WriteRoutes {
    addTransaction(req: TransactionCreateRequest): Promise<TransactionInfoResponse>;
    modifyTransaction(req: TransactionModifyRequest): Promise<TransactionInfoResponse>;
    deleteTransaction(req: TransactionDeleteRequest): Promise<boolean>;
    uploadTransactionPicture: PictureWriteRoutes['uploadTransactionPicture'];
    removeUnusedTransactionPicture: PictureWriteRoutes['removeUnusedTransactionPicture'];
}

/**
 * Creates a local-only `resolvePictures` function (`(transactionId: string) => Promise<... | undefined>`)
 * using A07's three-layer picture resolver restricted to local layers (never fetches Mac URLs online).
 */
export function createLocalDraftResolvePictures(
    platform: Platform,
    getDriver: PoolGetDriver
): ResolvePicturesFn {
    const resolver = createPictureResolver({
        driver: async (): Promise<SqliteDriver> => await getDriver(),
        platform,
        isMacPictureFetchAvailable: () => false,
        fetchServerPictureUrls: async () => null
    });
    return (transactionId: string) => resolver.resolvePicturesForMain(transactionId);
}

async function readOutboxPicturesForLocalId(
    driver: SqliteDriver,
    localId: string
): Promise<OfflinePictureLocalItem[]> {
    const rows = await driver.query<{ offline_pictures_json: string | null }>(
        'SELECT "offline_pictures_json" FROM "outbox" WHERE "local_id" = ? ORDER BY "seq" DESC',
        [localId]
    );
    const first = rows[0];
    return first ? parseLocalPictureItems(first.offline_pictures_json) : [];
}

export function createWriteRoutes(deps: WriteRoutesDeps): WriteRoutes {
    const pictureRoutes = createPictureWriteRoutes({
        getDriver: deps.getDriver,
        pool: deps.pool
    });
    const resolvePictures: ResolvePicturesFn =
        deps.resolvePictures ?? createLocalDraftResolvePictures(deps.platform, deps.getDriver);

    async function requireVODetail(driver: SqliteDriver, localId: string): Promise<TransactionInfoResponse> {
        const vo = await getTransactionVODetail(driver, localId, { resolvePictures });
        if (!vo) {
            throw new Error(`Local transaction ${localId} VO not found after write`);
        }
        return vo;
    }

    return {
        async addTransaction(req: TransactionCreateRequest): Promise<TransactionInfoResponse> {
            if (!req || typeof req !== 'object') {
                throw new Error('addTransaction requires a TransactionCreateRequest object');
            }
            const driver = await deps.getDriver();
            const tokens = req.pictureIds ?? [];
            const items = await deps.pool.resolveTokensToItems(driver, tokens);

            const clientSessionId =
                typeof req.clientSessionId === 'string' && req.clientSessionId.trim() !== ''
                    ? req.clientSessionId
                    : generateUuid();
            const payload: TransactionCreateRequest = {
                ...req,
                clientSessionId,
                pictureIds: []
            };

            // On failure createLocalTransaction rolls back and pool mappings/files stay untouched.
            const { localId } = await createLocalTransaction(driver, {
                payload,
                offlinePictures: items
            });

            for (const token of Array.from(new Set(tokens))) {
                try {
                    await deps.pool.removeTokenKeepFile(token);
                } catch {
                    // Pool mapping cleanup is best-effort; local files must stay for preview.
                }
            }

            return requireVODetail(driver, localId);
        },

        async modifyTransaction(req: TransactionModifyRequest): Promise<TransactionInfoResponse> {
            if (!req || typeof req !== 'object') {
                throw new Error('modifyTransaction requires a TransactionModifyRequest object');
            }
            const driver = await deps.getDriver();
            const localId = String(req.id ?? '');
            const oldItems = await readOutboxPicturesForLocalId(driver, localId);

            // Explicit `pictureIds` array replaces draft pictures; omitted (`undefined`) preserves them.
            const items = req.pictureIds === undefined
                ? undefined
                : await deps.pool.resolveTokensToItems(driver, req.pictureIds);

            await modifyLocalDraft(driver, req, items);

            const effectiveNewItems = items ?? oldItems;
            const keptPaths = new Set(effectiveNewItems.map((it) => it.localPath));
            for (const oldItem of oldItems) {
                if (!keptPaths.has(oldItem.localPath)) {
                    try {
                        await deleteLocalFileIfUnreferenced(driver, deps.platform, oldItem.localPath);
                    } catch {
                        // Local file cleanup failure never fails the committed draft edit.
                    }
                }
            }

            if (Array.isArray(req.pictureIds)) {
                for (const token of Array.from(new Set(req.pictureIds))) {
                    try {
                        await deps.pool.removeTokenKeepFile(token);
                    } catch {
                        // Best-effort pool mapping cleanup; file is kept while referenced by outbox.
                    }
                }
            }

            return requireVODetail(driver, localId);
        },

        async deleteTransaction(req: TransactionDeleteRequest): Promise<boolean> {
            if (!req || typeof req !== 'object') {
                throw new Error('deleteTransaction requires a TransactionDeleteRequest object');
            }
            const driver = await deps.getDriver();
            const { removedPictures } = await deleteLocalDraft(driver, String(req.id ?? ''));

            for (const item of removedPictures) {
                try {
                    await deleteLocalFileIfUnreferenced(driver, deps.platform, item.localPath);
                    await deps.pool.removeTokenKeepFile(`draftpic:${item.sha256.slice(0, 24)}`);
                } catch {
                    // Local file / pool cleanup failure never fails the committed draft deletion.
                }
            }

            return true;
        },

        uploadTransactionPicture: pictureRoutes.uploadTransactionPicture,
        removeUnusedTransactionPicture: pictureRoutes.removeUnusedTransactionPicture
    };
}
