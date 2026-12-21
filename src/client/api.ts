import { hc, type InferResponseType } from 'hono/client';
import type { AppType } from '../server/app.js';
import { createDemoFetch } from './demo/index.js';
import type {
  ClientFileRecord,
  ClientFolder,
  ShareExecuteResult,
  ShareInspectResponse,
  StoredShareLink,
} from './types.js';

export const client = hc<AppType>('/', __DEMO_MODE__ ? { fetch: createDemoFetch() } : undefined);

export type FileRecord = InferResponseType<typeof client.api.files.$get, 200>['files'][number];
export type FolderRecord = InferResponseType<typeof client.api.folders.$get, 200>['folders'][number];

export {
  authorizeDemoAccount,
  recordDemoDownload,
  resetDemoState,
  runDemoBatchDownload,
  runDemoUpload,
  subscribeDemoSync,
  type DemoAuthorizeResult,
  type DemoBatchDownloadResult,
  type DemoDownloadTargetInput,
  type DemoSyncEvent,
  type DemoSyncEventType,
  type DemoUploadParams,
  type DemoUploadResult,
} from './demo/index.js';

type AssertAssignable<T extends U, U> = T;
export type VerifiedRpcContract = [
  AssertAssignable<FileRecord, ClientFileRecord>,
  AssertAssignable<FolderRecord, ClientFolder>,
  AssertAssignable<InferResponseType<typeof client.api.share.execute.$post, 200>, ShareExecuteResult>,
  AssertAssignable<ShareExecuteResult, InferResponseType<typeof client.api.share.execute.$post, 200>>,
  AssertAssignable<InferResponseType<typeof client.api.share.links.$get, 200>['links'][number], StoredShareLink>,
  AssertAssignable<StoredShareLink, InferResponseType<typeof client.api.share.links.$get, 200>['links'][number]>,
  AssertAssignable<InferResponseType<typeof client.api.share.inspect.$post, 200>, ShareInspectResponse>,
  AssertAssignable<ShareInspectResponse, InferResponseType<typeof client.api.share.inspect.$post, 200>>,
];

