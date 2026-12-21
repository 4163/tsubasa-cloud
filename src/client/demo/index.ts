export { createDemoFetch } from './transport.js';
export { subscribeDemoSync } from './db.js';
export type { DemoSyncEvent, DemoSyncEventType } from './schema.js';
export {
  authorizeDemoAccount,
  recordDemoDownload,
  resetDemoState,
  runDemoUpload,
  type DemoAuthorizeResult,
  type DemoUploadParams,
  type DemoUploadResult,
} from './handlers/index.js';
export {
  runDemoBatchDownload,
  type DemoBatchDownloadResult,
  type DemoDownloadTargetInput,
} from './downloadArchive.js';
