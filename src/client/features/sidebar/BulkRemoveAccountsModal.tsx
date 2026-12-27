import { BulkAccountModal } from './BulkMovePoolModal.js';
import type { BulkAccountDialog } from './useBulkAccountActions.js';

export function BulkRemoveAccountsModal({ dialog }: { dialog: BulkAccountDialog }) {
  const hasTransfers = dialog.rows.some((row) => row.count && !row.blocked);
  return (
    <BulkAccountModal dialog={dialog}>
      <div>
        Files move to other active accounts in this pool before Tsubasa deletes the selected
        accounts' credentials. Selected accounts cannot receive files.
      </div>
      {hasTransfers && (
        <div role="status">
          {dialog.runnable > 1 || dialog.started ? 'Keep this tab open to continue remaining removals. ' : ''}
          Closing this dialog hides progress without cancelling the active job.
        </div>
      )}
    </BulkAccountModal>
  );
}
