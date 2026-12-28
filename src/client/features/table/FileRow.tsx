import React from 'react';
import * as stylex from '@stylexjs/stylex';
import {
  IconFolderOpen,
  FileTypeIcon,
  IconDownload,
  IconTrash,
  IconRotateCcw,
  IconCheck,
  IconShare,
} from '../../primitives/Icons.js';
import { formatBytes, maskEmail } from '../../utils/format.js';
import { markDropHandled, type DragItemPayload } from '../../utils/virtualPath.js';
import { isInternalItemDrag } from '../../utils/dataTransfer.js';
import { formatDate } from '../../utils/fileTableSort.js';
import { syncOverflowTitle } from '../../utils/workspaceHelpers.js';
import { RedactedEmail } from '../../primitives/RedactedEmail.js';
import type { AccountItem, ActiveFileMoveEntry, ClientFileRecord } from '../../types.js';
import { rowStyles } from './rowStyles.js';
import { useTapActivation } from '../../hooks/useTapActivation.js';
import { AccountMoveProgressChip, AccountTransferSelect } from './FolderRow.js';

function renderFileMoveChip(
  file: ClientFileRecord,
  entry: ActiveFileMoveEntry,
  activeMoveTargetName: string | undefined,
  onOpenMoveJob: (jobId: string) => void
) {
  const { job, item } = entry;
  const targetName = maskEmail(activeMoveTargetName || job.targetAccountName);
  if (item.status === 'moving') {
    const title = `Moving ${file.name} to ${targetName}`;
    return (
      <AccountMoveProgressChip
        label="Moving..."
        tone="brand"
        title={title}
        ariaLabel={title}
        onClick={() => onOpenMoveJob(job.jobId)}
      />
    );
  }
  if (item.status === 'pending') {
    const title = `Queued for move to ${targetName}`;
    return (
      <AccountMoveProgressChip
        label="Queued"
        tone="queued"
        title={title}
        ariaLabel={title}
        onClick={() => onOpenMoveJob(job.jobId)}
      />
    );
  }
  const title = item.error || `Failed to move ${file.name}`;
  return (
    <AccountMoveProgressChip
      label="Failed"
      tone="danger"
      title={title}
      ariaLabel={title}
      onClick={() => onOpenMoveJob(job.jobId)}
    />
  );
}

interface MemoFileRowProps {
  file: ClientFileRecord;
  isTrashItem: boolean;
  rowIndex: number;
  virtualSize: number;
  virtualStart: number;
  isSelected: boolean;
  isCut: boolean;
  fileAcc?: AccountItem;
  accounts?: AccountItem[];
  canTransfer: boolean;
  isTransferring: boolean;
  busyTransferAccountIds?: ReadonlySet<string>;
  activeMoveEntry?: ActiveFileMoveEntry;
  activeMoveTargetName?: string;
  onOpenMoveJob?: (jobId: string) => void;
  isTrashView: boolean;
  isSharePoolActive: boolean;
  isSearching: boolean;
  onItemClick: (id: string, e: React.MouseEvent) => void;
  onCheckboxToggle: (id: string, e: React.MouseEvent) => void;
  onRowDragStart: (e: React.DragEvent, item: DragItemPayload) => void;
  onTransferFile?: (fileId: string, targetAccountId: string) => void;
  onShareItem?: (item: { kind: 'file' | 'folder'; id: string; name: string; virtualPath: string }) => void;
  onOpenFileLocation?: (item: { kind: 'file' | 'folder'; id: string; virtualPath: string }) => void;
  onDownload: (file: ClientFileRecord) => void;
  onTrash: (file: ClientFileRecord) => void;
  onRestore?: (file: ClientFileRecord) => void;
  onPermanentDelete?: (file: ClientFileRecord) => void;
}

export const MemoFileRow = React.memo(function MemoFileRow({
  file,
  isTrashItem,
  rowIndex,
  virtualSize,
  virtualStart,
  isSelected,
  isCut,
  fileAcc,
  accounts,
  canTransfer,
  isTransferring,
  busyTransferAccountIds,
  activeMoveEntry,
  activeMoveTargetName,
  onOpenMoveJob,
  isTrashView,
  isSharePoolActive,
  isSearching,
  onItemClick,
  onCheckboxToggle,
  onRowDragStart,
  onTransferFile,
  onShareItem,
  onOpenFileLocation,
  onDownload,
  onTrash,
  onRestore,
  onPermanentDelete,
}: MemoFileRowProps) {
  const bindTap = useTapActivation(file.virtualPath);
  return (
    <div
      role="row"
      aria-rowindex={rowIndex + 2}
      aria-selected={isSelected}
      {...stylex.props(
        rowStyles.rowWrapper,
        isSelected && rowStyles.rowWrapperSelected
      )}
      style={{
        height: `${virtualSize}px`,
        transform: `translateY(${virtualStart}px)`,
      }}
    >
      <div
        data-marquee-gutter="true"
        aria-hidden="true"
        {...stylex.props(rowStyles.gutterCell)}
      />
      <div
        data-row="true"
        data-file-row="true"
        data-item-id={file.id}
        data-item-kind={isTrashItem ? 'trash' : 'file'}
        data-drag-disabled={isTransferring || isTrashItem ? 'true' : undefined}
        draggable={!isTrashView && !isTransferring}
        onDragStart={(e) =>
          onRowDragStart(e, {
            kind: 'file',
            id: file.id,
            name: file.name,
            virtualPath: file.virtualPath,
            ...(isTrashItem ? { isTrashed: true } : {}),
          })
        }
        onDragOver={(e) => {
          if (!isTrashItem && (isTrashView || isSharePoolActive)) return;
          if (!isInternalItemDrag(e)) return;
          e.preventDefault();
          e.stopPropagation();
          if (e.dataTransfer) {
            e.dataTransfer.dropEffect = 'none';
          }
        }}
        onDrop={
          isTrashItem
            ? undefined
            : (e) => {
                if (isTrashView || isSharePoolActive) return;
                if (!isInternalItemDrag(e)) return;
                e.preventDefault();
                e.stopPropagation();
                markDropHandled(e);
              }
        }
        {...stylex.props(
          rowStyles.rowMain,
          !isTrashItem && isSearching && !isTrashView && Boolean(onOpenFileLocation) && rowStyles.rowMainSearching,
          !isTrashItem && isCut && rowStyles.rowCutMuted
        )}
        onClick={(e) => {
          e.stopPropagation();
          onItemClick(file.id, e);
        }}
      >
        <div role="gridcell" {...stylex.props(rowStyles.checkboxCell)}>
          <button
            type="button"
            role="checkbox"
            aria-checked={isSelected}
            aria-label={isTrashItem ? `Select trashed file ${file.name}` : `Select file ${file.name}`}
            {...stylex.props(rowStyles.checkbox)}
            onClick={(e) => onCheckboxToggle(file.id, e)}
          >
            <span
              aria-hidden="true"
              {...stylex.props(rowStyles.checkboxBox, isSelected && rowStyles.checkboxBoxChecked)}
            >
              {isSelected && <IconCheck size={12} strokeWidth={3} />}
            </span>
          </button>
        </div>

        <div role="gridcell" {...stylex.props(rowStyles.nameCell)}>
          <FileTypeIcon name={file.name || file.virtualPath} {...stylex.props(rowStyles.itemIcon)} />
          <span
            {...stylex.props(rowStyles.itemLabel)}
            onMouseEnter={syncOverflowTitle}
          >
            {isTrashItem ? file.virtualPath : isSearching ? file.virtualPath : file.name}
          </span>
        </div>

        <div role="gridcell" {...stylex.props(rowStyles.accountCell)}>
          {!isTrashItem &&
          activeMoveEntry &&
          activeMoveEntry.job.status !== 'done' &&
          activeMoveEntry.item.status !== 'done' &&
          onOpenMoveJob ? (
            renderFileMoveChip(file, activeMoveEntry, activeMoveTargetName, onOpenMoveJob)
          ) : !isTrashItem && canTransfer && accounts && onTransferFile ? (
            <AccountTransferSelect
              ariaLabel={`Transfer ${file.name} to another account`}
              currentAccountId={file.accountId}
              currentAccount={fileAcc}
              accounts={accounts}
              requiredBytes={file.sizeBytes}
              isTransferring={Boolean(
                isTransferring || busyTransferAccountIds?.has(file.accountId)
              )}
              busyTransferAccountIds={busyTransferAccountIds}
              onSelectTarget={(id) => onTransferFile(file.id, id)}
            />
          ) : (
            <RedactedEmail
              email={fileAcc?.email || file.accountId}
              style={rowStyles.accountPill}
            />
          )}
        </div>

        <div role="gridcell" {...stylex.props(rowStyles.tabularCell)}>
          {formatBytes(file.sizeBytes)}
        </div>

        <div role="gridcell" {...stylex.props(rowStyles.tabularCell, rowStyles.dateCell)}>
          {formatDate(isTrashItem ? file.trashedAt || file.updatedAt : file.updatedAt)}
        </div>

        <div role="gridcell" {...stylex.props(rowStyles.actionsCell)}>
          {isTrashItem ? (
            <>
              {onRestore && (
                <button
                  type="button"
                  {...stylex.props(rowStyles.rowBtn)}
                  aria-label="Restore to original location"
                  title="Restore"
                  {...bindTap(() => onRestore(file), { stopPropagation: true })}
                >
                  <IconRotateCcw {...stylex.props(rowStyles.actionIcon)} />
                </button>
              )}
              {onPermanentDelete && (
                <button
                  type="button"
                  {...stylex.props(rowStyles.rowBtn, rowStyles.rowBtnDanger)}
                  aria-label="Delete permanently from Google Drive"
                  title="Purge"
                  {...bindTap(() => onPermanentDelete(file), { stopPropagation: true })}
                >
                  <IconTrash {...stylex.props(rowStyles.actionIcon)} />
                </button>
              )}
            </>
          ) : (
            <>
              {isSearching && !isTrashView && onOpenFileLocation && (
                <button
                  type="button"
                  {...stylex.props(rowStyles.rowBtn)}
                  aria-label={`Open file location for ${file.name}`}
                  title="Open file location"
                  {...bindTap(() => onOpenFileLocation({
                    kind: 'file',
                    id: file.id,
                    virtualPath: file.virtualPath,
                  }), { stopPropagation: true })}
                  onDoubleClick={(e) => e.stopPropagation()}
                >
                  <IconFolderOpen {...stylex.props(rowStyles.actionIcon)} />
                </button>
              )}
              {!isTrashView && !isSharePoolActive && onShareItem && (
                <button
                  type="button"
                  {...stylex.props(rowStyles.rowBtn)}
                  disabled={isTransferring}
                  aria-label={`Share file ${file.name}`}
                  title={isTransferring ? 'Moving file to another account' : 'Share'}
                  {...bindTap(() => onShareItem({
                    kind: 'file',
                    id: file.id,
                    name: file.name,
                    virtualPath: file.virtualPath,
                  }), { stopPropagation: true })}
                  onDoubleClick={(e) => e.stopPropagation()}
                >
                  <IconShare {...stylex.props(rowStyles.actionIcon)} />
                </button>
              )}
              <button
                type="button"
                {...stylex.props(rowStyles.rowBtn)}
                aria-label="Download file"
                title="Download"
                onClick={(e) => {
                  e.stopPropagation();
                  onDownload(file);
                }}
              >
                <IconDownload {...stylex.props(rowStyles.actionIcon)} />
              </button>
              <button
                type="button"
                {...stylex.props(rowStyles.rowBtn)}
                disabled={isTransferring}
                aria-label="Move to trash"
                title={isTransferring ? 'Moving file to another account' : 'Delete'}
                {...bindTap(() => onTrash(file), { stopPropagation: true })}
              >
                <IconTrash {...stylex.props(rowStyles.actionIcon)} />
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
});
