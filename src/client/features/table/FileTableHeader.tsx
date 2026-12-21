import React from 'react';
import * as stylex from '@stylexjs/stylex';
import { colors, spacing, radius, layout, typography, motion } from '../../tokens.stylex.js';
import { IconChevronUp, IconChevronDown, IconCheck, IconMinus } from '../../primitives/Icons.js';
import { getNextSortDirection } from '../../utils/fileTableSort.js';
import type { SortColumn, SortDirection } from '../../types.js';
import { rowStyles } from './rowStyles.js';

const SORTABLE_COLUMNS: ReadonlyArray<{
  column: SortColumn;
  label: string;
  trashLabel?: string;
  sortSubject: string;
  trashSortSubject?: string;
}> = [
  {
    column: 'name',
    label: 'Name',
    sortSubject: 'Name',
  },
  {
    column: 'account',
    label: 'Account',
    sortSubject: 'Account',
  },
  {
    column: 'size',
    label: 'Size',
    sortSubject: 'Size',
  },
  {
    column: 'date',
    label: 'Modified',
    trashLabel: 'Date trashed',
    sortSubject: 'Date modified',
    trashSortSubject: 'Date trashed',
  },
];

const styles = stylex.create({
  headerRow: {
    height: '36px',
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: colors.borderSubtle,
    borderLeftWidth: '3px',
    borderLeftStyle: 'solid',
    borderLeftColor: 'transparent',
    backgroundColor: colors.surfaceAlt,
    display: 'grid',
    gridTemplateColumns: layout.tableGridColumns,
    alignItems: 'stretch',
    marginLeft: layout.ditherStripHeight,
    paddingLeft: '0px',
    paddingRight: spacing.space4,
    fontSize: typography.fontSizeTableHeader,
    fontWeight: typography.fontWeightTableHeader,
    color: colors.secondaryText,
    userSelect: 'none',
    boxSizing: 'border-box',
    overflow: 'hidden',
    flexShrink: 0,
    '@media (pointer: coarse)': {
      gridTemplateColumns: layout.tableGridColumnsCoarse,
    },
    '@media (max-width: 768px)': {
      display: 'none',
    },
  },
  headerRowSearching: {
    gridTemplateColumns: '16px 40px minmax(240px, 3fr) 160px 110px 156px 154px',
    '@media (pointer: coarse)': {
      gridTemplateColumns: '16px 40px minmax(240px, 3fr) 160px 110px 156px 200px',
    },
  },
  headerGutter: {
    width: '16px',
    height: '100%',
    boxSizing: 'border-box',
  },
  headerCell: {
    height: '100%',
    display: 'flex',
    alignItems: 'center',
    minWidth: 0,
    boxSizing: 'border-box',
  },
  headerBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: spacing.space1,
    height: '100%',
    paddingLeft: spacing.space1,
    paddingRight: spacing.space2,
    backgroundColor: 'transparent',
    borderWidth: '0px',
    fontFamily: typography.fontFamilyBody,
    fontSize: typography.fontSizeTableHeader,
    fontWeight: typography.fontWeightTableHeader,
    color: colors.secondaryText,
    cursor: 'pointer',
    userSelect: 'none',
    outline: 'none',
    borderRadius: radius.compact,
    boxSizing: 'border-box',
    transition: motion.transitionFast,
    ':hover': {
      color: colors.primaryText,
      backgroundColor: colors.rowHover,
    },
    ':active': {
      backgroundColor: colors.selectionBg,
      transition: motion.transitionTap,
    },
    ':focus-visible': {
      outlineWidth: '2px',
      outlineStyle: 'solid',
      outlineColor: colors.focusRing,
      outlineOffset: '-2px',
    },
  },
  headerBtnLeft: {
    marginLeft: '-4px',
  },
  headerBtnActive: {
    color: colors.primaryText,
  },
  sortSlot: {
    width: '12px',
    height: '12px',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  sortIcon: {
    color: 'currentColor',
    flexShrink: 0,
    transition: motion.transitionFast,
  },
  sortIconHidden: {
    visibility: 'hidden',
    pointerEvents: 'none',
  },
  checkboxDisabled: {
    opacity: 0.35,
    cursor: 'not-allowed',
  },
});

export interface FileTableHeaderProps {
  headerRef: React.RefObject<HTMLDivElement | null>;
  isSearchActionsExpanded: boolean;
  isTrashView: boolean;
  selectableCount: number;
  isAllSelected: boolean;
  isIndeterminate: boolean;
  currentSortColumn: SortColumn;
  currentSortDirection: SortDirection;
  onToggleSelectAll: () => void;
  onSort: (column: SortColumn) => void;
}

export function FileTableHeader({
  headerRef,
  isSearchActionsExpanded,
  isTrashView,
  selectableCount,
  isAllSelected,
  isIndeterminate,
  currentSortColumn,
  currentSortDirection,
  onToggleSelectAll,
  onSort,
}: FileTableHeaderProps) {
  return (
    <div
      ref={headerRef}
      role="row"
      aria-rowindex={1}
      {...stylex.props(styles.headerRow, isSearchActionsExpanded && styles.headerRowSearching)}
    >
      <div {...stylex.props(styles.headerGutter)} data-marquee-gutter="true" aria-hidden="true" />
      <div role="columnheader" {...stylex.props(rowStyles.checkboxCell)}>
        <button
          type="button"
          role="checkbox"
          aria-checked={isIndeterminate ? 'mixed' : isAllSelected}
          aria-label="Select all files in current folder"
          disabled={selectableCount === 0}
          {...stylex.props(
            rowStyles.checkbox,
            selectableCount === 0 && styles.checkboxDisabled
          )}
          onClick={(e) => {
            e.stopPropagation();
            onToggleSelectAll();
          }}
        >
          <span
            aria-hidden="true"
            {...stylex.props(
              rowStyles.checkboxBox,
              (isAllSelected || isIndeterminate) && rowStyles.checkboxBoxChecked
            )}
          >
            {isAllSelected && <IconCheck size={12} strokeWidth={3} />}
            {isIndeterminate && <IconMinus size={12} strokeWidth={3} />}
          </span>
        </button>
      </div>
      {SORTABLE_COLUMNS.map((col) => {
        const isActive = currentSortColumn === col.column;
        const label = isTrashView && col.trashLabel ? col.trashLabel : col.label;
        const subject = isTrashView && col.trashSortSubject ? col.trashSortSubject : col.sortSubject;
        const nextDirection = getNextSortDirection(col.column, isActive, currentSortDirection);

        return (
          <div
            key={col.column}
            role="columnheader"
            aria-sort={isActive ? (currentSortDirection === 'asc' ? 'ascending' : 'descending') : 'none'}
            {...stylex.props(styles.headerCell)}
          >
            <button
              type="button"
              {...stylex.props(styles.headerBtn, styles.headerBtnLeft, isActive && styles.headerBtnActive)}
              onClick={() => onSort(col.column)}
              aria-label={`Sort by ${subject} in ${nextDirection === 'asc' ? 'ascending' : 'descending'} order`}
            >
              <span>{label}</span>
              <span {...stylex.props(styles.sortSlot)}>
                {isActive ? (
                  currentSortDirection === 'asc' ? (
                    <IconChevronUp size={12} strokeWidth={2.5} {...stylex.props(styles.sortIcon)} />
                  ) : (
                    <IconChevronDown size={12} strokeWidth={2.5} {...stylex.props(styles.sortIcon)} />
                  )
                ) : (
                  <IconChevronUp
                    size={12}
                    strokeWidth={2.5}
                    {...stylex.props(styles.sortIcon, styles.sortIconHidden)}
                    aria-hidden="true"
                  />
                )}
              </span>
            </button>
          </div>
        );
      })}
      <div role="columnheader" {...stylex.props(styles.headerCell)}>Actions</div>
    </div>
  );
}
