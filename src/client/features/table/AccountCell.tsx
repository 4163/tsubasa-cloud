import * as stylex from '@stylexjs/stylex';
import { useTapActivation } from '../../hooks/useTapActivation.js';
import {
  IconAlertTriangle,
  IconChevronDown,
  IconChevronUp,
  IconClock,
  IconClose,
  IconFolderFilled,
  IconRefreshCw,
  IconUser,
} from '../../primitives/Icons.js';
import { RedactedEmail } from '../../primitives/RedactedEmail.js';
import type { AccountItem } from '../../types.js';
import { evaluateAccountTransferCandidate } from '../../utils/accountTransfer.js';
import { maskEmail } from '../../utils/format.js';
import { rowStyles } from './rowStyles.js';

type AccountPillProps = { kind: 'cluster' | 'parent' } | { kind: 'account'; email: string };

export function AccountPill(props: AccountPillProps) {
  const label = props.kind === 'account'
    ? maskEmail(props.email)
    : props.kind === 'cluster' ? 'Cluster folder' : 'Parent folder';
  const Icon = props.kind === 'account' ? IconUser : props.kind === 'cluster' ? IconFolderFilled : IconChevronUp;
  return (
    <>
      {props.kind === 'account' ? (
        <RedactedEmail email={props.email} style={rowStyles.accountPill} />
      ) : (
        <span {...stylex.props(rowStyles.accountPill)}>{label}</span>
      )}
      <span role="img" aria-label={label} {...stylex.props(rowStyles.compactAccountContent, rowStyles.compactAccountPill)}>
        <Icon size={16} />
      </span>
    </>
  );
}

interface AccountTransferSelectProps {
  ariaLabel: string;
  currentAccountId: string;
  currentAccount?: AccountItem;
  accounts: AccountItem[];
  requiredBytes: number;
  isTransferring: boolean;
  busyTransferAccountIds?: ReadonlySet<string>;
  onSelectTarget: (targetId: string) => void;
}

export function AccountTransferSelect({
  ariaLabel,
  currentAccountId,
  currentAccount,
  accounts,
  requiredBytes,
  isTransferring,
  busyTransferAccountIds,
  onSelectTarget,
}: AccountTransferSelectProps) {
  return (
    <div {...stylex.props(rowStyles.selectWrapper, isTransferring && rowStyles.accountSelectTransferring)}>
      <select
        aria-label={ariaLabel}
        value={currentAccountId}
        disabled={isTransferring}
        {...stylex.props(rowStyles.accountSelect)}
        onClick={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
        onChange={(e) => {
          e.stopPropagation();
          const targetId = e.target.value;
          if (targetId && targetId !== currentAccountId) {
            onSelectTarget(targetId);
          }
        }}
      >
        {!currentAccount && (
          <option value={currentAccountId} disabled>
            {currentAccountId}
          </option>
        )}
        {accounts.map((acc) => {
          const { isMuted, optionLabel } = evaluateAccountTransferCandidate(
            acc,
            requiredBytes,
            {
              isCurrent: acc.id === currentAccountId,
              isBusy: Boolean(busyTransferAccountIds?.has(acc.id)),
            }
          );

          return (
            <option key={acc.id} value={acc.id} disabled={isMuted}>
              {optionLabel}
            </option>
          );
        })}
      </select>
      <div aria-hidden="true" {...stylex.props(rowStyles.selectChevron)}>
        <IconUser size={15} {...stylex.props(rowStyles.compactAccountContent)} />
        <IconChevronDown size={10} strokeWidth={2.5} />
      </div>
    </div>
  );
}

interface AccountMoveProgressChipProps {
  jobId: string;
  label: string;
  count?: string;
  tone?: 'brand' | 'queued' | 'warning' | 'danger';
  title: string;
  ariaLabel: string;
  onClick: () => void;
}

const moveIcons = {
  brand: IconRefreshCw,
  queued: IconClock,
  warning: IconAlertTriangle,
  danger: IconClose,
};

export function AccountMoveProgressChip({
  jobId,
  label,
  count,
  tone = 'brand',
  title,
  ariaLabel,
  onClick,
}: AccountMoveProgressChipProps) {
  const bindTap = useTapActivation(jobId);
  const showCompactCount = Boolean(count && count.length <= 4 && tone !== 'warning' && tone !== 'danger');
  const StatusIcon = moveIcons[tone];
  return (
    <button
      type="button"
      aria-label={ariaLabel}
      title={title}
      {...stylex.props(
        rowStyles.moveProgressChip,
        tone === 'queued' && rowStyles.moveProgressChipQueued,
        tone === 'warning' && rowStyles.moveProgressChipWarning,
        tone === 'danger' && rowStyles.moveProgressChipDanger
      )}
      {...bindTap(onClick, { stopPropagation: true })}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <span {...stylex.props(rowStyles.moveChipLabel, rowStyles.fullAccountContent)}>{label}</span>
      {count && (
        <span {...stylex.props(rowStyles.moveChipCount, !showCompactCount && rowStyles.fullAccountContent)}>
          {count}
        </span>
      )}
      {!showCompactCount && <StatusIcon size={16} {...stylex.props(rowStyles.compactAccountContent)} />}
    </button>
  );
}
