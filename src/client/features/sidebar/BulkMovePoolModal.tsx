import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import * as stylex from '@stylexjs/stylex';
import { colors, layout, spacing, radius, typography } from '../../tokens.stylex.js';
import { IconFolder, IconTrash } from '../../primitives/Icons.js';
import { ModalDialog } from '../../primitives/ModalDialog.js';
import { ModalHeader, modalChromeStyles } from '../../primitives/ModalChrome.js';
import { SelectField } from '../../primitives/SelectField.js';
import { useTapActivation } from '../../hooks/useTapActivation.js';
import { formatBytes } from '../../utils/format.js';
import type { BulkAccountDialog } from './useBulkAccountActions.js';

const styles = stylex.create({
  surface: {
    width: layout.shareModalWidth,
  },
  body: {
    overflowY: 'auto',
    fontSize: typography.fontSizeBody,
    lineHeight: typography.lineHeightBody,
    color: colors.primaryText,
    overflowWrap: 'anywhere',
  },
  list: {
    margin: 0,
    padding: 0,
    listStyle: 'none',
    borderRadius: radius.compact,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: colors.borderSubtle,
  },
  row: {
    padding: spacing.space3,
    display: 'flex',
    flexDirection: 'column',
    gap: spacing.space1,
    ':not(:last-child)': {
      borderBottomWidth: '1px',
      borderBottomStyle: 'solid',
      borderBottomColor: colors.borderSubtle,
    },
  },
  identity: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: spacing.space2,
    fontWeight: typography.fontWeightSection,
  },
  hidden: {
    backgroundColor: colors.accentGold,
    color: colors.accentGoldText,
    fontSize: typography.fontSizeMeta,
    paddingBlock: spacing.space1,
    paddingInline: spacing.space2,
    borderRadius: radius.compact,
  },
  detail: {
    fontSize: typography.fontSizeMeta,
    color: colors.secondaryText,
    fontVariantNumeric: 'tabular-nums',
  },
  blocked: { color: colors.danger },
  complete: { color: colors.success },
  srOnly: {
    position: 'absolute',
    width: '1px',
    height: '1px',
    padding: '0px',
    margin: '-1px',
    overflow: 'hidden',
    clipPath: 'inset(50%)',
    whiteSpace: 'nowrap',
    borderWidth: '0px',
  },
});

type AccountRow = BulkAccountDialog['rows'][number];

function status(row: AccountRow, dialog: BulkAccountDialog) {
  const move = dialog.action === 'move';
  if (dialog.planning) return 'Checking...';
  if (row.state === 'done') return move ? 'Moved' : 'Removed';
  if (row.state === 'working') return move ? 'Moving...' : 'Removing...';
  if (row.state === 'waiting') return 'Not started';
  if (row.state === 'failed') return `Failed: ${row.error}`;
  if (row.state === 'paused') return `Paused: ${row.error}`;
  if (row.state === 'queued') {
    const percent = dialog.badges.get(row.account.id)?.progressPercent;
    return percent == null ? 'Moving files...' : `Moving files ${percent}%`;
  }
  const files = row.count ? `${row.count} ${row.count === 1 ? 'file' : 'files'} · ${formatBytes(row.bytes ?? 0)}` : '';
  if (row.blocked) return files ? `${files} · ${row.blocked}` : row.blocked;
  if (files) return `Ready · ${files}`;
  if (!move && !row.account.authorized) return 'Remove credential only';
  return 'Ready · Empty account';
}

export function BulkAccountModal({
  dialog, children, initialFocusRef,
}: {
  dialog: BulkAccountDialog;
  children: ReactNode;
  initialFocusRef?: React.RefObject<HTMLElement | null>;
}) {
  const titleId = useId();
  const tap = useTapActivation(dialog.action);
  const { rows, running, started, stopping, close, submit, runnable } = dialog;
  const operationAnnouncement = dialog.operationAnnouncement ?? null;
  const acknowledgeOperationAnnouncement = dialog.acknowledgeOperationAnnouncement;
  const [liveAnnouncement, setLiveAnnouncement] = useState('');
  const lastAnnouncementSeqRef = useRef<number | null>(null);

  useEffect(() => {
    if (!operationAnnouncement) return;
    if (operationAnnouncement.sequence === lastAnnouncementSeqRef.current) return;
    lastAnnouncementSeqRef.current = operationAnnouncement.sequence;
    setLiveAnnouncement(operationAnnouncement.text);
    acknowledgeOperationAnnouncement?.(operationAnnouncement.sequence);
  }, [operationAnnouncement, acknowledgeOperationAnnouncement]);
  const move = dialog.action === 'move';
  const locked = move && running;
  const hasFailures = rows.some((row) => row.state === 'failed' || row.state === 'paused');
  const hasRemaining = rows.some((row) => row.state === 'waiting');
  return (
    <ModalDialog
      isOpen
      onClose={close}
      isBusy={locked}
      ariaLabelledBy={titleId}
      initialFocusRef={initialFocusRef}
      mobileFullscreen
      surfaceStyle={styles.surface}
    >
      <ModalHeader
        titleId={titleId}
        title={move ? 'Move accounts to pool' : 'Remove accounts'}
        icon={move ? <IconFolder size={16} /> : <IconTrash size={16} />}
        onClose={close}
        isBusy={locked}
      />
      <div {...stylex.props(modalChromeStyles.body, styles.body)}>
        <div role="status" aria-live="polite" aria-atomic="true" {...stylex.props(styles.srOnly)}>
          {liveAnnouncement}
        </div>
        {children}
        <ul aria-label="Selected accounts" {...stylex.props(styles.list)}>
          {rows.map((row) => (
            <li key={row.account.id} {...stylex.props(styles.row)}>
              <div {...stylex.props(styles.identity)}>
                <span>{row.account.email || row.account.id}</span>
                {dialog.hiddenSelectedIds.has(row.account.id) && (
                  <span {...stylex.props(styles.hidden)}>Hidden by search</span>
                )}
              </div>
              <span {...stylex.props(
                styles.detail,
                Boolean(row.blocked || row.error) && styles.blocked,
                row.state === 'done' && styles.complete
              )}>{status(row, dialog)}</span>
            </li>
          ))}
        </ul>
      </div>
      <div {...stylex.props(modalChromeStyles.footer, modalChromeStyles.footerWrap)}>
        {!locked && (
          <button type="button" {...stylex.props(modalChromeStyles.cancelBtn)} {...tap(close)}>
            {running ? 'Hide progress' : started ? 'Close' : 'Cancel'}
          </button>
        )}
        {running ? (
          <button type="button" {...stylex.props(modalChromeStyles.cancelBtn)}
            {...tap(dialog.stopAfterCurrent)} disabled={stopping}>
            {stopping ? 'Stopping after current' : 'Stop after current'}
          </button>
        ) : !started ? (
          <button
            type="button"
            {...stylex.props(move ? modalChromeStyles.primaryBtn : modalChromeStyles.dangerBtn)}
            {...tap(() => submit())}
            disabled={dialog.planning || !runnable}
          >
            {dialog.planning
              ? 'Checking...'
              : `${move ? 'Move' : 'Remove'} ${runnable} ${runnable === 1 ? 'account' : 'accounts'}`}
          </button>
        ) : !move && (
          <>
            {hasFailures && (
              <button type="button" {...stylex.props(modalChromeStyles.dangerBtn)} {...tap(() => submit(true))}>
                Retry failed
              </button>
            )}
            {hasRemaining && (
              <button type="button" {...stylex.props(modalChromeStyles.dangerBtn)} {...tap(() => submit())}>
                Continue remaining
              </button>
            )}
          </>
        )}
      </div>
    </ModalDialog>
  );
}

export function BulkMovePoolModal({ dialog }: { dialog: BulkAccountDialog }) {
  const selectId = useId();
  const selectRef = useRef<HTMLSelectElement>(null);
  return (
    <BulkAccountModal dialog={dialog} initialFocusRef={selectRef}>
      <div {...stylex.props(modalChromeStyles.fieldGroup)}>
        <label htmlFor={selectId} {...stylex.props(modalChromeStyles.label)}>Destination pool</label>
        <SelectField
          id={selectId}
          selectRef={selectRef}
          value={dialog.targetPoolId ?? ''}
          onChange={(event) => dialog.selectPool(Number(event.target.value))}
          disabled={dialog.started || !dialog.destinations.length}
        >
          {dialog.destinations.map((pool) => <option key={pool.id} value={pool.id}>{pool.name}</option>)}
        </SelectField>
      </div>
      <div>Only empty accounts can move pools. Files in Trash also count.</div>
    </BulkAccountModal>
  );
}
