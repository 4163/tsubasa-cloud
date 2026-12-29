import React from 'react';
import * as stylex from '@stylexjs/stylex';
import {
  IconFolderFilled,
  IconFolderOpen,
  IconDownload,
  IconTrash,
  IconChevronRight,
  IconCheck,
  IconShare,
  IconLink,
} from '../../primitives/Icons.js';
import { formatBytes, maskEmail } from '../../utils/format.js';
import {
  type DragItemPayload,
  markDropHandled,
  setActiveInternalDragPayload,
  rejectInvalidInternalDragOver,
  parseInternalDropItems,
} from '../../utils/virtualPath.js';
import { isInternalItemDrag } from '../../utils/dataTransfer.js';
import { formatDate } from '../../utils/fileTableSort.js';
import { syncOverflowTitle } from '../../utils/workspaceHelpers.js';
import { AccountMoveProgressChip, AccountPill, AccountTransferSelect } from './AccountCell.js';
import type { AccountItem, AccountMoveJob, ClientFolder } from '../../types.js';
import type { SingleAccountFolderInfo } from '../../utils/folderAccounts.js';
import { rowStyles } from './rowStyles.js';
import { useTapActivation } from '../../hooks/useTapActivation.js';

function renderFolderMoveChip(
  job: AccountMoveJob,
  activeMoveTargetName: string | undefined,
  onOpenMoveJob: (jobId: string) => void
) {
  const targetName = maskEmail(activeMoveTargetName || job.targetAccountName);
  const done = job.completedFiles;
  const total = job.totalFiles;
  const failed = job.failedFiles;
  const tone =
    job.status === 'partial' ? 'warning' : job.status === 'error' ? 'danger' : 'brand';
  const label = job.status === 'running' ? 'Moving' : `${failed} failed`;
  const title =
    job.status === 'running'
      ? `Moving ${done} of ${total} files to ${targetName}`
      : `Moved ${done} of ${total} files to ${targetName}`;
  return (
    <AccountMoveProgressChip
      jobId={job.jobId}
      label={label}
      count={`${done}/${total}`}
      tone={tone}
      title={title}
      ariaLabel={title}
      onClick={() => onOpenMoveJob(job.jobId)}
    />
  );
}

interface MemoParentRowProps {
  path: string;
  rowIndex: number;
  virtualSize: number;
  virtualStart: number;
  isSelected: boolean;
  isDragOver: boolean;
  isTrashView: boolean;
  isSharePoolActive: boolean;
  canCopy: boolean;
  onItemClick: (id: string, e: React.MouseEvent) => void;
  onNavigate: (path: string) => void;
  onSetDragOverRowId: React.Dispatch<React.SetStateAction<string | null>>;
  onRowDrop: (e: React.DragEvent, targetVirtualPath: string) => void;
}

export const MemoParentRow = React.memo(function MemoParentRow({
  path,
  rowIndex,
  virtualSize,
  virtualStart,
  isSelected,
  isDragOver,
  isTrashView,
  isSharePoolActive,
  canCopy,
  onItemClick,
  onNavigate,
  onSetDragOverRowId,
  onRowDrop,
}: MemoParentRowProps) {
  const bindTap = useTapActivation(path);
  return (
    <div
      role="row"
      aria-rowindex={rowIndex + 2}
      aria-selected={isSelected}
      {...stylex.props(
        rowStyles.rowWrapper,
        isSelected && rowStyles.rowWrapperSelected,
        isDragOver && rowStyles.rowWrapperDragOver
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
        data-item-id="__parent__"
        data-item-kind="parent"
        data-drop-path={!isSharePoolActive && !isTrashView ? path : undefined}
        {...stylex.props(rowStyles.rowMain)}
        onClick={(e) => {
          e.stopPropagation();
          onItemClick('__parent__', e);
        }}
        onDragOver={(e) => {
          if (isTrashView || isSharePoolActive) return;
          const isInternal = isInternalItemDrag(e);
          const isCopyDrag = isInternal && (e.ctrlKey || e.altKey) && canCopy;
          if (
            rejectInvalidInternalDragOver(
              e,
              path,
              () => onSetDragOverRowId((prev) => (prev === '__parent__' ? null : prev)),
              isCopyDrag
            )
          ) {
            return;
          }
          e.preventDefault();
          e.stopPropagation();
          if (e.dataTransfer) {
            e.dataTransfer.dropEffect = isInternal ? (isCopyDrag ? 'copy' : 'move') : 'copy';
          }
          onSetDragOverRowId('__parent__');
        }}
        onDragLeave={(e) => {
          e.preventDefault();
          e.stopPropagation();
          if (!e.relatedTarget || !e.currentTarget.contains(e.relatedTarget as Node)) {
            onSetDragOverRowId((prev) => (prev === '__parent__' ? null : prev));
          }
        }}
        onDrop={(e) => {
          const isCopyDrag = (e.ctrlKey || e.altKey) && canCopy;
          if (isInternalItemDrag(e) && !parseInternalDropItems(e, path, isCopyDrag)) {
            e.preventDefault();
            e.stopPropagation();
            markDropHandled(e);
            setActiveInternalDragPayload(null);
            onSetDragOverRowId(null);
            return;
          }
          onSetDragOverRowId(null);
          onRowDrop(e, path);
        }}
      >
        <div role="gridcell" {...stylex.props(rowStyles.checkboxCell)} />
        <div role="gridcell" {...stylex.props(rowStyles.nameCell)}>
          <IconFolderFilled {...stylex.props(rowStyles.itemIcon, rowStyles.folderIcon)} />
          <span {...stylex.props(rowStyles.itemLabel)}>.. (Parent directory)</span>
        </div>
        <div role="gridcell" {...stylex.props(rowStyles.accountCell)}>
          <AccountPill kind="parent" />
        </div>
        <div role="gridcell" {...stylex.props(rowStyles.tabularCell)}>—</div>
        <div role="gridcell" {...stylex.props(rowStyles.tabularCell, rowStyles.dateCell)}>—</div>
        <div role="gridcell" {...stylex.props(rowStyles.actionsCell)}>
          <button
            type="button"
            {...stylex.props(rowStyles.rowBtn)}
            aria-label="Open parent folder"
            title="Open parent folder"
            {...bindTap(() => onNavigate(path), { stopPropagation: true })}
          >
            <IconChevronRight {...stylex.props(rowStyles.actionIcon)} />
          </button>
        </div>
      </div>
    </div>
  );
});

interface MemoFolderRowProps {
  folder: ClientFolder;
  rowIndex: number;
  virtualSize: number;
  virtualStart: number;
  isSelected: boolean;
  isDragOver: boolean;
  isCut: boolean;
  folderSize: number;
  folderModifiedAt?: number;
  singleAccount?: SingleAccountFolderInfo;
  folderAcc?: AccountItem;
  accounts?: AccountItem[];
  canTransfer?: boolean;
  isTransferring?: boolean;
  busyTransferAccountIds?: ReadonlySet<string>;
  activeMoveJob?: AccountMoveJob;
  activeMoveTargetName?: string;
  onOpenMoveJob?: (jobId: string) => void;
  onTransferFolder?: (folder: ClientFolder, targetAccountId: string) => void;
  folderBatchLinks?: Array<{ webViewLink: string; accountId: string }>;
  isCopiedBatch: boolean;
  isTrashView: boolean;
  isSharePoolActive: boolean;
  canCopy: boolean;
  isSearching: boolean;
  onItemClick: (id: string, e: React.MouseEvent) => void;
  onCheckboxToggle: (id: string, e: React.MouseEvent) => void;
  onRowDragStart: (e: React.DragEvent, item: DragItemPayload) => void;
  onSetDragOverRowId: React.Dispatch<React.SetStateAction<string | null>>;
  onRowDrop: (e: React.DragEvent, targetVirtualPath: string) => void;
  onShareItem?: (item: { kind: 'file' | 'folder'; id: string; name: string; virtualPath: string }) => void;
  onOpenFileLocation?: (item: { kind: 'file' | 'folder'; id: string; virtualPath: string }) => void;
  onCopyBatchLinks?: (folderId: string, folderName: string) => void;
  onDownloadFolder?: (folder: ClientFolder) => void;
  onDeleteFolder?: (folder: ClientFolder) => void;
}

export const MemoFolderRow = React.memo(function MemoFolderRow({
  folder,
  rowIndex,
  virtualSize,
  virtualStart,
  isSelected,
  isDragOver,
  isCut,
  folderSize,
  folderModifiedAt,
  singleAccount,
  folderAcc,
  accounts,
  canTransfer,
  isTransferring,
  busyTransferAccountIds,
  activeMoveJob,
  activeMoveTargetName,
  onOpenMoveJob,
  onTransferFolder,
  folderBatchLinks,
  isCopiedBatch,
  isTrashView,
  isSharePoolActive,
  canCopy,
  isSearching,
  onItemClick,
  onCheckboxToggle,
  onRowDragStart,
  onSetDragOverRowId,
  onRowDrop,
  onShareItem,
  onOpenFileLocation,
  onCopyBatchLinks,
  onDownloadFolder,
  onDeleteFolder,
}: MemoFolderRowProps) {
  const bindTap = useTapActivation(folder.virtualPath);
  return (
    <div
      role="row"
      aria-rowindex={rowIndex + 2}
      aria-selected={isSelected}
      {...stylex.props(
        rowStyles.rowWrapper,
        isSelected && rowStyles.rowWrapperSelected,
        isDragOver && rowStyles.rowWrapperDragOver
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
        data-item-id={folder.id}
        data-item-kind="folder"
        data-drop-path={!isSharePoolActive && !isTrashView && !isTransferring ? folder.virtualPath : undefined}
        data-drag-disabled={isTransferring || isTrashView ? 'true' : undefined}
        draggable={!isTrashView && !isTransferring}
        onDragStart={(e) =>
          onRowDragStart(e, {
            kind: 'folder',
            id: folder.id,
            name: folder.name,
            virtualPath: folder.virtualPath,
          })
        }
        onDragOver={(e) => {
          if (isTrashView || isSharePoolActive) return;
          const isInternal = isInternalItemDrag(e);
          const isCopyDrag = isInternal && (e.ctrlKey || e.altKey) && canCopy;
          if (
            rejectInvalidInternalDragOver(
              e,
              folder.virtualPath,
              () => onSetDragOverRowId((prev) => (prev === folder.id ? null : prev)),
              isCopyDrag
            )
          ) {
            return;
          }
          e.preventDefault();
          e.stopPropagation();
          if (e.dataTransfer) {
            e.dataTransfer.dropEffect = isInternal ? (isCopyDrag ? 'copy' : 'move') : 'copy';
          }
          onSetDragOverRowId(folder.id);
        }}
        onDragLeave={(e) => {
          e.preventDefault();
          e.stopPropagation();
          if (!e.relatedTarget || !e.currentTarget.contains(e.relatedTarget as Node)) {
            onSetDragOverRowId((prev) => (prev === folder.id ? null : prev));
          }
        }}
        onDrop={(e) => {
          const isCopyDrag = (e.ctrlKey || e.altKey) && canCopy;
          if (isInternalItemDrag(e) && !parseInternalDropItems(e, folder.virtualPath, isCopyDrag)) {
            e.preventDefault();
            e.stopPropagation();
            markDropHandled(e);
            setActiveInternalDragPayload(null);
            onSetDragOverRowId(null);
            return;
          }
          onSetDragOverRowId(null);
          onRowDrop(e, folder.virtualPath);
        }}
        {...stylex.props(
          rowStyles.rowMain,
          isSearching && !isTrashView && Boolean(onOpenFileLocation) && rowStyles.rowMainSearching,
          isCut && rowStyles.rowCutMuted
        )}
        onClick={(e) => {
          e.stopPropagation();
          onItemClick(folder.id, e);
        }}
      >
        <div role="gridcell" {...stylex.props(rowStyles.checkboxCell)}>
          <button
            type="button"
            role="checkbox"
            aria-checked={isSelected}
            aria-label={`Select folder ${folder.name}`}
            {...stylex.props(rowStyles.checkbox)}
            onClick={(e) => onCheckboxToggle(folder.id, e)}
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
          <IconFolderFilled {...stylex.props(rowStyles.itemIcon, rowStyles.folderIcon)} />
          <span {...stylex.props(rowStyles.itemLabel)} onMouseEnter={syncOverflowTitle}>
            {isSearching ? folder.virtualPath : folder.name}
          </span>
        </div>

        <div role="gridcell" {...stylex.props(rowStyles.accountCell)}>
          {activeMoveJob && activeMoveJob.status !== 'done' && onOpenMoveJob ? (
            renderFolderMoveChip(activeMoveJob, activeMoveTargetName, onOpenMoveJob)
          ) : singleAccount && folderAcc && canTransfer && accounts && onTransferFolder ? (
            <AccountTransferSelect
              ariaLabel={`Move all files in ${folder.name} to another account`}
              currentAccountId={singleAccount.accountId}
              currentAccount={folderAcc}
              accounts={accounts}
              requiredBytes={singleAccount.totalBytes}
              isTransferring={Boolean(
                isTransferring || busyTransferAccountIds?.has(singleAccount.accountId)
              )}
              busyTransferAccountIds={busyTransferAccountIds}
              onSelectTarget={(id) => onTransferFolder(folder, id)}
            />
          ) : singleAccount ? (
            <AccountPill kind="account" email={folderAcc?.email || singleAccount.accountId} />
          ) : (
            <AccountPill kind="cluster" />
          )}
        </div>

        <div
          role="gridcell"
          {...stylex.props(rowStyles.tabularCell)}
        >
          {folderSize > 0 ? formatBytes(folderSize) : '—'}
        </div>
        <div role="gridcell" {...stylex.props(rowStyles.tabularCell, rowStyles.dateCell)}>
          {formatDate(folderModifiedAt ?? folder.updatedAt)}
        </div>
        <div role="gridcell" {...stylex.props(rowStyles.actionsCell)}>
          {isSearching && !isTrashView && onOpenFileLocation && (
            <button
              type="button"
              {...stylex.props(rowStyles.rowBtn)}
              aria-label={`Open file location for ${folder.name}`}
              title="Open file location"
              {...bindTap(() => onOpenFileLocation({
                kind: 'folder',
                id: folder.id,
                virtualPath: folder.virtualPath,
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
              disabled={Boolean(isTransferring)}
              aria-label={`Share folder ${folder.name}`}
              title={isTransferring ? 'Moving files to another account' : 'Share'}
              {...bindTap(() => onShareItem({
                kind: 'folder',
                id: folder.id,
                name: folder.name,
                virtualPath: folder.virtualPath,
              }), { stopPropagation: true })}
              onDoubleClick={(e) => e.stopPropagation()}
            >
              <IconShare {...stylex.props(rowStyles.actionIcon)} />
            </button>
          )}
          {folderBatchLinks && folderBatchLinks.length > 0 && onCopyBatchLinks && (
            <button
              type="button"
              {...stylex.props(
                rowStyles.rowBtn,
                isCopiedBatch && rowStyles.rowBtnCopied
              )}
              aria-label={`Copy share link for ${folder.name}`}
              title={
                isCopiedBatch
                  ? 'Copied'
                  : folderBatchLinks.length === 1
                    ? 'Copy share link'
                    : `Copy share links (${folderBatchLinks.length})`
              }
              onClick={(e) => {
                e.stopPropagation();
                onCopyBatchLinks(folder.id, folder.name);
              }}
              onDoubleClick={(e) => e.stopPropagation()}
            >
              {isCopiedBatch ? (
                <IconCheck {...stylex.props(rowStyles.actionIcon)} />
              ) : (
                <IconLink {...stylex.props(rowStyles.actionIcon)} />
              )}
            </button>
          )}
          {!isTrashView && onDownloadFolder && (
            <button
              type="button"
              {...stylex.props(rowStyles.rowBtn)}
              aria-label={`Download folder ${folder.name}`}
              title="Download"
              onClick={(e) => {
                e.stopPropagation();
                onDownloadFolder(folder);
              }}
              onDoubleClick={(e) => e.stopPropagation()}
            >
              <IconDownload {...stylex.props(rowStyles.actionIcon)} />
            </button>
          )}
          {onDeleteFolder && (
            <button
              type="button"
              {...stylex.props(rowStyles.rowBtn, rowStyles.rowBtnDanger)}
              disabled={Boolean(isTransferring)}
              aria-label="Delete folder"
              title={isTransferring ? 'Moving files to another account' : 'Delete'}
              {...bindTap(() => onDeleteFolder(folder), { stopPropagation: true })}
            >
              <IconTrash {...stylex.props(rowStyles.actionIcon)} />
            </button>
          )}
        </div>
      </div>
    </div>
  );
});
