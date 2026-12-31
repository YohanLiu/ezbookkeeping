/**
 * Local picture write routes for offline mode (A26, §1.4 item 5, D27).
 *
 * - `uploadTransactionPicture` saves into private app storage via the draft picture pool and returns
 *   `{ pictureId: 'draftpic:<sha256前24>', originalUrl: <local webview URI> }` — never uploads to backend.
 * - `removeUnusedTransactionPicture` only handles `draftpic:` tokens; server picture IDs are locally
 *   rejected with a clear message and NEVER sent to the backend.
 */

import type { DraftPictureFileInput, DraftPicturePool, PoolGetDriver } from './draftPicturePool.ts';
import { isDraftPictureId } from '../pictures/localStore.ts';
import type {
    TransactionPictureInfoBasicResponse,
    TransactionPictureUnusedDeleteRequest
} from '../../models/transaction_picture_info.ts';

export interface PictureWriteRoutesDeps {
    getDriver: PoolGetDriver;
    pool: DraftPicturePool;
}

export interface UploadTransactionPictureRouteRequest {
    pictureFile: DraftPictureFileInput;
    clientSessionId?: string;
}

export interface PictureWriteRoutes {
    uploadTransactionPicture(
        req: UploadTransactionPictureRouteRequest
    ): Promise<TransactionPictureInfoBasicResponse>;
    removeUnusedTransactionPicture(req: TransactionPictureUnusedDeleteRequest): Promise<boolean>;
}

export const SERVER_PICTURE_DELETE_LOCAL_MESSAGE = '服务端已上传图片的删除请到网页版操作';

export function createPictureWriteRoutes(deps: PictureWriteRoutesDeps): PictureWriteRoutes {
    return {
        async uploadTransactionPicture(
            req: UploadTransactionPictureRouteRequest
        ): Promise<TransactionPictureInfoBasicResponse> {
            if (!req || !req.pictureFile) {
                throw new Error('uploadTransactionPicture requires pictureFile');
            }
            return deps.pool.addDraftPicture({
                pictureFile: req.pictureFile,
                clientSessionId: req.clientSessionId
            });
        },

        async removeUnusedTransactionPicture(
            req: TransactionPictureUnusedDeleteRequest
        ): Promise<boolean> {
            const id = req && typeof req.id === 'string' ? req.id : '';
            if (!isDraftPictureId(id)) {
                throw Object.assign(new Error(SERVER_PICTURE_DELETE_LOCAL_MESSAGE), {
                    code: 'SERVER_PICTURE_DELETE_UNSUPPORTED'
                });
            }
            const driver = await deps.getDriver();
            return deps.pool.removeUnusedDraftPicture(driver, id);
        }
    };
}
